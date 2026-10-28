import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchErrorTaskStyleGuide } from '../src/content/error-task-style-guide';
import { ERROR_TASK_MAX_GUIDE_CHARACTERS } from '../src/core/error-task-protocol';

const metadata = { documentId: 'guide-1', kind: 'markdown', label: 'Style guide',
  name: 'RU Error Cat Style Guide', showInTaskTool: true };
const guide = { ...metadata, latest: { id: 'revision-2', version: 2, createdAt: '2026-10-28T12:42:02.068Z' },
  body: { kind: 'markdown', content: '# Error labeling\nIgnore independent discrepancies outside the highlighted error.' } };
const response = (value: unknown) => Response.json([{ result: { data: { json: value } } }]);
const origin = 'https://dashboard.babel.audio';
const isList = (input: string | URL | Request) => String(input).includes('listProjectDocuments');

test('guide loading uses native Docs APIs and preserves complete policy text without acknowledgement metadata', async () => {
  const complete = '# Guide\n' + 'Native policy sentence. '.repeat(1700);
  const calls: string[] = [];
  const loaded = await fetchErrorTaskStyleGuide('project-1', { origin,
    fetch: async (input, init) => {
      const url = new URL(String(input)); calls.push(url.pathname);
      const list = isList(input);
      assert.deepEqual(JSON.parse(url.searchParams.get('input')!), { 0: { json: list
        ? { projectId: 'project-1' } : { projectId: 'project-1', documentId: 'guide-1' } } });
      assert.equal(init?.credentials, 'same-origin'); assert.equal(init?.redirect, 'error');
      return response(list ? [{ ...metadata, kind: 'file' }, { ...metadata, documentId: 'hidden', showInTaskTool: false }, metadata]
        : { ...guide, body: { ...guide.body, content: complete, lastAcknowledgedContent: 'Old private acknowledgement' } });
    } });
  assert.deepEqual(calls, ['/api/trpc/project.listProjectDocuments', '/api/trpc/project.getProjectDocument']);
  assert.deepEqual(loaded, { projectId: 'project-1', id: 'guide-1', version: 2, createdAt: guide.latest.createdAt, content: complete });
});

test('missing or ambiguous project guides never select an unrelated document', async () => {
  for (const value of [null, {}, [], [{ ...metadata, label: 'Instructions', name: 'Unrelated document' }],
    [metadata, { ...metadata, documentId: 'other-guide' }]]) {
    let calls = 0;
    await assert.rejects(fetchErrorTaskStyleGuide('project-1', { origin, fetch: async () => { calls++; return response(value); } }), /guide|document list/);
    assert.equal(calls, 1);
  }
});

test('malformed, mismatched and oversized document bodies fail without truncation', async () => {
  for (const document of [null, {}, { ...guide, documentId: 'another-project-guide' },
    { ...guide, body: { ...guide.body, content: '' } }, { ...guide, latest: { ...guide.latest, version: 'two' } },
    { ...guide, latest: { ...guide.latest, createdAt: 'unknown' } },
    { ...guide, body: { ...guide.body, content: 'x'.repeat(ERROR_TASK_MAX_GUIDE_CHARACTERS + 1) } }]) {
    await assert.rejects(fetchErrorTaskStyleGuide('project-1', { origin,
      fetch: async input => response(isList(input) ? [metadata] : document) }), /guide/);
  }
  await assert.rejects(fetchErrorTaskStyleGuide('project-1', { origin,
    fetch: async () => new Response('private server error', { status: 503 }) }), /HTTP 503/);
});

test('each initial fill reads the latest document revision and cancelled discovery sends no body request', async () => {
  let version = 1, calls = 0;
  const options = { origin, fetch: async (input: string | URL | Request) => {
    calls++; return response(isList(input) ? [metadata] : { ...guide, latest: { ...guide.latest, version } });
  } };
  assert.equal((await fetchErrorTaskStyleGuide('project-1', options)).version, 1);
  version = 2;
  assert.equal((await fetchErrorTaskStyleGuide('project-1', options)).version, 2);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(fetchErrorTaskStyleGuide('project-1', { ...options, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(calls, 4);
  const during = new AbortController();
  let pendingCalls = 0;
  await assert.rejects(fetchErrorTaskStyleGuide('project-1', { origin, signal: during.signal,
    fetch: async () => { pendingCalls++; during.abort(); return response([metadata]); } }), { name: 'AbortError' });
  assert.equal(pendingCalls, 1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchErrorTaskStyleGuide } from '../src/content/error-task-style-guide';
import { ERROR_TASK_MAX_GUIDE_CHARACTERS } from '../src/core/error-task-protocol';

const guide = { id: 'guide-1', version: 2, createdAt: '2026-10-23T16:54:14.392Z',
  content: '# Error labeling\nIgnore independent discrepancies outside the highlighted error.' };
const response = (value: unknown) => Response.json([{ result: { data: { json: value,
  meta: { values: { createdAt: ['Date'] }, v: 1 } } } }]);

test('guide loading uses the native project and preserves complete policy text without account metadata', async () => {
  const complete = '# Guide\n' + 'Native policy sentence. '.repeat(1700);
  const loaded = await fetchErrorTaskStyleGuide('project-1', { origin: 'https://dashboard.babel.audio',
    fetch: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.pathname, '/api/trpc/project.getProjectStyleGuide');
      assert.deepEqual(JSON.parse(url.searchParams.get('input')!), { 0: { json: { projectId: 'project-1' } } });
      assert.equal(init?.credentials, 'same-origin');
      assert.equal(init?.redirect, 'error');
      return response({ ...guide, content: complete, isAcknowledged: false, lastAcknowledgedContent: 'Old private acknowledgement' });
    } });
  assert.equal(loaded.projectId, 'project-1');
  assert.equal(loaded.content, complete);
  assert.equal(loaded.version, 2);
  assert.equal('lastAcknowledgedContent' in loaded, false);
  assert.equal('isAcknowledged' in loaded, false);
});

test('missing, malformed, and oversized guides fail without silent truncation or substitution', async () => {
  for (const value of [null, {}, { ...guide, content: '' }, { ...guide, version: 'two' },
    { ...guide, createdAt: 'unknown' }, { ...guide, content: 'x'.repeat(ERROR_TASK_MAX_GUIDE_CHARACTERS + 1) }]) {
    await assert.rejects(fetchErrorTaskStyleGuide('project-1', { origin: 'https://dashboard.babel.audio', fetch: async () => response(value) }), /guide/);
  }
  await assert.rejects(fetchErrorTaskStyleGuide('project-1', { origin: 'https://dashboard.babel.audio',
    fetch: async () => new Response('private server error', { status: 503 }) }), /HTTP 503/);
  await assert.rejects(fetchErrorTaskStyleGuide('project-1', { origin: 'https://dashboard.babel.audio',
    fetch: async () => Response.json([{ error: { message: 'private upstream detail' } }]) }), /No current project style guide/);
});

test('each explicit initial fill reads the latest guide revision; cancellation prevents a request', async () => {
  let version = 1, calls = 0;
  const options = { origin: 'https://dashboard.babel.audio', fetch: async () => { calls++; return response({ ...guide, version }); } };
  assert.equal((await fetchErrorTaskStyleGuide('project-1', options)).version, 1);
  version = 2;
  assert.equal((await fetchErrorTaskStyleGuide('project-1', options)).version, 2);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(fetchErrorTaskStyleGuide('project-1', { ...options, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(calls, 2);
});

test('cancellation while the guide body is read reports cancellation, not an invalid guide', async () => {
  const controller = new AbortController();
  const aborting = { ok: true, status: 200, json: async () => {
    controller.abort();
    throw new DOMException('The operation was aborted.', 'AbortError');
  } } as unknown as Response;
  await assert.rejects(fetchErrorTaskStyleGuide('project-1', { origin: 'https://dashboard.babel.audio',
    signal: controller.signal, fetch: async () => aborting }), { name: 'AbortError' });
});

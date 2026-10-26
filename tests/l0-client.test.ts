import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateL0Draft, generateL0SegmentDraft, getL0DraftEndpoint } from '../src/core/l0-client';
import { DEFAULT_SETTINGS } from '../src/core/settings';
import { buildCanonicalTaskIdentity } from '../src/core/transcript';
import type { TranscriptJob } from '../src/core/types';
import type { L0TimingTokenRequest } from '../src/core/l0-timing-token-protocol';
import { capability, capabilityResponse, installRemoteBuildIdentity, remoteModels, remoteSettings } from './remote-inference-fixtures';

let previousChrome: typeof chrome, restoreIdentity: () => void;
beforeEach(() => {
  previousChrome = globalThis.chrome; restoreIdentity = installRemoteBuildIdentity();
  Object.assign(globalThis, { chrome: { runtime: {
    sendMessage: async (request: L0TimingTokenRequest) => ({ ...request, ok: true, token: 'a'.repeat(43) })
  } } });
});
afterEach(() => { Object.assign(globalThis, { chrome: previousChrome }); restoreIdentity(); });
const job: TranscriptJob = { jobId: 'task-42', rows: [
  { rowId: 'row-1', speakerKey: 'speaker-1', startSeconds: 0, endSeconds: 1, text: 'one', index: 0 },
  { rowId: 'row-2', speakerKey: 'speaker-2', startSeconds: 1, endSeconds: 2, text: 'two', index: 1 }
] };
const canonicalResponse = { rows: [
  { id: 'row-1', lane: 'speaker-1', startSeconds: 0, endSeconds: 1, text: 'One.' },
  { id: 'row-2', lane: 'speaker-2', startSeconds: 1, endSeconds: 2, text: 'two' }
], summary: { rowCount: 2 }, models: remoteModels };

test('remote drafting requires an explicit secure base and never defaults to the legacy ensemble', () => {
  assert.throws(() => getL0DraftEndpoint(DEFAULT_SETTINGS), /explicitly configured/);
  assert.equal(getL0DraftEndpoint({ ...remoteSettings, l0CustomBaseUrl: 'https://engine.test/root///' }), 'https://engine.test/root/v1/e2e/draft');
  assert.throws(() => getL0DraftEndpoint({ ...remoteSettings, l0CustomBaseUrl: 'not a URL' }));
  assert.throws(() => getL0DraftEndpoint({ ...remoteSettings, l0CustomBaseUrl: 'http://remote.test' }), /HTTPS/);
});

test('draft preflights the actual shared model then reads its task-owned learned draft', async (t) => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(String(url));
    assert.equal(new Headers(init?.headers).get('X-Babel-Remote-Key'), 'host-secret');
    if (String(url).endsWith('/capabilities')) return capabilityResponse();
    assert.equal(String(url), 'https://engine.test/v1/e2e/draft');
    assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${'a'.repeat(43)}`);
    assert.deepEqual(JSON.parse(String(init?.body)), { taskId: buildCanonicalTaskIdentity(job) });
    return Response.json(canonicalResponse);
  });
  assert.deepEqual(await generateL0Draft(remoteSettings, job), canonicalResponse);
  assert.deepEqual(calls, ['https://engine.test/v1/e2e/capabilities', 'https://engine.test/v1/e2e/draft']);
});

test('segment drafting sends one empty preserved row through the same learned renderer', async (t) => {
  let requestInit: RequestInit | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith('/capabilities')) return capabilityResponse();
    requestInit = init;
    return Response.json({ ...canonicalResponse, rows: [{ id: 'empty-row', lane: 'speaker-1', startSeconds: 4, endSeconds: 7, text: 'Текст.' }] });
  });
  const row = { rowId: 'empty-row', speakerKey: 'speaker-1', startSeconds: 4, endSeconds: 7, text: '', index: 0 };
  assert.equal(await generateL0SegmentDraft(remoteSettings, 'canonical-task', row), 'Текст.');
  assert.deepEqual(JSON.parse(String(requestInit?.body)), { taskId: 'canonical-task', options: { preserveRows: [row] } });
});

test('legacy capability and mismatched model/runtime prevent any draft submission', async (t) => {
  let posts = 0;
  for (const report of [{ ok: true, release: 'legacy' }, { ...capability, runtimeBuildSha256: '0'.repeat(64) },
    { ...capability, resources: { ...capability.resources, 'e2e/decoder.json': '0'.repeat(64) } }]) {
    const mock = t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') posts++;
      return Response.json(report);
    });
    await assert.rejects(generateL0Draft(remoteSettings, job), /incompatible|legacy ensemble/);
    mock.mock.restore();
  }
  assert.equal(posts, 0);
});

test('draft rejects a model-switched result despite a valid preflight', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => String(url).endsWith('/capabilities')
    ? capabilityResponse() : Response.json({ ...canonicalResponse, models: { asr: 'legacy-ensemble' } }));
  await assert.rejects(generateL0Draft(remoteSettings, job), /incompatible pipeline/);
});

test('draft surfaces HTTP details after successful capability admission', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => String(url).endsWith('/capabilities')
    ? capabilityResponse() : Response.json({ detail: 'engine is busy' }, { status: 429 }));
  await assert.rejects(generateL0Draft(remoteSettings, job), /L0 drafting failed: engine is busy/);
});

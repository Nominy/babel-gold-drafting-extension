import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateL0Draft, generateL0SegmentDraft, getL0DraftEndpoint } from '../src/core/l0-client';
import { RemoteInferenceError } from '../src/core/inference-release';
import { buildCanonicalTaskIdentity } from '../src/core/transcript';
import type { CapturedAudioTrack, TranscriptJob } from '../src/core/types';
import type { L0TimingTokenRequest } from '../src/core/l0-timing-token-protocol';
import { capability, capabilityResponse, remoteDraftModels, remoteModels, remoteSettings } from './remote-inference-fixtures';

let previousChrome: typeof chrome;
beforeEach(() => {
  previousChrome = globalThis.chrome;
  Object.assign(globalThis, { chrome: { runtime: {
    sendMessage: async (request: L0TimingTokenRequest) => ({ ...request, ok: true, token: 'a'.repeat(43) })
  } } });
});
afterEach(() => { Object.assign(globalThis, { chrome: previousChrome }); });
const job: TranscriptJob = { jobId: 'task-42', rows: [
  { rowId: 'row-1', speakerKey: 'speaker-1', startSeconds: 0, endSeconds: 1, text: 'one', index: 0 },
  { rowId: 'row-2', speakerKey: 'speaker-2', startSeconds: 1, endSeconds: 2, text: 'two', index: 1 }
] };
const canonicalResponse = { rows: [
  { id: 'row-1', lane: 'speaker-1', startSeconds: 0, endSeconds: 1, text: 'One.' },
  { id: 'row-2', lane: 'speaker-2', startSeconds: 1, endSeconds: 2, text: 'two' }
], summary: { rowCount: 2 }, models: remoteDraftModels };
const wavBlob = () => new Blob([new Uint8Array([82, 73, 70, 70, 4, 0, 0, 0, 87, 65, 86, 69])], { type: 'audio/wav' });
const audioTracks: CapturedAudioTrack[] = [
  { trackId: 'first', speakerKey: 'speaker-1', source: 'first.wav', blob: wavBlob(), mimeType: 'audio/wav' },
  { trackId: 'second', speakerKey: 'speaker-2', source: 'second.wav', blob: wavBlob(), mimeType: 'audio/wav' }
];
const noAudio = async (): Promise<CapturedAudioTrack[]> => assert.fail('Cached LLM row text needs no Original audio.');
const originalAudioRequired = () => Response.json({ detail: 'Send Original audio.', code: 'original-audio-required' }, { status: 428 });

test('remote drafting preserves custom bases and rejects insecure or malformed servers', () => {
  assert.equal(getL0DraftEndpoint({ ...remoteSettings, l0CustomBaseUrl: 'https://engine.test/root///' }), 'https://engine.test/root/v1/e2e/draft');
  assert.throws(() => getL0DraftEndpoint({ ...remoteSettings, l0CustomBaseUrl: 'not a URL' }));
  assert.throws(() => getL0DraftEndpoint({ ...remoteSettings, l0CustomBaseUrl: 'http://remote.test' }), /https:\/\//);
});

test('draft opts in to LLM rows and re-sends the timed Original audio once when the server asks', async (t) => {
  const calls: string[] = [];
  let form: FormData | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(String(url));
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('X-Babel-Remote-Key'), 'host-secret');
    if (String(url).endsWith('/capabilities')) {
      assert.equal(headers.get('X-Babel-E2E-Release'), capability.release, 'discovery asks for this Gold version’s release');
      return capabilityResponse();
    }
    assert.equal(headers.get('X-Babel-E2E-Release'), capability.release);
    assert.equal(headers.get('Authorization'), `Bearer ${'a'.repeat(43)}`);
    if (!(init?.body instanceof FormData)) {
      assert.deepEqual(JSON.parse(String(init?.body)), { taskId: buildCanonicalTaskIdentity(job), text: 'llm' });
      return originalAudioRequired();
    }
    form = init.body;
    return Response.json(canonicalResponse);
  });
  let captures = 0;
  assert.deepEqual(await generateL0Draft(remoteSettings, job, async () => { captures++; return audioTracks; }), canonicalResponse);
  assert.deepEqual(calls, ['https://engine.test/v1/e2e/capabilities', 'https://engine.test/v1/e2e/draft', 'https://engine.test/v1/e2e/draft']);
  assert.equal(captures, 1);
  assert.deepEqual(JSON.parse(String(form!.get('payload'))), { taskId: buildCanonicalTaskIdentity(job), text: 'llm',
    tracks: [{ lane: 'speaker-1', fieldName: 'audio:1' }, { lane: 'speaker-2', fieldName: 'audio:2' }] });
  assert.equal((form!.get('audio:2') as Blob).size, audioTracks[1].blob.size);
});

test('segment drafting renders one empty preserved row from cached LLM text without audio', async (t) => {
  let requestInit: RequestInit | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith('/capabilities')) return capabilityResponse();
    requestInit = init;
    return Response.json({ ...canonicalResponse, rows: [{ id: 'empty-row', lane: 'speaker-1', startSeconds: 4, endSeconds: 7, text: 'Текст.' }] });
  });
  const row = { rowId: 'empty-row', speakerKey: 'speaker-1', startSeconds: 4, endSeconds: 7, text: '', index: 0 };
  assert.equal(await generateL0SegmentDraft(remoteSettings, job, row, noAudio), 'Текст.');
  assert.deepEqual(JSON.parse(String(requestInit?.body)),
    { taskId: buildCanonicalTaskIdentity(job), text: 'llm', options: { preserveRows: [row] } });
});

test('contract C-REMOTE-2: without LLM drafting capacity the draft fails clearly and never falls back to CTC text', async (t) => {
  let posts = 0;
  for (const report of [{ operations: { 'e2e-transcribe': { ready: true, llm: false }, 'e2e-draft': { ready: false, llm: true } } },
    { operations: undefined }]) {
    const mock = t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') posts++;
      return capabilityResponse(report);
    });
    await assert.rejects(generateL0Draft(remoteSettings, job, noAudio), (error: unknown) =>
      error instanceof RemoteInferenceError && error.reason === 'no-llm-drafting' && /LLM text model.*No audio was sent/.test(error.message));
    mock.mock.restore();
  }
  assert.equal(posts, 0);
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => String(url).endsWith('/capabilities')
    ? capabilityResponse()
    : Response.json({ detail: 'No volunteer with the LLM text model.', code: 'no-llm-drafting-capacity' }, { status: 503 }));
  await assert.rejects(generateL0Draft(remoteSettings, job, noAudio),
    (error: unknown) => error instanceof RemoteInferenceError && error.reason === 'no-llm-drafting');
});

test('legacy, malformed, unready and other-release capabilities prevent any draft submission', async (t) => {
  let posts = 0;
  for (const [report, message] of [[{ ok: true, release: 'legacy' }, /isn’t ready/], [{ ...capability, ready: false }, /isn’t ready/],
    [{ ...capability, protocol: 'unknown-v2' }, /isn’t ready/], [{ ...capability, provider: 'wasm' }, /isn’t ready/],
    [{ ...capability, neuralCpuFallback: true }, /isn’t ready/], [{ ...capability, audio: 'enhanced' }, /isn’t ready/],
    [{ ...capability, llm: true }, /isn’t ready/], [{ ...capability, release: '' }, /isn’t ready/],
    [{ ...capability, release: 'local-e2e-tag-v4g-2026-10-27-r1' }, /runs the model/]] as const) {
    const mock = t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') posts++;
      return Response.json(report);
    });
    await assert.rejects(generateL0Draft(remoteSettings, job, noAudio), message);
    mock.mock.restore();
  }
  assert.equal(posts, 0);
});

test('draft rejects CTC rows or a model-switched result despite a valid preflight', async (t) => {
  for (const models of [remoteModels, { asr: 'legacy-ensemble' }, { ...remoteDraftModels, release: 'another-release' }]) {
    const mock = t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => String(url).endsWith('/capabilities')
      ? capabilityResponse() : Response.json({ ...canonicalResponse, models }));
    await assert.rejects(generateL0Draft(remoteSettings, job, noAudio), /unexpected result/);
    await assert.rejects(generateL0SegmentDraft(remoteSettings, job, job.rows[0], noAudio), /unexpected result/);
    mock.mock.restore();
  }
});

test('draft surfaces HTTP details after successful capability admission', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => String(url).endsWith('/capabilities')
    ? capabilityResponse() : Response.json({ detail: 'engine is busy' }, { status: 429 }));
  await assert.rejects(generateL0Draft(remoteSettings, job, noAudio), /Drafting failed.*engine is busy/);
});

test('overlapping drafts each act on their own capability negotiation', async t => {
  const firstSubmitted = Promise.withResolvers<void>(), firstResult = Promise.withResolvers<Response>();
  let discoveries = 0;
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    if (String(url).endsWith('/capabilities')) {
      return discoveries++ === 0 ? capabilityResponse()
        : capabilityResponse({ operations: { 'e2e-transcribe': { ready: true, llm: false }, 'e2e-draft': { ready: false, llm: true } } });
    }
    firstSubmitted.resolve();
    return firstResult.promise;
  });
  const first = generateL0Draft(remoteSettings, job, noAudio);
  await firstSubmitted.promise;
  try {
    await assert.rejects(generateL0Draft(remoteSettings, job, noAudio),
      (error: unknown) => error instanceof RemoteInferenceError && error.reason === 'no-llm-drafting');
  } finally {
    firstResult.resolve(Response.json(canonicalResponse));
  }
  assert.deepEqual(await first, canonicalResponse);
  assert.equal(discoveries, 2, 'each operation negotiates once without retrying');
});

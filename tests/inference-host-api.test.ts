import test from 'node:test';
import assert from 'node:assert/strict';
import type { L0DraftResponse, L0TimingResponse } from '@nominy/babel-inference-core/contracts';
import { createHostApi, type HostDependencies, type HostEvent, type HostGpu } from '../src/backend/host-api';
import type { LocalModelStatus } from '../src/core/local-model-bundle';
import type { EnhancementModelDescriptor } from '../src/core/audio-enhancement-swarm-protocol';
import type { CapturedAudioTrack, TranscriptJob } from '../src/core/types';
import { INFERENCE_RELEASE } from '../src/core/inference-release';

const BASE = 'https://models.test/release';
const READY: LocalModelStatus = { state: 'ready', completedBytes: 100, totalBytes: 100, tested: true };

function gpu(options: { fallback?: boolean; f16?: boolean } = {}): HostGpu {
  return { requestAdapter: async () => ({ features: new Set(options.f16 === false ? [] : ['shader-f16']),
    info: { vendor: 'nvidia', architecture: 'ampere', description: 'RTX', isFallbackAdapter: options.fallback ?? false } }) };
}

function pcm16Wav(seconds: number, sampleRate = 16000): Uint8Array<ArrayBuffer> {
  const frames = Math.round(seconds * sampleRate), bytes = new Uint8Array(44 + frames * 2), view = new DataView(bytes.buffer);
  for (const [offset, text] of [[0, 'RIFF'], [8, 'WAVE'], [12, 'fmt '], [36, 'data']] as const) {
    for (let index = 0; index < text.length; index++) bytes[offset + index] = text.charCodeAt(index);
  }
  view.setUint32(4, bytes.length - 8, true); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, 1, true); view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); view.setUint32(40, frames * 2, true);
  return bytes;
}

function timingFor(taskId: string, lanes: string[]): L0TimingResponse {
  return { taskId, tracks: lanes.map(lane => ({ lane, pcmSha256: 'a'.repeat(64), sampleRate: 16000, tokens: [], segments: [] })),
    summary: {}, models: {} } as unknown as L0TimingResponse;
}

function harness(overrides: Partial<HostDependencies> = {}, files: Record<string, Uint8Array<ArrayBuffer> | number> = {}) {
  const fetched: string[] = [];
  const fetchFake = (async (input: RequestInfo | URL) => {
    const url = String(input);
    fetched.push(url);
    const file = files[url];
    if (file === undefined) throw new TypeError('Failed to fetch');
    return typeof file === 'number' ? new Response(null, { status: file }) : new Response(file);
  }) as typeof fetch;
  const deps: HostDependencies = {
    release: 'release-1', modelBaseUrl: BASE, sampleUrl: `${BASE}/sample.wav`, fetch: fetchFake, gpu: gpu(),
    modelStatus: async () => READY,
    bundle: async () => null,
    installModels: async () => READY,
    removeModels: async () => undefined,
    markTested: async () => undefined,
    transcribe: async () => { throw new Error('unexpected transcribe'); },
    timing: async () => { throw new Error('unexpected timing'); },
    draftTextMode: async () => 'llm',
    draftText: async () => { throw new Error('unexpected draftText'); },
    renderDraft: async () => { throw new Error('unexpected renderDraft'); },
    enhance: async () => { throw new Error('unexpected enhance'); },
    enhancementModel: () => ({ id: 'zip', sha256: 'b'.repeat(64) }) as unknown as EnhancementModelDescriptor,
    ...overrides
  };
  const events: HostEvent[] = [];
  return { api: createHostApi(deps), fetched, events, emit: (event: HostEvent) => { events.push(event); } };
}

const LANE_AUDIO = { 'audio:1': { url: 'https://studio-audio.example/a.wav' }, 'audio:2': { url: 'https://studio-audio.example/b.wav' } };
const LANE_FILES = { 'https://studio-audio.example/a.wav': pcm16Wav(1), 'https://studio-audio.example/b.wav': pcm16Wav(1) };
const LANES = [{ lane: 'spk1', fieldName: 'audio:1' }, { lane: 'spk2', fieldName: 'audio:2' }];

test('requests need a well-formed requestId and known fields', async () => {
  const { api } = harness();
  for (const params of [null, {}, { requestId: 'has space' }, { requestId: 'x'.repeat(129) }]) {
    const result = await api.installModels(params);
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.error.code, 'invalid-request');
  }
  const extra = await api.installModels({ requestId: 'r1', force: true });
  assert.equal(!extra.ok && extra.error.code, 'invalid-request');
  assert.match(!extra.ok ? extra.error.message : '', /force/);
});

test('timing loads lane audio by URL and runs Gold local timing with the host task id', async () => {
  let seen: { job: TranscriptJob; tracks: CapturedAudioTrack[]; taskId: string } | undefined;
  const response = timingFor('task-1', ['spk1', 'spk2']);
  const { api, fetched, events, emit } = harness({
    timing: async (job, tracks, callbacks, taskId) => {
      seen = { job, tracks, taskId };
      callbacks.onInferenceProgress?.({ phase: 'encoding', completed: 1, total: 2, lane: 'spk1' });
      return response;
    }
  }, LANE_FILES);
  const result = await api.timing({ requestId: 'r1', taskId: 'task-1', lanes: LANES }, LANE_AUDIO, emit);
  assert.deepEqual(result, { ok: true, result: response });
  assert.deepEqual(fetched, ['https://studio-audio.example/a.wav', 'https://studio-audio.example/b.wav']);
  assert.equal(seen?.taskId, 'task-1');
  assert.deepEqual(seen?.job.rows.map(row => row.speakerKey), ['spk1', 'spk2']);
  assert.deepEqual(seen?.tracks.map(track => [track.trackId, track.speakerKey, track.originalBlob?.size]), [['audio:1', 'spk1', 32044], ['audio:2', 'spk2', 32044]]);
  assert.deepEqual(events, [{ progress: { phase: 'encoding', completed: 1, total: 2, lane: 'spk1' } }]);
});

test('timing reports typed readiness errors before touching audio', async () => {
  const cases: Array<[Partial<HostDependencies>, string, RegExp]> = [
    [{ modelStatus: async () => ({ state: 'not-installed', completedBytes: 0, totalBytes: 0 }) }, 'needs-models', /Download the models/],
    [{ modelStatus: async () => ({ state: 'not-installed', completedBytes: 0, totalBytes: 0, installedReleaseId: 'old' }) }, 'needs-models', /old/],
    [{ modelStatus: async () => ({ ...READY, tested: false }) }, 'needs-test', /Test/],
    [{ gpu: gpu({ fallback: true }) }, 'no-webgpu', /fallback/],
    [{ gpu: gpu({ f16: false }) }, 'no-webgpu', /shader-f16/],
    [{ gpu: undefined }, 'no-webgpu', /not available/]
  ];
  for (const [overrides, code, message] of cases) {
    const { api, fetched } = harness(overrides, LANE_FILES);
    const result = await api.timing({ requestId: 'r1', taskId: 'task-1', lanes: LANES }, LANE_AUDIO);
    assert.equal(!result.ok && result.error.code, code);
    assert.match(!result.ok ? result.error.message : '', message);
    assert.deepEqual(fetched, []);
  }
});

test('timing validates lanes and reports unreadable audio', async () => {
  const { api } = harness({ timing: async () => timingFor('task-1', ['spk1']) }, { 'https://studio-audio.example/a.wav': 404 });
  const duplicate = await api.timing({ requestId: 'r1', taskId: 'task-1', lanes: [LANES[0], { lane: ' SPK1 ', fieldName: 'audio:2' }] }, LANE_AUDIO);
  assert.equal(!duplicate.ok && duplicate.error.code, 'invalid-request');
  const missing = await api.timing({ requestId: 'r1', taskId: 'task-1', lanes: LANES }, { 'audio:1': LANE_AUDIO['audio:1'] });
  assert.equal(!missing.ok && missing.error.code, 'invalid-request');
  const credentials = await api.timing({ requestId: 'r1', taskId: 'task-1', lanes: [LANES[0]] }, { 'audio:1': { url: 'https://u:p@studio-audio.example/a.wav' } });
  assert.equal(!credentials.ok && credentials.error.code, 'invalid-request');
  const notFound = await api.timing({ requestId: 'r1', taskId: 'task-1', lanes: [LANES[0]] }, { 'audio:1': LANE_AUDIO['audio:1'] });
  assert.equal(!notFound.ok && notFound.error.code, 'audio-unavailable');
  assert.match(!notFound.ok ? notFound.error.message : '', /HTTP 404/);
  const base64 = await api.timing({ requestId: 'r1', taskId: 'task-1', lanes: [LANES[0]] },
    { 'audio:1': { base64: Buffer.from(pcm16Wav(0.1)).toString('base64') } });
  assert.equal(base64.ok, true);
});

test('cancel aborts the in-flight request, frees its id, and rejects duplicates meanwhile', async () => {
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  const { api } = harness({
    timing: (_job, _tracks, _callbacks, _taskId, signal) => {
      started();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
  }, LANE_FILES);
  const first = api.timing({ requestId: 'r1', taskId: 'task-1', lanes: LANES }, LANE_AUDIO);
  await running;
  const duplicate = await api.timing({ requestId: 'r1', taskId: 'task-1', lanes: LANES }, LANE_AUDIO);
  assert.equal(!duplicate.ok && duplicate.error.code, 'invalid-request');
  assert.equal(api.cancel('r1'), true);
  assert.deepEqual(await first, { ok: false, error: { code: 'cancelled', message: 'Cancelled.' } });
  assert.equal(api.cancel('r1'), false);
});

test('draft generates LLM draft text from the lane audio and renders preserved rows', async () => {
  const timing = timingFor('task-1', ['spk1', 'spk2']), draftText = timingFor('task-1', ['spk1', 'spk2']);
  const draft: L0DraftResponse = { rows: [{ id: 'row-9', lane: 'spk2', startSeconds: 1, endSeconds: 2, text: 'Да.' }], summary: {}, models: {} };
  let rendered: unknown[] | undefined;
  const { api, fetched } = harness({
    draftText: async (job, tracks, _callbacks, taskId) => {
      assert.equal(taskId, 'task-1');
      assert.equal(tracks.length, 2);
      assert.equal(job.rows.length, 2);
      return draftText;
    },
    renderDraft: async (...args) => { rendered = args; return draft; }
  }, LANE_FILES);
  const preserveRows = [{ rowId: 'row-9', speakerKey: 'spk2', startSeconds: 1, endSeconds: 2 }];
  const result = await api.draft({ requestId: 'r1', taskId: 'task-1', timing, preserveRows, lanes: LANES }, LANE_AUDIO);
  assert.deepEqual(result, { ok: true, result: draft });
  assert.equal(fetched.length, 2);
  assert.deepEqual(rendered, [timing, [{ rowId: 'row-9', speakerKey: 'spk2', index: 0, text: '', startSeconds: 1, endSeconds: 2 }], draftText]);
});

test('draft of a CTC-text bundle renders timing words without reading audio', async () => {
  let rendered: unknown[] | undefined;
  const { api, fetched } = harness({ draftTextMode: async () => 'ctc',
    renderDraft: async (...args) => { rendered = args; return { rows: [], summary: {}, models: {} }; } }, LANE_FILES);
  const timing = timingFor('task-1', ['spk1', 'spk2']);
  const result = await api.draft({ requestId: 'r1', taskId: 'task-1', timing, lanes: LANES }, LANE_AUDIO);
  assert.equal(result.ok, true);
  assert.deepEqual(fetched, []);
  assert.deepEqual(rendered, [timing, undefined, null]);
});

test('draft rejects timing of another task and rows outside the timing lanes', async () => {
  const { api } = harness({}, LANE_FILES);
  const cases = [
    { timing: timingFor('other', ['spk1', 'spk2']) },
    { timing: timingFor('task-1', ['spk1']) },
    { timing: timingFor('task-1', ['spk1', 'spk2']), preserveRows: [{ rowId: 'r', speakerKey: 'spk3', startSeconds: 0, endSeconds: 1 }] },
    { timing: timingFor('task-1', ['spk1', 'spk2']), preserveRows: [{ rowId: 'r', speakerKey: 'spk1', startSeconds: 2, endSeconds: 1 }] },
    { timing: timingFor('task-1', ['spk1', 'spk2']), preserveRows: [] }
  ];
  for (const fields of cases) {
    const result = await api.draft({ requestId: 'r1', taskId: 'task-1', lanes: LANES, ...fields }, LANE_AUDIO);
    assert.equal(!result.ok && result.error.code, 'invalid-request', JSON.stringify(fields));
  }
});

test('installModels streams byte/file progress, admits one install at a time, and cancels', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { api, events, emit } = harness({
    installModels: async (onProgress, signal) => {
      onProgress({ completedBytes: 10, totalBytes: 100, currentPath: 'e2e/a.onnx', phase: 'downloading', fileBytes: 10, fileTotalBytes: 40, fileIndex: 0, fileCount: 2 });
      await Promise.race([gate, new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))]);
      return { state: 'ready', completedBytes: 100, totalBytes: 100, tested: false };
    }
  });
  const first = api.installModels({ requestId: 'install-1' }, emit);
  const concurrent = await api.installModels({ requestId: 'install-2' });
  assert.equal(!concurrent.ok && concurrent.error.code, 'invalid-request');
  release();
  assert.deepEqual(await first, { ok: true, result: { state: 'ready', completedBytes: 100, totalBytes: 100, tested: false, outdated: false } });
  assert.deepEqual(events, [{ download: { phase: 'downloading', completedBytes: 10, totalBytes: 100, currentPath: 'e2e/a.onnx',
    fileIndex: 0, fileCount: 2, fileBytes: 10, fileTotalBytes: 40 } }]);

  const { api: cancellable } = harness({
    installModels: (_onProgress, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  });
  const pending = cancellable.installModels({ requestId: 'install-3' });
  assert.equal(cancellable.cancel('install-3'), true);
  const cancelled = await pending;
  assert.equal(!cancelled.ok && cancelled.error.code, 'cancelled');
});

test('testSample fetches the release sample and only marks a bundle tested with GPU evidence', async () => {
  const marked: string[] = [];
  const { api, fetched } = harness({
    bundle: async () => ({ identity: 'bundle-1', files: [] }) as never,
    markTested: async identity => { marked.push(identity); },
    transcribe: async (_audio, options) => {
      assert.equal(options.maxDurationSeconds, 15);
      return { text: 'Да.', durationSeconds: 1, tokens: [] };
    }
  }, { [`${BASE}/sample.wav`]: pcm16Wav(1) });
  const result = await api.testSample({ requestId: 'r1' });
  assert.deepEqual(fetched, [`${BASE}/sample.wav`]);
  assert.equal(!result.ok && result.error.code, 'inference-failed');
  assert.match(!result.ok ? result.error.message : '', /GPU/);
  assert.deepEqual(marked, []);

  const notInstalled = harness({ modelStatus: async () => ({ state: 'downloading', completedBytes: 1, totalBytes: 2 }) });
  const blocked = await notInstalled.api.testSample({ requestId: 'r1' });
  assert.equal(!blocked.ok && blocked.error.code, 'needs-models');
});

test('enhance streams each lane WAV in ordered chunks before resolving', async () => {
  const output = new Uint8Array(700 * 1024).map((_, index) => index % 251);
  const { api, events, emit } = harness({
    enhance: async (tracks, onProgress, options) => {
      assert.equal(options.allowRemote, false);
      assert.equal(options.cache, false);
      assert.equal(options.taskId, 'task-1');
      onProgress({ phase: 'cache-lookup', trackId: 'lane-a', trackIndex: 0, trackCount: 1, completedChunks: 0, totalChunks: 0 });
      onProgress({ phase: 'enhancing', trackId: 'lane-a', trackIndex: 0, trackCount: 1, completedChunks: 1, totalChunks: 3 });
      return { provider: 'browser-local', model: 'zip', modelSha256: 'c'.repeat(64), tracks: [{ bytes: output, metadata: {
        trackId: tracks[0].trackId, speakerKey: 'spk1', trackLabel: 'A', mimeType: 'audio/wav', sampleRate: 8000, frameCount: 10,
        sourceSha256: 'd'.repeat(64), wavSha256: 'e'.repeat(64), totalBytes: output.byteLength, chunkCount: 2 } }] };
    }
  }, LANE_FILES);
  const result = await api.enhance({ requestId: 'r1', taskId: 'task-1', lanes: [{ laneId: 'lane-a', speakerKey: 'spk1', label: 'A', fieldName: 'audio:1' }] },
    { 'audio:1': LANE_AUDIO['audio:1'] }, emit);
  assert.deepEqual(result, { ok: true, result: { model: 'zip', modelSha256: 'c'.repeat(64), lanes: [{ laneId: 'lane-a', sampleRate: 8000,
    frameCount: 10, totalBytes: output.byteLength, wavSha256: 'e'.repeat(64), sourceSha256: 'd'.repeat(64) }] } });
  assert.deepEqual(events[0], { enhancement: { phase: 'enhancing', laneId: 'lane-a', laneIndex: 0, laneCount: 1, completedChunks: 1, totalChunks: 3 } });
  const chunks = events.slice(1).map(event => 'audio' in event ? event.audio : assert.fail('expected audio'));
  assert.deepEqual(chunks.map(chunk => chunk.offset), [0, 512 * 1024]);
  assert.deepEqual(Buffer.concat(chunks.map(chunk => Buffer.from(chunk.data, 'base64'))), Buffer.from(output));
});

test('align runs the local error-task path on a PCM16 clip of at most ten seconds', async () => {
  const clip = { base64: Buffer.from(pcm16Wav(1)).toString('base64') };
  const { api, events, emit } = harness({
    transcribe: async (audio, options) => {
      assert.equal(options.maxDurationSeconds, 10);
      assert.equal(audio.size, 32044);
      return { text: 'да нет', durationSeconds: 1, tokens: [{ text: 'да', startSeconds: 0.1, endSeconds: 0.4 }, { text: 'нет', startSeconds: 0.5, endSeconds: 1.4 }] };
    }
  });
  const result = await api.align({ requestId: 'r1', language: 'ru-RU', audio: clip }, emit);
  assert.deepEqual(result, { ok: true, result: { words: [{ text: 'да', startSeconds: 0.1, endSeconds: 0.4 }, { text: 'нет', startSeconds: 0.5, endSeconds: 1 }],
    receipt: { provider: 'local', model: INFERENCE_RELEASE.id }, durationSeconds: 1 } });
  assert.deepEqual(events, [{ stage: 'waiting-local' }, { stage: 'adapting' }]);

  const english = await api.align({ requestId: 'r2', language: 'en', audio: clip });
  assert.equal(!english.ok && english.error.code, 'unsupported-language');
  const long = await api.align({ requestId: 'r3', language: 'ru', audio: { base64: Buffer.from(pcm16Wav(10.5, 8000)).toString('base64') } });
  assert.equal(!long.ok && long.error.code, 'invalid-request');
  const notWav = await api.align({ requestId: 'r4', language: 'ru', audio: { base64: Buffer.from('not a wav').toString('base64') } });
  assert.equal(!notWav.ok && notWav.error.code, 'invalid-request');
});

test('status combines model state, download size, and WebGPU capability', async () => {
  const fresh = harness({ modelStatus: async () => ({ state: 'not-installed', completedBytes: 0, totalBytes: 0, installedReleaseId: 'old' }) },
    { [`${BASE}/manifest.json`]: new TextEncoder().encode(JSON.stringify({ totalBytes: 2_561_023_582 })) });
  const status = await fresh.api.status();
  assert.ok(status.ok);
  assert.equal(status.result.downloadBytes, 2_561_023_582);
  assert.deepEqual(status.result.models, { state: 'not-installed', completedBytes: 0, totalBytes: 0, tested: false, installedReleaseId: 'old', outdated: true });
  assert.deepEqual(status.result.webgpu, { available: true, shaderF16: true, adapter: { vendor: 'nvidia', architecture: 'ampere', description: 'RTX' } });
  assert.equal(status.result.ready, false);

  const offline = await harness({ modelStatus: async () => ({ state: 'not-installed', completedBytes: 0, totalBytes: 0 }) }).api.status();
  assert.ok(offline.ok);
  assert.equal(offline.result.downloadBytes, null);

  const ready = await harness().api.status();
  assert.ok(ready.ok);
  assert.equal(ready.result.ready, true);
  assert.equal(ready.result.downloadBytes, 100);
  const noF16 = await harness({ gpu: gpu({ f16: false }) }).api.status();
  assert.ok(noF16.ok);
  assert.equal(noF16.result.ready, false);
});

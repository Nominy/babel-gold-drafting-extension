import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createVolunteer, defaultVolunteerDependencies, parseLease, type VolunteerDependencies } from '../src/offscreen/volunteer';
import { createVolunteerLifecycle } from '../src/background/local-model-offscreen';
import { DEFAULT_SETTINGS, PUBLIC_L0_BASE_URL } from '../src/core/settings';
import { encodeEnhancementWav } from '@nominy/babel-inference-core/enhancement-dsp';
import { enhancementSha256 } from '../src/core/audio-enhancement-cache';
import { ENHANCEMENT_MAX_TRACK_BYTES, ENHANCEMENT_MODEL_ID, ENHANCEMENT_SOURCE_GRAPH_SHA256, getEnhancementClientId } from '../src/core/audio-enhancement-swarm-protocol';
import type { EnhancedAudioBatch } from '../src/core/audio-enhancement-runtime';
import { INFERENCE_RELEASE } from '../src/core/inference-release';
import { E2E_SWARM_LLM_MODEL, E2E_SWARM_TIMING_MODEL, e2eSwarmModelOf } from '../src/core/e2e-swarm-protocol';
import { generateLocalL0Timing } from '../src/core/local-model-runtime';

const enhancementModel = { id: ENHANCEMENT_MODEL_ID, sha256: 'e'.repeat(64), sourceGraphSha256: ENHANCEMENT_SOURCE_GRAPH_SHA256 };

async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (check()) return;
    await setImmediate();
  }
  assert.fail('Volunteer did not reach the expected state.');
}

function fixture(jobs: unknown[], ready = true) {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const completed: Array<Record<string, unknown>> = [];
  const calls: string[] = [];
  // Observe the worker's wait hook; async SHA verification is not bounded by event-loop turns.
  const idle = Promise.withResolvers<void>();
  const dependencies: VolunteerDependencies = {
    settings: async () => ({ ...DEFAULT_SETTINGS, volunteerInferenceEnabled: true }),
    ready: async () => ready ? { enhancementModel } : {},
    runExclusive: async (action) => { calls.push('exclusive'); return action(); },
    enhance: async () => { assert.fail('The control-only fixture must not start GPU inference.'); },
    transcribe: async () => { assert.fail('This fixture must not start transcription.'); },
    draftText: async () => { assert.fail('This fixture must not start the LLM draft-text pass.'); },
    draft: async () => { assert.fail('This fixture must not start drafting.'); },
    wait: async (_ms, signal) => {
      idle.resolve();
      if (signal.aborted) return;
      const { promise, resolve } = Promise.withResolvers<void>();
      signal.addEventListener('abort', () => resolve(), { once: true });
      return promise;
    },
    fetch: async (url, init) => {
      requests.push({ url, init });
      const path = url.slice(PUBLIC_L0_BASE_URL.length);
      if (path === '/v1/workers/register') return Response.json({ workerId: 'volunteer-1', token: 'worker-secret' });
      if (path === '/v1/workers/lease') {
        const next = jobs.shift();
        return next ? Response.json(next) : new Response(null, { status: 204 });
      }
      if (path.includes('/audio/')) {
        assert.fail('The control-only fixture must not download audio.');
      }
      if (path === '/v1/jobs/job-1/complete') {
        completed.push(JSON.parse(init.body as string) as Record<string, unknown>);
        return Response.json({ ok: true });
      }
      assert.fail(`Unexpected worker request: ${url}`);
    }
  };
  return { dependencies, requests, completed, calls, idle: idle.promise };
}



test('no verified local operation prevents registration', async () => {
  const harness = fixture([], false);
  const worker = createVolunteer(harness.dependencies);
  worker.start();
  await until(() => worker.getStatus().state === 'disabled');
  assert.equal(harness.requests.length, 0);
});

for (const operation of ['draft', 'transcribe']) {
  test(`${operation} coordinator leases are rejected before downloading any audio`, async () => {
    const unsupported = { jobId: 'job-1', leaseToken: 'lease-secret', operation,
      payload: { taskId: 'remote-task' }, audio: [{ fieldName: 'audio:1', url: '/v1/jobs/job-1/audio/audio%3A1' }] };
    assert.throws(() => parseLease(unsupported), /Invalid volunteer lease/);
    const harness = fixture([unsupported]);
    const worker = createVolunteer(harness.dependencies);
    worker.start();
    await harness.idle;
    assert.equal(worker.getStatus().state, 'error');
    assert.equal(harness.requests.some(request => request.url.includes('/audio/')), false);
    assert.deepEqual(harness.calls, []);
    worker.stop();
  });
}

test('saved swarm opt-out prevents registration even with ready local models', async () => {
  const harness = fixture([]);
  harness.dependencies.settings = async () => ({
    ...DEFAULT_SETTINGS, volunteerInferenceEnabled: false
  });
  const worker = createVolunteer(harness.dependencies);
  worker.start();
  await until(() => worker.getStatus().state === 'disabled');
  assert.deepEqual(harness.requests, []);
});


test('expired worker credentials re-register before another lease and back off between failures', async () => {
  const harness = fixture([]);
  const originalFetch = harness.dependencies.fetch;
  const originalWait = harness.dependencies.wait;
  let leaseCalls = 0;
  let registrations = 0;
  let failedRegistration = false;
  const delays: number[] = [];
  harness.dependencies.fetch = async (url, init) => {
    if (url.endsWith('/v1/workers/register')) {
      registrations += 1;
      if (!failedRegistration) {
        failedRegistration = true;
        throw new Error('offline');
      }
    }
    if (url.endsWith('/v1/workers/lease') && ++leaseCalls === 1) return new Response(null, { status: 401 });
    return originalFetch(url, init);
  };
  harness.dependencies.wait = async (delay, signal) => {
    delays.push(delay);
    if (delay === 2_000) return;
    return originalWait(delay, signal);
  };
  const worker = createVolunteer(harness.dependencies);
  worker.start();
  await harness.idle;
  assert.equal(registrations, 3);
  assert.equal(leaseCalls, 2);
  assert.deepEqual(delays, [2_000, 2_000, 3_000]);
  assert.equal(worker.getStatus().state, 'connected');
  worker.stop();
});

test('a busy enhancement volunteer cannot admit a second lease before the first completes', async () => {
  const harness = await enhancementFixture();
  const pending = Promise.withResolvers<EnhancedAudioBatch>();
  const started = Promise.withResolvers<void>();
  harness.dependencies.enhance = async () => { started.resolve(); return pending.promise; };
  const worker = createVolunteer(harness.dependencies);
  worker.start();
  await started.promise;
  assert.equal(worker.getStatus().state, 'busy');
  assert.equal(harness.requests.filter(request => request.url.endsWith('/v1/workers/lease')).length, 1);
  assert.equal(harness.completed.length, 0);
  pending.resolve(harness.result);
  await harness.idle;
  assert.equal(harness.completed.length, 1);
  worker.stop();
});

test('service worker defers capability admission to offscreen and stops on disable', async () => {
  let volunteerEnabled = true;
  let exists = false;
  const sent: string[] = [];
  const lifecycle = createVolunteerLifecycle({
    loadSettings: async () => ({
      ...DEFAULT_SETTINGS, volunteerInferenceEnabled: volunteerEnabled
    }),
    hasDocument: async () => exists,
    ensureDocument: async () => { exists = true; },
    sendMessage: async (message) => {
      sent.push(message.action);
      return { state: message.action === 'stop' ? 'disabled' : 'connected' };
    }
  });
  await lifecycle.reconcile();
  await lifecycle.reconcile();
  assert.deepEqual(sent, ['start', 'start']);
  assert.deepEqual(await lifecycle.status(), { state: 'connected' });
  volunteerEnabled = false;
  await lifecycle.reconcile();
  assert.deepEqual(sent, ['start', 'start', 'status', 'stop']);
  assert.match((await lifecycle.status()).detail ?? '', /Turned off in settings/);
  volunteerEnabled = true;
  await lifecycle.reconcile();
  assert.equal(sent.at(-1), 'start');
  assert.deepEqual(await lifecycle.status(), { state: 'connected' });
});



async function enhancementFixture() {
  const bytes = encodeEnhancementWav(new Float32Array([0, 0.25, -0.25, 0]), 16000, 4);
  const sha256 = await enhancementSha256(bytes.buffer);
  const tracks = ['Original A', 'Original B'].map((trackId, index) => ({
    trackId, speakerKey: `speaker:${index}`, trackLabel: `Lane ${index + 1}`, fieldName: `audio:${index + 1}`,
    sourceSha256: sha256, sampleRate: 16000, frameCount: 4
  }));
  const enhancementLease = { jobId: 'job-1', leaseToken: 'lease-secret', operation: 'enhance',
    payload: { taskId: 'remote-task', model: enhancementModel, tracks },
    audio: tracks.map(track => ({ fieldName: track.fieldName, url: `/v1/jobs/job-1/audio/${encodeURIComponent(track.fieldName)}` })) };
  const result: EnhancedAudioBatch = { provider: 'browser-local', model: enhancementModel.id, modelSha256: enhancementModel.sha256,
    tracks: tracks.map(({ fieldName: _fieldName, ...track }) => ({
      bytes, metadata: { ...track, mimeType: 'audio/wav', wavSha256: sha256, totalBytes: bytes.byteLength, chunkCount: 1 }
    })) };
  const harness = fixture([enhancementLease], false);
  harness.dependencies.settings = async () => ({
    ...DEFAULT_SETTINGS, volunteerInferenceEnabled: true, audioEnhancementBackend: 'swarm'
  });
  const progress: unknown[] = [];
  let uploaded: FormData | undefined;
  harness.dependencies.ready = async () => ({ enhancementModel });
  harness.dependencies.enhance = async (audio, onProgress, options) => {
    harness.calls.push('enhance');
    assert.deepEqual(audio.map(track => track.trackId), tracks.map(track => track.trackId));
    assert.equal(options?.taskId, 'remote-task');
    assert.equal(options?.signal?.aborted, false);
    for (let trackIndex = 0; trackIndex < 2; trackIndex++) {
      const track = { trackId: tracks[trackIndex].trackId, trackIndex, trackCount: 2 };
      await onProgress?.({ ...track, phase: 'enhancing', completedChunks: 0, totalChunks: 1, backend: 'webgpu' });
      await onProgress?.({ ...track, phase: 'enhancing', completedChunks: 1, totalChunks: 1, backend: 'webgpu' });
      await onProgress?.({ ...track, phase: 'encoding', completedChunks: 1, totalChunks: 1, backend: 'webgpu' });
    }
    return result;
  };
  const originalFetch = harness.dependencies.fetch;
  harness.dependencies.fetch = async (url, init) => {
    if (url.includes('/audio/')) {
      harness.requests.push({ url, init });
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer lease-secret');
      return new Response(bytes, { headers: { 'Content-Type': 'audio/wav' } });
    }
    if (url.endsWith('/progress')) {
      harness.requests.push({ url, init });
      progress.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true });
    }
    if (url.endsWith('/complete') && init.body instanceof FormData) {
      harness.requests.push({ url, init });
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer lease-secret');
      uploaded = init.body;
      harness.completed.push(JSON.parse(String(init.body.get('payload'))));
      return Response.json({ ok: true });
    }
    return originalFetch(url, init);
  };
  return { ...harness, enhancementLease, result, bytes, progress, uploaded: () => uploaded };
}

test('enhancement-only GPU volunteer registers without ASR, reports real chunks, and completes binary without persistent cache', async () => {
  const harness = await enhancementFixture();
  const worker = createVolunteer(harness.dependencies);
  worker.start();
  await harness.idle;
  assert.equal(worker.getStatus().state, 'connected');
  assert.deepEqual(JSON.parse(String(harness.requests[0].init.body)).operations, ['enhance']);
  assert.deepEqual(JSON.parse(String(harness.requests[0].init.body)).enhancementModel, enhancementModel);
  assert.equal(JSON.parse(String(harness.requests[0].init.body)).clientId, getEnhancementClientId());
  const registration = JSON.parse(String(harness.requests[0].init.body));
  assert.equal(registration.modelBundleSchema, 'babel-browser-model-bundle-v3');
  assert.equal(registration.protocolVersion, 3);
  assert.equal(registration.modelRelease, INFERENCE_RELEASE.remoteReleaseId);
  assert.equal(new Headers(harness.requests[0].init.headers).get('X-Babel-Inference-Release'), INFERENCE_RELEASE.remoteReleaseId);
  assert.deepEqual(harness.calls, ['exclusive', 'enhance']);
  assert.equal(harness.progress.length, 6);
  assert.deepEqual(harness.progress[0], { workerId: 'volunteer-1', token: 'worker-secret', leaseToken: 'lease-secret',
    progress: { phase: 'enhancing', trackId: 'Original A', trackIndex: 0, trackCount: 2, completedChunks: 0, totalChunks: 1 } });
  const uploaded = harness.uploaded()!;
  assert.ok(uploaded instanceof FormData);
  assert.deepEqual(Array.from(uploaded.keys()).sort(), ['audio:1', 'audio:2', 'payload']);
  assert.deepEqual(new Uint8Array(await (uploaded.get('audio:1') as Blob).arrayBuffer()), harness.bytes);
  assert.equal((harness.completed[0].result as EnhancedAudioBatch).modelSha256, enhancementModel.sha256);
  const status = worker.getStatus();
  assert.equal(status.completedJobs, 1);
  assert.equal(status.failedJobs, 0);
  assert.equal(status.receipts?.[0].jobId, 'job-1');
  assert.equal(status.receipts?.[0].ok, true);
  assert.equal(JSON.stringify(status).includes('lease-secret'), false);
  assert.equal(JSON.stringify(status).includes('worker-secret'), false);
  worker.stop();
});

test('volunteer uses only the normalized saved coordinator for registration, audio, progress, and completion', async () => {
  const harness = await enhancementFixture();
  const originalFetch = harness.dependencies.fetch;
  const urls: string[] = [];
  harness.dependencies.settings = async () => ({ ...DEFAULT_SETTINGS, volunteerInferenceEnabled: true,
    l0CustomBaseUrl: 'https://asr-only.example', remoteInferenceApiKey: 'never-for-sharing',
    audioEnhancementBaseUrl: 'http://127.0.0.1:8976/private/?discard=yes#fragment' });
  harness.dependencies.fetch = async (url, init) => {
    urls.push(url);
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).has('X-Babel-Remote-Key'), false);
    assert.equal(String(JSON.stringify(init.body)).includes('never-for-sharing'), false);
    return originalFetch(url.replace('http://127.0.0.1:8976/private', PUBLIC_L0_BASE_URL), init);
  };
  const worker = createVolunteer(harness.dependencies);
  worker.start();
  await harness.idle;
  assert.ok(urls.length > 5);
  assert.ok(urls.every(url => url.startsWith('http://127.0.0.1:8976/private/v1/')));
  worker.stop();
});


test('corrupt or oversized leased Originals fail before GPU execution and never produce output', async () => {
  for (const oversized of [false, true]) {
    const harness = await enhancementFixture();
    const originalFetch = harness.dependencies.fetch;
    harness.dependencies.fetch = async (url, init) => url.includes('/audio/')
      ? new Response(oversized ? harness.bytes : new Uint8Array(48), { headers: oversized ? { 'Content-Length': String(ENHANCEMENT_MAX_TRACK_BYTES + 1) } : {} })
      : originalFetch(url, init);
    const worker = createVolunteer(harness.dependencies);
    worker.start();
    await harness.idle;
    assert.ok(harness.completed[0].error);
    assert.equal(harness.uploaded(), undefined);
    assert.deepEqual(harness.calls, []);
    worker.stop();
  }
});

test('expired enhancement progress halts execution and reports failure rather than uploading output', async () => {
  const harness = await enhancementFixture();
  const originalFetch = harness.dependencies.fetch;
  harness.dependencies.fetch = async (url, init) => url.endsWith('/progress') ? new Response(null, { status: 409 }) : originalFetch(url, init);
  const worker = createVolunteer(harness.dependencies);
  worker.start();
  await harness.idle;
  assert.match(String(harness.completed[0].error), /progress rejected: HTTP 409/);
  assert.equal(harness.uploaded(), undefined);
  worker.stop();
});

test('stop aborts enhancement execution and prevents late completion', async () => {
  const harness = await enhancementFixture();
  const executionStarted = Promise.withResolvers<AbortSignal | undefined>();
  const pending = Promise.withResolvers<EnhancedAudioBatch>();
  harness.dependencies.enhance = async (_tracks, _progress, options) => {
    executionStarted.resolve(options?.signal);
    return pending.promise;
  };
  const worker = createVolunteer(harness.dependencies);
  worker.start();
  const executionSignal = await executionStarted.promise;
  assert.ok(executionSignal);
  worker.stop();
  assert.equal(executionSignal.aborted, true);
  pending.resolve(harness.result);
  await setImmediate();
  assert.deepEqual(harness.completed, []);
  assert.equal(worker.getStatus().state, 'disabled');
});

test('enhancement lease parser rejects duplicate fields, foreign URLs, and malformed model descriptors', async () => {
  const { enhancementLease } = await enhancementFixture();
  assert.throws(() => parseLease({ ...enhancementLease, audio: [enhancementLease.audio[0], enhancementLease.audio[0]] }), /audio URLs/);
  assert.throws(() => parseLease({ ...enhancementLease, audio: [{ ...enhancementLease.audio[0], url: 'https://foreign.invalid/audio' }, enhancementLease.audio[1]] }), /audio URLs/);
  assert.throws(() => parseLease({ ...enhancementLease, payload: { ...enhancementLease.payload,
    model: { ...enhancementModel, id: '' } } }), /model descriptor/);
  assert.throws(() => parseLease({ ...enhancementLease, payload: { ...enhancementLease.payload, transcript: 'private transcript' } }), /payload/);
});

test('volunteer admits GPU-only enhancement without an external provider or ASR bundle', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let requested = 0;
  let available = false;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { gpu: {
    requestAdapter: async () => {
      requested++;
      return available ? {
        info: { isFallbackAdapter: false },
        features: { has: (feature: string) => feature === 'shader-f16' || feature === 'timestamp-query' },
        limits: { maxComputeWorkgroupStorageSize: 21504, maxComputeInvocationsPerWorkgroup: 128,
          maxComputeWorkgroupSizeX: 128, maxStorageBuffersPerShaderStage: 8 }
      } : null;
    }
  } } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'navigator', previous); else Reflect.deleteProperty(globalThis, 'navigator'); });
  assert.equal((await defaultVolunteerDependencies.ready()).enhancementModel, undefined);
  available = true;
  const admission = await defaultVolunteerDependencies.ready();
  assert.ok(admission.enhancementModel);
  assert.equal(requested, 2);
});

test('worker independently refuses corrupt or remote runtime results before multipart completion', async () => {
  for (const remote of [false, true]) {
    const harness = await enhancementFixture();
    harness.dependencies.enhance = async () => remote
      ? { ...harness.result, provider: 'swarm' }
      : { ...harness.result, tracks: [{ ...harness.result.tracks[0],
        metadata: { ...harness.result.tracks[0].metadata, wavSha256: '0'.repeat(64) } }, harness.result.tracks[1]] };
    const worker = createVolunteer(harness.dependencies);
    worker.start();
    await harness.idle;
    assert.match(String(harness.completed[0].error), remote ? /different enhancement model/ : /SHA-256 mismatch/);
    assert.equal(harness.uploaded(), undefined);
    worker.stop();
  }
});

const llmModel = E2E_SWARM_LLM_MODEL!;
const draftTiming = { taskId: 'task', tracks: [{ lane: 'one', pcmSha256: 'a'.repeat(64), sampleRate: 16000, tokens: [], segments: [] }],
  summary: { taskId: 'task' }, models: { release: INFERENCE_RELEASE.id, e2e: { llm: false } } };
const llmText = { ...draftTiming, models: { release: INFERENCE_RELEASE.id, e2e: { llm: true } } };
const draftRows = { rows: [{ id: 'row', lane: 'one', startSeconds: 0, endSeconds: 1, text: 'Да.' }],
  summary: { taskId: 'task' }, models: llmText.models };

test('replacement leases reject other models and owner bearer disclosure before execution', () => {
  const base = { jobId: 'job-1', leaseToken: 'lease-secret', operation: 'e2e-draft', audio: [],
    payload: { taskId: 'task', e2eModel: llmModel,
      tracks: [{ lane: 'one', fieldName: 'audio:1', sourceSha256: 'a'.repeat(64), bytes: 100 }],
      timing: { taskId: 'task', accessToken: 'owner-secret' }, draftText: llmText } };
  assert.throws(() => parseLease(base), /draft lease/);
  assert.throws(() => parseLease({ ...base, payload: { ...base.payload,
    timing: { taskId: 'task' }, e2eModel: { ...llmModel, graphSha256: '0'.repeat(64) } } }), /incompatible/);
  assert.throws(() => parseLease({ ...base, payload: { ...base.payload, timing: draftTiming,
    draftText: { ...llmText, accessToken: 'owner-secret' } } }), /draft lease/);
});

test('drafting is leased only with the LLM text decoder: a timing descriptor or a foreign decoder is refused', () => {
  const lease = { jobId: 'job-1', leaseToken: 'lease-secret', operation: 'e2e-draft', audio: [],
    payload: { taskId: 'task', e2eModel: llmModel, timing: draftTiming, draftText: llmText,
      tracks: [{ lane: 'one', fieldName: 'audio:1', sourceSha256: 'a'.repeat(64), bytes: 100 }] } };
  assert.equal(parseLease(lease).operation, 'e2e-draft');
  assert.throws(() => parseLease({ ...lease, payload: { ...lease.payload, e2eModel: E2E_SWARM_TIMING_MODEL } }), /draft lease/);
  assert.throws(() => parseLease({ ...lease, payload: { ...lease.payload,
    e2eModel: { ...llmModel, llm: { ...llmModel.llm, graphSha256: '0'.repeat(64) } } } }), /incompatible/);
  // Without earlier LLM text, a draft lease must carry the Original audio for the LLM pass.
  assert.throws(() => parseLease({ ...lease, payload: { ...lease.payload, draftText: undefined } }), /draft lease/);
});

for (const [name, model, operations] of [
  ['LLM-tested', llmModel, ['e2e-transcribe', 'e2e-draft']],
  ['timing-only', E2E_SWARM_TIMING_MODEL, ['e2e-transcribe']]
] as const) {
  test(`a ${name} volunteer of the current release advertises ${operations.join(' and ')}`, async () => {
    const harness = fixture([]);
    harness.dependencies.ready = async () => ({ e2eModel: { ...model } });
    const worker = createVolunteer(harness.dependencies);
    worker.start();
    await harness.idle;
    const registration = JSON.parse(harness.requests.find(request => request.url.endsWith('/v1/workers/register'))!.init.body as string);
    assert.deepEqual(registration.operations, operations);
    assert.deepEqual(registration.e2eModel, model);
    assert.equal(registration.e2eModel.release, INFERENCE_RELEASE.id);
    worker.stop();
  });
}

test('an LLM draft lease runs the LLM draft-text pass on verified Original audio and returns rows with that text', async () => {
  const audio = encodeEnhancementWav(new Float32Array(1600), 16000, 1600);
  const sourceSha256 = await enhancementSha256(audio.slice().buffer);
  const lease = { jobId: 'job-1', leaseToken: 'lease-secret', operation: 'e2e-draft',
    payload: { taskId: 'task', e2eModel: llmModel, timing: draftTiming,
      tracks: [{ lane: 'one', fieldName: 'audio:1', sourceSha256, bytes: audio.byteLength }] },
    audio: [{ fieldName: 'audio:1', url: '/v1/jobs/job-1/audio/audio%3A1' }] };
  const harness = fixture([lease]);
  harness.dependencies.ready = async () => ({ e2eModel: { ...llmModel } });
  const original = harness.dependencies.fetch;
  harness.dependencies.fetch = async (url, init) => url.includes('/audio/') ? new Response(audio) : original(url, init);
  harness.dependencies.draftText = async (settings, job, tracks, _callbacks, taskId) => {
    assert.equal(settings.localTextDecoder, 'llm');
    assert.equal(taskId, 'task');
    assert.deepEqual(job.rows.map(row => row.speakerKey), ['one']);
    assert.equal(tracks?.[0].blob.size, audio.byteLength);
    return llmText as never;
  };
  harness.dependencies.draft = async (timing, preserveRows, draftText) => {
    assert.deepEqual(timing, draftTiming);
    assert.equal(preserveRows, undefined);
    assert.deepEqual(draftText, llmText);
    return draftRows as never;
  };
  const worker = createVolunteer(harness.dependencies);
  worker.start();
  await harness.idle;
  assert.deepEqual(harness.completed[0].result, { ...draftRows, draftText: llmText });
  assert.deepEqual(harness.calls, ['exclusive', 'exclusive']);
  assert.equal(worker.getStatus().completedJobs, 1);
  worker.stop();
});

test('a render-only draft lease reuses its LLM text without audio or a model run', async () => {
  const lease = { jobId: 'job-1', leaseToken: 'lease-secret', operation: 'e2e-draft', audio: [],
    payload: { taskId: 'task', e2eModel: llmModel, timing: draftTiming, draftText: llmText,
      tracks: [{ lane: 'one', fieldName: 'audio:1', sourceSha256: 'a'.repeat(64), bytes: 100 }] } };
  const harness = fixture([lease]);
  harness.dependencies.ready = async () => ({ e2eModel: { ...llmModel } });
  harness.dependencies.draft = async (_timing, _rows, draftText) => {
    assert.deepEqual(draftText, llmText);
    return draftRows as never;
  };
  const worker = createVolunteer(harness.dependencies);
  worker.start();
  await harness.idle;
  assert.deepEqual(harness.completed[0].result, { ...draftRows, draftText: llmText });
  worker.stop();
});

test('a timing-only volunteer refuses a draft lease before downloading audio or running a model', async () => {
  const lease = { jobId: 'job-1', leaseToken: 'lease-secret', operation: 'e2e-draft',
    payload: { taskId: 'task', e2eModel: llmModel, timing: draftTiming,
      tracks: [{ lane: 'one', fieldName: 'audio:1', sourceSha256: 'a'.repeat(64), bytes: 100 }] },
    audio: [{ fieldName: 'audio:1', url: '/v1/jobs/job-1/audio/audio%3A1' }] };
  const harness = fixture([lease]);
  harness.dependencies.ready = async () => ({ e2eModel: { ...E2E_SWARM_TIMING_MODEL } });
  const worker = createVolunteer(harness.dependencies);
  worker.start();
  await harness.idle;
  assert.match(String(harness.completed[0].error), /LLM drafting capability is unavailable/);
  assert.deepEqual(harness.calls, []);
  worker.stop();
});

test('replacement refuses changed Original bytes before invoking the acoustic model', async () => {
  const audio = encodeEnhancementWav(new Float32Array(1600), 16000, 1600);
  const lease = { jobId: 'job-1', leaseToken: 'lease-secret', operation: 'e2e-transcribe',
    payload: { taskId: 'task', e2eModel: E2E_SWARM_TIMING_MODEL,
      tracks: [{ lane: 'one', fieldName: 'audio:1', sourceSha256: '0'.repeat(64), bytes: audio.byteLength }] },
    audio: [{ fieldName: 'audio:1', url: '/v1/jobs/job-1/audio/audio%3A1' }] };
  const harness = fixture([lease]);
  harness.dependencies.ready = async () => ({ e2eModel: { ...E2E_SWARM_TIMING_MODEL } });
  const original = harness.dependencies.fetch;
  harness.dependencies.fetch = async (url, init) => url.includes('/audio/')
    ? new Response(audio) : original(url, init);
  const worker = createVolunteer(harness.dependencies);
  worker.start();
  await harness.idle;
  assert.match(String(harness.completed[0].error), /Original audio identity mismatch/);
  assert.equal(worker.getStatus().failedJobs, 1);
  assert.deepEqual(harness.calls, []);
  worker.stop();
});

test('cancelled replacement work cannot enter model preparation', async () => {
  const controller = new AbortController();
  controller.abort(new Error('lease withdrawn'));
  await assert.rejects(generateLocalL0Timing(DEFAULT_SETTINGS, { jobId: 'cancelled', rows: [] }, [],
    undefined, 'cancelled', controller.signal), /lease withdrawn/);
});


test('advertisement requires tested installed files of this release; the LLM only when its model test ran the LLM', () => {
  const files = Object.entries({ ...INFERENCE_RELEASE.graphs, ...INFERENCE_RELEASE.resources })
    .map(([path, sha256]) => ({ path, sha256, bytes: 1 }));
  const bundle = { releaseId: INFERENCE_RELEASE.id, files, totalBytes: files.length,
    source: { e2e: {} }, identity: 'verified-generation', baseUrl: 'https://models.example', tested: true, verification: null };
  // This LLM-text release ships no CTC text decoder, so its passed model test ran the LLM on WebGPU.
  assert.equal('e2e/decoder.json' in INFERENCE_RELEASE.resources, false);
  assert.deepEqual(e2eSwarmModelOf(bundle), llmModel);
  assert.ok(llmModel.llm);
  assert.equal(llmModel.llm.textDecoderSha256, (INFERENCE_RELEASE.resources as Record<string, string>)['e2e/text-decoder.json']);
  assert.equal(e2eSwarmModelOf(null), null);
  assert.equal(e2eSwarmModelOf({ ...bundle, tested: false }), null);
  assert.equal(e2eSwarmModelOf({ ...bundle, releaseId: 'local-e2e-tag-v4g-2026-10-27-r1' }), null);
  assert.equal(e2eSwarmModelOf({ ...bundle, files: files.filter(file => !file.path.startsWith('lfm3/')) }), null);
  assert.equal(e2eSwarmModelOf({ ...bundle, files: files.map((file, index) =>
    index === 0 ? { ...file, sha256: '0'.repeat(64) } : file) }), null);
});

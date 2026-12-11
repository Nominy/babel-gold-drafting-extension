import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isUsableL0TimingJob,
  L0_TIMING_UPDATE_MESSAGE_TYPE,
  L0TimingService,
  type L0TimingServiceDependencies
} from '../src/content/l0-timing-service';
import { HelperAudioNotReadyError } from '../src/core/audio-cues';
import { LocalModelBridgeError } from '../src/core/local-model-client';
import { getL0TimingAvailability, publishL0TimingAvailability } from '../src/content/l0-timing-availability';
import { DEFAULT_SETTINGS } from '../src/core/settings';
import { buildCanonicalTaskIdentity } from '../src/core/transcript';
import type { CapturedAudioTrack, ExtensionSettings, TranscriptJob } from '../src/core/types';
import type { L0TimingResponse } from '@nominy/babel-inference-core/contracts';

const job: TranscriptJob = {
  jobId: 'task-42',
  rows: [
    { rowId: 'row-1', speakerKey: 'Speaker 1', processedRecordingId: 'lane-1', startSeconds: 0, endSeconds: 1, text: 'one', index: 0 },
    { rowId: 'row-2', speakerKey: 'Speaker 2', processedRecordingId: 'lane-2', startSeconds: 1, endSeconds: 2, text: 'two', index: 1 }
  ]
};
const taskId = buildCanonicalTaskIdentity(job);
const tracks: CapturedAudioTrack[] = [
  { trackId: 'one', speakerKey: 'Speaker 1', source: 'one.wav', blob: new Blob(['one']), mimeType: 'audio/wav' },
  { trackId: 'two', speakerKey: 'Speaker 2', source: 'two.wav', blob: new Blob(['two']), mimeType: 'audio/wav' }
];
const response: L0TimingResponse = {
  taskId,
  tracks: [
    { lane: 'Speaker 1', tokens: [{ id: 'token-1', text: 'one', startSeconds: 0, endSeconds: 0.5 }], segments: [{ id: 'segment-1', startSeconds: 0, endSeconds: 1, startSample: 0, endSample: 16000, sampleRate: 16000 }], pcmSha256: 'a'.repeat(64), sampleRate: 16000 },
    { lane: 'Speaker 2', tokens: [], segments: [], pcmSha256: 'b'.repeat(64), sampleRate: 16000 }
  ],
  summary: {},
  models: {}
};

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function flushAsyncWork(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function dependencies(overrides: Partial<L0TimingServiceDependencies> = {}): L0TimingServiceDependencies {
  return {
    captureTranscript: () => job,
    currentTaskId: () => taskId,
    currentPathname: () => '/tasks/current',
    captureAudio: async () => tracks,
    getSettings: async () => ({ ...DEFAULT_SETTINGS, executionLocation: 'remote', l0CustomBaseUrl: 'https://gpu.example' }),
    lookupTiming: async () => null,
    requestLocalDraft: async () => ({ rows: [], summary: {}, models: {} }),
    requestDraftText: async (_settings, requested) => ({ taskId: buildCanonicalTaskIdentity(requested), mode: 'ctc' }),
    requestTiming: async () => response,
    publish: () => undefined,
    now: () => 1_000,
    schedule: () => undefined,
    ...overrides
  };
}

test('error-labeling tasks never start full-recording automatic timing', async () => {
  let errorTask = true, captured = 0, requested = 0;
  const service = new L0TimingService(dependencies({
    isErrorTask: () => errorTask,
    captureAudio: async () => { captured++; return tracks; },
    requestTiming: async () => { requested++; return response; }
  }));
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.equal(captured, 0);
  assert.equal(requested, 0);
  errorTask = false;
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.equal(captured, 1);
  assert.equal(requested, 1);
});

test('Local timing validates model readiness in the worker, never the task-origin cache', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    get: () => { throw new Error('Task-origin CacheStorage must not determine extension model readiness'); }
  });
  try {
    const settings: ExtensionSettings = { ...DEFAULT_SETTINGS };
    const service = new L0TimingService(dependencies({ getSettings: async () => settings }));
    await service.waitForTiming(job, settings, { publishPlayback: true });
    assert.deepEqual(getL0TimingAvailability(), { taskId, status: 'available' });
  } finally {
    if (previous) Object.defineProperty(globalThis, 'caches', previous);
    else Reflect.deleteProperty(globalThis, 'caches');
  }
});

test('Local Draft joins completed automatic timing without a second lookup, capture, or upload', async () => {
  const settings: ExtensionSettings = { ...DEFAULT_SETTINGS };
  const pending = Promise.withResolvers<L0TimingResponse>();
  let lookups = 0, captures = 0, requests = 0;
  const service = new L0TimingService(dependencies({
    getSettings: async () => settings,
    lookupTiming: async () => { lookups++; return null; },
    captureAudio: async () => { captures++; return tracks; },
    requestTiming: async () => { requests++; return pending.promise; }
  }));
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.equal(requests, 1);
  const draft = service.waitForTiming(job, settings);
  await flushAsyncWork();
  pending.resolve(response);
  await draft;
  assert.equal(lookups, 1);
  assert.equal(captures, 1);
  assert.equal(requests, 1);
});

test('Local validates its exact task cache before any audio capture or upload', async () => {
  const settings: ExtensionSettings = { ...DEFAULT_SETTINGS };
  let lookups = 0;
  const published: unknown[] = [];
  const service = new L0TimingService(dependencies({
    getSettings: async () => settings,
    lookupTiming: async (_settings, key) => { lookups++; assert.equal(key, taskId); return response; },
    captureAudio: async () => { assert.fail('cache hit must not capture audio'); },
    requestTiming: async () => { assert.fail('cache hit must not upload audio or infer'); },
    publish: message => published.push(message)
  }));
  await service.waitForTiming(job, settings);
  assert.equal(lookups, 1);
  assert.equal(published.length, 1);
});

test('startup Original timing survives Generate and mix commits without inferring another source', async () => {
  let currentJob = job;
  let ready = true;
  const lookedUp: string[] = [];
  const first = Promise.withResolvers<L0TimingResponse>();
  const published: string[] = [];
  const requested: string[] = [];
  const captures: string[] = [];
  const service = new L0TimingService(dependencies({
    captureTranscript: () => currentJob,
    currentTaskId: () => buildCanonicalTaskIdentity(currentJob),
    isAudioSelectionReady: () => ready,
    captureAudio: async selection => { captures.push(selection); return tracks; },
    lookupTiming: async (_settings, key) => { lookedUp.push(key); return null; },
    requestTiming: async (_settings, captured) => {
      requested.push(buildCanonicalTaskIdentity(captured));
      return first.promise;
    },
    publish: message => published.push(message.taskId)
  }));
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  ready = false;
  currentJob = { ...job, audioVariantKey: 'c'.repeat(64) };
  service.onLifecycleOpportunity();
  first.resolve(response);
  await flushAsyncWork();
  assert.deepEqual(published, [taskId], 'late timing retains its Original source while enhancement is pending');
  for (const audioVariantKey of ['c'.repeat(64), 'd'.repeat(64), '']) {
    currentJob = { ...job, audioVariantKey };
    ready = true;
    service.onLifecycleOpportunity();
    await flushAsyncWork();
  }
  assert.deepEqual(captures, ['original']);
  assert.deepEqual(lookedUp, [taskId]);
  assert.deepEqual(requested, [taskId]);
  assert.deepEqual(published, [taskId]);
  assert.deepEqual(getL0TimingAvailability(), { taskId, status: 'available' });
});

test('Original Draft rejects a new selection while its startup timing can still finish truthfully', async () => {
  const settings: ExtensionSettings = { ...DEFAULT_SETTINGS, executionLocation: 'remote', l0CustomBaseUrl: 'https://gpu.example' };
  let currentJob = job;
  const pending = Promise.withResolvers<L0TimingResponse>();
  const published: string[] = [];
  const service = new L0TimingService(dependencies({
    captureTranscript: () => currentJob,
    currentTaskId: () => buildCanonicalTaskIdentity(currentJob),
    getSettings: async () => settings,
    requestTiming: async () => pending.promise,
    publish: message => published.push(message.taskId)
  }));
  const waiting = service.waitForTiming(job, settings);
  const rejection = assert.rejects(waiting, /task.*changed/);
  await flushAsyncWork();
  currentJob = { ...job, audioVariantKey: 'c'.repeat(64) };
  service.onLifecycleOpportunity();
  await rejection;
  pending.resolve(response);
  await flushAsyncWork();
  assert.deepEqual(published, [taskId]);
});

test('explicit timing publication consumes Original audio even when playback has an enhanced selection', async () => {
  const selectedJob = { ...job, audioVariantKey: 'c'.repeat(64) };
  const selectedId = buildCanonicalTaskIdentity(selectedJob);
  const published: string[] = [];
  const service = new L0TimingService(dependencies({
    captureTranscript: () => selectedJob,
    currentTaskId: () => selectedId,
    captureAudio: async selection => { assert.equal(selection, 'original'); return tracks; },
    requestTiming: async (_settings, captured) => {
      assert.equal(buildCanonicalTaskIdentity(captured), selectedId);
      return { ...response, taskId: selectedId };
    },
    publish: message => published.push(message.taskId)
  }));
  assert.equal(service.retryCurrentTask(), true);
  await flushAsyncWork();
  assert.deepEqual(published, [selectedId]);
});

for (const engine of ['remote', 'local'] as const) {
  test(`${engine} retains requested task ownership while inference always consumes complete Originals`, async () => {
    const settings: ExtensionSettings = {
      ...DEFAULT_SETTINGS,
      executionLocation: engine,
      openRouterApiKey: 'test-key'
    };
    let currentJob = job;
    const selectedJob = { ...job, audioVariantKey: 'c'.repeat(64) };
    const selectedId = buildCanonicalTaskIdentity(selectedJob);
    const cache = new Map<string, L0TimingResponse>([[taskId, response]]);
    const requested: string[] = [];
    const published: string[] = [];
    const selectedTracks = tracks.map(track => ({ ...track, source: `selected:${track.source}`, blob: new Blob(['selected']) }));
    const service = new L0TimingService(dependencies({
      captureTranscript: () => currentJob,
      currentTaskId: () => buildCanonicalTaskIdentity(currentJob),
      getSettings: async () => settings,
      captureAudio: async selection => selection === 'original' ? tracks : selectedTracks,
      lookupTiming: async (_settings, key) => cache.get(key) ?? null,
      requestTiming: async (_settings, captured, audio) => {
        const key = buildCanonicalTaskIdentity(captured);
        requested.push(key);
        assert.deepEqual(audio, tracks);
        assert.ok(audio.every(track => track.originalBlob === track.blob && track.originalSource === track.source));
        const result = { ...response, taskId: key };
        cache.set(key, result);
        return result;
      },
      publish: message => published.push(message.taskId)
    }));
    service.onLifecycleOpportunity();
    await flushAsyncWork();
    const initialRequests = requested.length;
    currentJob = selectedJob;
    service.onLifecycleOpportunity();
    await flushAsyncWork();
    assert.equal(requested.length, initialRequests, 'changing the selected mix is not a transcription request');
    await service.waitForTiming(selectedJob, settings);
    assert.deepEqual(requested.slice(initialRequests), [selectedId]);
    assert.ok(!published.includes(selectedId), 'Draft preparation must not overwrite Original playback pins');
    await service.waitForTiming(selectedJob, settings);
    assert.equal(requested.length, initialRequests + 1, 'repeat Draft reuses only its exact source cache');
    assert.equal(service.retryCurrentTask(), true, 'explicit timing publication remains available after cache-only Draft preparation');
    await flushAsyncWork();
    assert.equal(published.at(-1), selectedId);
    assert.equal(requested.length, initialRequests + 1, 'publishing genuine cached pins does not re-infer');
    currentJob = { ...job, audioVariantKey: 'd'.repeat(64) };
    service.onLifecycleOpportunity();
    await flushAsyncWork();
    assert.equal(requested.length, initialRequests + 1);
  });
}


for (const interruption of ['selected-source', 'pending-source', 'abort'] as const) {
  test(`explicit selected-source preparation rejects ${interruption} before inference completes`, async () => {
    const selectedJob = { ...job, audioVariantKey: 'c'.repeat(64) };
    const selectedId = buildCanonicalTaskIdentity(selectedJob);
    const settings: ExtensionSettings = { ...DEFAULT_SETTINGS, executionLocation: 'remote', l0CustomBaseUrl: 'https://gpu.example' };
    let currentJob = selectedJob;
    let ready = true;
    const pending = Promise.withResolvers<L0TimingResponse>();
    const controller = new AbortController();
    const published: string[] = [];
    const service = new L0TimingService(dependencies({
      captureTranscript: () => currentJob,
      currentTaskId: () => buildCanonicalTaskIdentity(currentJob),
      isAudioSelectionReady: () => ready,
      getSettings: async () => settings,
      lookupTiming: async (_settings, key) => key === taskId ? response : null,
      requestTiming: async () => pending.promise,
      publish: message => published.push(message.taskId)
    }));
    const waiting = service.waitForTiming(selectedJob, settings, { signal: controller.signal });
    const rejection = assert.rejects(waiting, /task.*changed|cancelled/);
    await flushAsyncWork();
    if (interruption === 'selected-source') currentJob = { ...job, audioVariantKey: 'd'.repeat(64) };
    else if (interruption === 'pending-source') ready = false;
    else controller.abort(new Error('Draft cancelled'));
    service.onLifecycleOpportunity();
    await rejection;
    pending.resolve({ ...response, taskId: selectedId });
    await flushAsyncWork();
    if (interruption !== 'abort') assert.ok(!published.includes(selectedId));
  });
}

test('Local timing failures retain the cause in the popup and Draft rejection', async () => {
  const settings: ExtensionSettings = { ...DEFAULT_SETTINGS };
  const failure = new Error('Local WebGPU e2e-tag bundle has not been tested.');
  const service = new L0TimingService(dependencies({
    getSettings: async () => settings,
    requestTiming: async () => { throw failure; }
  }));
  await assert.rejects(service.waitForTiming(job, settings), error => error === failure);
  assert.deepEqual(getL0TimingAvailability(), { taskId, status: 'unavailable', error: failure.message });
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.deepEqual(getL0TimingAvailability(), { taskId, status: 'unavailable', error: failure.message });
});

test('usable timing jobs accept transcripts with one or more speaker lanes', () => {
  assert.equal(isUsableL0TimingJob(job), true);
  assert.equal(isUsableL0TimingJob({ jobId: 'task-42', rows: [] }), false);
  assert.equal(isUsableL0TimingJob({ jobId: 'task-42', taskScoped: true, rows: [] }), true);
  assert.equal(isUsableL0TimingJob({ ...job, rows: [job.rows[0]] }), true);
});

test('timing waits for nonempty Original audio without starting a model or exhausting retries', async (t) => {
  const scheduled: Array<() => void> = [];
  const delays: number[] = [];
  let captured: CapturedAudioTrack[] = [];
  let requested = 0;
  const errors: unknown[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => errors.push(args));
  const service = new L0TimingService(dependencies({
    captureAudio: async () => captured,
    requestTiming: async () => { requested += 1; return response; },
    schedule: (callback, delay) => { scheduled.push(callback); delays.push(delay); }
  }));
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  for (let index = 0; index < 5; index += 1) {
    captured = index < 3 ? [] : tracks.map(track => ({ ...track, blob: new Blob([]) }));
    service.onLifecycleOpportunity();
    assert.equal(scheduled.length, 1, 'DOM churn must not schedule duplicate captures');
    scheduled.shift()!();
    await flushAsyncWork();
  }
  assert.equal(requested, 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(getL0TimingAvailability(), { taskId, status: 'preparing' });
  assert.ok(delays.every((delay) => delay >= 5_000 && delay <= 30_000));
  captured = tracks;
  scheduled.shift()!();
  await flushAsyncWork();
  assert.equal(requested, 1);
  assert.deepEqual(getL0TimingAvailability(), { taskId, status: 'available' });
});

test('transcript redraw cannot invalidate a running shared timing request', async () => {
  const scopedJob = { ...job, taskScoped: true };
  let captured = scopedJob;
  const pending = deferred<L0TimingResponse>();
  const settings: ExtensionSettings = { ...DEFAULT_SETTINGS, executionLocation: 'remote', l0CustomBaseUrl: 'https://gpu.example' };
  const service = new L0TimingService(dependencies({
    captureTranscript: () => captured,
    currentTaskId: () => buildCanonicalTaskIdentity(scopedJob),
    getSettings: async () => settings,
    requestTiming: async () => pending.promise
  }));
  let failure: unknown;
  let finished = false;
  const wait = service.waitForTiming(scopedJob, settings).then(() => { finished = true; }, error => { failure = error; });
  await flushAsyncWork();
  captured = { ...scopedJob, rows: [{ ...job.rows[0], speakerKey: '' }] };
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.equal(failure, undefined, 'temporary rows must not reject a valid in-flight request');
  assert.equal(finished, false);
  captured = scopedJob;
  pending.resolve({ ...response, taskId: buildCanonicalTaskIdentity(scopedJob) });
  await wait;
  assert.equal(finished, true);
  captured = { ...scopedJob, rows: [{ ...job.rows[0], speakerKey: '' }] };
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.equal(getL0TimingAvailability()?.status, 'available', 'redraw must also retain completed timing');
});

test('shared timing reports the server cause after retries rather than a generic task error', async () => {
  const settings: ExtensionSettings = { ...DEFAULT_SETTINGS, executionLocation: 'remote', l0CustomBaseUrl: 'https://gpu.example' };
  const timers: Array<() => void> = [];
  const failure = new Error('L0 transcription failed: no compatible volunteer available');
  const service = new L0TimingService(dependencies({
    getSettings: async () => settings,
    schedule: callback => timers.push(callback),
    requestTiming: async () => { throw failure; }
  }));
  const wait = assert.rejects(service.waitForTiming(job, settings), error => error === failure);
  await flushAsyncWork();
  for (let attempt = 0; attempt < 3; attempt++) {
    timers.shift()!();
    await flushAsyncWork();
  }
  await wait;
});

for (const executionLocation of ['remote', 'local'] as const) {
  test(`with "3+ speaker drafts" off, a three-speaker task shows the limit at once on ${executionLocation}, never retried or uploaded`, async () => {
    const threeSpeakerJob: TranscriptJob = { ...job, rows: [...job.rows,
      { rowId: 'row-3', speakerKey: 'Speaker 3', processedRecordingId: 'lane-3', startSeconds: 2, endSeconds: 3, text: 'three', index: 2 }] };
    const threeTaskId = buildCanonicalTaskIdentity(threeSpeakerJob);
    const scheduled: Array<() => void> = [];
    let requests = 0;
    const service = new L0TimingService(dependencies({
      captureTranscript: () => threeSpeakerJob,
      currentTaskId: () => threeTaskId,
      captureAudio: async () => [...tracks,
        { trackId: 'three', speakerKey: 'Speaker 3', source: 'three.wav', blob: new Blob(['three']), mimeType: 'audio/wav' }],
      getSettings: async () => ({ ...DEFAULT_SETTINGS, executionLocation, l0CustomBaseUrl: 'https://gpu.example', multiSpeakerDrafts: 'off' }),
      requestTiming: async () => { requests += 1; return response; },
      schedule: callback => scheduled.push(callback)
    }));
    service.onLifecycleOpportunity();
    await flushAsyncWork();
    await flushAsyncWork();
    const availability = getL0TimingAvailability();
    assert.equal(availability?.status, 'unavailable');
    assert.match(availability?.status === 'unavailable' ? availability.error ?? '' : '', /^This task has 3 speakers\. Gold’s timestamp model works with at most 2 speakers per task while “3\+ speaker drafts” is off in Gold settings\.$/);
    assert.equal(requests, 0);
    assert.equal(scheduled.length, 0);
  });
}

test('3+ speaker tasks time under the default silent rule, and a cached 3-lane timing is withheld once the setting is off', async () => {
  const threeSpeakerJob: TranscriptJob = { ...job, rows: [...job.rows,
    { rowId: 'row-3', speakerKey: 'Speaker 3', processedRecordingId: 'lane-3', startSeconds: 2, endSeconds: 3, text: 'three', index: 2 }] };
  const threeTaskId = buildCanonicalTaskIdentity(threeSpeakerJob);
  const threeTracks = [...tracks, { trackId: 'three', speakerKey: 'Speaker 3', source: 'three.wav', blob: new Blob(['three']), mimeType: 'audio/wav' }];
  const threeResponse = { ...response, taskId: threeTaskId, tracks: [...response.tracks, { ...response.tracks[1], lane: 'Speaker 3' }] };
  let requests = 0, cached: L0TimingResponse | null = null, settings: ExtensionSettings = { ...DEFAULT_SETTINGS, executionLocation: 'remote', l0CustomBaseUrl: 'https://gpu.example' };
  const service = new L0TimingService(dependencies({
    captureTranscript: () => threeSpeakerJob, currentTaskId: () => threeTaskId, captureAudio: async () => threeTracks,
    getSettings: async () => settings, lookupTiming: async () => cached,
    requestTiming: async () => { requests += 1; return threeResponse; }
  }));
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  await flushAsyncWork();
  assert.equal(requests, 1);
  assert.equal(getL0TimingAvailability()?.status, 'available');
  cached = threeResponse;
  settings = { ...settings, multiSpeakerDrafts: 'off' };
  const offService = new L0TimingService(dependencies({
    captureTranscript: () => threeSpeakerJob, currentTaskId: () => threeTaskId, captureAudio: async () => threeTracks,
    getSettings: async () => settings, lookupTiming: async () => cached,
    requestTiming: async () => { requests += 1; return threeResponse; }
  }));
  offService.onLifecycleOpportunity();
  await flushAsyncWork();
  await flushAsyncWork();
  assert.equal(requests, 1);
  const availability = getL0TimingAvailability();
  assert.equal(availability?.status, 'unavailable');
  assert.match(availability?.status === 'unavailable' ? availability.error ?? '' : '', /“3\+ speaker drafts” is off/);
});

test('a cached 3+ speaker timing is keyed on its peer rule: silent→silent publishes it, silent→loudest times again', async () => {
  const threeSpeakerJob: TranscriptJob = { ...job, rows: [...job.rows,
    { rowId: 'row-3', speakerKey: 'Speaker 3', processedRecordingId: 'lane-3', startSeconds: 2, endSeconds: 3, text: 'three', index: 2 }] };
  const threeTaskId = buildCanonicalTaskIdentity(threeSpeakerJob);
  const threeTracks = [...tracks, { trackId: 'three', speakerKey: 'Speaker 3', source: 'three.wav', blob: new Blob(['three']), mimeType: 'audio/wav' }];
  const silentTiming: L0TimingResponse = { ...response, taskId: threeTaskId, models: { multiPeer: 'silent' },
    tracks: [...response.tracks, { ...response.tracks[1], lane: 'Speaker 3' }] };
  const run = async (multiSpeakerDrafts: 'silent' | 'loudest') => {
    let requests = 0;
    const service = new L0TimingService(dependencies({
      captureTranscript: () => threeSpeakerJob, currentTaskId: () => threeTaskId, captureAudio: async () => threeTracks,
      getSettings: async () => ({ ...DEFAULT_SETTINGS, executionLocation: 'remote', l0CustomBaseUrl: 'https://gpu.example', multiSpeakerDrafts }),
      lookupTiming: async () => silentTiming,
      requestTiming: async () => { requests += 1; return { ...silentTiming, models: { multiPeer: multiSpeakerDrafts } }; }
    }));
    service.onLifecycleOpportunity();
    await flushAsyncWork();
    await flushAsyncWork();
    return requests;
  };
  assert.equal(await run('silent'), 0, 'the same rule publishes the cached timing');
  assert.equal(await run('loudest'), 1, 'another rule never serves the cached timing');
  assert.equal(getL0TimingAvailability()?.status, 'available');
});

test('cached remote timing publishes tokens without capturing any audio', async () => {
  const published: unknown[] = [];
  const service = new L0TimingService(dependencies({
    captureAudio: async () => { throw new Error('cache hit must not capture audio'); },
    lookupTiming: async (_settings, lookedUpTaskId) => {
      assert.equal(lookedUpTaskId, taskId);
      return response;
    },
    publish: (message) => published.push(message)
  }));
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.deepEqual(published, [{
    type: L0_TIMING_UPDATE_MESSAGE_TYPE,
    version: 1,
    taskId,
    tracks: response.tracks.map(({ lane, tokens }) => ({ lane, tokens }))
  }]);
});

test('an audio readiness timer cannot start timing after navigation', async () => {
  let current = taskId;
  const scheduled: Array<() => void> = [];
  let captures = 0;
  const service = new L0TimingService(dependencies({
    currentTaskId: () => current,
    captureAudio: async () => { captures += 1; return []; },
    schedule: (callback) => scheduled.push(callback)
  }));
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  current = 'another-task';
  scheduled.shift()!();
  await flushAsyncWork();
  assert.equal(captures, 1);
});

test('audio arrival wakes readiness immediately and the bounded fallback cannot repeat successful timing', async () => {
  const scheduled: Array<() => void> = [];
  let available = false, captures = 0, requests = 0;
  const service = new L0TimingService(dependencies({
    captureAudio: async () => { captures++; return available ? tracks : []; },
    requestTiming: async () => { requests++; return response; },
    schedule: callback => scheduled.push(callback)
  }));
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.equal(captures, 1);
  assert.equal(requests, 0);
  assert.equal(scheduled.length, 1);
  available = true;
  service.onAudioArrival();
  await flushAsyncWork();
  assert.equal(captures, 2);
  assert.equal(requests, 1);
  scheduled[0]!();
  service.onAudioArrival();
  await flushAsyncWork();
  assert.equal(captures, 2);
  assert.equal(requests, 1);
});

test('contract C-TIME-1: Local timing waits while Helper is still capturing the audio instead of failing for good', async () => {
  const scheduled: Array<() => void> = [];
  let ready = false, requests = 0;
  const service = new L0TimingService(dependencies({
    getSettings: async () => ({ ...DEFAULT_SETTINGS }),
    captureAudio: async () => {
      if (!ready) throw new HelperAudioNotReadyError('The selected native audio buffers are not ready.');
      return tracks;
    },
    requestTiming: async () => { requests++; return response; },
    schedule: callback => scheduled.push(callback)
  }));
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.equal(getL0TimingAvailability()?.status, 'preparing', 'not ready yet is a wait, not "unavailable"');
  assert.equal(requests, 0);
  ready = true;
  service.onAudioArrival();
  await flushAsyncWork();
  assert.equal(requests, 1, 'Helper becoming ready resumes timing without a timer');
  assert.equal(getL0TimingAvailability()?.status, 'available');
});

const oneSpeakerTiming: L0TimingResponse = { ...response, tracks: [response.tracks[0]] };
const speakerKeys = (audio: CapturedAudioTrack[]) => audio.map((track) => track.speakerKey ?? '');

test('contract C-TIME-2: automatic timing waits for every speaker\'s audio; only Draft times the audio there is', async () => {
  const timed: string[][] = [];
  const service = new L0TimingService(dependencies({
    captureAudio: async () => [tracks[0]],
    requestTiming: async (_settings, _job, audio) => { timed.push(speakerKeys(audio)); return oneSpeakerTiming; }
  }));
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.deepEqual(timed, [], 'a timing without Speaker 2 is never made (and cached) on its own');
  assert.deepEqual(getL0TimingAvailability(), { taskId, status: 'preparing' });
  await service.waitForTiming(job, await dependencies().getSettings());
  assert.deepEqual(timed, [['Speaker 1']], 'Draft times the captured speaker');
});

test('contract C-TIME-2: a cached timing without a speaker stands only until that speaker\'s audio arrives', async () => {
  let captured = [tracks[0]];
  let cached: L0TimingResponse = oneSpeakerTiming;
  const timed: string[][] = [];
  const published: string[][] = [];
  const service = new L0TimingService(dependencies({
    captureAudio: async () => captured,
    lookupTiming: async () => cached,
    requestTiming: async (_settings, _job, audio) => { timed.push(speakerKeys(audio)); cached = response; return response; },
    publish: (message) => published.push(message.tracks.map(({ lane }) => lane))
  }));
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.deepEqual(timed, [], 'without new audio the cached timing is shown and nothing is uploaded');
  assert.deepEqual(published, [['Speaker 1']]);
  captured = tracks;
  service.onAudioArrival();
  await flushAsyncWork();
  assert.deepEqual(timed, [['Speaker 1', 'Speaker 2']]);
  assert.deepEqual(published.at(-1), ['Speaker 1', 'Speaker 2']);
  service.onAudioArrival();
  await flushAsyncWork();
  assert.equal(timed.length, 1, 'a timing with every speaker is never made again');
});

test('contract C-TIME-2: a speaker lane that appears after timing is timed once its audio arrives', async () => {
  let transcript: TranscriptJob = { jobId: 'task-42', taskScoped: true, speakerLanes: ['Speaker 1'], rows: [job.rows[0]] };
  const scopedTaskId = buildCanonicalTaskIdentity(transcript);
  let captured = [tracks[0]];
  const timed: string[][] = [];
  const service = new L0TimingService(dependencies({
    captureTranscript: () => transcript,
    currentTaskId: () => scopedTaskId,
    captureAudio: async () => captured,
    requestTiming: async (_settings, _job, audio) => {
      timed.push(speakerKeys(audio));
      return { ...(audio.length > 1 ? response : oneSpeakerTiming), taskId: scopedTaskId };
    }
  }));
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.deepEqual(timed, [['Speaker 1']]);
  transcript = { ...transcript, speakerLanes: ['Speaker 1', 'Speaker 2'] };
  captured = tracks;
  service.onAudioArrival();
  await flushAsyncWork();
  assert.deepEqual(timed, [['Speaker 1'], ['Speaker 1', 'Speaker 2']]);
  assert.deepEqual(getL0TimingAvailability(), { taskId: scopedTaskId, status: 'available' });
});

test('contract C-TIME-2: a 6-speaker task waits for the sixth speaker\'s audio, then times all six', async () => {
  const speakers = Array.from({ length: 6 }, (_, index) => `Speaker ${index + 1}`);
  const sixSpeakers: TranscriptJob = {
    jobId: 'task-6', taskScoped: true, speakerLanes: speakers,
    rows: speakers.map((speakerKey, index) => ({ rowId: `row-${index}`, speakerKey, startSeconds: index, endSeconds: index + 1, text: '', index }))
  };
  const sixTaskId = buildCanonicalTaskIdentity(sixSpeakers);
  const audio = speakers.map((speakerKey): CapturedAudioTrack =>
    ({ trackId: speakerKey, speakerKey, source: `${speakerKey}.wav`, blob: new Blob([speakerKey]), mimeType: 'audio/wav' }));
  let captured = audio.slice(0, 5);
  const timed: string[][] = [];
  const service = new L0TimingService(dependencies({
    captureTranscript: () => sixSpeakers,
    currentTaskId: () => sixTaskId,
    captureAudio: async () => captured,
    requestTiming: async (_settings, _job, requested) => {
      timed.push(speakerKeys(requested));
      return { ...response, taskId: sixTaskId, tracks: requested.map((track) => ({ ...response.tracks[1], lane: track.speakerKey! })) };
    }
  }));
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.deepEqual(timed, []);
  captured = audio;
  service.onAudioArrival();
  await flushAsyncWork();
  assert.deepEqual(timed, [speakers]);
  assert.deepEqual(getL0TimingAvailability(), { taskId: sixTaskId, status: 'available' });
});

test('timing lifecycle deduplicates in-flight and successful tasks and publishes only the exact contract', async () => {
  const pending = deferred<L0TimingResponse>();
  const published: unknown[] = [];
  let requestCount = 0;
  const service = new L0TimingService(dependencies({
    requestTiming: async () => {
      requestCount += 1;
      return pending.promise;
    },
    publish: (message) => published.push(message)
  }));

  service.onLifecycleOpportunity();
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.equal(requestCount, 1);
  pending.resolve(response);
  await flushAsyncWork();
  assert.deepEqual(published, [{
    type: L0_TIMING_UPDATE_MESSAGE_TYPE,
    version: 1,
    taskId,
    tracks: response.tracks.map(({ lane, tokens }) => ({ lane, tokens }))
  }]);
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.equal(requestCount, 1);
});

test('timing lifecycle preserves queued and running availability across DOM changes until completion', async () => {
  const service = new L0TimingService(dependencies({
    requestTiming: async (_settings, _job, _tracks, callbacks) => {
      callbacks.onQueueStatus?.({
        requestId: 'request-1',
        status: 'queued',
        position: 2,
        queuedCount: 2
      });
      service.onLifecycleOpportunity();
      assert.deepEqual(getL0TimingAvailability(), { taskId, status: 'queued', position: 2 });
      callbacks.onQueueStatus?.({
        requestId: 'request-1',
        status: 'running',
        position: 0,
        queuedCount: 1
      });
      service.onLifecycleOpportunity();
      assert.deepEqual(getL0TimingAvailability(), { taskId, status: 'running' });
      return response;
    }
  }));

  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.deepEqual(getL0TimingAvailability(), { taskId, status: 'available' });
});

test('timing lifecycle suppresses stale task results', async () => {
  const pending = deferred<L0TimingResponse>();
  const published: unknown[] = [];
  let currentTaskId = taskId;
  const service = new L0TimingService(dependencies({
    currentTaskId: () => currentTaskId,
    requestTiming: async () => pending.promise,
    publish: (message) => published.push(message)
  }));

  service.onLifecycleOpportunity();
  await flushAsyncWork();
  currentTaskId = buildCanonicalTaskIdentity({ ...job, rows: [{ ...job.rows[0], processedRecordingId: 'lane-3' }] });
  pending.resolve(response);
  await flushAsyncWork();
  assert.deepEqual(published, []);
});

test('timing lifecycle reruns on the same route when processed recording identity changes', async () => {
  let currentJob = job;
  let currentTaskId = taskId;
  const published: Array<Parameters<L0TimingServiceDependencies['publish']>[0]> = [];
  let requestCount = 0;
  const service = new L0TimingService(dependencies({
    captureTranscript: () => currentJob,
    currentTaskId: () => currentTaskId,
    requestTiming: async (_settings, requestedJob) => {
      requestCount += 1;
      return { ...response, taskId: buildCanonicalTaskIdentity(requestedJob) };
    },
    publish: (message) => published.push(message)
  }));

  service.onLifecycleOpportunity();
  await flushAsyncWork();
  currentJob = {
    ...job,
    rows: job.rows.map((row) => ({
      ...row,
      processedRecordingId: `${row.processedRecordingId}-next`
    }))
  };
  currentTaskId = buildCanonicalTaskIdentity(currentJob);
  service.onLifecycleOpportunity();
  await flushAsyncWork();

  assert.equal(requestCount, 2);
  assert.deepEqual(published.map((message) => message.taskId), [taskId, currentTaskId]);
});

test('timing lifecycle reruns for a new review action with identical recording lanes', async () => {
  let currentJob = job;
  let currentTaskId = taskId;
  const requestedTaskIds: string[] = [];
  const service = new L0TimingService(dependencies({
    captureTranscript: () => currentJob,
    currentTaskId: () => currentTaskId,
    requestTiming: async (_settings, requestedJob) => {
      const requestedTaskId = buildCanonicalTaskIdentity(requestedJob);
      requestedTaskIds.push(requestedTaskId);
      return { ...response, taskId: requestedTaskId };
    }
  }));

  service.onLifecycleOpportunity();
  await flushAsyncWork();
  currentJob = { ...job, jobId: 'review-action-next' };
  currentTaskId = buildCanonicalTaskIdentity(currentJob);
  service.onLifecycleOpportunity();
  await flushAsyncWork();

  assert.deepEqual(requestedTaskIds, [taskId, currentTaskId]);
});

test('timing lifecycle contains failures and retries only after backoff', async () => {
  const scheduled: Array<() => void> = [];
  let now = 1_000;
  let requestCount = 0;
  const service = new L0TimingService(dependencies({
    now: () => now,
    requestTiming: async () => {
      requestCount += 1;
      if (requestCount === 1) throw new Error('background ASR unavailable');
      return response;
    },
    schedule: (callback) => scheduled.push(callback)
  }));

  assert.doesNotThrow(() => service.onLifecycleOpportunity());
  await flushAsyncWork();
  assert.equal(requestCount, 1);
  assert.equal(scheduled.length, 1);
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.equal(requestCount, 1);
  now = 6_000;
  assert.doesNotThrow(() => scheduled[0]());
  await flushAsyncWork();
  assert.equal(requestCount, 2);
});

test('timing lifecycle exposes unavailable after bounded retries and gates manual regeneration', async () => {
  const scheduled: Array<() => void> = [];
  let requestCount = 0;
  const service = new L0TimingService(dependencies({
    requestTiming: async () => {
      requestCount += 1;
      if (requestCount <= 4) throw new Error('background ASR unavailable');
      return response;
    },
    schedule: (callback) => scheduled.push(callback)
  }));

  service.onLifecycleOpportunity();
  await flushAsyncWork();
  for (let retryIndex = 0; retryIndex < 3; retryIndex += 1) {
    scheduled[retryIndex]();
    await flushAsyncWork();
  }

  assert.equal(requestCount, 4);
  assert.deepEqual(getL0TimingAvailability(), { taskId, status: 'unavailable', error: 'background ASR unavailable' });
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.equal(requestCount, 4);
  assert.deepEqual(getL0TimingAvailability(), { taskId, status: 'unavailable', error: 'background ASR unavailable' });
  assert.equal(service.retryCurrentTask(), true);
  assert.equal(service.retryCurrentTask(), false);
  assert.deepEqual(getL0TimingAvailability(), { taskId, status: 'preparing' });
  await flushAsyncWork();
  assert.equal(requestCount, 5);
  assert.deepEqual(getL0TimingAvailability(), { taskId, status: 'available' });
  assert.equal(service.retryCurrentTask(), true, 'completed timing remains explicitly republishable');
});


for (const mode of ['new-task-event', 'unmounted-route', 'stale-task-identity'] as const) {
  test(`timing wait rejects on ${mode} and allows cleanup before the old request settles`, async () => {
    const pending = deferred<L0TimingResponse>();
    let current = taskId;
    let unmounted = false;
    let pathname = '/tasks/current';
    let busy = true;
    let currentChecks = 0;
    const service = new L0TimingService(dependencies({
      currentPathname: () => pathname,
      captureTranscript: () => {
        if (unmounted) throw new Error('No transcript on this route');
        return job;
      },
      currentTaskId: () => {
        currentChecks += 1;
        if (unmounted) throw new Error('No current task');
        return current;
      },
      requestTiming: async () => pending.promise,
      getSettings: async () => ({ ...DEFAULT_SETTINGS }),
    }));
    publishL0TimingAvailability({ taskId, status: 'preparing' });
    const wait = service.waitForTiming(job, { ...DEFAULT_SETTINGS })
      .finally(() => { busy = false; });
    const rejected = assert.rejects(wait, /task.*changed/);
    await flushAsyncWork();
    current = mode === 'stale-task-identity' ? taskId : 'next-task';
    if (mode === 'new-task-event') {
      publishL0TimingAvailability({ taskId: current, status: 'preparing' });
    } else {
      unmounted = mode === 'unmounted-route';
      pathname = '/projects';
      service.onLifecycleOpportunity();
    }
    await rejected;
    assert.equal(busy, false);
    const checksAfterRejection = currentChecks;
    publishL0TimingAvailability({ taskId, status: 'available' });
    assert.equal(currentChecks, checksAfterRejection, 'settled waits must unsubscribe');
    pending.resolve(response);
    await flushAsyncWork();
    assert.equal(busy, false);
  });
}

test('execution location changes invalidate an in-flight result even after switching back', async () => {
  let settings: ExtensionSettings = { ...DEFAULT_SETTINGS };
  const pending = deferred<L0TimingResponse>();
  const published: unknown[] = [];
  const service = new L0TimingService(dependencies({
    isErrorTask: () => true,
    getSettings: async () => settings,
    requestTiming: async () => pending.promise,
    publish: message => published.push(message)
  }));
  const waiting = service.waitForTiming(job, settings);
  const rejected = assert.rejects(waiting, /settings changed/);
  await flushAsyncWork();
  settings = { ...DEFAULT_SETTINGS, executionLocation: 'remote', l0CustomBaseUrl: 'https://gpu.example' };
  service.onSettingsChanged(settings);
  settings = { ...DEFAULT_SETTINGS };
  service.onSettingsChanged(settings);
  await rejected;
  pending.resolve(response);
  await flushAsyncWork();
  assert.deepEqual(published, []);
});

test('changing a remote endpoint invalidates its pending timing without publishing stale output', async () => {
  let settings: ExtensionSettings = { ...DEFAULT_SETTINGS, executionLocation: 'remote', l0CustomBaseUrl: 'https://first.example' };
  const pending = deferred<L0TimingResponse>();
  const published: unknown[] = [];
  const service = new L0TimingService(dependencies({
    isErrorTask: () => true,
    getSettings: async () => settings,
    requestTiming: async () => pending.promise,
    publish: message => published.push(message)
  }));
  const waiting = service.waitForTiming(job, settings);
  const rejected = assert.rejects(waiting, /settings changed/);
  await flushAsyncWork();
  settings = { ...settings, l0CustomBaseUrl: 'https://second.example' };
  service.onSettingsChanged(settings);
  await rejected;
  pending.resolve(response);
  await flushAsyncWork();
  assert.deepEqual(published, []);
});

test('cached Local timing retains validation-only warning flags when no inference progress is replayed', async () => {
  const validation = { validationOnly: true, strictNumericPass: false, productionApproved: false };
  const service = new L0TimingService(dependencies({
    getSettings: async () => ({ ...DEFAULT_SETTINGS }),
    lookupTiming: async () => ({ ...response, validation }),
    captureAudio: async () => { throw new Error('Validated cached timing should not recapture audio'); }
  }));
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.deepEqual(getL0TimingAvailability(), { taskId, status: 'available', ...validation });
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.deepEqual(getL0TimingAvailability(), { taskId, status: 'available', ...validation });
});

type DraftTextCall = { background: boolean; audio: CapturedAudioTrack[] };

test('contract C-GPU-1: Local timestamps start background Draft text only when it is turned on (off by default), and never for remote', async () => {
  for (const [settings, expected] of [
    [{ ...DEFAULT_SETTINGS }, 0],
    [{ ...DEFAULT_SETTINGS, backgroundDraftText: true }, 1],
    [{ ...DEFAULT_SETTINGS, backgroundDraftText: true, executionLocation: 'remote', l0CustomBaseUrl: 'https://gpu.example' }, 0]
  ] as const) {
    const calls: DraftTextCall[] = [];
    const service = new L0TimingService(dependencies({
      getSettings: async () => settings,
      requestDraftText: async (_settings, requested, audio, options) => {
        calls.push({ background: options.background, audio });
        return { taskId: buildCanonicalTaskIdentity(requested), mode: 'llm' };
      }
    }));
    service.onLifecycleOpportunity();
    await flushAsyncWork();
    assert.equal(getL0TimingAvailability()?.status, 'available');
    assert.equal(calls.length, expected, JSON.stringify(settings));
    if (expected) {
      assert.deepEqual(calls, [{ background: true, audio: [] }], 'the first attempt reuses the timing run’s encoder state');
      assert.equal(service.isDraftTextReady(settings, job), true);
    }
  }
});

test('background Draft text captures the Original audio once when the worker kept no encoder state', async () => {
  const calls: DraftTextCall[] = [];
  let captures = 0;
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    const service = new L0TimingService(dependencies({
      getSettings: async () => ({ ...DEFAULT_SETTINGS, backgroundDraftText: true }),
      lookupTiming: async () => response,
      captureAudio: async () => { captures++; return tracks.map(track => ({ ...track })); },
      requestDraftText: async (_settings, requested, audio, options) => {
        calls.push({ background: options.background, audio });
        if (!audio.length) throw new LocalModelBridgeError('draftText', 'draft-text-unavailable', 'No encoder state.');
        return { taskId: buildCanonicalTaskIdentity(requested), mode: 'llm' };
      }
    }));
    service.onLifecycleOpportunity();
    await flushAsyncWork();
    await flushAsyncWork();
    assert.equal(captures, 1, 'the cached timing itself needed no capture');
    assert.deepEqual(calls.map(call => [call.background, call.audio.length]), [[true, 0], [true, 2]]);
    assert.ok(calls[1]!.audio.every(track => track.originalBlob === track.blob && track.originalSource === track.source));
    assert.equal(service.isDraftTextReady({ ...DEFAULT_SETTINGS, backgroundDraftText: true }, job), true);
  } finally {
    console.warn = warn;
  }
});

test('Draft joins background Draft text, redoes a cancelled pass in the foreground, and refreshes a lost one', async () => {
  const settings: ExtensionSettings = { ...DEFAULT_SETTINGS, backgroundDraftText: true };
  const calls: DraftTextCall[] = [];
  const background = deferred<void>();
  const drafts: string[] = [];
  let lostDraftText = true;
  const service = new L0TimingService(dependencies({
    getSettings: async () => settings,
    lookupTiming: async () => response,
    requestDraftText: async (_settings, requested, audio, options) => {
      calls.push({ background: options.background, audio });
      if (options.background) {
        await background.promise;
        throw new LocalModelBridgeError('draftText', 'cancelled', 'A timing request superseded background draft text.');
      }
      options.onProgress?.({ phase: 'row-llm', completed: 1, total: 2, lane: 'Speaker 1', clip: 1 });
      return { taskId: buildCanonicalTaskIdentity(requested), mode: 'llm' };
    },
    requestLocalDraft: async () => {
      drafts.push('draft');
      if (lostDraftText) {
        lostDraftText = false;
        throw new LocalModelBridgeError('draft', 'draft-text-unavailable', 'Draft text isn’t prepared.');
      }
      return { rows: [], summary: {}, models: {} };
    }
  }));
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.deepEqual(calls.map(call => call.background), [true]);
  assert.equal(service.isDraftTextReady(settings, job), false);
  const progress: string[] = [];
  const draft = service.generateLocalDraft(settings, job, { onProgress: item => progress.push(item.phase) });
  await flushAsyncWork();
  assert.deepEqual(calls.map(call => call.background), [true], 'Draft joins the in-flight background pass');
  background.resolve();
  await draft;
  assert.deepEqual(calls.map(call => call.background), [true, false, false],
    'a cancelled background pass and a lost draft text are each redone once in the foreground');
  assert.deepEqual(drafts, ['draft', 'draft']);
  assert.deepEqual(progress, ['row-llm', 'row-llm']);
  assert.equal(service.isDraftTextReady(settings, job), true);
});

test('contract C-GPU-2: a cancelled background Draft text pass never restarts on later lookups of the same timing, only after a new one', async () => {
  const settings: ExtensionSettings = { ...DEFAULT_SETTINGS, backgroundDraftText: true };
  const calls: DraftTextCall[] = [];
  let cached: L0TimingResponse | null = response, timings = 0, lookups = 0;
  const service = new L0TimingService(dependencies({
    getSettings: async () => settings,
    lookupTiming: async () => { lookups++; return cached; },
    requestTiming: async () => { timings++; return response; },
    requestDraftText: async (_settings, _requested, audio, options) => {
      calls.push({ background: options.background, audio });
      throw new LocalModelBridgeError('draftText', 'cancelled', 'A lookup request superseded background draft text.');
    }
  }));
  service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.deepEqual(calls.map(call => call.background), [true]);
  // Recovery and explicit timestamps look the same timing up again; lifecycle checks of the open task do nothing.
  await service.recoverLocalTiming(settings, job);
  await service.waitForTiming(job, settings, { publishPlayback: true });
  for (let index = 0; index < 3; index++) service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.equal(lookups, 2, 'an open task with timestamps never looks its timing up on its own');
  assert.equal(timings, 0);
  assert.deepEqual(calls.map(call => call.background), [true], 'the cancelled pass is not restarted');
  assert.equal(service.isDraftTextReady(settings, job), false);
  // The worker lost the timing: a new timing prepares its draft text in the background once more.
  cached = null;
  await service.recoverLocalTiming(settings, job);
  await flushAsyncWork();
  assert.equal(timings, 1);
  assert.deepEqual(calls.map(call => call.background), [true, true]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { isL0TimingStatus, type L0TimingStatus } from '@nominy/babel-babel-runtime';
import {
  L0_TIMING_UPDATE_MESSAGE_TYPE,
  L0TimingService,
  UNUSABLE_TRANSCRIPT_TIMING_ERROR,
  type L0TimingServiceDependencies
} from '../src/content/l0-timing-service';
import { publishL0TimingAvailability, subscribeL0TimingAvailability } from '../src/content/l0-timing-availability';
import { DEFAULT_SETTINGS } from '../src/core/settings';
import { buildCanonicalTaskIdentity } from '../src/core/transcript';
import type { CapturedAudioTrack, TranscriptJob } from '../src/core/types';
import type { L0TimingResponse, LocalInferenceProgress } from '@nominy/babel-inference-core/contracts';
import type { L0TimingRequestCallbacks } from '../src/core/l0-timing-client';

const tracks: CapturedAudioTrack[] = [
  { trackId: 'one', speakerKey: 'Speaker 1', source: 'one.wav', blob: new Blob(['one']), mimeType: 'audio/wav' },
  { trackId: 'two', speakerKey: 'Speaker 2', source: 'two.wav', blob: new Blob(['two']), mimeType: 'audio/wav' }
];
const remoteSettings = { ...DEFAULT_SETTINGS, executionLocation: 'remote' as const, l0CustomBaseUrl: 'https://gpu.example' };

function jobFor(jobId: string, speakers = true): TranscriptJob {
  return {
    jobId,
    rows: [
      { rowId: 'row-1', speakerKey: speakers ? 'Speaker 1' : '', processedRecordingId: 'lane-1', startSeconds: 0, endSeconds: 1, text: 'one', index: 0 },
      { rowId: 'row-2', speakerKey: speakers ? 'Speaker 2' : '', processedRecordingId: 'lane-2', startSeconds: 1, endSeconds: 2, text: 'two', index: 1 }
    ]
  };
}

function responseFor(taskId: string): L0TimingResponse {
  return {
    taskId,
    tracks: [
      { lane: 'Speaker 1', tokens: [{ id: 'token-1', text: 'one', startSeconds: 0, endSeconds: 0.5 }], segments: [], pcmSha256: 'a'.repeat(64), sampleRate: 16000 },
      { lane: 'Speaker 2', tokens: [], segments: [], pcmSha256: 'b'.repeat(64), sampleRate: 16000 }
    ],
    summary: {},
    models: {}
  };
}

async function flushAsyncWork(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

function harness(job: TranscriptJob, overrides: Partial<L0TimingServiceDependencies> = {}) {
  const statuses: Array<L0TimingStatus | null> = [];
  const published: unknown[] = [];
  const counts = { lookup: 0, capture: 0, request: 0 };
  let current = buildCanonicalTaskIdentity(job);
  const service = new L0TimingService({
    captureTranscript: () => job,
    currentTaskId: () => current,
    currentPathname: () => '/tasks/current',
    captureAudio: async () => { counts.capture += 1; return tracks; },
    getSettings: async () => remoteSettings,
    lookupTiming: async () => { counts.lookup += 1; return null; },
    requestLocalDraft: async () => ({ rows: [], summary: {}, models: {} }),
    requestDraftText: async (_settings, requested) => ({ taskId: buildCanonicalTaskIdentity(requested), mode: 'ctc' }),
    requestTiming: async (_settings, requested) => { counts.request += 1; return responseFor(buildCanonicalTaskIdentity(requested)); },
    publish: (message) => { published.push(message); },
    writeStatus: (status) => { statuses.push(status); },
    now: () => 1_000,
    schedule: () => undefined,
    ...overrides
  });
  const unsubscribe = subscribeL0TimingAvailability((availability) => service.onAvailability(availability));
  return {
    service, statuses, published, counts, unsubscribe,
    setCurrent: (taskId: string) => { current = taskId; },
    last: () => statuses.at(-1)
  };
}

test('startup timing mirrors overall progress through availability with monotonic revisions', async (t) => {
  const job = jobFor('review-status-progress');
  const taskId = buildCanonicalTaskIdentity(job);
  let callbacks!: L0TimingRequestCallbacks;
  let finish!: () => void;
  const h = harness(job, {
    requestTiming: (_settings, _job, _tracks, requestCallbacks) => new Promise((resolve) => {
      callbacks = requestCallbacks;
      finish = () => resolve(responseFor(taskId));
    })
  });
  t.after(h.unsubscribe);
  h.service.onLifecycleOpportunity();
  await flushAsyncWork();
  callbacks.onQueueStatus?.({ status: 'queued', position: 2 } as never);
  const progress: LocalInferenceProgress = { phase: 'shared-encoder', completed: 3, total: 9, lane: 'Speaker 1', model: 'ctc', unit: 'owned windows', window: 4, batch: 1 };
  callbacks.onInferenceProgress?.(progress);
  // A later remote queue poll must not reset the determinate bar to an indeterminate "running".
  callbacks.onQueueStatus?.({ status: 'running', position: 0, queuedCount: 0 } as never);
  finish();
  await flushAsyncWork();

  const statuses = h.statuses.filter((status): status is L0TimingStatus => status !== null);
  assert.ok(statuses.every((status) => isL0TimingStatus(status)));
  assert.deepEqual(statuses.map((status) => status.status), ['preparing', 'queued', 'running', 'available']);
  assert.deepEqual(statuses.map((status) => status.revision), [1, 2, 3, 4]);
  assert.ok(statuses.every((status) => status.reviewActionId === 'review-status-progress' && status.taskId === taskId && status.mode === 'advanced'));
  assert.equal(statuses[1]!.position, 2);
  // Overall percent of the whole two-lane run (remote = CTC), the sub-step in plain words, the raw lane/model.
  assert.deepEqual(statuses[2]!.progress, { phase: 'encoding speaker 1', completed: 13, total: 100, unit: '%', lane: 'Speaker 1', model: 'ctc' });
  assert.equal(statuses[3]!.error, undefined);
});

test('contract C-HELPER-1: terminal unavailable statuses always carry an actionable reason', async (t) => {
  const unusable = harness(jobFor('review-status-unusable', false));
  t.after(unusable.unsubscribe);
  unusable.service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.equal(unusable.last()?.status, 'unavailable');
  assert.equal(unusable.last()?.error, UNUSABLE_TRANSCRIPT_TIMING_ERROR);
  assert.equal(unusable.counts.request, 0);

  const local = harness(jobFor('review-status-local'), {
    getSettings: async () => ({ ...DEFAULT_SETTINGS, executionLocation: 'local' }),
    requestTiming: async () => { throw new Error('Local models are not downloaded and tested. Open Gold Drafting settings and test local models.'); }
  });
  t.after(local.unsubscribe);
  local.service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.equal(local.last()?.status, 'unavailable');
  assert.equal(local.last()?.mode, 'local');
  assert.equal(local.last()?.error, 'Local models are not downloaded and tested. Open Gold Drafting settings and test local models.');

  const scheduled: Array<() => void> = [];
  let remoteRequests = 0;
  const remote = harness(jobFor('review-status-retries'), {
    requestTiming: async () => { remoteRequests += 1; throw new Error('GPU endpoint returned 503'); },
    schedule: (callback) => { scheduled.push(callback); }
  });
  t.after(remote.unsubscribe);
  remote.service.onLifecycleOpportunity();
  await flushAsyncWork();
  while (scheduled.length) {
    scheduled.shift()!();
    await flushAsyncWork();
  }
  assert.equal(remote.last()?.status, 'unavailable');
  assert.equal(remote.last()?.error, 'GPU endpoint returned 503');
  assert.equal(remoteRequests, 4);
});

test('explicit timestamp request failures mirror the request error', async (t) => {
  const job = jobFor('review-status-explicit');
  const h = harness(job, { requestTiming: async () => { throw new Error('Remote key rejected'); } });
  t.after(h.unsubscribe);
  assert.equal(h.service.retryCurrentTask(), true);
  await flushAsyncWork();
  assert.equal(h.last()?.status, 'unavailable');
  assert.equal(h.last()?.error, 'Remote key rejected');
});

test('task changes remove the mirrored status and enhanced Draft identities never overwrite it', async (t) => {
  const job = jobFor('review-status-change');
  const taskId = buildCanonicalTaskIdentity(job);
  const h = harness(job);
  t.after(h.unsubscribe);
  h.service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.equal(h.last()?.status, 'available');
  const count = h.statuses.length;

  const variant = buildCanonicalTaskIdentity({ ...job, audioVariantKey: 'zip:0.5' });
  publishL0TimingAvailability({ taskId: variant, status: 'preparing' });
  assert.equal(h.statuses.length, count);

  h.setCurrent(buildCanonicalTaskIdentity(jobFor('review-status-other')));
  h.service.onLifecycleOpportunity();
  assert.equal(h.last(), null);

  h.setCurrent(taskId);
  h.service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.equal(h.last()?.status, 'available');
  assert.equal(h.last()?.taskId, taskId);
});

test('contract C-HELPER-1: replay reposts only a completed playback result and never starts inference', async (t) => {
  const job = jobFor('review-status-replay');
  const taskId = buildCanonicalTaskIdentity(job);
  let finish!: () => void;
  const h = harness(job, {
    requestTiming: () => new Promise((resolve) => { finish = () => resolve(responseFor(taskId)); })
  });
  t.after(h.unsubscribe);
  assert.equal(h.service.replayTiming('review-status-replay'), false);
  h.service.onLifecycleOpportunity();
  await flushAsyncWork();
  assert.equal(h.service.replayTiming('review-status-replay'), false);
  assert.equal(h.published.length, 0);
  finish();
  await flushAsyncWork();
  assert.equal(h.published.length, 1);
  const counts = { ...h.counts };

  assert.equal(h.service.replayTiming('another-review'), false);
  assert.equal(h.service.replayTiming('review-status-replay'), true);
  assert.equal(h.published.length, 2);
  assert.deepEqual(h.published[1], h.published[0]);
  assert.deepEqual(h.published[1], {
    type: L0_TIMING_UPDATE_MESSAGE_TYPE, version: 1, taskId,
    tracks: responseFor(taskId).tracks.map(({ lane, tokens }) => ({ lane, tokens }))
  });
  assert.deepEqual(h.counts, counts);

  h.setCurrent(buildCanonicalTaskIdentity(jobFor('review-status-elsewhere')));
  assert.equal(h.service.replayTiming('review-status-replay'), false);
  assert.equal(h.published.length, 2);
});

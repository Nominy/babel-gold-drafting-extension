import { INFERENCE_RELEASE, INFERENCE_HEADERS } from '../core/inference-release';
import { IS_DEV_LOCAL_MODEL, LOCAL_MODEL_BASE_URL, PUBLIC_L0_BASE_URL, normalizeL0CustomBaseUrl, normalizeSettings } from '../core/settings';
import type { CapturedAudioTrack, ExtensionSettings } from '../core/types';
import type { L0TimingResponse, L0DraftResponse, LocalInferenceProgress } from '@nominy/babel-inference-core/contracts';
import type { VolunteerStatus } from '../core/volunteer-protocol';
import { selectZipEnhancementBackend } from '../core/audio-enhancement-backend';
import { enhanceAudioTracks, getAudioEnhancementModel, type EnhancedAudioBatch } from '../core/audio-enhancement-runtime';
import {
  ENHANCEMENT_MAX_TRACK_BYTES, getEnhancementClientId, parseEnhancementModel, parseEnhancementPayload, parseEnhancementTrackMetadata,
  parseEnhancementWorkerProgress, readBoundedSwarmBlob, readBoundedSwarmJson, sameEnhancementModel, verifyEnhancementWav,
  type EnhancementModelDescriptor, type EnhancementSwarmPayload, type EnhancementWorkerProgress
} from '../core/audio-enhancement-swarm-protocol';
import { E2E_LEASE_BYTES, e2eSwarmModelOf, isE2ESwarmModel, parseE2ESwarmLease, type E2ESwarmModel, type E2ESwarmLease } from '../core/e2e-swarm-protocol';
import { getCachedBundleDescriptor } from '../core/local-model-bundle';
import { localInference } from '../core/inference-host';
import { parseL0TimingResponse } from '../core/l0-timing-client';
import { enhancementSha256 } from '../core/audio-enhancement-cache';
import { advanceDraftTextOverall, advanceL0TimingOverall, formatOverallLabel, type DraftTextOverall, type L0TimingOverall } from '../core/overall-progress';

// The transport retains the coordinator protocol; shared E2E has distinct operations
// and an explicit model descriptor, never the legacy ensemble's transcribe/draft lease.
const COORDINATOR_SCHEMA = 'babel-browser-model-bundle-v3';
const COORDINATOR_PROTOCOL_VERSION = 3;
const CONTROL_REQUEST_TIMEOUT_MS = 45_000;
const AUDIO_REQUEST_TIMEOUT_MS = 5 * 60_000;
const LEASE_RESPONSE_BYTES = E2E_LEASE_BYTES;
const IDLE_POLL_MS = 3_000;
const MAX_BACKOFF_MS = 30_000;

type Credentials = { workerId: string; token: string };
type LeaseBase = { jobId: string; leaseToken: string };
type EnhanceLease = LeaseBase & {
  operation: 'enhance';
  payload: EnhancementSwarmPayload;
  audio: Array<{ fieldName: string; url: string }>;
};
type Lease = EnhanceLease | E2ESwarmLease;

export interface VolunteerReadiness {
  enhancementModel?: EnhancementModelDescriptor;
  e2eModel?: E2ESwarmModel;
}

export interface VolunteerDependencies {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  settings: () => Promise<ExtensionSettings>;
  ready: () => Promise<VolunteerReadiness>;
  runExclusive: <T>(action: () => Promise<T>) => Promise<T>;
  enhance: typeof enhanceAudioTracks;
  transcribe: typeof localInference.generateTiming;
  draftText: typeof localInference.generateDraftText;
  draft: typeof localInference.renderDraft;
  wait: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface Volunteer {
  start(): VolunteerStatus;
  stop(): VolunteerStatus;
  getStatus(): VolunteerStatus;
}

export async function loadVolunteerSettings(): Promise<ExtensionSettings> {
  const settings: unknown = await chrome.runtime.sendMessage({
    type: 'babel-l0-volunteer', target: 'background', action: 'settings'
  });
  if (!record(settings) || (settings.executionLocation !== 'local' && settings.executionLocation !== 'remote') ||
      typeof settings.llmRefinementEnabled !== 'boolean') {
    throw new Error('The background worker could not read saved local model settings.');
  }
  return normalizeSettings(settings);
}

export const defaultVolunteerDependencies: VolunteerDependencies = {
  fetch: (url, init) => fetch(url, init),
  settings: loadVolunteerSettings,
  ready: async () => {
    let enhancementModel: EnhancementModelDescriptor | undefined;
    try {
      if ((await selectZipEnhancementBackend()).backend === 'webgpu') enhancementModel = getAudioEnhancementModel();
    } catch { /* Enhancement admission is independent of the verified e2e-tag bundle. */ }
    let e2eModel: E2ESwarmModel | undefined;
    try {
      // Timing once this release is installed and tested; LLM drafting only when that test ran the LLM decoder.
      const model = e2eSwarmModelOf(await getCachedBundleDescriptor(LOCAL_MODEL_BASE_URL));
      if (model) {
        const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance', forceFallbackAdapter: false });
        if (adapter?.info.isFallbackAdapter === false && adapter.features.has('shader-f16') && adapter.features.has('timestamp-query')) {
          e2eModel = { ...model };
        }
      }
    } catch { /* Uninstalled or untested ASR does not disable enhancement sharing. */ }
    return { enhancementModel, e2eModel };
  },
  runExclusive: (action) => action(),
  enhance: enhanceAudioTracks,
  transcribe: localInference.generateTiming,
  draftText: localInference.generateDraftText,
  draft: localInference.renderDraft,
  wait: (ms, signal) => new Promise<void>((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  })
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseCredentials(value: unknown): Credentials {
  if (!record(value) || typeof value.workerId !== 'string' || !value.workerId ||
      typeof value.token !== 'string' || !value.token) throw new Error('Invalid worker registration response.');
  return { workerId: value.workerId, token: value.token };
}

export function parseLease(value: unknown): Lease {
  if (record(value) && (value.operation === 'e2e-transcribe' || value.operation === 'e2e-draft')) return parseE2ESwarmLease(value);
  if (!record(value) || typeof value.jobId !== 'string' || !value.jobId ||
      typeof value.leaseToken !== 'string' || !value.leaseToken ||
      value.operation !== 'enhance' ||
      !record(value.payload) || typeof value.payload.taskId !== 'string' || !value.payload.taskId ||
      !Array.isArray(value.audio)) throw new Error('Invalid volunteer lease.');
  const payload = parseEnhancementPayload(value.payload);
  if (value.audio.length !== payload.tracks.length || !value.audio.every(entry => record(entry) &&
      typeof entry.fieldName === 'string' && payload.tracks.some(track => track.fieldName === entry.fieldName) &&
      entry.url === `/v1/jobs/${encodeURIComponent(value.jobId as string)}/audio/${encodeURIComponent(entry.fieldName)}`) ||
      new Set(value.audio.map(entry => entry.fieldName)).size !== payload.tracks.length) throw new Error('Invalid enhancement lease audio URLs.');
  return value as EnhanceLease;
}

async function request(dependencies: VolunteerDependencies, baseUrl: string, path: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
  return dependencies.fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { ...INFERENCE_HEADERS, ...init.headers },
    redirect: 'error',
    signal: AbortSignal.any([
      signal,
      AbortSignal.timeout(path.includes('/audio/') || init.body instanceof FormData ? AUDIO_REQUEST_TIMEOUT_MS : CONTROL_REQUEST_TIMEOUT_MS)
    ])
  });
}

async function executeLease(lease: EnhanceLease, readiness: VolunteerReadiness, credentials: Credentials,
  dependencies: VolunteerDependencies, baseUrl: string, signal: AbortSignal,
  updateStatus: (status: VolunteerStatus) => void): Promise<EnhancedAudioBatch> {
  signal.throwIfAborted();
  if (!readiness.enhancementModel || !sameEnhancementModel(readiness.enhancementModel, lease.payload.model)) {
    throw new Error('This worker is not admitted for the leased enhancement model.');
  }
  const tracks: CapturedAudioTrack[] = [];
  for (const track of lease.payload.tracks) {
    signal.throwIfAborted();
    const entry = lease.audio.find(audio => audio.fieldName === track.fieldName)!;
    const response = await request(dependencies, baseUrl, entry.url, { headers: { Authorization: `Bearer ${lease.leaseToken}` } }, signal);
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Leased audio fetch failed: HTTP ${response.status}`); }
    const blob = await readBoundedSwarmBlob(response, ENHANCEMENT_MAX_TRACK_BYTES, signal);
    await verifyEnhancementWav(await blob.arrayBuffer(), track, track.sourceSha256);
    tracks.push({ trackId: track.trackId, speakerKey: track.speakerKey, trackLabel: track.trackLabel,
      source: 'volunteer-lease', mimeType: 'audio/wav', blob });
    updateStatus({ state: 'busy', jobId: lease.jobId, downloadedTracks: tracks.length,
      totalTracks: lease.payload.tracks.length, lastActivityAt: new Date().toISOString() });
  }
  let previous: EnhancementWorkerProgress | undefined;
  return dependencies.runExclusive(async () => {
    signal.throwIfAborted();
    return dependencies.enhance(tracks, async progress => {
      if (!['loading-model', 'enhancing', 'encoding'].includes(progress.phase)) return;
      const next = parseEnhancementWorkerProgress({
        phase: progress.phase, trackId: progress.trackId, trackIndex: progress.trackIndex,
        trackCount: progress.trackCount, completedChunks: progress.completedChunks, totalChunks: progress.totalChunks
      }, lease.payload, previous);
      updateStatus({ state: 'busy', jobId: lease.jobId, downloadedTracks: tracks.length,
        totalTracks: tracks.length, progress: next, lastActivityAt: new Date().toISOString() });
      signal.throwIfAborted();
      const response = await request(dependencies, baseUrl, `/v1/jobs/${encodeURIComponent(lease.jobId)}/progress`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${lease.leaseToken}` },
        body: JSON.stringify({ ...credentials, leaseToken: lease.leaseToken, progress: next })
      }, signal);
      await response.body?.cancel();
      if (!response.ok) throw new Error(`Enhancement lease progress rejected: HTTP ${response.status}`);
      previous = next;
    }, { allowRemote: false, cache: false, taskId: lease.payload.taskId, signal });
  });
}

type E2EDraftResult = L0DraftResponse & { draftText: L0TimingResponse };

/** Timing leases run CTC timing words; draft leases run (or reuse) the LLM row text and render rows from it. */
async function executeE2ELease(lease: E2ESwarmLease, readiness: VolunteerReadiness, credentials: Credentials,
  dependencies: VolunteerDependencies, settings: ExtensionSettings, baseUrl: string, ownerSignal: AbortSignal,
  updateStatus: (status: VolunteerStatus) => void): Promise<L0TimingResponse | E2EDraftResult> {
  const drafting = lease.operation === 'e2e-draft';
  if (!readiness.e2eModel) throw new Error('L0 replacement capability is unavailable.');
  if (drafting && !readiness.e2eModel.llm) throw new Error('LLM drafting capability is unavailable.');
  const { taskId, tracks: leasedTracks, e2eModel: { release } } = lease.payload;
  const failedProgress = new AbortController();
  const signal = AbortSignal.any([ownerSignal, failedProgress.signal]);
  let progressTail = Promise.resolve(), lastProgressAt = -Infinity, lastPhase = '';
  // One overall value per lease: the timing run, or the LLM draft-text pass.
  const laneCount = leasedTracks.length;
  let timingOverall: L0TimingOverall | undefined, textOverall: DraftTextOverall | undefined;
  const publish = (progress: LocalInferenceProgress) => {
    if (signal.aborted) return;
    const overall = drafting ? (textOverall = advanceDraftTextOverall(textOverall, progress, laneCount))
      : (timingOverall = advanceL0TimingOverall(timingOverall, progress, { laneCount }));
    const now = performance.now();
    if (progress.phase === lastPhase && progress.completed !== progress.total && now - lastProgressAt < 500) return;
    lastProgressAt = now; lastPhase = progress.phase;
    updateStatus({ state: 'busy', jobId: lease.jobId, totalTracks: laneCount,
      detail: formatOverallLabel(drafting ? 'Drafting' : 'Timestamps', overall.fraction, overall.step),
      lastActivityAt: new Date().toISOString() });
    const snapshot = { phase: progress.phase, completed: progress.completed, total: progress.total,
      ...(progress.lane ? { lane: progress.lane } : {}), ...(progress.model ? { model: progress.model } : {}) };
    progressTail = progressTail.then(async () => {
      signal.throwIfAborted();
      const response = await request(dependencies, baseUrl, `/v1/jobs/${encodeURIComponent(lease.jobId)}/progress`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...credentials, leaseToken: lease.leaseToken, progress: snapshot })
      }, signal);
      await response.body?.cancel();
      if (!response.ok) throw new Error(`L0 replacement lease progress rejected: HTTP ${response.status}`);
    }).catch(error => { failedProgress.abort(error); });
  };
  const downloadOriginals = async (): Promise<CapturedAudioTrack[]> => {
    const tracks: CapturedAudioTrack[] = [];
    for (const track of leasedTracks) {
      signal.throwIfAborted();
      const entry = lease.audio.find(audio => audio.fieldName === track.fieldName)!;
      const response = await request(dependencies, baseUrl, entry.url, { headers: { Authorization: `Bearer ${lease.leaseToken}` } }, signal);
      if (!response.ok) { await response.body?.cancel(); throw new Error(`L0 audio download failed: HTTP ${response.status}`); }
      const blob = await readBoundedSwarmBlob(response, track.bytes, signal);
      if (blob.size !== track.bytes || await enhancementSha256(await blob.arrayBuffer()) !== track.sourceSha256) {
        throw new Error('L0 replacement Original audio identity mismatch.');
      }
      tracks.push({ trackId: track.fieldName, speakerKey: track.lane, trackLabel: track.lane,
        source: 'swarm-original', mimeType: 'audio/wav', blob, originalBlob: blob, originalSource: 'swarm-original' });
      updateStatus({ state: 'busy', jobId: lease.jobId, downloadedTracks: tracks.length,
        totalTracks: laneCount, lastActivityAt: new Date().toISOString() });
    }
    return tracks;
  };
  const job = { jobId: taskId, rows: leasedTracks.map((track, index) => ({
    rowId: `swarm:${index}`, speakerKey: track.lane, index, text: '', startSeconds: null, endSeconds: null })) };
  signal.throwIfAborted();
  try {
    if (drafting) {
      const timing = parseL0TimingResponse(lease.payload.timing, taskId);
      let draftText = lease.payload.draftText && parseL0TimingResponse(lease.payload.draftText, taskId);
      if (timing.models.release !== release || (draftText && draftText.models.release !== release)) {
        throw new Error('Draft timing belongs to a different L0 replacement.');
      }
      if (!draftText) {
        const tracks = await downloadOriginals();
        draftText = await dependencies.runExclusive(() => dependencies.draftText({ ...settings, localTextDecoder: 'llm' },
          job, tracks, { onInferenceProgress: publish }, taskId, signal, lease.payload.multiPeer));
        await progressTail;
        if (draftText.taskId !== taskId || draftText.models.release !== release) {
          throw new Error('LLM row text belongs to a different task or model.');
        }
      }
      const rows = await dependencies.runExclusive(() => {
        signal.throwIfAborted();
        return dependencies.draft(timing, lease.payload.options?.preserveRows, draftText);
      });
      signal.throwIfAborted();
      return { ...rows, draftText };
    }
    const tracks = await downloadOriginals();
    const result = await dependencies.runExclusive(() => dependencies.transcribe(job, tracks,
      { onInferenceProgress: publish }, taskId, signal, lease.payload.multiPeer));
    await progressTail;
    signal.throwIfAborted();
    if (result.taskId !== taskId || result.models.release !== release) {
      throw new Error('L0 replacement returned a different task or model.');
    }
    return result;
  } finally { await progressTail; }
}

export function createVolunteer(dependencies: VolunteerDependencies = defaultVolunteerDependencies): Volunteer {
  let controller: AbortController | null = null;
  let status: VolunteerStatus = { state: 'disabled' };
  let loop: Promise<void> | null = null;
  let restart = false;
  const sessionId = crypto.randomUUID();
  const receipts: NonNullable<VolunteerStatus['receipts']> = [];
  let completedJobs = 0, failedJobs = 0, sequence = 0;
  const getStatus = (): VolunteerStatus => ({ ...status, sessionId, completedJobs, failedJobs, receipts: receipts.slice() });

  async function run(signal: AbortSignal): Promise<void> {
    let credentials: Credentials | null = null;
    let backoff = 2_000;
    let registrationKey = '';
    while (!signal.aborted) {
      try {
        const settings = await dependencies.settings();
        if (IS_DEV_LOCAL_MODEL) {
          status = { state: 'disabled', detail: 'Not available in this test build.' };
          return;
        }
        if (!settings.volunteerInferenceEnabled) {
          status = { state: 'disabled', detail: 'Turned off in settings.' };
          return;
        }
        const readiness = await dependencies.ready();
        if (!readiness.enhancementModel && !readiness.e2eModel) {
          status = { state: 'disabled', detail: 'Download and test the models first.' };
          return;
        }
        if (readiness.enhancementModel) parseEnhancementModel(readiness.enhancementModel);
        if (readiness.e2eModel && !isE2ESwarmModel(readiness.e2eModel)) throw new Error('Installed L0 replacement differs from this worker release.');
        const baseUrl = normalizeL0CustomBaseUrl(settings.audioEnhancementBaseUrl) || PUBLIC_L0_BASE_URL;
        const registration = { modelBundleSchema: COORDINATOR_SCHEMA, protocolVersion: COORDINATOR_PROTOCOL_VERSION,
          modelRelease: INFERENCE_RELEASE.remoteReleaseId, clientId: getEnhancementClientId(),
          maxLeaseBytes: LEASE_RESPONSE_BYTES,
          // Timing for every admitted release; drafting is advertised only with a proved LLM text decoder.
          operations: [...(readiness.enhancementModel ? ['enhance'] : []),
            ...(readiness.e2eModel ? ['e2e-transcribe', ...(readiness.e2eModel.llm ? ['e2e-draft'] : [])] : [])],
          ...(readiness.enhancementModel ? { enhancementModel: readiness.enhancementModel } : {}),
          ...(readiness.e2eModel ? { e2eModel: readiness.e2eModel } : {}) };
        const nextKey = JSON.stringify([baseUrl, registration]);
        if (nextKey !== registrationKey) { credentials = null; registrationKey = nextKey; }
        if (!credentials) {
          status = { state: 'connecting' };
          const response = await request(dependencies, baseUrl, '/v1/workers/register', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(registration)
          }, signal);
          if (!response.ok) throw new Error(`Worker registration failed: HTTP ${response.status}`);
          credentials = parseCredentials(await readBoundedSwarmJson(response, signal));
        }
        if (signal.aborted) return;
        const response = await request(dependencies, baseUrl, '/v1/workers/lease', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials)
        }, signal);
        if (response.status === 401 || response.status === 403 || response.status === 404) {
          credentials = null;
          status = { state: 'connecting', detail: 'Reconnecting…' };
          await dependencies.wait(2_000, signal);
          continue;
        }
        if (response.status === 204) {
          status = { state: 'connected' };
          backoff = 2_000;
          await dependencies.wait(IDLE_POLL_MS, signal);
          continue;
        }
        if (!response.ok) throw new Error(`Worker lease failed: HTTP ${response.status}`);
        const lease = parseLease(JSON.parse(await (await readBoundedSwarmBlob(response, LEASE_RESPONSE_BYTES, signal)).text()));
        status = { state: 'busy', jobId: lease.jobId, downloadedTracks: 0, totalTracks: lease.payload.tracks.length, lastActivityAt: new Date().toISOString() };
        let completion: RequestInit;
        let failed = false;
        const leaseSignal = AbortSignal.any([signal, AbortSignal.timeout(8 * 60_000)]);
        try {
          if (lease.operation !== 'enhance') {
            const result = await executeE2ELease(lease, readiness, credentials, dependencies, settings, baseUrl, leaseSignal,
              next => { status = next; });
            leaseSignal.throwIfAborted();
            completion = { headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ...credentials, leaseToken: lease.leaseToken, result }) };
          } else {
          const batch = await executeLease(lease, readiness, credentials, dependencies, baseUrl, leaseSignal,
            next => { status = next; });
          leaseSignal.throwIfAborted();
          if (batch.provider !== 'browser-local' || batch.model !== lease.payload.model.id ||
              batch.tracks.length !== lease.payload.tracks.length) throw new Error('The GPU worker returned a different enhancement model or incomplete lanes.');
          const form = new FormData();
          for (let index = 0; index < batch.tracks.length; index++) {
            const track = batch.tracks[index], source = lease.payload.tracks[index];
            parseEnhancementTrackMetadata(track.metadata, source);
            const bytes = track.bytes.byteOffset === 0 && track.bytes.byteLength === track.bytes.buffer.byteLength
              ? track.bytes.buffer : track.bytes.slice().buffer;
            await verifyEnhancementWav(bytes, source, track.metadata.wavSha256, true);
            leaseSignal.throwIfAborted();
            form.append(source.fieldName, new Blob([bytes], { type: 'audio/wav' }), `enhanced-${index + 1}.wav`);
          }
          form.append('payload', JSON.stringify({ ...credentials, leaseToken: lease.leaseToken,
            result: { model: batch.model, modelSha256: batch.modelSha256, tracks: batch.tracks.map(track => track.metadata) } }));
          completion = { headers: { Authorization: `Bearer ${lease.leaseToken}` }, body: form };
          }
        } catch (error) {
          failed = true;
          completion = { headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...credentials, leaseToken: lease.leaseToken,
              error: (error instanceof Error ? error.message : String(error)).slice(0, 1000) }) };
        }
        if (signal.aborted) return;
        const completed = await request(dependencies, baseUrl, `/v1/jobs/${encodeURIComponent(lease.jobId)}/complete`, {
          method: 'POST', ...completion
        }, signal);
        await completed.body?.cancel();
        if (completed.status === 401 || completed.status === 403 || completed.status === 404) {
          credentials = null;
          throw new Error(`Worker lease expired: HTTP ${completed.status}`);
        }
        if (!completed.ok) throw new Error(`Worker completion failed: HTTP ${completed.status}`);
        if (failed) failedJobs += 1; else completedJobs += 1;
        receipts.push({ sequence: ++sequence, jobId: lease.jobId, ok: !failed, completedAt: new Date().toISOString() });
        if (receipts.length > 32) receipts.shift();
        status = { state: 'connected' };
        backoff = 2_000;
        await dependencies.wait(1_000, signal);
      } catch (error) {
        if (signal.aborted) return;
        status = { state: 'error', detail: error instanceof Error ? error.message : String(error) };
        await dependencies.wait(backoff, signal);
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      }
    }
  }

  function start(): VolunteerStatus {
    if (controller) return getStatus();
    if (loop) { restart = true; return { state: 'connecting' }; }
    controller = new AbortController();
    status = { state: 'connecting' };
    const signal = controller.signal;
    loop = run(signal).finally(() => {
      loop = null;
      controller = null;
      if (restart) { restart = false; start(); }
      else if (status.state !== 'disabled' && signal.aborted) status = { state: 'disabled' };
    });
    return getStatus();
  }
  function stop(): VolunteerStatus {
    restart = false;
    controller?.abort();
    status = { state: 'disabled' };
    return getStatus();
  }
  return { start, stop, getStatus };
}

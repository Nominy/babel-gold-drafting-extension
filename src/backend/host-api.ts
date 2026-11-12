// Host API of the trusted inference page for native hosts (Transcription Studio's WebView2): Gold's "This PC"
// pipeline behind validated, cancellable requests. Contract: every method except `cancel` resolves to an
// envelope and never rejects; progress and output audio go through the caller's `emit`.
import type { AudioEnhancementProgress } from '@nominy/babel-babel-runtime';
import type { L0DraftResponse, L0TimingResponse, LocalInferenceProgress } from '@nominy/babel-inference-core/contracts';
import { transcribeErrorTaskClipLocally } from '../background/error-task-asr';
import { parseMaiPcmWav } from '../background/mai-audio';
import type { AudioEnhancementRunOptions, EnhancedAudioBatch } from '../core/audio-enhancement-runtime';
import type { EnhancementModelDescriptor } from '../core/audio-enhancement-swarm-protocol';
import { ERROR_TASK_MAX_AUDIO_BYTES, ErrorTaskError } from '../core/error-task-protocol';
import type { L0TimingRequestCallbacks } from '../core/l0-timing-client';
import type { CachedBundleDescriptor, LocalModelProgress, LocalModelStatus } from '../core/local-model-bundle';
import type { LocalTranscriptResult } from '@nominy/babel-inference-runtime/types';
import { assertLocalModelTestEvidence } from '../core/local-model-test-evidence';
import { MaiError } from '../core/mai-protocol';
import type { CapturedAudioTrack, TranscriptJob } from '../core/types';
import { MAX_SPEAKER_LANES } from '@nominy/babel-inference-core/contracts';

export const HOST_API_VERSION = 1;
const AUDIO_CHUNK_BYTES = 512 * 1024;
const MAX_SAMPLE_SECONDS = 15;
const MAX_ALIGN_SECONDS = 10;
const MAX_PRESERVED_ROWS = 10_000;

export type HostErrorCode = 'invalid-request' | 'cancelled' | 'no-webgpu' | 'needs-models' | 'needs-test' | 'audio-unavailable' |
  'unsupported-language' | 'word-timestamps-unavailable' | 'local-model-unavailable' | 'invalid-provider-response' | 'inference-failed';
export type HostResult<T> = { ok: true; result: T } | { ok: false; error: { code: HostErrorCode; message: string } };
export interface HostDownloadProgress {
  phase: string; completedBytes: number; totalBytes: number; currentPath: string;
  fileIndex?: number; fileCount?: number; fileBytes?: number; fileTotalBytes?: number;
}
export interface HostEnhancementProgress {
  phase: 'loading-model' | 'enhancing' | 'encoding'; laneId: string; laneIndex: number; laneCount: number;
  completedChunks: number; totalChunks: number;
}
export type HostEvent =
  | { progress: LocalInferenceProgress }
  | { download: HostDownloadProgress }
  | { enhancement: HostEnhancementProgress }
  | { audio: { laneId: string; offset: number; totalBytes: number; data: string } }
  | { stage: 'waiting-local' | 'adapting' };
export type HostEmit = (event: HostEvent) => unknown;

export interface HostModelsStatus {
  state: LocalModelStatus['state']; completedBytes: number; totalBytes: number; currentPath?: string; error?: string;
  tested: boolean; installedReleaseId?: string;
  /** Models of an older release are installed; the current release is not. */
  outdated: boolean;
}
export interface HostWebGpuStatus {
  available: boolean; shaderF16: boolean;
  adapter?: { vendor: string; architecture: string; description: string };
  reason?: string;
}
export interface HostStatus {
  hostApiVersion: typeof HOST_API_VERSION; release: string; modelBaseUrl: string;
  models: HostModelsStatus;
  /** Manifest byte total of the current release; null when the manifest is unreachable. */
  downloadBytes: number | null;
  webgpu: HostWebGpuStatus;
  enhancementModel: EnhancementModelDescriptor;
  ready: boolean;
}
export interface HostSampleResult {
  text: string; durationSeconds: number; tokens: LocalTranscriptResult['tokens']; tested: true;
}
export interface HostEnhanceResult {
  model: string; modelSha256: string;
  lanes: Array<{ laneId: string; sampleRate: number; frameCount: number; totalBytes: number; wavSha256: string; sourceSha256: string }>;
}
export interface HostAlignResult {
  words: Array<{ text: string; startSeconds: number; endSeconds: number }>;
  receipt: { provider: string; model: string };
  /** Clip duration; the local result is verified to match it within one sample. */
  durationSeconds: number;
}

interface HostGpuAdapter {
  readonly features: { has(name: string): boolean };
  readonly info?: { vendor?: string; architecture?: string; description?: string; isFallbackAdapter?: boolean };
  readonly isFallbackAdapter?: boolean;
}
export interface HostGpu {
  requestAdapter(options?: { powerPreference?: 'high-performance'; forceFallbackAdapter?: boolean }): Promise<HostGpuAdapter | null>;
}

/** Gold's runtime seams; the page wires the real modules, tests wire fakes. */
export interface HostDependencies {
  release: string;
  modelBaseUrl: string;
  sampleUrl: string;
  fetch: typeof fetch;
  gpu: HostGpu | undefined;
  modelStatus(): Promise<LocalModelStatus>;
  bundle(): Promise<CachedBundleDescriptor | null>;
  installModels(onProgress: (progress: LocalModelProgress) => void, signal: AbortSignal): Promise<LocalModelStatus>;
  removeModels(): Promise<void>;
  markTested(identity: string): Promise<void>;
  transcribe(audio: Blob, options: { maxDurationSeconds: number; signal: AbortSignal; callbacks: L0TimingRequestCallbacks }): Promise<LocalTranscriptResult>;
  timing(job: TranscriptJob, tracks: CapturedAudioTrack[], callbacks: L0TimingRequestCallbacks, taskId: string, signal: AbortSignal): Promise<L0TimingResponse>;
  /** Text model of a Draft: 'llm' runs the LLM draft-text pass, 'ctc' renders the timing words. */
  draftTextMode(): Promise<'llm' | 'ctc'>;
  draftText(job: TranscriptJob, tracks: CapturedAudioTrack[], callbacks: L0TimingRequestCallbacks, taskId: string, signal: AbortSignal): Promise<L0TimingResponse>;
  renderDraft(timing: L0TimingResponse, preserveRows: TranscriptJob['rows'] | undefined, draftText: L0TimingResponse | null): Promise<L0DraftResponse>;
  enhance(tracks: CapturedAudioTrack[], onProgress: (progress: AudioEnhancementProgress) => void,
    options: AudioEnhancementRunOptions): Promise<EnhancedAudioBatch>;
  enhancementModel(): EnhancementModelDescriptor;
}

class HostError extends Error {
  constructor(readonly code: HostErrorCode, message: string) { super(message); this.name = 'HostError'; }
}
const ERROR_TASK_CODES: Partial<Record<string, HostErrorCode>> = { 'unsupported-language': 'unsupported-language',
  'word-timestamps-unavailable': 'word-timestamps-unavailable', 'local-model-unavailable': 'local-model-unavailable',
  'invalid-provider-response': 'invalid-provider-response' };
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const LANGUAGE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u;

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const invalid = (message: string) => new HostError('invalid-request', message);

function requireRecord(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw invalid(`${what} must be an object.`);
  return value;
}
function requireText(value: unknown, what: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw invalid(`${what} must be a non-empty single-line string of at most 256 characters.`);
  }
  return value;
}
function requireKeys(value: Record<string, unknown>, allowed: readonly string[], what: string): void {
  const unknown = Object.keys(value).filter(key => !allowed.includes(key));
  if (unknown.length) throw invalid(`${what} has unknown fields: ${unknown.join(', ')}.`);
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let start = 0; start < bytes.length; start += 8192) binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
  return btoa(binary);
}

/** Ordered fire-and-forget events; a failed emit fails the request when it settles. */
interface Sink {
  push(event: HostEvent): void;
  /** Awaits every emitted event; throws when the host event channel failed. */
  flush(): Promise<void>;
  callbacks: L0TimingRequestCallbacks;
}
function createSink(emit: HostEmit | undefined): Sink {
  const pending: Promise<void>[] = [];
  let failure: { error: unknown } | undefined;
  const push = (event: HostEvent) => {
    if (!emit) return;
    pending.push(Promise.resolve().then(() => emit(event)).then(() => undefined, error => { failure ??= { error }; }));
  };
  const flush = async () => {
    await Promise.all(pending.splice(0));
    if (failure) throw new Error(`The host event channel failed: ${messageOf(failure.error)}`);
  };
  const callbacks: L0TimingRequestCallbacks = { onInferenceProgress: progress => push({ progress }) };
  return { push, flush, callbacks };
}

interface Lane { lane: string; fieldName: string }
function parseLanes(value: unknown, audio: unknown): { lanes: Lane[]; audio: Record<string, unknown> } {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SPEAKER_LANES) throw invalid(`lanes must list 1 to ${MAX_SPEAKER_LANES} lanes.`);
  const lanes = value.map((item, index) => {
    const record = requireRecord(item, `lanes[${index}]`);
    requireKeys(record, ['lane', 'fieldName'], `lanes[${index}]`);
    return { lane: requireText(record.lane, `lanes[${index}].lane`), fieldName: requireText(record.fieldName, `lanes[${index}].fieldName`) };
  });
  if (new Set(lanes.map(lane => lane.lane.trim().toLocaleLowerCase())).size !== lanes.length ||
      new Set(lanes.map(lane => lane.fieldName)).size !== lanes.length) throw invalid('lanes must have distinct lane names and fieldNames.');
  const sources = requireRecord(audio, 'audio');
  for (const lane of lanes) if (!(lane.fieldName in sources)) throw invalid(`audio has no source for ${lane.fieldName}.`);
  return { lanes, audio: sources };
}

function hostJob(taskId: string, lanes: readonly Lane[]): TranscriptJob {
  return { jobId: taskId, rows: lanes.map((lane, index) =>
    ({ rowId: `host:${index}`, speakerKey: lane.lane, index, text: '', startSeconds: null, endSeconds: null })) };
}

export function createHostApi(deps: HostDependencies) {
  const inFlight = new Map<string, AbortController>();
  let installing = false;
  let manifestBytes: number | null = null;

  async function loadAudio(source: unknown, what: string, signal: AbortSignal): Promise<Blob> {
    const record = requireRecord(source, what);
    if (Object.keys(record).length === 1 && typeof record.base64 === 'string') {
      let binary: string;
      try { binary = atob(record.base64); } catch { throw invalid(`${what}.base64 is not valid base64.`); }
      if (!binary.length) throw invalid(`${what} is empty.`);
      return new Blob([Uint8Array.from(binary, char => char.charCodeAt(0))], { type: 'audio/wav' });
    }
    if (Object.keys(record).length !== 1 || typeof record.url !== 'string') throw invalid(`${what} must be { url } or { base64 }.`);
    let url: URL;
    try { url = new URL(record.url); } catch { throw invalid(`${what}.url is not a URL.`); }
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
      throw invalid(`${what}.url must be an http(s) URL without credentials.`);
    }
    let blob: Blob;
    try {
      const response = await deps.fetch(url.href, { cache: 'no-store', credentials: 'omit', signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      blob = await response.blob();
    } catch (error) {
      signal.throwIfAborted();
      throw new HostError('audio-unavailable', `Could not read ${what}: ${messageOf(error)}`);
    }
    if (!blob.size) throw new HostError('audio-unavailable', `${what} is empty.`);
    return blob;
  }

  async function loadLaneTracks(lanes: readonly Lane[], audio: Record<string, unknown>, signal: AbortSignal): Promise<CapturedAudioTrack[]> {
    const tracks: CapturedAudioTrack[] = [];
    // One lane at a time bounds the transient copies of long recordings.
    for (const lane of lanes) {
      const original = await loadAudio(audio[lane.fieldName], `audio["${lane.fieldName}"]`, signal);
      tracks.push({ trackId: lane.fieldName, speakerKey: lane.lane, trackLabel: lane.lane, source: 'trusted-backend',
        mimeType: original.type || 'audio/wav', blob: original, originalBlob: original, originalSource: 'trusted-backend-original' });
    }
    return tracks;
  }

  async function probeWebGpu(): Promise<HostWebGpuStatus> {
    if (!deps.gpu) return { available: false, shaderF16: false, reason: 'WebGPU is not available in this runtime.' };
    let adapter: HostGpuAdapter | null;
    try { adapter = await deps.gpu.requestAdapter({ powerPreference: 'high-performance', forceFallbackAdapter: false }); }
    catch (error) { return { available: false, shaderF16: false, reason: `WebGPU adapter request failed: ${messageOf(error)}` }; }
    if (!adapter) return { available: false, shaderF16: false, reason: 'No WebGPU adapter is available.' };
    const available = (adapter.info?.isFallbackAdapter ?? adapter.isFallbackAdapter) === false;
    const shaderF16 = adapter.features.has('shader-f16');
    const info = { vendor: adapter.info?.vendor ?? '', architecture: adapter.info?.architecture ?? '', description: adapter.info?.description ?? '' };
    if (!available) return { available, shaderF16, adapter: info, reason: 'Only a software (fallback) WebGPU adapter is available.' };
    if (!shaderF16) return { available, shaderF16, adapter: info, reason: 'The GPU does not support shader-f16.' };
    return { available, shaderF16, adapter: info };
  }

  async function requireGpu(): Promise<void> {
    const gpu = await probeWebGpu();
    if (!gpu.available || !gpu.shaderF16) throw new HostError('no-webgpu', gpu.reason ?? 'This GPU can’t run local models.');
  }

  function modelsStatus(status: LocalModelStatus): HostModelsStatus {
    return { state: status.state, completedBytes: status.completedBytes, totalBytes: status.totalBytes,
      ...(status.currentPath === undefined ? {} : { currentPath: status.currentPath }),
      ...(status.error === undefined ? {} : { error: status.error }),
      tested: status.tested === true,
      ...(status.installedReleaseId === undefined ? {} : { installedReleaseId: status.installedReleaseId }),
      outdated: status.state === 'not-installed' && status.installedReleaseId !== undefined };
  }

  async function requireInstalled(): Promise<LocalModelStatus> {
    const status = await deps.modelStatus();
    if (status.state === 'ready') return status;
    const reason = status.state === 'downloading' ? 'The models are still downloading.'
      : status.state === 'stopped' ? 'The model download was stopped. Download the models again to resume.'
      : status.state === 'error' ? `The models are unusable: ${status.error ?? 'unknown error'}. Download them again.`
      : status.installedReleaseId !== undefined ? `Installed models belong to release ${status.installedReleaseId}. Download the current models.`
      : 'Download the models first.';
    throw new HostError('needs-models', reason);
  }

  async function requireReady(): Promise<void> {
    const status = await requireInstalled();
    if (status.tested !== true) throw new HostError('needs-test', 'Test the downloaded models with the sample first.');
    await requireGpu();
  }

  function classify(error: unknown, signal: AbortSignal): { code: HostErrorCode; message: string } {
    if (signal.aborted) return { code: 'cancelled', message: 'Cancelled.' };
    if (error instanceof HostError) return { code: error.code, message: error.message };
    if (error instanceof ErrorTaskError && Object.hasOwn(ERROR_TASK_CODES, error.code)) {
      return { code: ERROR_TASK_CODES[error.code]!, message: error.message };
    }
    if (error instanceof MaiError) return { code: 'invalid-request', message: error.message };
    return { code: 'inference-failed', message: messageOf(error) };
  }

  /** One validated, registered, cancellable request. */
  async function request<T>(params: unknown, emit: HostEmit | undefined,
    body: (params: Record<string, unknown>, signal: AbortSignal, sink: Sink) => Promise<T>): Promise<HostResult<T>> {
    const controller = new AbortController();
    let requestId: string | undefined;
    try {
      const record = requireRecord(params, 'params');
      if (typeof record.requestId !== 'string' || !REQUEST_ID.test(record.requestId)) {
        throw invalid('requestId must match [A-Za-z0-9._:-]{1,128}.');
      }
      if (inFlight.has(record.requestId)) throw invalid(`Request ${record.requestId} is already in flight.`);
      requestId = record.requestId;
      inFlight.set(requestId, controller);
      const sink = createSink(emit);
      const result = await body(record, controller.signal, sink);
      await sink.flush();
      controller.signal.throwIfAborted();
      return { ok: true, result };
    } catch (error) {
      return { ok: false, error: classify(error, controller.signal) };
    } finally {
      if (requestId !== undefined) inFlight.delete(requestId);
    }
  }

  async function exclusiveInstall<T>(action: () => Promise<T>): Promise<T> {
    if (installing) throw invalid('A model installation or removal is already running.');
    installing = true;
    try { return await action(); } finally { installing = false; }
  }

  async function status(): Promise<HostResult<HostStatus>> {
    try {
      const [models, webgpu] = await Promise.all([deps.modelStatus(), probeWebGpu()]);
      if (models.state === 'ready') manifestBytes = models.totalBytes;
      if (manifestBytes === null) {
        try {
          const response = await deps.fetch(`${deps.modelBaseUrl}/manifest.json`, { cache: 'no-store', credentials: 'omit' });
          const manifest: unknown = response.ok ? await response.json() : null;
          if (isRecord(manifest) && Number.isSafeInteger(manifest.totalBytes) && (manifest.totalBytes as number) > 0) {
            manifestBytes = manifest.totalBytes as number;
          }
        } catch { /* Offline: the download size stays unknown; installation reports it. */ }
      }
      const summary = modelsStatus(models);
      return { ok: true, result: { hostApiVersion: HOST_API_VERSION, release: deps.release, modelBaseUrl: deps.modelBaseUrl,
        models: summary, downloadBytes: manifestBytes, webgpu, enhancementModel: deps.enhancementModel(),
        ready: summary.state === 'ready' && summary.tested && webgpu.available && webgpu.shaderF16 } };
    } catch (error) {
      return { ok: false, error: { code: 'inference-failed', message: messageOf(error) } };
    }
  }

  return {
    hostApiVersion: HOST_API_VERSION,
    status,

    cancel(requestId: unknown): boolean {
      const controller = typeof requestId === 'string' ? inFlight.get(requestId) : undefined;
      if (!controller || controller.signal.aborted) return false;
      controller.abort(new DOMException('Cancelled by the host.', 'AbortError'));
      return true;
    },

    installModels: (params: unknown, emit?: HostEmit) => request(params, emit, async (record, signal, sink) => {
      requireKeys(record, ['requestId'], 'params');
      return exclusiveInstall(async () => {
        const result = await deps.installModels(progress => sink.push({ download: {
          phase: progress.phase ?? 'downloading', completedBytes: progress.completedBytes, totalBytes: progress.totalBytes,
          currentPath: progress.currentPath,
          ...(progress.fileIndex === undefined ? {} : { fileIndex: progress.fileIndex, fileCount: progress.fileCount }),
          ...(progress.fileBytes === undefined ? {} : { fileBytes: progress.fileBytes, fileTotalBytes: progress.fileTotalBytes })
        } }), signal);
        manifestBytes = result.totalBytes;
        return modelsStatus(result);
      });
    }),

    removeModels: (params: unknown) => request(params, undefined, async record => {
      requireKeys(record, ['requestId'], 'params');
      return exclusiveInstall(async () => {
        await deps.removeModels();
        return modelsStatus(await deps.modelStatus());
      });
    }),

    testSample: (params: unknown, emit?: HostEmit) => request(params, emit, async (record, signal, sink): Promise<HostSampleResult> => {
      requireKeys(record, ['requestId', 'audio'], 'params');
      await requireInstalled();
      await requireGpu();
      const descriptor = await deps.bundle();
      if (!descriptor) throw new HostError('needs-models', 'Download the models first.');
      const audio = await loadAudio(record.audio === undefined ? { url: deps.sampleUrl } : record.audio, 'audio', signal);
      const result = await deps.transcribe(audio, { maxDurationSeconds: MAX_SAMPLE_SECONDS, signal, callbacks: sink.callbacks });
      signal.throwIfAborted();
      assertLocalModelTestEvidence(result.execution, descriptor);
      await deps.markTested(descriptor.identity);
      return { text: result.text.trim(), durationSeconds: result.durationSeconds, tokens: result.tokens, tested: true };
    }),

    timing: (params: unknown, audio: unknown, emit?: HostEmit) => request(params, emit, async (record, signal, sink) => {
      requireKeys(record, ['requestId', 'taskId', 'lanes'], 'params');
      const taskId = requireText(record.taskId, 'taskId');
      const { lanes, audio: sources } = parseLanes(record.lanes, audio);
      await requireReady();
      const tracks = await loadLaneTracks(lanes, sources, signal);
      return deps.timing(hostJob(taskId, lanes), tracks, sink.callbacks, taskId, signal);
    }),

    draft: (params: unknown, audio: unknown, emit?: HostEmit) => request(params, emit, async (record, signal, sink) => {
      requireKeys(record, ['requestId', 'taskId', 'timing', 'preserveRows', 'lanes'], 'params');
      const taskId = requireText(record.taskId, 'taskId');
      const { lanes, audio: sources } = parseLanes(record.lanes, audio);
      const timing = requireRecord(record.timing, 'timing');
      if (timing.taskId !== taskId || !Array.isArray(timing.tracks) || !timing.tracks.length) {
        throw invalid('timing must be the L0TimingResponse of this taskId.');
      }
      const timingLanes = timing.tracks.map((track, index) => requireText(isRecord(track) ? track.lane : undefined, `timing.tracks[${index}].lane`));
      if (timingLanes.length !== lanes.length || timingLanes.some(lane => !lanes.some(item => item.lane === lane))) {
        throw invalid('lanes must name exactly the timing tracks.');
      }
      let preserveRows: TranscriptJob['rows'] | undefined;
      if (record.preserveRows !== undefined) {
        if (!Array.isArray(record.preserveRows) || !record.preserveRows.length || record.preserveRows.length > MAX_PRESERVED_ROWS) {
          throw invalid(`preserveRows must list 1 to ${MAX_PRESERVED_ROWS} rows.`);
        }
        preserveRows = record.preserveRows.map((item, index) => {
          const row = requireRecord(item, `preserveRows[${index}]`);
          requireKeys(row, ['rowId', 'speakerKey', 'startSeconds', 'endSeconds'], `preserveRows[${index}]`);
          const rowId = requireText(row.rowId, `preserveRows[${index}].rowId`);
          const speakerKey = requireText(row.speakerKey, `preserveRows[${index}].speakerKey`);
          if (!timingLanes.includes(speakerKey)) throw invalid(`preserveRows[${index}].speakerKey is not a timing lane.`);
          const { startSeconds, endSeconds } = row;
          if (typeof startSeconds !== 'number' || typeof endSeconds !== 'number' || !Number.isFinite(startSeconds) ||
              !Number.isFinite(endSeconds) || startSeconds < 0 || endSeconds <= startSeconds) {
            throw invalid(`preserveRows[${index}] needs finite 0 <= startSeconds < endSeconds.`);
          }
          return { rowId, speakerKey, index, text: '', startSeconds, endSeconds };
        });
        if (new Set(preserveRows.map(row => row.rowId)).size !== preserveRows.length) throw invalid('preserveRows must have distinct rowIds.');
      }
      await requireReady();
      let draftText: L0TimingResponse | null = null;
      if (await deps.draftTextMode() === 'llm') {
        const tracks = await loadLaneTracks(lanes, sources, signal);
        draftText = await deps.draftText(hostJob(taskId, lanes), tracks, sink.callbacks, taskId, signal);
      }
      signal.throwIfAborted();
      return deps.renderDraft(timing as unknown as L0TimingResponse, preserveRows, draftText);
    }),

    enhance: (params: unknown, audio: unknown, emit?: HostEmit) => request(params, emit, async (record, signal, sink): Promise<HostEnhanceResult> => {
      requireKeys(record, ['requestId', 'taskId', 'lanes'], 'params');
      const taskId = requireText(record.taskId, 'taskId');
      if (!Array.isArray(record.lanes) || record.lanes.length < 1 || record.lanes.length > MAX_SPEAKER_LANES) {
        throw invalid(`lanes must list 1 to ${MAX_SPEAKER_LANES} lanes.`);
      }
      const lanes = record.lanes.map((item, index) => {
        const lane = requireRecord(item, `lanes[${index}]`);
        requireKeys(lane, ['laneId', 'speakerKey', 'label', 'fieldName'], `lanes[${index}]`);
        return { laneId: requireText(lane.laneId, `lanes[${index}].laneId`), speakerKey: requireText(lane.speakerKey, `lanes[${index}].speakerKey`),
          label: requireText(lane.label, `lanes[${index}].label`), fieldName: requireText(lane.fieldName, `lanes[${index}].fieldName`) };
      });
      if (new Set(lanes.map(lane => lane.laneId)).size !== lanes.length || new Set(lanes.map(lane => lane.fieldName)).size !== lanes.length) {
        throw invalid('lanes must have distinct laneIds and fieldNames.');
      }
      const sources = requireRecord(audio, 'audio');
      for (const lane of lanes) if (!(lane.fieldName in sources)) throw invalid(`audio has no source for ${lane.fieldName}.`);
      await requireGpu();
      const tracks: CapturedAudioTrack[] = [];
      for (const lane of lanes) {
        const blob = await loadAudio(sources[lane.fieldName], `audio["${lane.fieldName}"]`, signal);
        tracks.push({ trackId: lane.laneId, speakerKey: lane.speakerKey, trackLabel: lane.label, source: 'trusted-backend',
          mimeType: blob.type || 'audio/wav', blob });
      }
      const batch = await deps.enhance(tracks, progress => {
        if (progress.phase !== 'loading-model' && progress.phase !== 'enhancing' && progress.phase !== 'encoding') return;
        sink.push({ enhancement: { phase: progress.phase, laneId: progress.trackId, laneIndex: progress.trackIndex,
          laneCount: progress.trackCount, completedChunks: progress.completedChunks, totalChunks: progress.totalChunks } });
      }, { allowRemote: false, cache: false, taskId, signal });
      signal.throwIfAborted();
      if (batch.provider !== 'browser-local' || batch.tracks.length !== lanes.length) {
        throw new Error('Local enhancement returned an incomplete result.');
      }
      const results: HostEnhanceResult['lanes'] = [];
      for (const lane of lanes) {
        const track = batch.tracks.find(candidate => candidate.metadata.trackId === lane.laneId);
        if (!track || track.bytes.byteLength !== track.metadata.totalBytes) throw new Error(`Local enhancement returned incomplete audio for ${lane.laneId}.`);
        for (let offset = 0; offset < track.bytes.byteLength; offset += AUDIO_CHUNK_BYTES) {
          signal.throwIfAborted();
          sink.push({ audio: { laneId: lane.laneId, offset, totalBytes: track.bytes.byteLength,
            data: bytesToBase64(track.bytes.subarray(offset, offset + AUDIO_CHUNK_BYTES)) } });
          await sink.flush();
        }
        const { sampleRate, frameCount, totalBytes, wavSha256, sourceSha256 } = track.metadata;
        results.push({ laneId: lane.laneId, sampleRate, frameCount, totalBytes, wavSha256, sourceSha256 });
      }
      return { model: batch.model, modelSha256: batch.modelSha256, lanes: results };
    }),

    align: (params: unknown, emit?: HostEmit) => request(params, emit, async (record, signal, sink): Promise<HostAlignResult> => {
      requireKeys(record, ['requestId', 'language', 'audio'], 'params');
      if (typeof record.language !== 'string' || !LANGUAGE.test(record.language)) throw invalid('language must be a BCP-47 tag such as ru-RU.');
      const blob = await loadAudio(record.audio, 'audio', signal);
      if (blob.size > ERROR_TASK_MAX_AUDIO_BYTES) throw invalid(`The clip exceeds ${ERROR_TASK_MAX_AUDIO_BYTES} bytes.`);
      const clip = await parseMaiPcmWav(new Uint8Array(await blob.arrayBuffer()));
      if (clip.durationSeconds > MAX_ALIGN_SECONDS) throw invalid(`The clip is longer than ${MAX_ALIGN_SECONDS} seconds.`);
      await requireReady();
      const { words, receipt } = await transcribeErrorTaskClipLocally({ language: record.language, audio: clip, signal, secrets: [],
        transcribeLocal: (audio, clipSignal) => deps.transcribe(audio, { maxDurationSeconds: MAX_ALIGN_SECONDS, signal: clipSignal, callbacks: sink.callbacks }),
        publish: stage => sink.push({ stage }) });
      return { words, receipt, durationSeconds: clip.durationSeconds };
    })
  };
}

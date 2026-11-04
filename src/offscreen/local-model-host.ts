import { enhanceAudioTracks, type AudioEnhancementRunOptions } from '../core/audio-enhancement-runtime';
import type { PreparedL0Track } from '../core/l0-client';
import type { L0TimingRequestCallbacks } from '../core/l0-timing-client';
import { IS_DEV_LOCAL_MODEL } from '../core/settings';
import { buildCanonicalTaskIdentity } from '../core/transcript';
import {
  generateLocalDraftText,
  generateLocalL0DraftFromTiming,
  generateLocalL0SegmentDraft,
  generateLocalL0Timing,
  isLocalDraftTextCurrent,
  isLocalTimingCurrent,
  resolveLocalDraftTextMode,
  transcribeLocalAudio
} from '../core/local-model-runtime';
import { LocalDraftTextUnavailableError, LocalTimingUnavailableError } from '@nominy/babel-inference-core/errors';
import { createVolunteer, defaultVolunteerDependencies, loadVolunteerSettings } from './volunteer';
import { isVolunteerMessage } from '../core/volunteer-protocol';
import {
  LOCAL_MODEL_AUDIO_CHUNK_BYTES,
  LOCAL_MODEL_AUDIO_TRANSFER_STALE_MS,
  LOCAL_MODEL_MAX_BUFFERED_AUDIO_BYTES,
  LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE,
  LOCAL_MODEL_OFFSCREEN_VERSION,
  createLocalModelFailure,
  decodeAudioChunk,
  encodeAudioChunk,
  isLocalModelOffscreenRequest,
  type L0TimingReceipt,
  type LocalModelDraftSuccessResponse,
  type LocalModelDraftTextRequest,
  type LocalModelDraftTextSuccessResponse,
  type LocalModelDownloadRequest,
  type LocalModelDownloadSuccessResponse,
  type LocalModelEnhanceAudioSuccessResponse,
  type LocalModelEnhancementProgressMessage,
  type LocalModelInferenceProgressMessage,
  type LocalModelLookupSuccessResponse,
  type LocalModelReleaseRequest,
  type LocalModelReleaseSuccessResponse,
  type LocalModelOffscreenRequest,
  type LocalModelOffscreenResponse,
  type LocalModelSegmentSuccessResponse,
  type LocalModelTimingSuccessResponse,
  type LocalModelUploadRequest,
  type LocalModelUploadSuccessResponse,
  type WireCapturedAudioTrack,
  type WirePreparedL0Track
} from '../core/local-model-offscreen-protocol';
import type {
  CapturedAudioTrack,
  ExtensionSettings,
  TranscriptJob,
  TranscriptRow
} from '../core/types';
import type {
  L0DraftResponse,
  L0TimingResponse,
  LocalInferenceProgress,
  LocalModelVerification
} from '@nominy/babel-inference-core/contracts';

function publicTimingReceipt(timing: L0TimingResponse): L0TimingReceipt {
  const verification = (timing.models.execution as { verification?: LocalModelVerification } | undefined)?.verification;
  return { taskId: timing.taskId, tracks: timing.tracks.map(({ lane, tokens }) => ({ lane, tokens })),
    ...(verification ? { validation: { validationOnly: verification.validationOnly,
      strictNumericPass: verification.strictNumericPass, productionApproved: verification.productionApproved } } : {}) };
}

type LocalModelRuntime = {
  isLocalTimingCurrent: (timing: L0TimingResponse) => Promise<boolean>;
  generateLocalL0Timing: (
    settings: ExtensionSettings,
    job: TranscriptJob,
    audioTracks: CapturedAudioTrack[],
    callbacks?: L0TimingRequestCallbacks
  ) => Promise<L0TimingResponse>;
  resolveLocalDraftTextMode: (settings: ExtensionSettings) => Promise<'llm' | 'ctc'>;
  generateLocalDraftText: (
    settings: ExtensionSettings,
    job: TranscriptJob,
    audioTracks: CapturedAudioTrack[] | null,
    callbacks?: L0TimingRequestCallbacks,
    taskIdOverride?: string,
    signal?: AbortSignal
  ) => Promise<L0TimingResponse>;
  isLocalDraftTextCurrent: (draftText: L0TimingResponse) => Promise<boolean>;
  generateLocalL0DraftFromTiming: (
    timing: L0TimingResponse,
    preserveRows?: TranscriptJob['rows'],
    draftText?: L0TimingResponse | null
  ) => Promise<L0DraftResponse>;
  generateLocalL0SegmentDraft: (
    settings: ExtensionSettings,
    taskId: string,
    row: TranscriptRow,
    tracks: PreparedL0Track[],
    draftText?: L0TimingResponse | null
  ) => Promise<string>;
};

export type LocalModelRuntimeLoader = () => Promise<LocalModelRuntime>;

export interface LocalModelHostOptions {
  now?: () => number;
  maxBufferedBytes?: number;
  staleTransferMs?: number;
  enhanceAudio?: typeof enhanceAudioTracks;
  transcribeSample?: typeof transcribeLocalAudio;
  loadSettings?: typeof loadVolunteerSettings;
  onProgress?: (message: LocalModelEnhancementProgressMessage | LocalModelInferenceProgressMessage) => void | Promise<void>;
}

export interface LocalModelHost {
  handleRequest: (request: LocalModelOffscreenRequest) => Promise<LocalModelOffscreenResponse>;
  runExclusive: <T>(action: () => Promise<T>) => Promise<T>;
}

type PendingAudioTransfer = {
  state: 'pending';
  chunkCount: number;
  totalBytes: number;
  mimeType: string;
  chunks: Map<number, Uint8Array<ArrayBuffer>>;
  receivedBytes: number;
  updatedAt: number;
};

type CompleteAudioTransfer = {
  state: 'complete';
  blob: Blob;
  bufferedBytes: number;
  updatedAt: number;
};

type AudioTransfer = PendingAudioTransfer | CompleteAudioTransfer;

type OutputAudioTransfer = {
  bytes: Uint8Array<ArrayBuffer>;
  trackId: string;
  chunkCount: number;
  nextChunkIndex: number;
  expires: ReturnType<typeof setTimeout>;
};

class InvalidAudioTransferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidAudioTransferError';
  }
}

async function loadLocalModelRuntime(): Promise<LocalModelRuntime> {
  return { generateLocalL0Timing, resolveLocalDraftTextMode, generateLocalDraftText, isLocalDraftTextCurrent,
    generateLocalL0DraftFromTiming, generateLocalL0SegmentDraft, isLocalTimingCurrent };
}

/** Remembers at most two tasks' results: the current task and the one just left. */
function rememberResult(results: Map<string, L0TimingResponse>, taskId: string, result: L0TimingResponse): void {
  results.delete(taskId);
  results.set(taskId, result);
  if (results.size > 2) results.delete(results.keys().next().value!);
}

export function createLocalModelHost(
  loadRuntime: LocalModelRuntimeLoader = loadLocalModelRuntime,
  options: LocalModelHostOptions = {}
): LocalModelHost {
  const now = options.now ?? Date.now;
  const maxBufferedBytes = options.maxBufferedBytes ?? LOCAL_MODEL_MAX_BUFFERED_AUDIO_BYTES;
  const staleTransferMs = options.staleTransferMs ?? LOCAL_MODEL_AUDIO_TRANSFER_STALE_MS;
  const transfers = new Map<string, AudioTransfer>();
  const outputs = new Map<string, OutputAudioTransfer>();
  const timings = new Map<string, L0TimingResponse>();
  /** Full LLM draft-text responses (taskId -> pipeline shared-encoder-learned-rows-llm-v1), rendered by draft/segment. */
  const draftTexts = new Map<string, L0TimingResponse>();
  /** In-flight background draft-text passes by request ID; timing, lookup, denoise and sample-test requests abort them. */
  const backgroundDraftTexts = new Map<string, AbortController>();
  const sampleControllers = new Map<string, AbortController>();
  let bufferedBytes = 0;
  let inferenceTail: Promise<void> = Promise.resolve();

  function discardOutput(transferId: string): void {
    const output = outputs.get(transferId);
    if (!output) return;
    clearTimeout(output.expires);
    bufferedBytes -= output.bytes.byteLength;
    outputs.delete(transferId);
  }

  function handleDownload(request: LocalModelDownloadRequest): LocalModelDownloadSuccessResponse {
    const output = outputs.get(request.transferId);
    if (!output || request.chunkIndex !== output.nextChunkIndex || request.chunkIndex >= output.chunkCount) {
      throw new InvalidAudioTransferError(`Enhanced audio transfer ${request.transferId} is missing, expired, or requested out of order.`);
    }
    const start = request.chunkIndex * LOCAL_MODEL_AUDIO_CHUNK_BYTES;
    const dataBase64 = encodeAudioChunk(output.bytes.subarray(start, Math.min(start + LOCAL_MODEL_AUDIO_CHUNK_BYTES, output.bytes.length)));
    output.nextChunkIndex++;
    const result = { type: 'audio-chunk' as const, trackId: output.trackId, chunkIndex: request.chunkIndex,
      chunkCount: output.chunkCount, totalBytes: output.bytes.byteLength, dataBase64 };
    if (output.nextChunkIndex === output.chunkCount) discardOutput(request.transferId);
    return { type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE, version: LOCAL_MODEL_OFFSCREEN_VERSION,
      requestId: request.requestId, operation: 'download', ok: true, result };
  }

  function handleRelease(request: LocalModelReleaseRequest): LocalModelReleaseSuccessResponse {
    for (const transferId of request.transferIds) sampleControllers.get(transferId)?.abort();
    consumeTransfers(request.transferIds);
    for (const transferId of request.transferIds) discardOutput(transferId);
    return { type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE, version: LOCAL_MODEL_OFFSCREEN_VERSION,
      requestId: request.requestId, operation: 'release', ok: true, result: { released: true } };
  }
  function discardTransfer(transferId: string, transfer: AudioTransfer): void {
    bufferedBytes -= transfer.state === 'pending' ? transfer.receivedBytes : transfer.bufferedBytes;
    transfers.delete(transferId);
  }


  function cleanStaleTransfers(timestamp: number): void {
    for (const [transferId, transfer] of transfers) {
      if (timestamp - transfer.updatedAt >= staleTransferMs) {
        discardTransfer(transferId, transfer);
      }
    }
  }

  function handleUpload(request: LocalModelUploadRequest): LocalModelUploadSuccessResponse {
    const timestamp = now();
    cleanStaleTransfers(timestamp);
    const existing = transfers.get(request.transferId);
    // Upload workers may deliver any index first. Retain indexed chunks and
    // assemble only once every distinct index has arrived.
    if (existing?.state === 'complete') {
      throw new InvalidAudioTransferError(`Audio transfer ${request.transferId} is already complete.`);
    }
    if (existing?.chunks.has(request.chunkIndex)) {
      throw new InvalidAudioTransferError(
        `Audio transfer ${request.transferId} received duplicate chunk ${request.chunkIndex}.`
      );
    }

    const transfer: PendingAudioTransfer = existing ?? {
      state: 'pending',
      chunkCount: request.chunkCount,
      totalBytes: request.totalBytes,
      mimeType: request.mimeType,
      chunks: new Map(),
      receivedBytes: 0,
      updatedAt: timestamp
    };
    if (
      transfer.chunkCount !== request.chunkCount ||
      transfer.totalBytes !== request.totalBytes ||
      transfer.mimeType !== request.mimeType
    ) {
      throw new InvalidAudioTransferError(
        `Audio transfer ${request.transferId} metadata changed before upload completed.`
      );
    }

    const chunk = decodeAudioChunk(request.dataBase64);
    const receivedBytes = transfer.receivedBytes + chunk.byteLength;
    const expectedBytes = Math.min(LOCAL_MODEL_AUDIO_CHUNK_BYTES,
      request.totalBytes - request.chunkIndex * LOCAL_MODEL_AUDIO_CHUNK_BYTES);
    if (request.chunkCount !== Math.max(1, Math.ceil(request.totalBytes / LOCAL_MODEL_AUDIO_CHUNK_BYTES)) ||
        request.chunkIndex < 0 || request.chunkIndex >= request.chunkCount || chunk.byteLength !== expectedBytes) {
      throw new InvalidAudioTransferError(`Audio transfer ${request.transferId} has an invalid chunk size or index.`);
    }
    if (bufferedBytes + chunk.byteLength > maxBufferedBytes) {
      throw new InvalidAudioTransferError(
        `Audio transfer buffer limit of ${maxBufferedBytes} bytes would be exceeded.`
      );
    }

    transfer.chunks.set(request.chunkIndex, chunk);
    transfer.receivedBytes = receivedBytes;
    transfer.updatedAt = timestamp;
    bufferedBytes += chunk.byteLength;
    const complete = transfer.chunks.size === transfer.chunkCount;
    if (complete) {
      transfers.set(request.transferId, {
        state: 'complete',
        blob: new Blob(Array.from({ length: transfer.chunkCount }, (_, index) => transfer.chunks.get(index)!), { type: transfer.mimeType }),
        bufferedBytes: transfer.receivedBytes,
        updatedAt: timestamp
      });
    } else {
      transfers.set(request.transferId, transfer);
    }

    return {
      type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE,
      version: LOCAL_MODEL_OFFSCREEN_VERSION,
      requestId: request.requestId,
      operation: 'upload',
      ok: true,
      result: {
        transferId: request.transferId,
        receivedChunks: transfer.chunks.size,
        complete
      }
    };
  }

  function resolveCapturedAudioTrack(track: WireCapturedAudioTrack): CapturedAudioTrack {
    const transfer = transfers.get(track.audioTransferId);
    if (!transfer || transfer.state !== 'complete') {
      throw new InvalidAudioTransferError(
        `Audio transfer ${track.audioTransferId} is missing or incomplete for track ${track.trackId}.`
      );
    }
    return {
      trackId: track.trackId,
      ...(track.speakerKey === undefined ? {} : { speakerKey: track.speakerKey }),
      ...(track.trackLabel === undefined ? {} : { trackLabel: track.trackLabel }),
      source: track.source,
      blob: transfer.blob,
      mimeType: track.mimeType,
      ...(track.originalSource === undefined ? {} : { originalBlob: transfer.blob, originalSource: track.originalSource })
    };
  }

  function resolveCapturedAudioTracks(tracks: WireCapturedAudioTrack[]): CapturedAudioTrack[] {
    return tracks.map(resolveCapturedAudioTrack);
  }

  function resolvePreparedTracks(tracks: WirePreparedL0Track[]): PreparedL0Track[] {
    return tracks.map((track) => ({
      lane: track.lane,
      fieldName: track.fieldName,
      audio: resolveCapturedAudioTrack(track.audio)
    }));
  }

  function consumeTransfers(transferIds: Iterable<string>): void {
    for (const transferId of new Set(transferIds)) {
      const transfer = transfers.get(transferId);
      if (transfer) discardTransfer(transferId, transfer);
    }
  }

  /** Forwards inference progress over IPC, coalescing only intermediate updates of one unit. */
  function forwardInferenceProgress(
    message: (progress: LocalInferenceProgress) => LocalModelInferenceProgressMessage
  ): L0TimingRequestCallbacks {
    let previousProgress: LocalInferenceProgress | undefined;
    let lastProgressSentAt = -Infinity;
    return {
      onInferenceProgress: progress => {
        const previous = previousProgress, at = now();
        previousProgress = progress;
        const sameUnit = previous && previous.phase === progress.phase && previous.lane === progress.lane &&
          previous.model === progress.model && previous.unit === progress.unit && previous.window === progress.window &&
          previous.batch === progress.batch && previous.clip === progress.clip && previous.total === progress.total &&
          previous.phaseStartedAtMs === progress.phaseStartedAtMs;
        const boundary = !previous || progress.phaseCompleted === true || progress.completed === 0 ||
          progress.total > 0 && progress.completed >= progress.total || progress.completed < previous.completed;
        // DSP can report thousands of observations per second. Coalesce only
        // intermediate updates before IPC; never hide a new unit, reset or completion.
        if (sameUnit && !boundary && at >= lastProgressSentAt && at - lastProgressSentAt < 250) return;
        lastProgressSentAt = at;
        void Promise.resolve(options.onProgress?.(message(progress)))
          .catch(error => console.error('Local inference progress delivery failed', error));
      }
    };
  }

  /** The task's retained LLM draft text when it still matches the installed models and its timing. */
  async function currentDraftText(runtime: LocalModelRuntime, taskId: string): Promise<L0TimingResponse | null> {
    const draftText = draftTexts.get(taskId);
    if (!draftText) return null;
    if (await runtime.isLocalDraftTextCurrent(draftText)) return draftText;
    draftTexts.delete(taskId);
    return null;
  }

  /** Draft text for a draft/segment render: null in 'ctc' mode; throws when the LLM text is not prepared. */
  async function requireDraftText(runtime: LocalModelRuntime, settings: ExtensionSettings, taskId: string): Promise<L0TimingResponse | null> {
    if (await runtime.resolveLocalDraftTextMode(settings) === 'ctc') return null;
    const draftText = await currentDraftText(runtime, taskId);
    if (!draftText) throw new LocalDraftTextUnavailableError(taskId);
    return draftText;
  }

  async function executeDraftText(request: LocalModelDraftTextRequest, signal: AbortSignal): Promise<LocalModelOffscreenResponse> {
    try {
      // A background pass that was superseded while it waited for the GPU never starts.
      signal.throwIfAborted();
      const runtime = await loadRuntime();
      const mode = await runtime.resolveLocalDraftTextMode(request.settings);
      if (mode === 'llm' && !(await currentDraftText(runtime, request.taskId))) {
        const tracks = request.audioTracks.length ? resolveCapturedAudioTracks(request.audioTracks) : null;
        const draftText = await runtime.generateLocalDraftText(request.settings, request.job, tracks,
          forwardInferenceProgress(progress => ({
            type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE, version: LOCAL_MODEL_OFFSCREEN_VERSION,
            target: 'background', event: 'draft-text-progress', operation: 'draftText',
            requestId: request.requestId, taskId: request.taskId, progress
          })), request.taskId, signal);
        rememberResult(draftTexts, request.taskId, draftText);
      }
      const response: LocalModelDraftTextSuccessResponse = {
        type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE, version: LOCAL_MODEL_OFFSCREEN_VERSION,
        requestId: request.requestId, operation: 'draftText', ok: true, result: { taskId: request.taskId, mode }
      };
      return response;
    } catch (error) {
      if (signal.aborted) return createLocalModelFailure(request, 'cancelled', signal.reason ?? error);
      throw error;
    }
  }

  async function execute(
    request: Exclude<LocalModelOffscreenRequest, LocalModelUploadRequest | LocalModelDownloadRequest | LocalModelReleaseRequest>,
    enhancementOptions?: AudioEnhancementRunOptions,
    signal?: AbortSignal
  ): Promise<LocalModelOffscreenResponse> {
    cleanStaleTransfers(now());
    try {
      if (request.operation === 'enhanceAudio') {
        const tracks = resolveCapturedAudioTracks(request.audioTracks);
        const batch = await (options.enhanceAudio ?? enhanceAudioTracks)(tracks, progress => {
          return options.onProgress?.({
            type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE, version: LOCAL_MODEL_OFFSCREEN_VERSION,
            target: 'background', event: 'enhancement-progress', operation: 'enhanceAudio',
            requestId: request.requestId, taskId: request.taskId, progress
          });
        }, { ...enhancementOptions, taskId: request.taskId });
        consumeTransfers(request.audioTracks.map((track) => track.audioTransferId));
        const totalBytes = batch.tracks.reduce((sum, track) => sum + track.bytes.byteLength, 0);
        if (bufferedBytes + totalBytes > maxBufferedBytes) throw new InvalidAudioTransferError('Enhanced audio exceeds the bounded transfer buffer.');
        const resultTracks = batch.tracks.map((track, index) => {
          const audioTransferId = `enhanced:${request.requestId}:${index}`;
          if (outputs.has(audioTransferId)) throw new InvalidAudioTransferError('An enhanced audio transfer ID is already in use.');
          return { ...track.metadata, audioTransferId };
        });
        for (let index = 0; index < batch.tracks.length; index++) {
          const track = batch.tracks[index], transferId = resultTracks[index].audioTransferId;
          outputs.set(transferId, { bytes: track.bytes, trackId: track.metadata.trackId,
            chunkCount: track.metadata.chunkCount, nextChunkIndex: 0,
            expires: setTimeout(() => discardOutput(transferId), staleTransferMs) });
          bufferedBytes += track.bytes.byteLength;
        }
        const response: LocalModelEnhanceAudioSuccessResponse = {
          type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE, version: LOCAL_MODEL_OFFSCREEN_VERSION,
          requestId: request.requestId, operation: 'enhanceAudio', ok: true,
          result: { ok: true, provider: batch.provider, taskId: request.taskId,
            model: batch.model, modelSha256: batch.modelSha256, tracks: resultTracks,
            ...(batch.cacheStatus === undefined ? {} : { cacheStatus: batch.cacheStatus }),
            ...(batch.cacheMessage === undefined ? {} : { cacheMessage: batch.cacheMessage }) }
        };
        return response;
      }
      if (request.operation === 'lookup') {
        let timing = timings.get(request.taskId);
        if (timing && !(await (await loadRuntime()).isLocalTimingCurrent(timing))) {
          timings.delete(request.taskId);
          timing = undefined;
        }
        const response: LocalModelLookupSuccessResponse = {
          type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE, version: LOCAL_MODEL_OFFSCREEN_VERSION,
          requestId: request.requestId, operation: 'lookup', ok: true,
          result: timing ? publicTimingReceipt(timing) : null
        };
        return response;
      }
      if (request.operation === 'sampleTest') {
        const audio = resolveCapturedAudioTrack(request.audioTrack);
        const controller = new AbortController();
        sampleControllers.set(request.audioTrack.audioTransferId, controller);
        try {
          const result = await (options.transcribeSample ?? transcribeLocalAudio)(audio.blob, {
            maxDurationSeconds: request.maxDurationSeconds, signal: controller.signal
          });
          controller.signal.throwIfAborted();
          return {
            type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE, version: LOCAL_MODEL_OFFSCREEN_VERSION,
            requestId: request.requestId, operation: 'sampleTest', ok: true, result
          };
        } finally { sampleControllers.delete(request.audioTrack.audioTransferId); }
      }
      if (request.operation === 'draftText') return await executeDraftText(request, signal ?? new AbortController().signal);
      if (request.operation === 'timing') {
        let result = timings.get(buildCanonicalTaskIdentity(request.job));
        if (result && !(await (await loadRuntime()).isLocalTimingCurrent(result))) {
          timings.delete(result.taskId);
          result = undefined;
        }
        if (!result) {
          const tracks = resolveCapturedAudioTracks(request.audioTracks);
          const runtime = await loadRuntime();
          result = await runtime.generateLocalL0Timing(request.settings, request.job, tracks, forwardInferenceProgress(progress => ({
            type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE, version: LOCAL_MODEL_OFFSCREEN_VERSION,
            target: 'background', event: 'timing-progress', operation: 'timing',
            requestId: request.requestId, taskId: request.job.jobId, progress
          })));
          // New learned rows: draft text of the previous timing no longer belongs to this task.
          draftTexts.delete(result.taskId);
          rememberResult(timings, result.taskId, result);
        }
        const response: LocalModelTimingSuccessResponse = {
          type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE,
          version: LOCAL_MODEL_OFFSCREEN_VERSION,
          requestId: request.requestId,
          operation: 'timing',
          ok: true,
          result: publicTimingReceipt(result)
        };
        return response;
      }
      if (request.operation === 'draft') {
        const timing = timings.get(request.taskId);
        const runtime = timing ? await loadRuntime() : null;
        if (!timing || !runtime || !(await runtime.isLocalTimingCurrent(timing))) {
          timings.delete(request.taskId);
          return createLocalModelFailure(request, 'timing-unavailable', new LocalTimingUnavailableError(request.taskId));
        }
        const draftText = await requireDraftText(runtime, request.settings, request.taskId);
        const result = await runtime.generateLocalL0DraftFromTiming(timing, undefined, draftText);
        const response: LocalModelDraftSuccessResponse = {
          type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE,
          version: LOCAL_MODEL_OFFSCREEN_VERSION,
          requestId: request.requestId,
          operation: 'draft',
          ok: true,
          result
        };
        return response;
      }
      const tracks = resolvePreparedTracks(request.tracks);
      const runtime = await loadRuntime();
      let draftText: L0TimingResponse | null;
      try {
        draftText = await requireDraftText(runtime, request.settings, request.taskId);
      } catch (error) {
        // Missing timing comes first: recovering it replaces the learned rows any draft text would belong to.
        const timing = timings.get(request.taskId);
        if (error instanceof LocalDraftTextUnavailableError && (!timing || !(await runtime.isLocalTimingCurrent(timing)))) {
          timings.delete(request.taskId);
          throw new LocalTimingUnavailableError(request.taskId);
        }
        throw error;
      }
      const result = await runtime.generateLocalL0SegmentDraft(
        request.settings,
        request.taskId,
        request.row,
        tracks,
        draftText
      );
      const response: LocalModelSegmentSuccessResponse = {
        type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE,
        version: LOCAL_MODEL_OFFSCREEN_VERSION,
        requestId: request.requestId,
        operation: 'segment',
        ok: true,
        result
      };
      return response;
    } catch (error) {
      const code = error instanceof InvalidAudioTransferError ? 'invalid-request' :
        error instanceof LocalTimingUnavailableError ? 'timing-unavailable' :
        error instanceof LocalDraftTextUnavailableError ? 'draft-text-unavailable' : 'inference-failed';
      return createLocalModelFailure(request, code, error);
    } finally {
      if (request.operation === 'timing' || request.operation === 'draftText' || request.operation === 'enhanceAudio') {
        consumeTransfers(request.audioTracks.map(track => track.audioTransferId));
      }
      if (request.operation === 'segment') consumeTransfers(request.tracks.map(({ audio }) => audio.audioTransferId));
      if (request.operation === 'sampleTest') consumeTransfers([request.audioTrack.audioTransferId]);
    }
  }

  function runExclusive<T>(action: () => Promise<T>): Promise<T> {
    const result = inferenceTail.then(action);
    inferenceTail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  async function handleRequest(request: LocalModelOffscreenRequest): Promise<LocalModelOffscreenResponse> {
    if (request.operation === 'download' || request.operation === 'release') {
      try {
        return Promise.resolve(request.operation === 'download' ? handleDownload(request) : handleRelease(request));
      } catch (error) {
        return Promise.resolve(createLocalModelFailure(request, 'invalid-request', error));
      }
    }
    if (request.operation === 'upload') {
      try {
        return Promise.resolve(handleUpload(request));
      } catch (error) {
        return Promise.resolve(createLocalModelFailure(request, 'invalid-request', error));
      }
    }
    if (request.operation === 'timing' || request.operation === 'lookup' || request.operation === 'enhanceAudio' ||
        request.operation === 'sampleTest') {
      // Timestamps of a newly opened task and work the user asked for never wait behind background draft text: content
      // looks up the cached timing first, then requests it, and all of them share this queue. Content never restarts a
      // cancelled background pass for the same timing; Draft redoes it in the foreground on demand.
      for (const controller of backgroundDraftTexts.values()) {
        controller.abort(new DOMException(`A ${request.operation} request superseded background draft text.`, 'AbortError'));
      }
      backgroundDraftTexts.clear();
    }
    if (request.operation === 'enhanceAudio') {
      try {
        const settings = await (options.loadSettings ?? loadVolunteerSettings)();
        const enhancementOptions: AudioEnhancementRunOptions = {
          backend: settings.audioEnhancementBackend, allowRemote: settings.audioEnhancementBackend === 'swarm',
          swarmBaseUrl: settings.audioEnhancementBaseUrl, runLocal: runExclusive
        };
        await options.onProgress?.({
          type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE, version: LOCAL_MODEL_OFFSCREEN_VERSION,
          target: 'background', event: 'enhancement-progress', operation: 'enhanceAudio',
          requestId: request.requestId, taskId: request.taskId,
          progress: { phase: 'queued', trackId: request.audioTracks[0].trackId,
            trackIndex: 0, trackCount: request.audioTracks.length, completedChunks: 0, totalChunks: 0 }
        });
        // The runtime acquires host admission only on a local cache miss.
        return execute(request, enhancementOptions);
      } catch (error) {
        consumeTransfers(request.audioTracks.map((track) => track.audioTransferId));
        return createLocalModelFailure(request, 'offscreen-unavailable', error);
      }
    }
    if (request.operation === 'draftText') {
      const controller = new AbortController();
      if (request.background) backgroundDraftTexts.set(request.requestId, controller);
      try {
        return await runExclusive(() => execute(request, undefined, controller.signal));
      } finally {
        if (backgroundDraftTexts.get(request.requestId) === controller) backgroundDraftTexts.delete(request.requestId);
      }
    }
    return runExclusive(() => execute(request));
  }

  return { handleRequest, runExclusive };
}

const runtimeMessages = globalThis.chrome?.runtime?.onMessage;
if (runtimeMessages && typeof runtimeMessages.addListener === 'function') {
  const host = createLocalModelHost(loadLocalModelRuntime, {
    onProgress: async (message) => {
      const acknowledgement: unknown = await chrome.runtime.sendMessage(message);
      if (acknowledgement !== true) {
        const detail = acknowledgement && typeof acknowledgement === 'object' &&
          'message' in acknowledgement && typeof acknowledgement.message === 'string'
          ? acknowledgement.message : 'The owning content tab rejected enhancement progress.';
        throw new Error(detail);
      }
    }
  });
  const volunteer = createVolunteer({ ...defaultVolunteerDependencies, runExclusive: host.runExclusive });
  // A recovered document must resume polling even if the service worker did not restart.
  void loadVolunteerSettings().then((settings) => {
    if (!IS_DEV_LOCAL_MODEL && settings.volunteerInferenceEnabled) volunteer.start();
  }).catch(() => {
    // The background lifecycle reports setup failures to Options.
  });
  runtimeMessages.addListener((message: unknown, _sender, sendResponse) => {
    if (isVolunteerMessage(message, 'offscreen')) {
      sendResponse(message.action === 'start' ? volunteer.start() :
        message.action === 'stop' ? volunteer.stop() : volunteer.getStatus());
      return false;
    }
    if (!isLocalModelOffscreenRequest(message, 'offscreen')) return false;
    void host.handleRequest(message).then(sendResponse);
    return true;
  });
}

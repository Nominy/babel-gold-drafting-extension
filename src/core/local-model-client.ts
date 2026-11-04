import type { AudioEnhancementChunk, AudioEnhancementProgress, AudioEnhancementResult } from '@nominy/babel-babel-runtime';
import type { PreparedL0Track } from './l0-client';
import type { L0TimingRequestCallbacks, L0TimingQueueStatus } from './l0-timing-client';
import { buildCanonicalTaskIdentity } from './transcript';
import {
  LOCAL_MODEL_AUDIO_CHUNK_BYTES,
  LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE,
  LOCAL_MODEL_OFFSCREEN_VERSION,
  LOCAL_MODEL_UPLOAD_MAX_IN_FLIGHT_CHUNKS,
  encodeAudioChunk,
  isLocalModelDraftTextProgress,
  isLocalModelEnhancementProgress,
  isLocalModelTimingProgress,
  isLocalModelOffscreenResponse,
  type L0TimingReceipt,
  type LocalDraftTextReceipt,
  type LocalModelDraftRequest,
  type LocalModelDraftTextRequest,
  type LocalModelEnhanceAudioRequest,
  type LocalModelEnhanceAudioResult,
  type LocalModelLookupRequest,
  type LocalModelOffscreenRequest,
  type LocalModelOperation,
  type LocalModelSegmentRequest,
  type LocalModelSampleTestRequest,
  type LocalModelSampleTestResult,
  type LocalModelTimingRequest,
  type LocalModelUploadRequest,
  type LocalModelUploadResult,
  type WireCapturedAudioTrack,
  type WirePreparedL0Track
} from './local-model-offscreen-protocol';
import type {
  CapturedAudioTrack,
  ExtensionSettings,
  TranscriptJob,
  TranscriptRow
} from './types';
import type { L0DraftResponse, LocalInferenceProgress } from '@nominy/babel-inference-core/contracts';

export type LocalModelMessageSender = (message: LocalModelOffscreenRequest) => Promise<unknown>;

export type LocalModelProgressSubscriber = (listener: (message: unknown) => void) => () => void;
export interface LocalAudioEnhancementCallbacks {
  onAudioChunk: (chunk: AudioEnhancementChunk) => void | Promise<void>;
  onProgress?: (progress: AudioEnhancementProgress) => void;
  isCurrent: () => boolean;
}

let requestSequence = 0;

function nextRequestId(operation: LocalModelOperation): string {
  requestSequence += 1;
  const randomId = globalThis.crypto?.randomUUID?.();
  return `local-model:${operation}:${randomId || `${Date.now()}:${requestSequence}`}`;
}

export class LocalModelBridgeError extends Error {
  readonly code: string;
  readonly operation: LocalModelOperation;

  constructor(operation: LocalModelOperation, code: string, message: string) {
    super(`Local model ${operation} failed: ${message}`);
    this.name = 'LocalModelBridgeError';
    this.code = code;
    this.operation = operation;
  }
}

function defaultMessageSender(message: LocalModelOffscreenRequest): Promise<unknown> {
  const sendMessage = globalThis.chrome?.runtime?.sendMessage;
  if (typeof sendMessage !== 'function') {
    return Promise.reject(
      new LocalModelBridgeError(
        message.operation,
        'offscreen-unavailable',
        'Chrome runtime messaging is unavailable.'
      )
    );
  }
  return sendMessage(message);
}

function defaultProgressSubscriber(listener: (message: unknown) => void): () => void {
  const runtime = globalThis.chrome?.runtime;
  if (!runtime?.onMessage?.addListener) return () => undefined;
  const handleMessage = (message: unknown, sender: chrome.runtime.MessageSender): false => {
    if (sender.id === runtime.id && sender.tab === undefined) listener(message);
    return false;
  };
  runtime.onMessage.addListener(handleMessage);
  return () => runtime.onMessage.removeListener(handleMessage);
}

function emitQueueStatus(
  callbacks: L0TimingRequestCallbacks | undefined,
  status: L0TimingQueueStatus
): void {
  try {
    callbacks?.onQueueStatus?.(status);
  } catch {
    // Queue status is observational; callback failures must not abort inference.
  }
}

export function createLocalModelClient(
  sendMessage: LocalModelMessageSender = defaultMessageSender,
  subscribeProgress: LocalModelProgressSubscriber = defaultProgressSubscriber
) {
  async function request<T>(message: LocalModelOffscreenRequest): Promise<T> {
    let response: unknown;
    try {
      response = await sendMessage(message);
    } catch (error) {
      if (error instanceof LocalModelBridgeError) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new LocalModelBridgeError(message.operation, 'offscreen-unavailable', detail);
    }
    if (!isLocalModelOffscreenResponse(response, message)) {
      throw new LocalModelBridgeError(
        message.operation,
        'invalid-response',
        'The offscreen document returned an invalid or mismatched response.'
      );
    }
    if (!response.ok) {
      throw new LocalModelBridgeError(message.operation, response.error.code, response.error.message);
    }
    return response.result as T;
  }

  /**
   * Streams a Blob as index-addressed chunks with at most
   * LOCAL_MODEL_UPLOAD_MAX_IN_FLIGHT_CHUNKS unacknowledged at once; the host
   * assembles them in index order. The first failure stops new chunks.
   */
  async function uploadAudioBlob(blob: Blob, parentOperation: LocalModelOperation, transferIds?: string[], signal?: AbortSignal): Promise<string> {
    if (!blob || typeof blob.type !== 'string' || typeof blob.size !== 'number' || typeof blob.slice !== 'function') {
      throw new LocalModelBridgeError(parentOperation, 'invalid-request', 'Audio payload must be a Blob.');
    }
    const transferId = nextRequestId('upload');
    transferIds?.push(transferId);
    const chunkCount = Math.max(1, Math.ceil(blob.size / LOCAL_MODEL_AUDIO_CHUNK_BYTES));
    let nextChunk = 0;
    let failure: { error: unknown } | undefined;
    let complete = false;
    const sendChunks = async (): Promise<void> => {
      while (!failure && nextChunk < chunkCount) {
        const chunkIndex = nextChunk++;
        try {
          signal?.throwIfAborted();
          const start = chunkIndex * LOCAL_MODEL_AUDIO_CHUNK_BYTES;
          const bytes = new Uint8Array(await blob.slice(start, Math.min(start + LOCAL_MODEL_AUDIO_CHUNK_BYTES, blob.size)).arrayBuffer());
          if (failure) return;
          signal?.throwIfAborted();
          const message: LocalModelUploadRequest = {
            type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE,
            version: LOCAL_MODEL_OFFSCREEN_VERSION,
            target: 'background',
            requestId: nextRequestId('upload'),
            operation: 'upload',
            transferId,
            chunkIndex,
            chunkCount,
            totalBytes: blob.size,
            mimeType: blob.type,
            dataBase64: encodeAudioChunk(bytes)
          };
          if ((await request<LocalModelUploadResult>(message)).complete) complete = true;
        } catch (error) {
          failure ??= { error };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(LOCAL_MODEL_UPLOAD_MAX_IN_FLIGHT_CHUNKS, chunkCount) }, sendChunks));
    if (!failure && !complete) {
      failure = { error: new LocalModelBridgeError('upload', 'invalid-response', 'The offscreen document never confirmed the complete transfer.') };
    }
    if (failure) {
      const { error } = failure;
      if (error instanceof LocalModelBridgeError) {
        throw new LocalModelBridgeError(
          parentOperation,
          error.code,
          `Audio transfer ${transferId} was rejected: ${error.message}`
        );
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new LocalModelBridgeError(
        parentOperation,
        'invalid-request',
        `Could not serialize audio for Chrome runtime messaging: ${detail}`
      );
    }
    return transferId;
  }

  async function uploadCapturedAudioTracks(
    tracks: CapturedAudioTrack[],
    operation: LocalModelOperation,
    transferIds?: string[]
  ): Promise<WireCapturedAudioTrack[]> {
    const wireTracks: WireCapturedAudioTrack[] = [];
    for (const track of tracks) {
      // Local timing and draft text decode only the original lane recording; the selected/enhanced mix is never transferred for them.
      const original = operation === 'timing' || operation === 'draftText' ? track.originalBlob : undefined;
      const audioTransferId = await uploadAudioBlob(original ?? track.blob, operation, transferIds);
      wireTracks.push({
        trackId: track.trackId,
        ...(track.speakerKey === undefined ? {} : { speakerKey: track.speakerKey }),
        ...(track.trackLabel === undefined ? {} : { trackLabel: track.trackLabel }),
        source: track.source,
        audioTransferId,
        mimeType: original ? original.type || track.mimeType : track.mimeType,
        ...(original ? { originalSource: track.originalSource ?? `original:${track.trackId}` } : {})
      });
    }
    return wireTracks;
  }

  async function uploadPreparedTracks(
    tracks: PreparedL0Track[]
  ): Promise<WirePreparedL0Track[]> {
    const wireTracks: WirePreparedL0Track[] = [];
    for (const track of tracks) {
      const [audio] = await uploadCapturedAudioTracks([track.audio], 'segment');
      wireTracks.push({ lane: track.lane, fieldName: track.fieldName, audio });
    }
    return wireTracks;
  }

  return {
    async testLocalModelSample(
      audio: Blob,
      options: { maxDurationSeconds: number; signal?: AbortSignal }
    ): Promise<LocalModelSampleTestResult> {
      if (!Number.isFinite(options.maxDurationSeconds) ||
          options.maxDurationSeconds <= 0 || options.maxDurationSeconds > 15) {
        throw new LocalModelBridgeError('sampleTest', 'invalid-request', 'Sample tests require a duration limit of at most 15 seconds.');
      }
      const transferIds: string[] = [];
      options.signal?.throwIfAborted();
      const release = () => request({
        type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE, version: LOCAL_MODEL_OFFSCREEN_VERSION,
        target: 'background', requestId: nextRequestId('release'), operation: 'release', transferIds: [...transferIds]
      }).catch(() => undefined);
      const abort = () => { void release(); };
      options.signal?.addEventListener('abort', abort, { once: true });
      try {
        const audioTransferId = await uploadAudioBlob(audio, 'sampleTest', transferIds, options.signal);
        options.signal?.throwIfAborted();
        const message: LocalModelSampleTestRequest = {
          type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE,
          version: LOCAL_MODEL_OFFSCREEN_VERSION,
          target: 'background',
          requestId: nextRequestId('sampleTest'),
          operation: 'sampleTest',
          audioTrack: { trackId: 'test', source: 'selected-test', audioTransferId, mimeType: audio.type },
          maxDurationSeconds: options.maxDurationSeconds
        };
        const result = await request<LocalModelSampleTestResult>(message);
        options.signal?.throwIfAborted();
        return result;
      } finally {
        options.signal?.removeEventListener('abort', abort);
        if (transferIds.length) await release();
      }
    },

    async enhanceAudio(
      taskId: string,
      audioTracks: CapturedAudioTrack[],
      callbacks: LocalAudioEnhancementCallbacks
    ): Promise<AudioEnhancementResult> {
      const transferIds: string[] = [];
      const assertCurrent = () => {
        if (!callbacks.isCurrent()) throw new LocalModelBridgeError('enhanceAudio', 'stale-task', 'The task changed while denoising. Try again.');
      };
      try {
        assertCurrent();
        const message: LocalModelEnhanceAudioRequest = {
          type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE, version: LOCAL_MODEL_OFFSCREEN_VERSION,
          target: 'background', requestId: nextRequestId('enhanceAudio'), operation: 'enhanceAudio',
          taskId, audioTracks: await uploadCapturedAudioTracks(audioTracks, 'enhanceAudio', transferIds)
        };
        assertCurrent();
        let progressFailure: { error: unknown } | undefined;
        const unsubscribe = subscribeProgress((value) => {
          if (!isLocalModelEnhancementProgress(value, 'content', message) || !callbacks.isCurrent() || progressFailure) return;
          try {
            callbacks.onProgress?.(value.progress);
          } catch (error) {
            progressFailure = { error };
          }
        });
        let enhanced: LocalModelEnhanceAudioResult;
        try {
          enhanced = await request<LocalModelEnhanceAudioResult>(message);
        } finally {
          unsubscribe();
        }
        transferIds.push(...enhanced.tracks.map((track) => track.audioTransferId));
        assertCurrent();
        if (progressFailure) throw progressFailure.error;
        for (let trackIndex = 0; trackIndex < enhanced.tracks.length; trackIndex++) {
          const track = enhanced.tracks[trackIndex];
          assertCurrent();
          callbacks.onProgress?.({
            phase: 'transferring', trackId: track.trackId, trackIndex, trackCount: enhanced.tracks.length,
            completedChunks: 0, totalChunks: 0
          });
          for (let chunkIndex = 0; chunkIndex < track.chunkCount; chunkIndex++) {
            assertCurrent();
            const chunk = await request<AudioEnhancementChunk>({
              type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE, version: LOCAL_MODEL_OFFSCREEN_VERSION,
              target: 'background', requestId: nextRequestId('download'), operation: 'download',
              transferId: track.audioTransferId, chunkIndex
            });
            assertCurrent();
            if (chunk.trackId !== track.trackId || chunk.chunkCount !== track.chunkCount ||
              chunk.totalBytes !== track.totalBytes) throw new LocalModelBridgeError('enhanceAudio', 'invalid-response', 'Enhanced audio chunk metadata changed while streaming.');
            await callbacks.onAudioChunk(chunk);
          }
        }
        assertCurrent();
        return { ...enhanced, tracks: enhanced.tracks.map(({ audioTransferId: _transferId, ...metadata }) => metadata) };
      } finally {
        if (transferIds.length) await request({
          type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE, version: LOCAL_MODEL_OFFSCREEN_VERSION,
          target: 'background', requestId: nextRequestId('release'), operation: 'release', transferIds
        }).catch(() => undefined); // The host also expires retained transfers when a context disappears.
      }
    },

    async generateLocalL0Timing(
      settings: ExtensionSettings,
      job: TranscriptJob,
      audioTracks: CapturedAudioTrack[],
      callbacks?: L0TimingRequestCallbacks
    ): Promise<L0TimingReceipt> {
      const requestId = nextRequestId('timing');
      emitQueueStatus(callbacks, { requestId, status: 'preparing' });
      const transferIds: string[] = [];
      const disposeProgress = subscribeProgress(message => {
        if (!isLocalModelTimingProgress(message, 'content') ||
            message.requestId !== requestId || message.taskId !== job.jobId) return;
        try { callbacks?.onInferenceProgress?.(message.progress); } catch { /* Observational UI only. */ }
      });
      try {
        const message: LocalModelTimingRequest = {
          type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE,
          version: LOCAL_MODEL_OFFSCREEN_VERSION,
          target: 'background',
          requestId,
          operation: 'timing',
          settings,
          job,
          audioTracks: await uploadCapturedAudioTracks(audioTracks, 'timing', transferIds)
        };
        emitQueueStatus(callbacks, { requestId, status: 'running', position: 0, queuedCount: 0 });
        const result = await request<L0TimingReceipt>(message);
        emitQueueStatus(callbacks, { requestId, status: 'completed', position: 0, queuedCount: 0 });
        return result;
      } catch (error) {
        // A failure halfway through a multi-lane upload must not retain large orphaned buffers.
        if (transferIds.length) await request({
          type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE, version: LOCAL_MODEL_OFFSCREEN_VERSION, target: 'background',
          requestId: nextRequestId('release'), operation: 'release', transferIds
        }).catch(() => undefined);
        throw error;
      } finally {
        disposeProgress();
      }
    },

    /**
     * Prepares the task's Local draft text. Without audio the host reuses the encoder state retained from the timing
     * run and fails with 'draft-text-unavailable' when it has none; then send the Original audio. A `background` pass
     * fails with 'cancelled' when a timing, lookup, denoise or sample-test request supersedes it.
     */
    async requestLocalDraftText(
      settings: ExtensionSettings,
      job: TranscriptJob,
      audioTracks: CapturedAudioTrack[],
      options: { background: boolean; onProgress?: (progress: LocalInferenceProgress) => void }
    ): Promise<LocalDraftTextReceipt> {
      const requestId = nextRequestId('draftText');
      const taskId = buildCanonicalTaskIdentity(job);
      const transferIds: string[] = [];
      const disposeProgress = subscribeProgress(message => {
        if (!isLocalModelDraftTextProgress(message, 'content') ||
            message.requestId !== requestId || message.taskId !== taskId) return;
        try { options.onProgress?.(message.progress); } catch { /* Observational UI only. */ }
      });
      try {
        const message: LocalModelDraftTextRequest = {
          type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE,
          version: LOCAL_MODEL_OFFSCREEN_VERSION,
          target: 'background',
          requestId,
          operation: 'draftText',
          settings,
          job,
          taskId,
          audioTracks: await uploadCapturedAudioTracks(audioTracks, 'draftText', transferIds),
          background: options.background
        };
        return await request<LocalDraftTextReceipt>(message);
      } catch (error) {
        // A failure halfway through a multi-lane upload must not retain large orphaned buffers.
        if (transferIds.length) await request({
          type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE, version: LOCAL_MODEL_OFFSCREEN_VERSION, target: 'background',
          requestId: nextRequestId('release'), operation: 'release', transferIds
        }).catch(() => undefined);
        throw error;
      } finally {
        disposeProgress();
      }
    },

    /** Validated host cache read for this exact task identity; never captures or uploads audio. */
    async lookupLocalL0Timing(taskId: string): Promise<L0TimingReceipt | null> {
      const message: LocalModelLookupRequest = {
        type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE,
        version: LOCAL_MODEL_OFFSCREEN_VERSION,
        target: 'background',
        requestId: nextRequestId('lookup'),
        operation: 'lookup',
        taskId
      };
      return request<L0TimingReceipt | null>(message);
    },

    async generateLocalL0Draft(
      settings: ExtensionSettings,
      job: TranscriptJob
    ): Promise<L0DraftResponse> {
      const message: LocalModelDraftRequest = {
        type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE,
        version: LOCAL_MODEL_OFFSCREEN_VERSION,
        target: 'background',
        requestId: nextRequestId('draft'),
        operation: 'draft',
        settings,
        taskId: buildCanonicalTaskIdentity(job)
      };
      return request<L0DraftResponse>(message);
    },

    async generateLocalL0SegmentDraft(
      settings: ExtensionSettings,
      taskId: string,
      row: TranscriptRow,
      tracks: PreparedL0Track[]
    ): Promise<string> {
      const message: LocalModelSegmentRequest = {
        type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE,
        version: LOCAL_MODEL_OFFSCREEN_VERSION,
        target: 'background',
        requestId: nextRequestId('segment'),
        operation: 'segment',
        settings,
        taskId,
        row,
        tracks: await uploadPreparedTracks(tracks)
      };
      return request<string>(message);
    }
  };
}

const localModelClient = createLocalModelClient();

export const generateLocalL0Timing = localModelClient.generateLocalL0Timing;
export const lookupLocalL0Timing = localModelClient.lookupLocalL0Timing;
export const generateLocalL0Draft = localModelClient.generateLocalL0Draft;
export const requestLocalDraftText = localModelClient.requestLocalDraftText;
export const generateLocalL0SegmentDraft = localModelClient.generateLocalL0SegmentDraft;
export const enhanceLocalAudio = localModelClient.enhanceAudio;
export const testLocalModelSample = localModelClient.testLocalModelSample;

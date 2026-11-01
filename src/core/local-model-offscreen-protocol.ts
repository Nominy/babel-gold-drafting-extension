import { isAudioEnhancementProgress, type AudioEnhancementChunk, type AudioEnhancementProgress, type AudioEnhancementResult, type AudioEnhancementTrackMetadata } from '@nominy/babel-babel-runtime';
import type { LocalTranscriptResult } from './local-model-runtime';
import { buildCanonicalTaskIdentity } from './transcript';
import type {
  ExtensionSettings,
  L0DraftResponse,
  L0TimingTrack,
  LocalInferenceProgress,
  TranscriptJob,
  TranscriptRow
} from './types';

export const LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE = 'babel-gold-drafting:local-model-offscreen';
export const LOCAL_MODEL_OFFSCREEN_VERSION = 7 as const;
export const LOCAL_MODEL_AUDIO_CHUNK_BYTES = 512 * 1024;
/** Upload chunks acknowledged concurrently per transfer; bounds buffered base64 in flight. */
export const LOCAL_MODEL_UPLOAD_MAX_IN_FLIGHT_CHUNKS = 4;
export const LOCAL_MODEL_MAX_BUFFERED_AUDIO_BYTES = 512 * 1024 * 1024;
export const LOCAL_MODEL_AUDIO_TRANSFER_STALE_MS = 10 * 60 * 1000;

const LOCAL_MODEL_OPERATIONS = ['upload', 'timing', 'lookup', 'draft', 'segment', 'sampleTest', 'enhanceAudio', 'download', 'release'] as const;
export type LocalModelOperation = typeof LOCAL_MODEL_OPERATIONS[number];

/**
 * The content-facing result of Local timing: ownership identity and the lane
 * words content publishes. Model, ensemble and audio provenance stay in the
 * offscreen host, which drafts from its own cached timing.
 */
export interface L0TimingReceipt {
  taskId: string;
  tracks: Array<Pick<L0TimingTrack, 'lane' | 'tokens'>>;
}

export type LocalModelMessageTarget = 'background' | 'offscreen';

export interface WireCapturedAudioTrack {
  trackId: string;
  speakerKey?: string;
  trackLabel?: string;
  source: string;
  audioTransferId: string;
  mimeType: string;
  originalAudioTransferId?: string;
  originalMimeType?: string;
  originalSource?: string;
}

const BASE64_STRING_CHUNK_BYTES = 0x8000;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function base64DecodedLength(base64: string): number {
  if (base64.length === 0) return 0;
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return (base64.length / 4) * 3 - padding;
}

function isBoundedBase64Chunk(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    // Bound the string before the pattern scans it.
    value.length <= Math.ceil(LOCAL_MODEL_AUDIO_CHUNK_BYTES / 3) * 4 &&
    value.length % 4 === 0 &&
    BASE64_PATTERN.test(value) &&
    base64DecodedLength(value) <= LOCAL_MODEL_AUDIO_CHUNK_BYTES
  );
}

/**
 * Decoded size of chunk `chunkIndex` of a `totalBytes` transfer, or null for impossible geometry:
 * `chunkCount` covers every byte (an empty transfer is one empty chunk) and every chunk but the last
 * carries LOCAL_MODEL_AUDIO_CHUNK_BYTES. Shared by local-model and MAI uploads and enhanced downloads.
 */
export function audioChunkBytes(chunkIndex: unknown, chunkCount: unknown, totalBytes: unknown): number | null {
  if (!Number.isSafeInteger(chunkIndex) || !Number.isSafeInteger(totalBytes)) return null;
  const index = chunkIndex as number, total = totalBytes as number;
  return total >= 0 && chunkCount === Math.max(1, Math.ceil(total / LOCAL_MODEL_AUDIO_CHUNK_BYTES)) &&
    index >= 0 && index < chunkCount
    ? Math.min(LOCAL_MODEL_AUDIO_CHUNK_BYTES, total - index * LOCAL_MODEL_AUDIO_CHUNK_BYTES)
    : null;
}

/** A canonical base64 chunk whose decoded size matches its transfer geometry. */
export function isAudioChunk(value: { chunkIndex?: unknown; chunkCount?: unknown; totalBytes?: unknown; dataBase64?: unknown }): boolean {
  const expected = audioChunkBytes(value.chunkIndex, value.chunkCount, value.totalBytes);
  return expected !== null && isBoundedBase64Chunk(value.dataBase64) && base64DecodedLength(value.dataBase64) === expected;
}

export function encodeAudioChunk(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > LOCAL_MODEL_AUDIO_CHUNK_BYTES) {
    throw new TypeError(`Audio chunks must be Uint8Array values no larger than ${LOCAL_MODEL_AUDIO_CHUNK_BYTES} bytes.`);
  }
  const nativeEncoder = (bytes as Uint8Array & { toBase64?: () => string }).toBase64;
  if (typeof nativeEncoder === 'function') return nativeEncoder.call(bytes);
  if (typeof globalThis.btoa !== 'function') {
    throw new Error('This environment cannot encode base64 audio.');
  }
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += BASE64_STRING_CHUNK_BYTES) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + BASE64_STRING_CHUNK_BYTES)));
  }
  return globalThis.btoa(chunks.join(''));
}

export function decodeAudioChunk(base64: string): Uint8Array<ArrayBuffer> {
  if (!isBoundedBase64Chunk(base64)) {
    throw new TypeError(`Audio chunks must be valid base64 values no larger than ${LOCAL_MODEL_AUDIO_CHUNK_BYTES} bytes.`);
  }
  const nativeDecoder = (
    Uint8Array as typeof Uint8Array & { fromBase64?: (value: string) => Uint8Array }
  ).fromBase64;
  if (typeof nativeDecoder === 'function') return nativeDecoder(base64) as Uint8Array<ArrayBuffer>;
  if (typeof globalThis.atob !== 'function') {
    throw new Error('This environment cannot decode base64 audio.');
  }
  const binary = globalThis.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

interface LocalModelRequestBase {
  type: typeof LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE;
  version: typeof LOCAL_MODEL_OFFSCREEN_VERSION;
  target: LocalModelMessageTarget;
  requestId: string;
  operation: LocalModelOperation;
}

export interface LocalModelUploadRequest extends LocalModelRequestBase {
  operation: 'upload';
  transferId: string;
  chunkIndex: number;
  chunkCount: number;
  totalBytes: number;
  mimeType: string;
  dataBase64: string;
}

export interface LocalModelTimingRequest extends LocalModelRequestBase {
  operation: 'timing';
  settings: ExtensionSettings;
  job: TranscriptJob;
  audioTracks: WireCapturedAudioTrack[];
}

/** Read-only: returns the host's validated cached timing for this task, or null. */
export interface LocalModelLookupRequest extends LocalModelRequestBase {
  operation: 'lookup';
  taskId: string;
}

export interface LocalModelDraftRequest extends LocalModelRequestBase {
  operation: 'draft';
  taskId: string;
}

export interface LocalModelSegmentRequest extends LocalModelRequestBase {
  operation: 'segment';
  taskId: string;
  row: TranscriptRow;
}

/** Options-only hardware proof. The host admits the verified, not-yet-tested bundle. */
export interface LocalModelSampleTestRequest extends LocalModelRequestBase {
  operation: 'sampleTest';
  audioTrack: WireCapturedAudioTrack;
  maxDurationSeconds: number;
  requireTestedBundle?: boolean;
}

export type LocalModelSampleTestResult = LocalTranscriptResult;

export interface LocalModelEnhanceAudioRequest extends LocalModelRequestBase {
  operation: 'enhanceAudio';
  taskId: string;
  audioTracks: WireCapturedAudioTrack[];
}

export interface LocalModelDownloadRequest extends LocalModelRequestBase {
  operation: 'download';
  transferId: string;
  chunkIndex: number;
}

export interface LocalModelReleaseRequest extends LocalModelRequestBase {
  operation: 'release';
  transferIds: string[];
}

export type LocalModelOffscreenRequest =
  | LocalModelUploadRequest
  | LocalModelTimingRequest
  | LocalModelLookupRequest
  | LocalModelDraftRequest
  | LocalModelSegmentRequest
  | LocalModelSampleTestRequest
  | LocalModelEnhanceAudioRequest
  | LocalModelDownloadRequest
  | LocalModelReleaseRequest;

export interface LocalModelEnhancementProgressMessage {
  type: typeof LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE;
  version: typeof LOCAL_MODEL_OFFSCREEN_VERSION;
  target: 'background' | 'content';
  event: 'enhancement-progress';
  operation: 'enhanceAudio';
  requestId: string;
  taskId: string;
  progress: AudioEnhancementProgress;
}

export interface LocalModelTimingProgressMessage {
  type: typeof LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE;
  version: typeof LOCAL_MODEL_OFFSCREEN_VERSION;
  target: 'background' | 'content';
  event: 'timing-progress';
  operation: 'timing';
  requestId: string;
  taskId: string;
  progress: LocalInferenceProgress;
}

interface LocalModelResponseBase {
  type: typeof LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE;
  version: typeof LOCAL_MODEL_OFFSCREEN_VERSION;
  requestId: string;
  operation: LocalModelOperation;
}

export interface LocalModelUploadResult {
  transferId: string;
  /** Distinct chunks the host holds for this transfer, including this one. */
  receivedChunks: number;
  complete: boolean;
}

export interface LocalModelUploadSuccessResponse extends LocalModelResponseBase {
  ok: true;
  operation: 'upload';
  result: LocalModelUploadResult;
}

export interface LocalModelTimingSuccessResponse extends LocalModelResponseBase {
  ok: true;
  operation: 'timing';
  result: L0TimingReceipt;
}

export interface LocalModelLookupSuccessResponse extends LocalModelResponseBase {
  ok: true;
  operation: 'lookup';
  result: L0TimingReceipt | null;
}

export interface LocalModelDraftSuccessResponse extends LocalModelResponseBase {
  ok: true;
  operation: 'draft';
  result: L0DraftResponse;
}

export interface LocalModelSegmentSuccessResponse extends LocalModelResponseBase {
  ok: true;
  operation: 'segment';
  result: string;
}

export interface LocalModelSampleTestSuccessResponse extends LocalModelResponseBase {
  ok: true;
  operation: 'sampleTest';
  result: LocalModelSampleTestResult;
}

export interface LocalModelEnhancedTrack extends AudioEnhancementTrackMetadata {
  audioTransferId: string;
}

export interface LocalModelEnhanceAudioResult extends Omit<AudioEnhancementResult, 'tracks'> {
  tracks: LocalModelEnhancedTrack[];
}

export interface LocalModelEnhanceAudioSuccessResponse extends LocalModelResponseBase {
  ok: true;
  operation: 'enhanceAudio';
  result: LocalModelEnhanceAudioResult;
}

export interface LocalModelDownloadSuccessResponse extends LocalModelResponseBase {
  ok: true;
  operation: 'download';
  result: AudioEnhancementChunk;
}

export interface LocalModelReleaseSuccessResponse extends LocalModelResponseBase {
  ok: true;
  operation: 'release';
  result: { released: true };
}

export type LocalModelSuccessResponse =
  | LocalModelUploadSuccessResponse
  | LocalModelTimingSuccessResponse
  | LocalModelLookupSuccessResponse
  | LocalModelDraftSuccessResponse
  | LocalModelSegmentSuccessResponse
  | LocalModelSampleTestSuccessResponse
  | LocalModelEnhanceAudioSuccessResponse
  | LocalModelDownloadSuccessResponse
  | LocalModelReleaseSuccessResponse;

const LOCAL_MODEL_ERROR_CODES = ['invalid-request', 'offscreen-unavailable', 'inference-failed', 'timing-unavailable'] as const;
export type LocalModelErrorCode = typeof LOCAL_MODEL_ERROR_CODES[number];

export interface LocalModelFailureResponse extends LocalModelResponseBase {
  ok: false;
  error: {
    code: LocalModelErrorCode;
    name: string;
    message: string;
  };
}

export type LocalModelOffscreenResponse = LocalModelSuccessResponse | LocalModelFailureResponse;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isFiniteNumberOrNull(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function hasOnlyKeys(value: object, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

/** A word or row span: text with finite start/end seconds. */
function isTimedText(value: unknown): value is Record<string, unknown> & { text: string; startSeconds: number; endSeconds: number } {
  return isRecord(value) && typeof value.text === 'string' && isFiniteNumber(value.startSeconds) && isFiniteNumber(value.endSeconds);
}

function isTranscriptRow(value: unknown): value is TranscriptRow {
  if (!isRecord(value)) return false;
  return (
    typeof value.rowId === 'string' &&
    typeof value.speakerKey === 'string' &&
    isFiniteNumberOrNull(value.startSeconds) &&
    isFiniteNumberOrNull(value.endSeconds) &&
    typeof value.text === 'string' &&
    Number.isInteger(value.index)
  );
}

function isTranscriptJob(value: unknown): value is TranscriptJob {
  return (
    isRecord(value) &&
    typeof value.jobId === 'string' &&
    Array.isArray(value.rows) &&
    value.rows.every(isTranscriptRow)
  );
}

function isWireCapturedAudioTrack(value: unknown): value is WireCapturedAudioTrack {
  return (
    isRecord(value) &&
    !('blob' in value) &&
    !('audioDataUrl' in value) &&
    isNonEmptyString(value.trackId) &&
    (value.speakerKey === undefined || typeof value.speakerKey === 'string') &&
    (value.trackLabel === undefined || typeof value.trackLabel === 'string') &&
    typeof value.source === 'string' &&
    isNonEmptyString(value.audioTransferId) &&
    typeof value.mimeType === 'string' &&
    (value.originalAudioTransferId === undefined
      ? value.originalMimeType === undefined && value.originalSource === undefined
      : isNonEmptyString(value.originalAudioTransferId) &&
        typeof value.originalMimeType === 'string' && typeof value.originalSource === 'string')
  );
}

function isSettings(value: unknown): value is ExtensionSettings {
  return isRecord(value) && typeof value.localModelsEnabled === 'boolean';
}

function hasValidEnvelope(value: Record<string, unknown>): boolean {
  return (
    value.type === LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE &&
    value.version === LOCAL_MODEL_OFFSCREEN_VERSION &&
    (value.target === 'background' || value.target === 'offscreen') &&
    isNonEmptyString(value.requestId) &&
    (LOCAL_MODEL_OPERATIONS as readonly unknown[]).includes(value.operation)
  );
}

function isUploadRequest(value: Record<string, unknown>): value is Record<string, unknown> & LocalModelUploadRequest {
  // Chunks are index-addressed so the host can assemble pipelined uploads in order.
  return isNonEmptyString(value.transferId) && typeof value.mimeType === 'string' && isAudioChunk(value);
}

export function isLocalModelOffscreenRequest(
  value: unknown,
  target?: LocalModelMessageTarget
): value is LocalModelOffscreenRequest {
  if (!isRecord(value) || !hasValidEnvelope(value) || (target !== undefined && value.target !== target)) {
    return false;
  }
  if (value.operation === 'upload') return isUploadRequest(value);
  if (value.operation === 'release') return Array.isArray(value.transferIds) &&
    value.transferIds.length <= 64 && value.transferIds.every(isNonEmptyString);
  if (value.operation === 'download') return isNonEmptyString(value.transferId) &&
    Number.isSafeInteger(value.chunkIndex) && (value.chunkIndex as number) >= 0;
  if (value.operation === 'enhanceAudio') return isNonEmptyString(value.taskId) &&
    Array.isArray(value.audioTracks) && value.audioTracks.length > 0 && value.audioTracks.length <= 2 &&
    value.audioTracks.every(isWireCapturedAudioTrack) &&
    new Set(value.audioTracks.map((track) => track.trackId)).size === value.audioTracks.length;
  if (value.operation === 'lookup') return isNonEmptyString(value.taskId);
  if (value.operation === 'sampleTest') return isWireCapturedAudioTrack(value.audioTrack) &&
    value.audioTrack.originalAudioTransferId === undefined &&
    typeof value.maxDurationSeconds === 'number' && Number.isFinite(value.maxDurationSeconds) &&
    value.maxDurationSeconds > 0 && value.maxDurationSeconds <= 15 &&
    (value.requireTestedBundle === undefined || typeof value.requireTestedBundle === 'boolean');
  if (value.operation === 'segment') return isNonEmptyString(value.taskId) && isTranscriptRow(value.row);
  if (value.operation === 'draft') return isNonEmptyString(value.taskId) && !('audioTracks' in value);
  return (
    isSettings(value.settings) &&
    isTranscriptJob(value.job) &&
    Array.isArray(value.audioTracks) &&
    value.audioTracks.every(isWireCapturedAudioTrack)
  );
}

/** Shared progress-event envelope: offscreen → background → content. */
function isProgressEnvelope(value: unknown, event: string, operation: LocalModelOperation, target?: 'background' | 'content'): value is Record<string, unknown> {
  return isRecord(value) && value.type === LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE &&
    value.version === LOCAL_MODEL_OFFSCREEN_VERSION && value.event === event && value.operation === operation &&
    (value.target === 'background' || value.target === 'content') && (target === undefined || value.target === target) &&
    isNonEmptyString(value.requestId) && isNonEmptyString(value.taskId);
}

export function isLocalModelTimingProgress(
  value: unknown,
  target?: LocalModelTimingProgressMessage['target'],
  request?: LocalModelTimingRequest
): value is LocalModelTimingProgressMessage {
  if (!isProgressEnvelope(value, 'timing-progress', 'timing', target) || !isRecord(value.progress)) return false;
  const progress = value.progress;
  if (!isNonEmptyString(progress.phase) ||
      !Number.isSafeInteger(progress.completed) || (progress.completed as number) < 0 ||
      !Number.isSafeInteger(progress.total) || (progress.total as number) < 0 ||
      (progress.total as number) > 0 && (progress.completed as number) > (progress.total as number) ||
      ['lane', 'model', 'unit'].some(key => progress[key] !== undefined && typeof progress[key] !== 'string') ||
      ['window', 'batch', 'clip', 'frame'].some(key => progress[key] !== undefined &&
        (!Number.isSafeInteger(progress[key]) || (progress[key] as number) < 0))) return false;
  return !request || value.requestId === request.requestId && value.taskId === request.job.jobId;
}

export function isLocalModelEnhancementProgress(
  value: unknown,
  target?: LocalModelEnhancementProgressMessage['target'],
  request?: LocalModelEnhanceAudioRequest
): value is LocalModelEnhancementProgressMessage {
  if (!isProgressEnvelope(value, 'enhancement-progress', 'enhanceAudio', target) ||
    !hasOnlyKeys(value, ['type', 'version', 'target', 'event', 'operation', 'requestId', 'taskId', 'progress']) ||
    !isAudioEnhancementProgress(value.progress) ||
    !hasOnlyKeys(value.progress, ['phase', 'trackId', 'trackIndex', 'trackCount', 'completedChunks', 'totalChunks', 'backend', 'backendReason'])) {
    return false;
  }
  return request === undefined || (
    value.requestId === request.requestId && value.taskId === request.taskId &&
    value.progress.trackCount === request.audioTracks.length &&
    value.progress.trackId === request.audioTracks[value.progress.trackIndex]?.trackId
  );
}

function isTimingReceipt(value: unknown): value is L0TimingReceipt {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['taskId', 'tracks']) &&
    typeof value.taskId === 'string' &&
    Array.isArray(value.tracks) &&
    value.tracks.every((track) =>
      isRecord(track) &&
      hasOnlyKeys(track, ['lane', 'tokens']) &&
      typeof track.lane === 'string' &&
      Array.isArray(track.tokens) &&
      track.tokens.every((token) => isTimedText(token) && typeof token.id === 'string'))
  );
}

function isDraftResult(value: unknown): value is L0DraftResponse {
  return (
    isRecord(value) &&
    Array.isArray(value.rows) &&
    isRecord(value.summary) &&
    isRecord(value.models) &&
    value.rows.every((row) => isTimedText(row) && typeof row.id === 'string' && typeof row.lane === 'string')
  );
}

export function isLocalModelOffscreenResponse(
  value: unknown,
  request: LocalModelOffscreenRequest
): value is LocalModelOffscreenResponse {
  if (!isRecord(value)) return false;
  if (
    value.type !== LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE ||
    value.version !== LOCAL_MODEL_OFFSCREEN_VERSION ||
    value.requestId !== request.requestId ||
    value.operation !== request.operation ||
    typeof value.ok !== 'boolean'
  ) {
    return false;
  }
  if (!value.ok) {
    return (
      isRecord(value.error) &&
      (LOCAL_MODEL_ERROR_CODES as readonly unknown[]).includes(value.error.code) &&
      typeof value.error.name === 'string' &&
      isNonEmptyString(value.error.message)
    );
  }
  if (request.operation === 'upload') {
    return (
      isRecord(value.result) &&
      value.result.transferId === request.transferId &&
      Number.isSafeInteger(value.result.receivedChunks) &&
      (value.result.receivedChunks as number) >= 1 &&
      (value.result.receivedChunks as number) <= request.chunkCount &&
      value.result.complete === (value.result.receivedChunks === request.chunkCount)
    );
  }
  if (request.operation === 'release') return isRecord(value.result) && value.result.released === true;
  if (request.operation === 'download') {
    const chunk = value.result;
    return isRecord(chunk) && chunk.type === 'audio-chunk' && typeof chunk.trackId === 'string' &&
      chunk.chunkIndex === request.chunkIndex && (chunk.totalBytes as number) > 0 && isAudioChunk(chunk);
  }
  if (request.operation === 'enhanceAudio') {
    const result = value.result;
    return isRecord(result) && result.ok === true && (result.provider === 'browser-local' || result.provider === 'swarm') &&
      hasOnlyKeys(value, ['type', 'version', 'requestId', 'operation', 'ok', 'result']) &&
      result.taskId === request.taskId && isNonEmptyString(result.model) && isSha256Hex(result.modelSha256) &&
      hasOnlyKeys(result, ['ok', 'provider', 'taskId', 'model', 'modelSha256', 'tracks', 'cacheStatus', 'cacheMessage']) &&
      (result.cacheStatus === undefined || result.cacheStatus === 'hit' || result.cacheStatus === 'stored' || result.cacheStatus === 'unavailable') &&
      // Exactly an unavailable cache carries its non-blank reason.
      (result.cacheStatus === 'unavailable'
        ? typeof result.cacheMessage === 'string' && result.cacheMessage.trim().length > 0
        : result.cacheMessage === undefined) &&
      Array.isArray(result.tracks) && result.tracks.length === request.audioTracks.length &&
      result.tracks.every((track, index) => isRecord(track) && track.trackId === request.audioTracks[index].trackId &&
        hasOnlyKeys(track, ['trackId', 'speakerKey', 'trackLabel', 'mimeType', 'sampleRate', 'frameCount', 'sourceSha256', 'wavSha256', 'totalBytes', 'chunkCount', 'audioTransferId']) &&
        typeof track.speakerKey === 'string' && typeof track.trackLabel === 'string' && track.mimeType === 'audio/wav' &&
        Number.isSafeInteger(track.sampleRate) && (track.sampleRate as number) > 0 &&
        Number.isSafeInteger(track.frameCount) && (track.frameCount as number) > 0 &&
        isSha256Hex(track.sourceSha256) && isSha256Hex(track.wavSha256) &&
        track.totalBytes === 44 + (track.frameCount as number) * 2 &&
        track.chunkCount === Math.ceil((track.totalBytes as number) / LOCAL_MODEL_AUDIO_CHUNK_BYTES) &&
        isNonEmptyString(track.audioTransferId));
  }
  if (request.operation === 'sampleTest') {
    // Options validates the complete current-bundle execution proof before marking it tested.
    const result = value.result;
    return isRecord(result) && typeof result.text === 'string' &&
      isFiniteNumber(result.durationSeconds) &&
      result.durationSeconds >= 0 && result.durationSeconds <= request.maxDurationSeconds &&
      Array.isArray(result.tokens) && result.tokens.every(token => isTimedText(token) &&
        token.startSeconds >= 0 && token.endSeconds >= token.startSeconds);
  }
  if (request.operation === 'timing') {
    return isTimingReceipt(value.result) && value.result.taskId === buildCanonicalTaskIdentity(request.job);
  }
  if (request.operation === 'lookup') {
    return value.result === null || (isTimingReceipt(value.result) && value.result.taskId === request.taskId);
  }
  if (request.operation === 'draft') return isDraftResult(value.result);
  return typeof value.result === 'string';
}

export function toOffscreenRequest(request: LocalModelOffscreenRequest): LocalModelOffscreenRequest {
  return { ...request, target: 'offscreen' };
}

export function createLocalModelFailure(
  request: Pick<LocalModelOffscreenRequest, 'requestId' | 'operation'>,
  code: LocalModelErrorCode,
  error: unknown
): LocalModelFailureResponse {
  const source = error instanceof Error ? error : new Error(String(error));
  return {
    type: LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE,
    version: LOCAL_MODEL_OFFSCREEN_VERSION,
    requestId: request.requestId,
    operation: request.operation,
    ok: false,
    error: {
      code,
      name: source.name || 'Error',
      message: source.message || String(error)
    }
  };
}

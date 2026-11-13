import { isAudioEnhancementProgress, type AudioEnhancementChunk, type AudioEnhancementProgress, type AudioEnhancementResult, type AudioEnhancementTrackMetadata } from '@nominy/babel-babel-runtime';
import type { LocalTranscriptResult } from '@nominy/babel-inference-runtime/types';
import type { ExtensionSettings, TranscriptJob, TranscriptRow } from './types';
import { isMultiPeerMode, isSpeakerLaneFieldName, MAX_SPEAKER_LANES, type MultiPeerMode, type L0DraftResponse, type L0TimingTrack, type LocalInferenceProgress } from '@nominy/babel-inference-core/contracts';

export const LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE = 'babel-gold-drafting:local-model-offscreen';
export const LOCAL_MODEL_OFFSCREEN_VERSION = 7 as const;
export const LOCAL_MODEL_AUDIO_CHUNK_BYTES = 512 * 1024;
/** Upload chunks acknowledged concurrently per transfer; bounds buffered base64 in flight. */
export const LOCAL_MODEL_UPLOAD_MAX_IN_FLIGHT_CHUNKS = 4;
export const LOCAL_MODEL_MAX_BUFFERED_AUDIO_BYTES = 512 * 1024 * 1024;
export const LOCAL_MODEL_AUDIO_TRANSFER_STALE_MS = 10 * 60 * 1000;
export type LocalModelOperation = 'upload' | 'timing' | 'draftText' | 'lookup' | 'draft' | 'segment' | 'sampleTest' | 'enhanceAudio' | 'download' | 'release';

/**
 * The content-facing result of Local timing: ownership identity and the lane
 * words content publishes, plus deployment-tier warning flags. Full model,
 * e2e decode and audio provenance stay in the offscreen host.
 */
export interface L0TimingReceipt {
  taskId: string;
  tracks: Array<Pick<L0TimingTrack, 'lane' | 'tokens'>>;
  validation?: { validationOnly: boolean; strictNumericPass: boolean; productionApproved: boolean };
  /** The peer rule of a 3+ lane timing (timingPeerRule); absent for one or two lanes. */
  multiPeer?: MultiPeerMode;
}

/**
 * Content-facing result of a Local draft-text pass: the full LLM rows stay in the offscreen host, which renders them
 * for 'draft' and 'segment'. `mode` 'ctc' means Draft renders the timing words directly and no pass ran.
 */
export interface LocalDraftTextReceipt {
  taskId: string;
  mode: 'llm' | 'ctc';
}

export type LocalModelMessageTarget = 'background' | 'offscreen';

export interface WireCapturedAudioTrack {
  trackId: string;
  speakerKey?: string;
  trackLabel?: string;
  source: string;
  audioTransferId: string;
  mimeType: string;
  /** Present when the transferred audio is the original (unenhanced) lane recording that Local timing decodes. */
  originalSource?: string;
}

export interface WirePreparedL0Track {
  lane: string;
  fieldName: `audio:${number}`;
  audio: WireCapturedAudioTrack;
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
    value.length % 4 === 0 &&
    BASE64_PATTERN.test(value) &&
    base64DecodedLength(value) <= LOCAL_MODEL_AUDIO_CHUNK_BYTES
  );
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

/**
 * Prepares the LLM draft text of a task whose Local timing exists. `audioTracks` may be empty: the host then reuses
 * the encoder state retained from the timing run and answers 'draft-text-unavailable' when it has none. A
 * `background` pass is aborted ('cancelled') by any later timing, lookup, denoise or sample-test request so it never
 * delays new timestamps or work the user asked for.
 */
export interface LocalModelDraftTextRequest extends LocalModelRequestBase {
  operation: 'draftText';
  settings: ExtensionSettings;
  job: TranscriptJob;
  taskId: string;
  audioTracks: WireCapturedAudioTrack[];
  background: boolean;
}

export interface LocalModelDraftRequest extends LocalModelRequestBase {
  operation: 'draft';
  settings: ExtensionSettings;
  taskId: string;
}

export interface LocalModelSegmentRequest extends LocalModelRequestBase {
  operation: 'segment';
  settings: ExtensionSettings;
  taskId: string;
  row: TranscriptRow;
  tracks: WirePreparedL0Track[];
}

/** Options-only hardware proof. The host admits the verified, not-yet-tested bundle. */
export interface LocalModelSampleTestRequest extends LocalModelRequestBase {
  operation: 'sampleTest';
  audioTrack: WireCapturedAudioTrack;
  maxDurationSeconds: number;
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
  | LocalModelDraftTextRequest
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

/** Same progress shape as timing: 'row-llm' (generated tokens, clip = 1-based row), 'row-text' (learned rows per
 * lane), plus encoder/segmentation phases when the pass must re-encode the audio. */
export interface LocalModelDraftTextProgressMessage {
  type: typeof LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE;
  version: typeof LOCAL_MODEL_OFFSCREEN_VERSION;
  target: 'background' | 'content';
  event: 'draft-text-progress';
  operation: 'draftText';
  requestId: string;
  taskId: string;
  progress: LocalInferenceProgress;
}

export type LocalModelInferenceProgressMessage = LocalModelTimingProgressMessage | LocalModelDraftTextProgressMessage;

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

export interface LocalModelDraftTextSuccessResponse extends LocalModelResponseBase {
  ok: true;
  operation: 'draftText';
  result: LocalDraftTextReceipt;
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
  | LocalModelDraftTextSuccessResponse
  | LocalModelLookupSuccessResponse
  | LocalModelDraftSuccessResponse
  | LocalModelSegmentSuccessResponse
  | LocalModelSampleTestSuccessResponse
  | LocalModelEnhanceAudioSuccessResponse
  | LocalModelDownloadSuccessResponse
  | LocalModelReleaseSuccessResponse;

/**
 * 'draft-text-unavailable': Local Draft needs an LLM draft-text pass first, or a draft-text pass has neither retained
 * encoder state nor audio. 'cancelled': a background draft-text pass gave way to a newer timing, lookup, denoise or
 * sample-test request.
 */
export type LocalModelErrorCode = 'invalid-request' | 'offscreen-unavailable' | 'inference-failed' | 'timing-unavailable' |
  'draft-text-unavailable' | 'cancelled';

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

function isFiniteNumberOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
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
    value.rows.every(isTranscriptRow) &&
    (value.speakerLanes === undefined || Array.isArray(value.speakerLanes) &&
      value.speakerLanes.length <= MAX_SPEAKER_LANES && value.speakerLanes.every((lane) => typeof lane === 'string' && lane.length > 0))
  );
}

function isWireCapturedAudioTrack(value: unknown): value is WireCapturedAudioTrack {
  return (
    isRecord(value) &&
    !('blob' in value) &&
    !('audioDataUrl' in value) &&
    typeof value.trackId === 'string' && value.trackId.length > 0 &&
    (value.speakerKey === undefined || typeof value.speakerKey === 'string') &&
    (value.trackLabel === undefined || typeof value.trackLabel === 'string') &&
    typeof value.source === 'string' &&
    typeof value.audioTransferId === 'string' &&
    value.audioTransferId.length > 0 &&
    typeof value.mimeType === 'string' &&
    (value.originalSource === undefined || typeof value.originalSource === 'string' && value.originalSource.length > 0)
  );
}

function isWirePreparedTrack(value: unknown): value is WirePreparedL0Track {
  return (
    isRecord(value) &&
    typeof value.lane === 'string' &&
    isSpeakerLaneFieldName(value.fieldName) &&
    isWireCapturedAudioTrack(value.audio)
  );
}

function isSettings(value: unknown): value is ExtensionSettings {
  return isRecord(value) && (value.executionLocation === 'local' || value.executionLocation === 'remote') &&
    typeof value.llmRefinementEnabled === 'boolean';
}

function hasValidEnvelope(value: Record<string, unknown>): boolean {
  return (
    value.type === LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE &&
    value.version === LOCAL_MODEL_OFFSCREEN_VERSION &&
    (value.target === 'background' || value.target === 'offscreen') &&
    typeof value.requestId === 'string' &&
    value.requestId.length > 0 &&
    (value.operation === 'upload' ||
      value.operation === 'timing' ||
      value.operation === 'draftText' ||
      value.operation === 'lookup' ||
      value.operation === 'draft' ||
      value.operation === 'segment' ||
      value.operation === 'sampleTest' ||
      value.operation === 'enhanceAudio' ||
      value.operation === 'download' ||
      value.operation === 'release')
  );
}

function isUploadRequest(value: Record<string, unknown>): value is Record<string, unknown> & LocalModelUploadRequest {
  if (
    typeof value.transferId !== 'string' ||
    value.transferId.length === 0 ||
    !Number.isInteger(value.chunkIndex) ||
    !Number.isInteger(value.chunkCount) ||
    !Number.isSafeInteger(value.totalBytes) ||
    typeof value.mimeType !== 'string' ||
    !isBoundedBase64Chunk(value.dataBase64)
  ) {
    return false;
  }
  const chunkIndex = value.chunkIndex as number;
  const chunkCount = value.chunkCount as number;
  const totalBytes = value.totalBytes as number;
  const decodedBytes = base64DecodedLength(value.dataBase64);
  // Chunks are index-addressed so the host can assemble pipelined uploads in
  // order; every chunk but the last carries exactly LOCAL_MODEL_AUDIO_CHUNK_BYTES.
  return (
    chunkIndex >= 0 &&
    chunkIndex < chunkCount &&
    totalBytes >= 0 &&
    chunkCount === Math.max(1, Math.ceil(totalBytes / LOCAL_MODEL_AUDIO_CHUNK_BYTES)) &&
    decodedBytes === Math.min(LOCAL_MODEL_AUDIO_CHUNK_BYTES, totalBytes - chunkIndex * LOCAL_MODEL_AUDIO_CHUNK_BYTES)
  );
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
    value.transferIds.length <= 64 && value.transferIds.every((id) => typeof id === 'string' && id.length > 0);
  if (value.operation === 'download') return typeof value.transferId === 'string' && value.transferId.length > 0 &&
    Number.isSafeInteger(value.chunkIndex) && (value.chunkIndex as number) >= 0;
  if (value.operation === 'enhanceAudio') return typeof value.taskId === 'string' && value.taskId.length > 0 &&
    Array.isArray(value.audioTracks) && value.audioTracks.length > 0 && value.audioTracks.length <= MAX_SPEAKER_LANES &&
    value.audioTracks.every(isWireCapturedAudioTrack) &&
    new Set(value.audioTracks.map((track) => track.trackId)).size === value.audioTracks.length;
  if (value.operation === 'lookup') return typeof value.taskId === 'string' && value.taskId.length > 0;
  if (value.operation === 'sampleTest') return isWireCapturedAudioTrack(value.audioTrack) &&
    value.audioTrack.originalSource === undefined &&
    typeof value.maxDurationSeconds === 'number' && Number.isFinite(value.maxDurationSeconds) &&
    value.maxDurationSeconds > 0 && value.maxDurationSeconds <= 15;
  if (!isSettings(value.settings)) return false;
  if (value.operation === 'segment') {
    return (
      typeof value.taskId === 'string' &&
      value.taskId.length > 0 &&
      isTranscriptRow(value.row) &&
      Array.isArray(value.tracks) &&
      value.tracks.every(isWirePreparedTrack)
    );
  }
  if (value.operation === 'draft') {
    return typeof value.taskId === 'string' && value.taskId.length > 0 && !('audioTracks' in value);
  }
  if (value.operation === 'draftText') {
    return typeof value.taskId === 'string' && value.taskId.length > 0 && typeof value.background === 'boolean' &&
      isTranscriptJob(value.job) && Array.isArray(value.audioTracks) && value.audioTracks.length <= MAX_SPEAKER_LANES &&
      value.audioTracks.every(isWireCapturedAudioTrack);
  }
  return (
    isTranscriptJob(value.job) &&
    Array.isArray(value.audioTracks) &&
    value.audioTracks.every(isWireCapturedAudioTrack)
  );
}

function isInferenceProgress(value: unknown, event: LocalModelInferenceProgressMessage['event'],
  operation: LocalModelInferenceProgressMessage['operation'], target?: LocalModelInferenceProgressMessage['target']): boolean {
  if (!isRecord(value) || value.type !== LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE ||
      value.version !== LOCAL_MODEL_OFFSCREEN_VERSION || value.event !== event ||
      value.operation !== operation || (value.target !== 'background' && value.target !== 'content') ||
      target !== undefined && value.target !== target ||
      typeof value.requestId !== 'string' || !value.requestId || typeof value.taskId !== 'string' || !value.taskId ||
      !isRecord(value.progress)) return false;
  const progress = value.progress;
  return !(typeof progress.phase !== 'string' || !progress.phase ||
      !Number.isSafeInteger(progress.completed) || (progress.completed as number) < 0 ||
      !Number.isSafeInteger(progress.total) || (progress.total as number) < 0 ||
      (progress.total as number) > 0 && (progress.completed as number) > (progress.total as number) ||
      ['lane', 'model', 'unit'].some(key => progress[key] !== undefined && typeof progress[key] !== 'string') ||
      ['validationOnly', 'strictNumericPass'].some(key => progress[key] !== undefined && typeof progress[key] !== 'boolean') ||
      ['window', 'batch', 'clip', 'frame'].some(key => progress[key] !== undefined &&
        (!Number.isSafeInteger(progress[key]) || (progress[key] as number) < 0)));
}

export function isLocalModelTimingProgress(
  value: unknown,
  target?: LocalModelTimingProgressMessage['target'],
  request?: LocalModelTimingRequest
): value is LocalModelTimingProgressMessage {
  if (!isInferenceProgress(value, 'timing-progress', 'timing', target)) return false;
  const message = value as LocalModelTimingProgressMessage;
  return !request || message.requestId === request.requestId && message.taskId === request.job.jobId;
}

export function isLocalModelDraftTextProgress(
  value: unknown,
  target?: LocalModelDraftTextProgressMessage['target'],
  request?: LocalModelDraftTextRequest
): value is LocalModelDraftTextProgressMessage {
  if (!isInferenceProgress(value, 'draft-text-progress', 'draftText', target)) return false;
  const message = value as LocalModelDraftTextProgressMessage;
  return !request || message.requestId === request.requestId && message.taskId === request.taskId;
}

export function isLocalModelEnhancementProgress(
  value: unknown,
  target?: LocalModelEnhancementProgressMessage['target'],
  request?: LocalModelEnhanceAudioRequest
): value is LocalModelEnhancementProgressMessage {
  if (!isRecord(value) || value.type !== LOCAL_MODEL_OFFSCREEN_MESSAGE_TYPE ||
    value.version !== LOCAL_MODEL_OFFSCREEN_VERSION || value.event !== 'enhancement-progress' ||
    value.operation !== 'enhanceAudio' || (value.target !== 'background' && value.target !== 'content') ||
    (target !== undefined && value.target !== target) ||
    typeof value.requestId !== 'string' || !value.requestId ||
    typeof value.taskId !== 'string' || !value.taskId ||
    Object.keys(value).some((key) => !['type', 'version', 'target', 'event', 'operation', 'requestId', 'taskId', 'progress'].includes(key)) ||
    !isAudioEnhancementProgress(value.progress) ||
    Object.keys(value.progress).some((key) => !['phase', 'trackId', 'trackIndex', 'trackCount', 'completedChunks', 'totalChunks', 'backend', 'backendReason'].includes(key))) {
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
    Object.keys(value).every((key) => key === 'taskId' || key === 'tracks' || key === 'validation' || key === 'multiPeer') &&
    (value.multiPeer === undefined || isMultiPeerMode(value.multiPeer) && Array.isArray(value.tracks) && value.tracks.length > 2) &&
    (value.validation === undefined || isRecord(value.validation) &&
      Object.keys(value.validation).every(key => ['validationOnly', 'strictNumericPass', 'productionApproved'].includes(key)) &&
      typeof value.validation.validationOnly === 'boolean' && typeof value.validation.strictNumericPass === 'boolean' &&
      typeof value.validation.productionApproved === 'boolean' && value.validation.validationOnly !== value.validation.productionApproved) &&
    typeof value.taskId === 'string' &&
    Array.isArray(value.tracks) &&
    value.tracks.every(
      (track) =>
        isRecord(track) &&
        Object.keys(track).every((key) => key === 'lane' || key === 'tokens') &&
        typeof track.lane === 'string' &&
        Array.isArray(track.tokens) &&
        track.tokens.every(
          (token) =>
            isRecord(token) &&
            typeof token.id === 'string' &&
            typeof token.text === 'string' &&
            typeof token.startSeconds === 'number' &&
            Number.isFinite(token.startSeconds) &&
            typeof token.endSeconds === 'number' &&
            Number.isFinite(token.endSeconds)
        )
    )
  );
}

function isDraftResult(value: unknown): value is L0DraftResponse {
  if (
    !isRecord(value) ||
    !Array.isArray(value.rows) ||
    !isRecord(value.summary) ||
    !isRecord(value.models)
  ) {
    return false;
  }
  return value.rows.every(
    (row) =>
      isRecord(row) &&
      typeof row.id === 'string' &&
      typeof row.lane === 'string' &&
      typeof row.startSeconds === 'number' &&
      Number.isFinite(row.startSeconds) &&
      typeof row.endSeconds === 'number' &&
      Number.isFinite(row.endSeconds) &&
      typeof row.text === 'string'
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
      (value.error.code === 'invalid-request' ||
        value.error.code === 'offscreen-unavailable' ||
        value.error.code === 'timing-unavailable' ||
        value.error.code === 'draft-text-unavailable' ||
        value.error.code === 'cancelled' ||
        value.error.code === 'inference-failed') &&
      typeof value.error.name === 'string' &&
      typeof value.error.message === 'string' &&
      value.error.message.length > 0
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
      chunk.chunkIndex === request.chunkIndex && Number.isSafeInteger(chunk.chunkCount) &&
      Number.isSafeInteger(chunk.totalBytes) && (chunk.totalBytes as number) > 0 &&
      chunk.chunkCount === Math.ceil((chunk.totalBytes as number) / LOCAL_MODEL_AUDIO_CHUNK_BYTES) &&
      (chunk.chunkCount as number) > request.chunkIndex && isBoundedBase64Chunk(chunk.dataBase64) &&
      base64DecodedLength(chunk.dataBase64) === Math.min(LOCAL_MODEL_AUDIO_CHUNK_BYTES,
        (chunk.totalBytes as number) - request.chunkIndex * LOCAL_MODEL_AUDIO_CHUNK_BYTES);
  }
  if (request.operation === 'enhanceAudio') {
    const result = value.result;
    return isRecord(result) && result.ok === true && (result.provider === 'browser-local' || result.provider === 'swarm') &&
      Object.keys(value).every((key) => ['type', 'version', 'requestId', 'operation', 'ok', 'result'].includes(key)) &&
      result.taskId === request.taskId && typeof result.model === 'string' && result.model.length > 0 &&
      Object.keys(result).every((key) => ['ok', 'provider', 'taskId', 'model', 'modelSha256', 'tracks', 'cacheStatus', 'cacheMessage'].includes(key)) &&
      (result.cacheStatus === undefined || result.cacheStatus === 'hit' || result.cacheStatus === 'stored' || result.cacheStatus === 'unavailable') &&
      (result.cacheMessage === undefined || typeof result.cacheMessage === 'string' && result.cacheMessage.trim().length > 0) &&
      (result.cacheMessage === undefined || result.cacheStatus === 'unavailable') &&
      (result.cacheStatus !== 'unavailable' || typeof result.cacheMessage === 'string' && result.cacheMessage.trim().length > 0) &&
      Array.isArray(result.tracks) && result.tracks.length === request.audioTracks.length &&
      result.tracks.every((track, index) => isRecord(track) && track.trackId === request.audioTracks[index].trackId &&
        Object.keys(track).every((key) => ['trackId', 'speakerKey', 'trackLabel', 'mimeType', 'sampleRate', 'frameCount', 'sourceSha256', 'wavSha256', 'totalBytes', 'chunkCount', 'audioTransferId'].includes(key)) &&
        typeof track.speakerKey === 'string' && typeof track.trackLabel === 'string' && track.mimeType === 'audio/wav' &&
        Number.isSafeInteger(track.sampleRate) && (track.sampleRate as number) > 0 &&
        Number.isSafeInteger(track.frameCount) && (track.frameCount as number) > 0 &&
        typeof track.sourceSha256 === 'string' && /^[a-f0-9]{64}$/.test(track.sourceSha256) &&
        typeof track.wavSha256 === 'string' && /^[a-f0-9]{64}$/.test(track.wavSha256) &&
        track.totalBytes === 44 + (track.frameCount as number) * 2 &&
        track.chunkCount === Math.ceil((track.totalBytes as number) / LOCAL_MODEL_AUDIO_CHUNK_BYTES) &&
        typeof track.audioTransferId === 'string' && track.audioTransferId.length > 0);
  }
  if (request.operation === 'sampleTest') {
    const result = value.result;
    return isRecord(result) && typeof result.text === 'string' &&
      typeof result.durationSeconds === 'number' && Number.isFinite(result.durationSeconds) &&
      result.durationSeconds >= 0 && result.durationSeconds <= request.maxDurationSeconds &&
      Array.isArray(result.tokens) && result.tokens.every(token => isRecord(token) &&
        typeof token.text === 'string' && typeof token.startSeconds === 'number' &&
        Number.isFinite(token.startSeconds) && typeof token.endSeconds === 'number' &&
        Number.isFinite(token.endSeconds) && token.startSeconds >= 0 &&
        token.endSeconds >= token.startSeconds);
    // Options validates the complete current-bundle execution proof before marking it tested.
  }
  if (request.operation === 'timing') return isTimingReceipt(value.result);
  if (request.operation === 'draftText') {
    return isRecord(value.result) && Object.keys(value.result).every(key => key === 'taskId' || key === 'mode') &&
      value.result.taskId === request.taskId && (value.result.mode === 'llm' || value.result.mode === 'ctc');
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

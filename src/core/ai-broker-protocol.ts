import type { AudioEnhancementChunk, AudioEnhancementProgress, AudioEnhancementResult } from '@nominy/babel-babel-runtime';
import type {
  AiBrokerProvider,
  BrokerRedistributionGroup,
  BrokerRedistributeTextResult,
  BrokerTranscriptSegment,
  TranscriptRow
} from './types';

export const AI_BROKER_EXTERNAL_MESSAGE_TYPE = 'babel-gold-drafting:ai-broker';
export const AI_BROKER_INTERNAL_MESSAGE_TYPE = 'babel-gold-drafting:ai-broker-tab-request';
export const AI_BROKER_PORT_NAME = 'babel-gold-drafting:ai-broker-port';
export const AI_BROKER_INTERNAL_PORT_NAME = 'babel-gold-drafting:ai-broker-tab-port';
export const AI_BROKER_EXTENSION_ID_ATTR = 'data-babel-gold-drafting-extension-id';

export type AiBrokerOperation = 'ping' | 'transcribeSegment' | 'transcribeSegmentL0' | 'redistributeText' | 'enhanceAudio';

export interface AiBrokerBaseRequest {
  type: typeof AI_BROKER_EXTERNAL_MESSAGE_TYPE;
  version: 1;
  operation: AiBrokerOperation;
  requestId?: string;
}

export interface AiBrokerPingRequest extends AiBrokerBaseRequest {
  operation: 'ping';
}

export interface AiBrokerTranscribeSegmentRequest extends AiBrokerBaseRequest {
  operation: 'transcribeSegment';
  segment: BrokerTranscriptSegment;
}

export interface AiBrokerTranscribeSegmentL0Request extends AiBrokerBaseRequest {
  operation: 'transcribeSegmentL0';
  taskId: string;
  row: TranscriptRow;
}

export interface AiBrokerRedistributeTextRequest extends AiBrokerBaseRequest {
  operation: 'redistributeText';
  groups: BrokerRedistributionGroup[];
}


export interface AiBrokerEnhanceAudioRequest extends AiBrokerBaseRequest {
  operation: 'enhanceAudio';
  /** Native reviewActionId; audio is captured by Gold, never accepted from Helper. */
  taskId: string;
}
export type AiBrokerExternalRequest =
  | AiBrokerPingRequest
  | AiBrokerTranscribeSegmentRequest
  | AiBrokerTranscribeSegmentL0Request
  | AiBrokerRedistributeTextRequest
  | AiBrokerEnhanceAudioRequest;

type AiBrokerInternalRequestFor<T> = T extends AiBrokerExternalRequest ? Omit<T, 'type'> & {
  type: typeof AI_BROKER_INTERNAL_MESSAGE_TYPE;
} : never;

export type AiBrokerInternalRequest = AiBrokerInternalRequestFor<AiBrokerExternalRequest>;

export interface AiBrokerPingResponse {
  ok: true;
  provider: AiBrokerProvider;
  remoteConfigured: boolean;
  capabilities: {
    transcribeSegment: boolean;
    transcribeSegmentL0: boolean;
    redistributeText: boolean;
    enhanceAudio: boolean;
  };
}

export interface AiBrokerTranscribeSegmentResponse {
  ok: true;
  provider: 'remote-openrouter' | 'browser-local';
  text: string;
  model: string;
}


export interface AiBrokerTranscribeSegmentL0Response {
  ok: true;
  provider: 'local-l0' | 'remote-openrouter';
  result: {
    text: string;
  };
}
export interface AiBrokerRedistributeTextResponse {
  ok: true;
  provider: 'remote-openrouter';
  results: BrokerRedistributeTextResult[];
  model: string;
}

export interface AiBrokerUnavailableResponse {
  ok: false;
  reason:
    | 'invalid-request'
    | 'unsupported-operation'
    | 'provider-local-gemini-nano'
    | 'remote-not-configured'
    | 'local-models-unavailable'
    | 'stale-task'
    | 'missing-tab'
    | 'tab-broker-unavailable'
    | 'broker-error';
  message?: string;
  fallbackAllowed: boolean;
}

export type AiBrokerResponse =
  | AiBrokerPingResponse
  | AiBrokerTranscribeSegmentResponse
  | AiBrokerTranscribeSegmentL0Response
  | AiBrokerRedistributeTextResponse
  | AudioEnhancementResult
  | AiBrokerUnavailableResponse;

export interface AiBrokerPortEventMessage {
  type: 'event';
  event: 'capturing-audio' | 'calling-backend' | 'backend-waiting' | 'accepted';
  operation: AiBrokerOperation;
  message?: string;
  elapsedMs?: number;
}

export interface AiBrokerEnhancementProgressEventMessage {
  type: 'event';
  event: 'enhancement-progress';
  operation: 'enhanceAudio';
  progress: AudioEnhancementProgress;
  message?: string;
}

export interface AiBrokerPortResultMessage {
  type: 'result';
  response: AiBrokerResponse;
}

export interface AiBrokerPortErrorMessage {
  type: 'error';
  response: AiBrokerUnavailableResponse;
}

export type AiBrokerPortMessage =
  | AiBrokerPortEventMessage
  | AiBrokerEnhancementProgressEventMessage
  | AudioEnhancementChunk
  | AiBrokerPortResultMessage
  | AiBrokerPortErrorMessage;

export function shouldUseRemoteBroker(provider: AiBrokerProvider): boolean {
  return provider === 'auto' || provider === 'remote-openrouter';
}

export function providerAllowsLocalFallback(provider: AiBrokerProvider): boolean {
  return provider !== 'remote-openrouter';
}

export function brokerError(
  reason: AiBrokerUnavailableResponse['reason'],
  message: string,
  fallbackAllowed: boolean
): AiBrokerUnavailableResponse {
  return { ok: false, reason, message, fallbackAllowed };
}

/** Envelope check for the external (Helper → background) and internal (background → tab) hops. */
export function isAiBrokerRequest(message: unknown, type: typeof AI_BROKER_EXTERNAL_MESSAGE_TYPE): message is AiBrokerExternalRequest;
export function isAiBrokerRequest(message: unknown, type: typeof AI_BROKER_INTERNAL_MESSAGE_TYPE): message is AiBrokerInternalRequest;
export function isAiBrokerRequest(message: unknown, type: string): boolean {
  return typeof message === 'object' && message !== null &&
    'type' in message && message.type === type && 'version' in message && message.version === 1;
}

/** Enhancement names only the native task; Gold captures that task's original audio itself. */
export function isEnhanceAudioTaskOnly(request: Omit<AiBrokerEnhanceAudioRequest, 'type'>): boolean {
  return typeof request.taskId === 'string' && Boolean(request.taskId.trim()) &&
    Object.keys(request).every((key) => ['type', 'version', 'operation', 'requestId', 'taskId'].includes(key));
}

import {
  AI_BROKER_EXTENSION_ID_ATTR,
  AI_BROKER_INTERNAL_MESSAGE_TYPE,
  AI_BROKER_INTERNAL_PORT_NAME,
  providerAllowsLocalFallback,
  shouldUseRemoteBroker,
  type AiBrokerInternalRequest,
  type AiBrokerPortMessage,
  type AiBrokerResponse
} from '../core/ai-broker-protocol';
import { captureOriginalAudioTracksForEnhancement, isAudioSelectionReady, waitForAudioSelection } from '../core/audio-cues';
import { punctuateTextWithBroker, redistributeTextWithBroker } from '../core/backend-client';
import { generateL0SegmentDraft } from '../core/l0-client';
import { enhanceLocalAudio, generateLocalL0SegmentDraft, LocalModelBridgeError } from '../core/local-model-client';
import { captureCurrentOriginalAudio, getCurrentL0TimingGeneration, renderCurrentLocalDraft, waitForCurrentL0Timing } from './l0-timing-service';
import { isBrowserLocalMode, loadSettings } from '../core/settings';
import { buildCanonicalTaskIdentity, captureTranscriptJob, readTranscriptTaskIdentity } from '../core/transcript';
import type { ExtensionSettings, TranscriptJob, TranscriptRow } from '../core/types';

const AI_BROKER_CONTENT_BUILD = 'port-stream-postmortem-2026-06-23';
const AI_BROKER_CONTENT_BUILD_ATTR = 'data-babel-gold-drafting-ai-broker-build';
const BROKER_BACKEND_PROGRESS_INTERVAL_MS = 5000;

class NoFallbackBrokerError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'NoFallbackBrokerError';
  }
}

function brokerError(reason: Extract<AiBrokerResponse, { ok: false }>['reason'], message: string, fallbackAllowed: boolean): Extract<AiBrokerResponse, { ok: false }> {
  return {
    ok: false,
    reason,
    message,
    fallbackAllowed
  };
}

function formatElapsedSeconds(elapsedMs: number): string {
  return Math.max(0, Math.round(elapsedMs / 1000)) + 's';
}

function allowsBrokerFallback(message: AiBrokerInternalRequest, settings: ExtensionSettings | null): boolean {
  if (message.operation !== 'redistributeText') return false;
  return settings !== null && providerAllowsLocalFallback(settings.aiBrokerProvider);
}

async function withBrokerBackendProgress<T>(
  operation: AiBrokerInternalRequest['operation'],
  emit: ((message: AiBrokerPortMessage) => void) | undefined,
  request: () => Promise<T>,
  waitingTarget = 'the server'
): Promise<T> {
  const startedAt = Date.now();
  const intervalId = emit
    ? setInterval(() => {
        const elapsedMs = Math.max(0, Date.now() - startedAt);
        emit({
          type: 'event',
          event: 'backend-waiting',
          operation,
          elapsedMs,
          message: `Still waiting for ${waitingTarget}… ${formatElapsedSeconds(elapsedMs)}`
        });
      }, BROKER_BACKEND_PROGRESS_INTERVAL_MS)
    : null;

  try {
    return await request();
  } finally {
    if (intervalId) {
      clearInterval(intervalId);
    }
  }
}

function isBrokerRequest(message: unknown): message is AiBrokerInternalRequest {
  return (
    Boolean(message && typeof message === 'object') &&
    (message as { type?: unknown }).type === AI_BROKER_INTERNAL_MESSAGE_TYPE &&
    (message as { version?: unknown }).version === 1
  );
}

function remoteRequestBase(settings: ExtensionSettings) {
  return {
    openRouterApiKey: settings.openRouterApiKey,
    model: settings.model || undefined,
    serviceTier: settings.serviceTier,
    reasoningEffort: settings.reasoningEffort
  };
}

function logBrokerRequestFailure(
  message: AiBrokerInternalRequest,
  settings: ExtensionSettings | null,
  error: unknown,
  fallbackAllowed: boolean
): void {
  const details = settings
    ? {
        operation: message.operation,
        backendBaseUrl: settings.backendBaseUrl,
        aiBrokerProvider: settings.aiBrokerProvider,
        fallbackAllowed,
        errorName: error instanceof Error ? error.name : '',
        errorMessage: error instanceof Error ? error.message : String(error),
        error
      }
    : {
        operation: message.operation,
        backendBaseUrl: '',
        aiBrokerProvider: '',
        fallbackAllowed,
        errorName: error instanceof Error ? error.name : '',
        errorMessage: error instanceof Error ? error.message : String(error),
        error
      };
  console.error('[Babel Gold Drafting] Helper AI broker request failed', details);
}


function isValidL0TargetRow(row: TranscriptRow): boolean {
  return Boolean(
    row &&
      typeof row.rowId === 'string' &&
      row.rowId.trim() &&
      typeof row.speakerKey === 'string' &&
      row.speakerKey.trim() &&
      typeof row.startSeconds === 'number' &&
      Number.isFinite(row.startSeconds) &&
      row.startSeconds >= 0 &&
      typeof row.endSeconds === 'number' &&
      Number.isFinite(row.endSeconds) &&
      row.endSeconds > row.startSeconds
  );
}

function isCurrentAudioTask(taskId: string): boolean {
  const identity = readTranscriptTaskIdentity();
  return isAudioSelectionReady(document, identity.jobId) && buildCanonicalTaskIdentity(identity) === taskId;
}

export type L0SegmentGenerators = {
  remote: typeof generateL0SegmentDraft;
  local: typeof generateLocalL0SegmentDraft;
  /** Local: renders once the task's draft text is ready, recovering a lost timing or draft text once each. */
  withDraftText: typeof renderCurrentLocalDraft;
};

const DEFAULT_L0_SEGMENT_GENERATORS: L0SegmentGenerators = {
  remote: generateL0SegmentDraft,
  local: generateLocalL0SegmentDraft,
  withDraftText: renderCurrentLocalDraft
};

export async function generateConfiguredL0SegmentText(
  settings: ExtensionSettings,
  job: TranscriptJob,
  targetRow: TranscriptRow,
  generators: L0SegmentGenerators = DEFAULT_L0_SEGMENT_GENERATORS
): Promise<string> {
  if (!isBrowserLocalMode(settings)) return generators.remote(settings, job, targetRow, captureCurrentOriginalAudio);
  const taskId = buildCanonicalTaskIdentity(job);
  return generators.withDraftText(settings, job, () => generators.local(settings, taskId, targetRow, []));
}

async function handleBrokerRequest(
  message: AiBrokerInternalRequest,
  emit?: (message: AiBrokerPortMessage) => void,
  isConnected: () => boolean = () => true
): Promise<AiBrokerResponse> {
  if (message.operation === 'enhanceAudio') {
    if (!emit || typeof message.taskId !== 'string' || !message.taskId.trim() ||
      Object.keys(message).some((key) => !['type', 'version', 'operation', 'requestId', 'taskId'].includes(key))) {
      return brokerError('invalid-request', 'Invalid Denoise request.', false);
    }
    const isCurrent = () => {
      if (!isConnected()) return false;
      try {
        const identity = readTranscriptTaskIdentity();
        return identity.taskScoped === true && identity.jobId === message.taskId;
      } catch { return false; }
    };
    if (!isCurrent()) return brokerError('stale-task', 'The task changed. Try again.', false);
    try {
      emit({ type: 'event', event: 'capturing-audio', operation: 'enhanceAudio', message: 'Capturing audio…' });
      const tracks = await captureOriginalAudioTracksForEnhancement();
      if (!isCurrent()) return brokerError('stale-task', 'The task changed. Try again.', false);
      emit({ type: 'event', event: 'calling-backend', operation: 'enhanceAudio', message: 'Denoising… In remote mode, uncached audio is uploaded to our GPUs or volunteer GPUs.' });
      const result = await enhanceLocalAudio(message.taskId, tracks, {
        isCurrent,
        onAudioChunk: (chunk) => emit(chunk),
        onProgress: (progress) => emit({ type: 'event', event: 'enhancement-progress', operation: 'enhanceAudio', progress })
      });
      if (!isCurrent()) return brokerError('stale-task', 'The task changed. Try again.', false);
      return result;
    } catch (error) {
      if (error instanceof LocalModelBridgeError && error.code === 'stale-task') return brokerError('stale-task', error.message, false);
      throw new NoFallbackBrokerError(error);
    }
  }
  const settings = await loadSettings();

  if (message.operation === 'transcribeSegment' || message.operation === 'transcribeSegmentL0') {
    try {
      const captured = captureTranscriptJob();
      const job = message.operation === 'transcribeSegment'
        ? await waitForAudioSelection(captured, { isCurrent: isConnected }) : captured;
      const taskId = buildCanonicalTaskIdentity(job);
      const requested = message.operation === 'transcribeSegmentL0' ? message.row : message.segment;
      const known = job.rows.find((row) => row.rowId === requested.rowId);
      const row: TranscriptRow = { ...requested, processedRecordingId: known?.processedRecordingId, text: '', index: 0 };
      if (!isValidL0TargetRow(row) ||
          (message.operation === 'transcribeSegmentL0' && message.taskId !== taskId) ||
          (known && known.speakerKey.trim().toLowerCase() !== row.speakerKey.trim().toLowerCase())) {
        return brokerError('stale-task', 'The task changed. Try again.', false);
      }
      emit?.({ type: 'event', event: 'calling-backend', operation: message.operation,
        message: `Transcribing on ${isBrowserLocalMode(settings) ? 'this PC' : 'the remote GPU'}…` });
      await waitForCurrentL0Timing(job, settings);
      const generation = getCurrentL0TimingGeneration();
      const isCurrent = async () => {
        const saved = await loadSettings();
        return isConnected() && isCurrentAudioTask(taskId) &&
          saved.executionLocation === settings.executionLocation &&
          saved.l0CustomBaseUrl === settings.l0CustomBaseUrl &&
          (isBrowserLocalMode(settings) || saved.remoteInferenceApiKey === settings.remoteInferenceApiKey) &&
          getCurrentL0TimingGeneration() === generation;
      };
      if (!(await isCurrent())) return brokerError('stale-task', 'The task or settings changed. Try again.', false);
      const text = await generateConfiguredL0SegmentText(settings, job, row);
      if (!(await isCurrent())) return brokerError('stale-task', 'The task or settings changed. Try again.', false);
      return message.operation === 'transcribeSegmentL0'
        ? { ok: true, provider: isBrowserLocalMode(settings) ? 'local-l0' : 'remote-e2e', result: { text } }
        : { ok: true, provider: isBrowserLocalMode(settings) ? 'browser-local' : 'remote-e2e', text,
            model: `GigaAM E2E / ${isBrowserLocalMode(settings) ? 'WebGPU' : 'Remote GPU'}` };
    } catch (error) {
      throw new NoFallbackBrokerError(error);
    }
  }

  const fallbackAllowed = providerAllowsLocalFallback(settings.aiBrokerProvider);

  if (!shouldUseRemoteBroker(settings.aiBrokerProvider)) {
    return message.operation === 'punctuateText'
      ? brokerError('provider-local-gemini-nano', 'Gold Drafting is set to Gemini Nano for Helper AI; the comma check needs OpenRouter.', false)
      : brokerError('provider-local-gemini-nano', 'Gold Drafting is set to Gemini Nano for Helper AI.', true);
  }

  if (!settings.openRouterApiKey) {
    return brokerError('remote-not-configured', 'Add an OpenRouter API key in Gold Drafting settings.',
      message.operation === 'punctuateText' ? false : fallbackAllowed);
  }


  if (message.operation === 'redistributeText') {
    if (emit) {
      emit({ type: 'event', event: 'calling-backend', operation: message.operation, message: 'Working…' });
    }
    const response = await withBrokerBackendProgress(
      message.operation,
      emit,
      () => redistributeTextWithBroker(settings.backendBaseUrl, {
        ...remoteRequestBase(settings),
        groups: message.groups
      })
    );
    return {
      ok: true,
      provider: 'remote-openrouter',
      results: response.results,
      model: response.model
    };
  }

  if (message.operation === 'punctuateText') {
    if (emit) {
      emit({ type: 'event', event: 'calling-backend', operation: message.operation, message: 'Checking commas…' });
    }
    const response = await withBrokerBackendProgress(
      message.operation,
      emit,
      () => punctuateTextWithBroker(settings.backendBaseUrl, {
        openRouterApiKey: settings.openRouterApiKey,
        text: message.text
      })
    );
    if (typeof response.text !== 'string' ||
        !Number.isSafeInteger(response.added) || response.added < 0 ||
        !Number.isSafeInteger(response.removed) || response.removed < 0) {
      throw new Error('The server returned an unusable comma check result.');
    }
    return {
      ok: true,
      provider: 'remote-openrouter',
      text: response.text,
      added: response.added,
      removed: response.removed,
      model: response.model
    };
  }

  return brokerError('invalid-request', 'Unsupported Helper AI broker operation.', fallbackAllowed);
}

export function publishGoldDraftingExtensionId(root: HTMLElement = document.documentElement): void {
  root.setAttribute(AI_BROKER_CONTENT_BUILD_ATTR, AI_BROKER_CONTENT_BUILD);
  const runtimeId = globalThis.chrome?.runtime?.id;
  if (runtimeId) {
    root.setAttribute(AI_BROKER_EXTENSION_ID_ATTR, runtimeId);
  }
}

async function brokerFailureResponse(
  message: AiBrokerInternalRequest,
  error: unknown
): Promise<Extract<AiBrokerResponse, { ok: false }>> {
  if (message.operation === 'enhanceAudio') {
    logBrokerRequestFailure(message, null, error, false);
    return brokerError('broker-error', error instanceof Error ? error.message : String(error), false);
  }
  let settings: ExtensionSettings | null = null;
  try {
    settings = await loadSettings();
  } catch {
    // Settings may also be unavailable while reporting the original request failure.
  }
  const fallbackAllowed = !(error instanceof NoFallbackBrokerError) && allowsBrokerFallback(message, settings);
  logBrokerRequestFailure(message, settings, error, fallbackAllowed);
  return brokerError('broker-error', error instanceof Error ? error.message : String(error), fallbackAllowed);
}

export function registerAiBrokerContentHandler(): void {
  const runtime = globalThis.chrome?.runtime;
  if (!runtime) {
    return;
  }

  if (runtime.onConnect?.addListener) {
    runtime.onConnect.addListener((port) => {
      if (port.name !== AI_BROKER_INTERNAL_PORT_NAME) {
        return;
      }
      let connected = true;
      port.onDisconnect.addListener(() => { connected = false; });

      port.onMessage.addListener((message: unknown) => {
        if (!isBrokerRequest(message)) {
          port.postMessage({
            type: 'error',
            response: brokerError('invalid-request', 'Invalid Helper AI broker tab port request.', true)
          });
          return;
        }

        const emit = (event: AiBrokerPortMessage) => {
          if (!connected) throw new NoFallbackBrokerError(new Error('The Helper audio stream disconnected.'));
          port.postMessage(event);
        };
        void handleBrokerRequest(message, emit, () => connected)
          .then((response) => {
            if (connected) port.postMessage({ type: 'result', response });
          })
          .catch(async (error) => {
            const response = await brokerFailureResponse(message, error);
            if (connected) port.postMessage({ type: 'error', response });
          });
      });
    });
  }

  if (!runtime.onMessage?.addListener) {
    return;
  }

  runtime.onMessage.addListener((message: unknown, _sender: chrome.runtime.MessageSender, sendResponse: (response: AiBrokerResponse) => void) => {
    if (!isBrokerRequest(message)) {
      return false;
    }

    void handleBrokerRequest(message)
      .then(sendResponse)
      .catch(async (error) => {
        sendResponse(await brokerFailureResponse(message, error));
      });
    return true;
  });
}

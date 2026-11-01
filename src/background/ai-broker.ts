import './local-model-offscreen';
import './l0-timing-token';
import './mai-broker';
import './error-task-broker';
import {
  AI_BROKER_EXTERNAL_MESSAGE_TYPE,
  AI_BROKER_INTERNAL_MESSAGE_TYPE,
  AI_BROKER_INTERNAL_PORT_NAME,
  AI_BROKER_PORT_NAME,
  brokerError,
  isAiBrokerRequest,
  isEnhanceAudioTaskOnly,
  providerAllowsLocalFallback,
  shouldUseRemoteBroker,
  type AiBrokerExternalRequest,
  type AiBrokerInternalRequest,
  type AiBrokerOperation,
  type AiBrokerPortMessage,
  type AiBrokerResponse,
  type AiBrokerUnavailableResponse
} from '../core/ai-broker-protocol';
import { getLocalModelStatus, getCachedBundleDescriptor, type LocalModelStatus } from '../core/local-model-bundle';
import { assertReleasedGraphs } from '../core/inference-release';
import { isBrowserLocalMode, LOCAL_MODEL_BASE_URL, loadSettings } from '../core/settings';
import { isOpenLocalModelOptionsMessage } from '../core/local-model-suggestion-protocol';
import type { ExtensionSettings } from '../core/types';

export async function resolveBrokerCapabilities(
  settings: ExtensionSettings,
  getStatus: (baseUrl: string) => Promise<LocalModelStatus> = getLocalModelStatus
) {
  const enhanceAudio = true;
  if (settings.mode === 'simple') {
    const configured = Boolean(settings.openRouterApiKey.trim());
    return {
      transcribeSegment: configured,
      transcribeSegmentL0: configured,
      redistributeText: configured,
      enhanceAudio
    };
  }
  let transcribeSegmentL0 = true;
  if (isBrowserLocalMode(settings)) {
    try {
      const status = await getStatus(LOCAL_MODEL_BASE_URL);
      transcribeSegmentL0 = status.state === 'ready' && status.tested === true;
    } catch {
      transcribeSegmentL0 = false;
    }
  }
  const remoteConfigured = Boolean(settings.openRouterApiKey);
  const remoteBrokerAvailable = shouldUseRemoteBroker(settings.aiBrokerProvider) && remoteConfigured;
  return {
    transcribeSegment: settings.mode === 'local' ? transcribeSegmentL0 : remoteBrokerAvailable,
    transcribeSegmentL0,
    redistributeText: settings.mode !== 'local' && remoteBrokerAvailable,
    enhanceAudio
  };
}

/** Only Advanced-mode backend requests (never L0 or enhancement) may let Helper fall back to its local provider. */
function allowsFallback(settings: ExtensionSettings, operation: AiBrokerOperation): boolean {
  return settings.mode === 'advanced' && operation !== 'transcribeSegmentL0' && operation !== 'enhanceAudio' &&
    providerAllowsLocalFallback(settings.aiBrokerProvider);
}

function toInternalRequest(request: AiBrokerExternalRequest): AiBrokerInternalRequest {
  return {
    ...request,
    type: AI_BROKER_INTERNAL_MESSAGE_TYPE
  };
}

function postPortMessage(port: chrome.runtime.Port, message: AiBrokerPortMessage): void {
  try {
    port.postMessage(message);
  } catch (_error) {
    // The external Helper port may have closed while the tab request was still running.
  }
}

function forwardPortToTab(
  tabId: number,
  request: AiBrokerExternalRequest,
  fallbackAllowed: boolean,
  port: chrome.runtime.Port
): void {
  let settled = false;
  let tabPort: chrome.runtime.Port;
  const fail = (message: string): void => postPortMessage(port, {
    type: 'error',
    response: brokerError('tab-broker-unavailable', message, fallbackAllowed)
  });

  try {
    tabPort = chrome.tabs.connect(tabId, { name: AI_BROKER_INTERNAL_PORT_NAME });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
    return;
  }

  const settle = (): void => {
    settled = true;
    try {
      tabPort.disconnect();
    } catch {
      // Chrome already closed the tab port.
    }
  };

  tabPort.onMessage.addListener((message: AiBrokerPortMessage) => {
    if (settled) return;
    try {
      port.postMessage(message);
    } catch {
      settle();
      return;
    }
    if (message.type === 'result' || message.type === 'error') settle();
  });

  tabPort.onDisconnect.addListener(() => {
    if (settled) {
      return;
    }
    settled = true;
    fail(chrome.runtime.lastError?.message || 'Gold Drafting tab AI broker disconnected before returning a result.');
  });

  port.onDisconnect.addListener(settle);

  try {
    tabPort.postMessage(toInternalRequest(request));
  } catch (error) {
    settle();
    fail(error instanceof Error ? error.message : String(error));
  }
}

type BrokerAdmission =
  | { response: AiBrokerResponse }
  | { tabId: number; fallbackAllowed: boolean };

async function admitBrokerRequest(
  request: AiBrokerExternalRequest,
  sender: chrome.runtime.MessageSender | undefined,
  onAccepted?: () => void
): Promise<BrokerAdmission> {
  if (request.operation === 'enhanceAudio') {
    onAccepted?.();
    if (!isEnhanceAudioTaskOnly(request)) {
      return { response: brokerError('invalid-request', 'Enhancement accepts only a native taskId; Gold captures original task audio.', false) };
    }
    const tabId = Number(sender?.tab?.id);
    return Number.isSafeInteger(tabId) && tabId >= 0
      ? { tabId, fallbackAllowed: false }
      : { response: brokerError('missing-tab', 'Audio enhancement must originate from the current Babel tab.', false) };
  }
  const settings = await loadSettings();
  const fallbackAllowed = allowsFallback(settings, request.operation);
  const remoteConfigured = Boolean(settings.openRouterApiKey);
  onAccepted?.();

  if (request.operation === 'ping') {
    const capabilities = await resolveBrokerCapabilities(settings);
    return {
      response: {
        ok: true,
        provider: settings.mode === 'simple' ? 'remote-openrouter' : settings.aiBrokerProvider,
        remoteConfigured,
        capabilities
      }
    };
  }

  if (settings.mode === 'advanced' && request.operation !== 'transcribeSegmentL0' && !shouldUseRemoteBroker(settings.aiBrokerProvider)) {
    return { response: brokerError('provider-local-gemini-nano', 'Gold Drafting is configured to use local Gemini Nano.', true) };
  }

  if ((settings.mode === 'simple' || request.operation !== 'transcribeSegmentL0' && !(settings.mode === 'local' && request.operation === 'transcribeSegment')) && !remoteConfigured) {
    return { response: brokerError('remote-not-configured', 'Gold Drafting OpenRouter API key is not configured.', fallbackAllowed) };
  }
  if (settings.mode === 'local' && (request.operation === 'transcribeSegment' || request.operation === 'transcribeSegmentL0')) {
    const status = await getLocalModelStatus(LOCAL_MODEL_BASE_URL);
    if (status.state !== 'ready' || status.tested !== true) {
      return { response: brokerError('local-models-unavailable', 'Local WebGPU C-denoise is not ready. Download and test the dev model bundle in extension Options.', false) };
    }
  }

  const tabId = Number(sender?.tab?.id);
  if (!Number.isFinite(tabId)) {
    return { response: brokerError('missing-tab', 'Helper AI broker requests must originate from a Babel tab.', fallbackAllowed) };
  }

  return { tabId, fallbackAllowed };
}

async function requestFailure(request: AiBrokerExternalRequest, error: unknown): Promise<AiBrokerUnavailableResponse> {
  let fallbackAllowed = false;
  try {
    fallbackAllowed = allowsFallback(await loadSettings(), request.operation);
  } catch {
    // Without a readable mode, never turn a failed paid request into another provider call.
  }
  return brokerError('broker-error', error instanceof Error ? error.message : String(error), fallbackAllowed);
}

async function handleBrokerRequest(
  request: AiBrokerExternalRequest,
  sender: chrome.runtime.MessageSender
): Promise<AiBrokerResponse> {
  if (request.operation === 'enhanceAudio') return brokerError('invalid-request', 'Audio enhancement requires the streamed AI broker port.', false);
  const admission = await admitBrokerRequest(request, sender);
  if ('response' in admission) return admission.response;
  try {
    return await chrome.tabs.sendMessage(admission.tabId, toInternalRequest(request));
  } catch (error) {
    return brokerError('tab-broker-unavailable', error instanceof Error ? error.message : String(error), admission.fallbackAllowed);
  }
}

async function handleBrokerPortRequest(
  request: AiBrokerExternalRequest,
  port: chrome.runtime.Port
): Promise<void> {
  // Chrome never replays onDisconnect to a listener added after the port closed.
  let disconnected = false;
  const onDisconnect = (): void => { disconnected = true; };
  port.onDisconnect.addListener(onDisconnect);
  let admission: BrokerAdmission;
  try {
    admission = await admitBrokerRequest(request, port.sender, () => {
      postPortMessage(port, {
        type: 'event',
        event: 'accepted',
        operation: request.operation,
        message: 'Gold Drafting AI broker accepted the request.'
      });
    });
  } finally {
    port.onDisconnect.removeListener(onDisconnect);
  }

  if ('response' in admission) {
    const { response } = admission;
    postPortMessage(port, response.ok ? { type: 'result', response } : { type: 'error', response });
    return;
  }

  // The Helper left while settings were loading: starting the tab request would only spend.
  if (disconnected) return;
  forwardPortToTab(admission.tabId, request, admission.fallbackAllowed, port);
}

const externalMessageHandler = globalThis.chrome?.runtime?.onMessageExternal;
globalThis.chrome?.runtime?.onInstalled?.addListener(() => {
  void (async () => {
    const settings = await loadSettings();
    if (!isBrowserLocalMode(settings)) return;
    const bundle = await getCachedBundleDescriptor(LOCAL_MODEL_BASE_URL);
    if (bundle?.tested) {
      try { assertReleasedGraphs(bundle.files); return; } catch { /* Model setup is required. */ }
    }
    await chrome.runtime.openOptionsPage();
  })().catch(() => undefined);
});
if (externalMessageHandler && typeof externalMessageHandler.addListener === 'function') {
  externalMessageHandler.addListener((message, sender, sendResponse) => {
    if (!isAiBrokerRequest(message, AI_BROKER_EXTERNAL_MESSAGE_TYPE)) {
      return false;
    }

    void handleBrokerRequest(message, sender)
      .then(sendResponse)
      .catch(async (error) => sendResponse(await requestFailure(message, error)));
    return true;
  });
}

const externalConnectHandler = globalThis.chrome?.runtime?.onConnectExternal;
if (externalConnectHandler && typeof externalConnectHandler.addListener === 'function') {
  externalConnectHandler.addListener((port) => {
    if (port.name !== AI_BROKER_PORT_NAME) {
      return;
    }

    port.onMessage.addListener((message: unknown) => {
      if (!isAiBrokerRequest(message, AI_BROKER_EXTERNAL_MESSAGE_TYPE)) {
        postPortMessage(port, {
          type: 'error',
          response: brokerError('invalid-request', 'Invalid Helper AI broker port request.', true)
        });
        return;
      }

      void handleBrokerPortRequest(message, port).catch(async (error) => {
        postPortMessage(port, { type: 'error', response: await requestFailure(message, error) });
      });
    });
  });
}

const internalMessageHandler = globalThis.chrome?.runtime?.onMessage;
if (internalMessageHandler && typeof internalMessageHandler.addListener === 'function') {
  internalMessageHandler.addListener((message: unknown) => {
    if (!isOpenLocalModelOptionsMessage(message)) return false;
    void globalThis.chrome.tabs.create({
      url: globalThis.chrome.runtime.getURL('options.html#local-model-heading')
    });
    return false;
  });
}

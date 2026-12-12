import { getBackgroundVolunteerStatus } from './local-model-offscreen';
import './l0-timing-token';
import './error-task-broker';
import './draft-proofreading';
import './edit-analytics';
import { createCommunityCenter } from './community-center';
import { isCommunityEnvelope, parseCommunityRequest, type CommunityFailureResponse } from '../core/community-protocol';
import {
  AI_BROKER_EXTERNAL_MESSAGE_TYPE,
  AI_BROKER_INTERNAL_MESSAGE_TYPE,
  AI_BROKER_INTERNAL_PORT_NAME,
  AI_BROKER_PORT_NAME,
  providerAllowsLocalFallback,
  shouldUseRemoteBroker,
  type AiBrokerExternalRequest,
  type AiBrokerInternalRequest,
  type AiBrokerPortMessage,
  type AiBrokerResponse
} from '../core/ai-broker-protocol';
import { getLocalModelStatus, getCachedBundleDescriptor, type LocalModelStatus } from '../core/local-model-bundle';
import { IS_DEV_LOCAL_MODEL, isBrowserLocalMode, LOCAL_MODEL_BASE_URL, loadSettings, saveSettings } from '../core/settings';
import { isOpenLocalModelOptionsMessage } from '../core/local-model-suggestion-protocol';
import type { ExtensionSettings } from '../core/types';

export async function resolveBrokerCapabilities(
  settings: ExtensionSettings,
  getStatus: (baseUrl: string) => Promise<LocalModelStatus> = getLocalModelStatus
) {
  const enhanceAudio = true;
  let transcribeSegmentL0 = Boolean(settings.l0CustomBaseUrl.trim());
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
    transcribeSegment: transcribeSegmentL0,
    transcribeSegmentL0,
    redistributeText: remoteBrokerAvailable,
    punctuateText: remoteBrokerAvailable,
    enhanceAudio
  };
}

function isBrokerRequest(message: unknown): message is AiBrokerExternalRequest {
  return (
    Boolean(message && typeof message === 'object') &&
    (message as { type?: unknown }).type === AI_BROKER_EXTERNAL_MESSAGE_TYPE &&
    (message as { version?: unknown }).version === 1
  );
}

const PUNCTUATE_TEXT_MAX_LENGTH = 4000;

function isPunctuateText(text: unknown): text is string {
  return typeof text === 'string' && text.trim() !== '' &&
    text.length <= PUNCTUATE_TEXT_MAX_LENGTH && !/[\r\n]/.test(text);
}

function unavailable(
  reason: Extract<AiBrokerResponse, { ok: false }>['reason'],
  message: string,
  fallbackAllowed: boolean
): Extract<AiBrokerResponse, { ok: false }> {
  return {
    ok: false,
    reason,
    message,
    fallbackAllowed
  };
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

async function forwardToTab(
  tabId: number,
  request: AiBrokerExternalRequest,
  fallbackAllowed: boolean
): Promise<AiBrokerResponse> {
  try {
    return await chrome.tabs.sendMessage(tabId, toInternalRequest(request));
  } catch (error) {
    return unavailable(
      'tab-broker-unavailable',
      error instanceof Error ? error.message : String(error),
      fallbackAllowed
    );
  }
}

function forwardPortToTab(
  tabId: number,
  request: AiBrokerExternalRequest,
  fallbackAllowed: boolean,
  port: chrome.runtime.Port
): void {
  let settled = false;
  let tabPort: chrome.runtime.Port | null = null;

  try {
    tabPort = chrome.tabs.connect(tabId, { name: AI_BROKER_INTERNAL_PORT_NAME });
  } catch (error) {
    postPortMessage(
      port,
      {
        type: 'error',
        response: unavailable(
          'tab-broker-unavailable',
          error instanceof Error ? error.message : String(error),
          fallbackAllowed
        )
      }
    );
    return;
  }

  tabPort.onMessage.addListener((message: AiBrokerPortMessage) => {
    try {
      port.postMessage(message);
    } catch (_error) {
      settled = true;
      try {
        tabPort?.disconnect();
      } catch (_disconnectError) {
        // Chrome already closed the tab port.
      }
      return;
    }
    if (message.type === 'result' || message.type === 'error') {
      settled = true;
      try {
        tabPort?.disconnect();
      } catch (_error) {
        // Chrome already closed the tab port.
      }
    }
  });

  tabPort.onDisconnect.addListener(() => {
    if (settled) {
      return;
    }
    settled = true;
    postPortMessage(
      port,
      {
        type: 'error',
        response: unavailable(
          'tab-broker-unavailable',
          chrome.runtime.lastError?.message || 'Gold Drafting tab AI broker disconnected before returning a result.',
          fallbackAllowed
        )
      }
    );
  });

  port.onDisconnect.addListener(() => {
    settled = true;
    try {
      tabPort?.disconnect();
    } catch (_error) {
      // Chrome already closed the tab port.
    }
  });

  try {
    tabPort.postMessage(toInternalRequest(request));
  } catch (error) {
    settled = true;
    postPortMessage(
      port,
      {
        type: 'error',
        response: unavailable(
          'tab-broker-unavailable',
          error instanceof Error ? error.message : String(error),
          fallbackAllowed
        )
      }
    );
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
    if (typeof request.taskId !== 'string' || !request.taskId.trim() ||
      Object.keys(request).some((key) => !['type', 'version', 'operation', 'requestId', 'taskId'].includes(key))) {
      return { response: unavailable('invalid-request', 'Enhancement accepts only a native taskId; Gold captures original task audio.', false) };
    }
    const tabId = Number(sender?.tab?.id);
    return Number.isSafeInteger(tabId) && tabId >= 0
      ? { tabId, fallbackAllowed: false }
      : { response: unavailable('missing-tab', 'Open the task in Babel to denoise it.', false) };
  }
  const settings = await loadSettings();
  const fallbackAllowed = request.operation === 'redistributeText' &&
    providerAllowsLocalFallback(settings.aiBrokerProvider);
  const remoteConfigured = Boolean(settings.openRouterApiKey);
  onAccepted?.();

  if (request.operation === 'ping') {
    const capabilities = await resolveBrokerCapabilities(settings);
    return {
      response: {
        ok: true,
        provider: settings.aiBrokerProvider,
        remoteConfigured,
        capabilities
      }
    };
  }

  if (request.operation === 'redistributeText' && !shouldUseRemoteBroker(settings.aiBrokerProvider)) {
    return { response: unavailable('provider-local-gemini-nano', 'Gold Drafting is configured to use local Gemini Nano.', true) };
  }

  if (request.operation === 'redistributeText' && !remoteConfigured) {
    return { response: unavailable('remote-not-configured', 'Gold Drafting OpenRouter API key is not configured.', fallbackAllowed) };
  }

  if (request.operation === 'punctuateText') {
    if (!isPunctuateText(request.text)) {
      return { response: unavailable('invalid-request', 'The comma check needs one segment of text, at most 4000 characters.', false) };
    }
    if (!shouldUseRemoteBroker(settings.aiBrokerProvider)) {
      return { response: unavailable('provider-local-gemini-nano', 'Gold Drafting is set to Gemini Nano for Helper AI; the comma check needs OpenRouter.', false) };
    }
    if (!remoteConfigured) {
      return { response: unavailable('remote-not-configured', 'Add an OpenRouter API key in Gold Drafting settings.', false) };
    }
  }
  if (isBrowserLocalMode(settings) && (request.operation === 'transcribeSegment' || request.operation === 'transcribeSegmentL0')) {
    const status = await getLocalModelStatus(LOCAL_MODEL_BASE_URL);
    if (status.state !== 'ready' || status.tested !== true) {
      return { response: unavailable('local-models-unavailable', 'Models aren’t ready. Download and test them in Gold Drafting settings.', false) };
    }
  }

  const tabId = Number(sender?.tab?.id);
  if (!Number.isFinite(tabId)) {
    return { response: unavailable('missing-tab', 'Helper AI broker requests must originate from a Babel tab.', fallbackAllowed) };
  }

  return { tabId, fallbackAllowed };
}

async function requestFailure(request: AiBrokerExternalRequest, error: unknown): Promise<Extract<AiBrokerResponse, { ok: false }>> {
  if (request.operation === 'enhanceAudio') return unavailable('broker-error', error instanceof Error ? error.message : String(error), false);
  let fallbackAllowed = false;
  try {
    const settings = await loadSettings();
    fallbackAllowed = request.operation === 'redistributeText' &&
      providerAllowsLocalFallback(settings.aiBrokerProvider);
  } catch {
    // Without readable settings, never select a different provider automatically.
  }
  return unavailable('broker-error', error instanceof Error ? error.message : String(error), fallbackAllowed);
}

async function handleBrokerRequest(
  request: AiBrokerExternalRequest,
  sender: chrome.runtime.MessageSender
): Promise<AiBrokerResponse> {
  if (request.operation === 'enhanceAudio') return unavailable('invalid-request', 'Audio enhancement requires the streamed AI broker port.', false);
  const admission = await admitBrokerRequest(request, sender);
  return 'response' in admission
    ? admission.response
    : forwardToTab(admission.tabId, request, admission.fallbackAllowed);
}

async function handleBrokerPortRequest(
  request: AiBrokerExternalRequest,
  port: chrome.runtime.Port
): Promise<void> {
  const admission = await admitBrokerRequest(request, port.sender, () => {
    postPortMessage(port, {
      type: 'event',
      event: 'accepted',
      operation: request.operation,
      message: 'Gold Drafting AI broker accepted the request.'
    });
  });

  if ('response' in admission) {
    const { response } = admission;
    postPortMessage(port, response.ok ? { type: 'result', response } : { type: 'error', response });
    return;
  }

  forwardPortToTab(admission.tabId, request, admission.fallbackAllowed, port);
}

const communityCenter = createCommunityCenter({
  version: globalThis.chrome?.runtime?.getManifest?.()?.version ?? '',
  volunteeringAvailable: !IS_DEV_LOCAL_MODEL,
  loadSettings,
  saveSettings,
  getModelStatus: () => getLocalModelStatus(LOCAL_MODEL_BASE_URL),
  getVolunteerStatus: getBackgroundVolunteerStatus,
  hasHostPermission: async (url) => {
    const permissions = globalThis.chrome?.permissions;
    if (typeof permissions?.contains !== 'function') return true;
    return permissions.contains({ origins: [`${new URL(url).origin}/*`] });
  },
  openOptionsPage: () => chrome.runtime.openOptionsPage(),
  fetch: (input, init) => globalThis.fetch(input, init),
  now: () => Date.now()
});

const externalMessageHandler = globalThis.chrome?.runtime?.onMessageExternal;
globalThis.chrome?.runtime?.onInstalled?.addListener(() => {
  void (async () => {
    const settings = await loadSettings();
    if (!isBrowserLocalMode(settings)) return;
    const bundle = await getCachedBundleDescriptor(LOCAL_MODEL_BASE_URL);
    if (bundle?.tested) return;
    await chrome.runtime.openOptionsPage();
  })().catch(() => undefined);
});
if (externalMessageHandler && typeof externalMessageHandler.addListener === 'function') {
  externalMessageHandler.addListener((message, sender, sendResponse) => {
    if (isCommunityEnvelope(message)) {
      const request = parseCommunityRequest(message);
      if (!request) {
        const invalid: CommunityFailureResponse = { ok: false, error: 'Gold не понял этот запрос. Обновите Babel Helper и попробуйте снова.' };
        sendResponse(invalid);
        return false;
      }
      void communityCenter.handle(request)
        .then(sendResponse)
        .catch(() => sendResponse({ ok: false, error: 'Gold сейчас не смог это сделать. Попробуйте ещё раз через минуту.' } satisfies CommunityFailureResponse));
      return true;
    }
    if (!isBrokerRequest(message)) {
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
      if (isCommunityEnvelope(message)) {
        postPortMessage(port, {
          type: 'error',
          response: unavailable('unsupported-operation', 'Центр сообщества отправляет запросы к Gold отдельными сообщениями. Обновите Babel Helper.', false)
        });
        return;
      }
      if (!isBrokerRequest(message)) {
        postPortMessage(port, {
          type: 'error',
          response: unavailable('invalid-request', 'Invalid Helper AI broker port request.', true)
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

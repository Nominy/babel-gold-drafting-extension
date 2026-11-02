import { IS_DEV_LOCAL_MODEL, SETTINGS_STORAGE_KEY, loadSettings } from '../core/settings';
import { isVolunteerMessage, type VolunteerMessage, type VolunteerStatus } from '../core/volunteer-protocol';
import {
  createLocalModelFailure,
  isLocalModelDraftTextProgress,
  isLocalModelEnhancementProgress,
  isLocalModelTimingProgress,
  isLocalModelOffscreenRequest,
  isLocalModelOffscreenResponse,
  toOffscreenRequest,
  type LocalModelFailureResponse,
  type LocalModelDraftTextRequest,
  type LocalModelEnhanceAudioRequest,
  type LocalModelEnhancementProgressMessage,
  type LocalModelInferenceProgressMessage,
  type LocalModelTimingRequest,
  type LocalModelOffscreenRequest,
  type LocalModelOffscreenResponse
} from '../core/local-model-offscreen-protocol';

type ProgressRequest = LocalModelEnhanceAudioRequest | LocalModelTimingRequest | LocalModelDraftTextRequest;

function reportsProgress(request: LocalModelOffscreenRequest): request is ProgressRequest {
  return request.operation === 'enhanceAudio' || request.operation === 'timing' || request.operation === 'draftText';
}

function isProgressMessage(value: unknown): value is LocalModelEnhancementProgressMessage | LocalModelInferenceProgressMessage {
  return isLocalModelEnhancementProgress(value, 'background') || isLocalModelTimingProgress(value, 'background') ||
    isLocalModelDraftTextProgress(value, 'background');
}

const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html';
const OFFSCREEN_JUSTIFICATION = 'Run opted-in local speech models in an extension-origin document.';

type OffscreenDocumentOptions = {
  url: string;
  reasons: chrome.offscreen.Reason[];
  justification: string;
};

export interface LocalModelOffscreenDependencies {
  hasDocument: () => Promise<boolean>;
  createDocument: (options: OffscreenDocumentOptions) => Promise<void>;
  closeDocument: () => Promise<void>;
  sendMessage: (message: LocalModelOffscreenRequest) => Promise<unknown>;
  workersReason: chrome.offscreen.Reason;
  extensionId?: string;
  offscreenDocumentUrl?: string;
  sendProgressToTab?: (tabId: number, message: LocalModelEnhancementProgressMessage | LocalModelInferenceProgressMessage, frameId: number) => Promise<void>;
}

export function createLocalModelOffscreenBridge(dependencies: LocalModelOffscreenDependencies) {
  let creationPromise: Promise<void> | null = null;
  let recoveryPromise: Promise<void> | null = null;
  // Incremented when recovery replaces the document, so concurrent failures
  // from the replaced document share one recovery instead of closing its successor.
  let documentGeneration = 0;
  // One confirmed document per in-progress upload: its chunks skip hasDocument().
  const uploadSessions = new Map<string, Promise<void>>();
  const progressOwners = new Map<string, {
    request: ProgressRequest;
    tabId: number;
    frameId: number;
  }>();

  async function ensureDocument(): Promise<void> {
    if (await dependencies.hasDocument()) return;
    if (!creationPromise) {
      creationPromise = dependencies
        .createDocument({
          url: OFFSCREEN_DOCUMENT_PATH,
          reasons: [dependencies.workersReason],
          justification: OFFSCREEN_JUSTIFICATION
        })
        .catch(async (error) => {
          // Another extension context may have won a create race outside this service worker instance.
          if (!(await dependencies.hasDocument())) throw error;
        })
        .finally(() => {
          creationPromise = null;
        });
    }
    await creationPromise;
  }

  async function recoverDocument(): Promise<void> {
    if (!recoveryPromise) {
      documentGeneration += 1;
      uploadSessions.clear();
      recoveryPromise = (async () => {
        try {
          if (await dependencies.hasDocument()) await dependencies.closeDocument();
        } catch {
          // A crashed document can disappear between hasDocument and closeDocument.
        }
        creationPromise = null;
        await ensureDocument();
      })().finally(() => {
        recoveryPromise = null;
      });
    }
    await recoveryPromise;
  }

  function documentReadyFor(request: LocalModelOffscreenRequest): Promise<void> {
    if (request.operation === 'release') {
      for (const transferId of request.transferIds) uploadSessions.delete(transferId);
    }
    if (request.operation !== 'upload') return ensureDocument();
    let ready = uploadSessions.get(request.transferId);
    if (!ready) {
      ready = ensureDocument();
      uploadSessions.set(request.transferId, ready);
      ready.catch(() => uploadSessions.delete(request.transferId));
    }
    return ready;
  }

  async function forwardOnce(request: LocalModelOffscreenRequest): Promise<LocalModelOffscreenResponse> {
    await documentReadyFor(request);
    const forwarded = toOffscreenRequest(request);
    const response = await dependencies.sendMessage(forwarded);
    if (!isLocalModelOffscreenResponse(response, request)) {
      throw new Error('The offscreen document returned an invalid or mismatched response.');
    }
    if (request.operation === 'upload' && (!response.ok || response.operation === 'upload' && response.result.complete)) {
      uploadSessions.delete(request.transferId);
    }
    return response;
  }

  async function forwardRequest(request: LocalModelOffscreenRequest): Promise<LocalModelOffscreenResponse> {
    const generation = documentGeneration;
    try {
      return await forwardOnce(request);
    } catch (firstError) {
      try {
        if (generation === documentGeneration) await recoverDocument();
        else await recoveryPromise;
        return await forwardOnce(request);
      } catch (recoveryError) {
        const firstDetail = firstError instanceof Error ? firstError.message : String(firstError);
        const recoveryDetail = recoveryError instanceof Error ? recoveryError.message : String(recoveryError);
        throw new Error(
          `Offscreen document failed and recovery did not succeed. Initial error: ${firstDetail}. Recovery error: ${recoveryDetail}`,
          { cause: recoveryError }
        );
      }
    }
  }

  async function handleRequest(
    request: LocalModelOffscreenRequest,
    sender?: chrome.runtime.MessageSender
  ): Promise<LocalModelOffscreenResponse> {
    if (reportsProgress(request) && progressOwners.has(request.requestId)) {
      return createLocalModelFailure(request, 'invalid-request', new Error('A local inference request ID is already active.'));
    }
    if (reportsProgress(request) && sender !== undefined) {
      const tabId = sender.tab?.id, frameId = sender.frameId ?? 0;
      if (sender.id !== dependencies.extensionId || !Number.isSafeInteger(tabId) || (tabId as number) < 0 ||
        !Number.isSafeInteger(frameId) || frameId < 0) {
        return createLocalModelFailure(request, 'invalid-request', new Error('Local inference progress must belong to an extension content tab.'));
      }
      progressOwners.set(request.requestId, { request, tabId: tabId as number, frameId });
    }
    try {
      return await forwardRequest(request);
    } catch (error) {
      return createLocalModelFailure(request, 'offscreen-unavailable', error);
    } finally {
      if (reportsProgress(request)) progressOwners.delete(request.requestId);
    }
  }

  async function handleProgress(value: unknown, sender: chrome.runtime.MessageSender): Promise<boolean> {
    if (!dependencies.extensionId || !dependencies.offscreenDocumentUrl ||
      sender.id !== dependencies.extensionId || sender.url !== dependencies.offscreenDocumentUrl ||
      sender.tab !== undefined ||
      !isProgressMessage(value)) return false;
    const owner = progressOwners.get(value.requestId);
    if (!owner || !dependencies.sendProgressToTab) return false;
    const matches = owner.request.operation === 'timing'
      ? isLocalModelTimingProgress(value, 'background', owner.request)
      : owner.request.operation === 'draftText'
        ? isLocalModelDraftTextProgress(value, 'background', owner.request)
        : isLocalModelEnhancementProgress(value, 'background', owner.request);
    if (!matches) return false;
    await dependencies.sendProgressToTab(owner.tabId, { ...value, target: 'content' }, owner.frameId);
    return true;
  }

  return { ensureDocument, forwardRequest, handleRequest, handleProgress };
}
export interface VolunteerLifecycleDependencies {
  loadSettings: typeof loadSettings;
  hasDocument: () => Promise<boolean>;
  ensureDocument: () => Promise<void>;
  sendMessage: (message: VolunteerMessage) => Promise<VolunteerStatus>;
}

export function createVolunteerLifecycle(dependencies: VolunteerLifecycleDependencies) {
  let state: VolunteerStatus = { state: 'connecting' };
  let tail: Promise<void> = Promise.resolve();
  let enabled = false;

  function reconcile(): Promise<void> {
    const work = tail.then(async () => {
      try {
        const settings = await dependencies.loadSettings();
        enabled = !IS_DEV_LOCAL_MODEL && settings.volunteerInferenceEnabled;
        if (!enabled) {
          state = { state: 'disabled', detail: IS_DEV_LOCAL_MODEL
            ? 'Not available in this test build.'
            : 'Turned off in settings.' };
          if (await dependencies.hasDocument()) {
            await dependencies.sendMessage({ type: 'babel-l0-volunteer', target: 'offscreen', action: 'stop' });
          }
          return;
        }
        state = { state: 'connecting' };
        await dependencies.ensureDocument();
        state = await dependencies.sendMessage({ type: 'babel-l0-volunteer', target: 'offscreen', action: 'start' });
      } catch (error) {
        state = { state: 'error', detail: error instanceof Error ? error.message : String(error) };
      }
    });
    tail = work;
    return work;
  }

  async function status(): Promise<VolunteerStatus> {
    if (!enabled || state.state === 'disabled' || state.state === 'error') return state;
    try {
      if (!(await dependencies.hasDocument())) return { state: 'error', detail: 'Couldn’t start. Reload the extension.' };
      return await dependencies.sendMessage({ type: 'babel-l0-volunteer', target: 'offscreen', action: 'status' });
    } catch (error) {
      return { state: 'error', detail: error instanceof Error ? error.message : String(error) };
    }
  }

  return { reconcile, status };
}

function getDefaultDependencies(): LocalModelOffscreenDependencies | null {
  const offscreen = globalThis.chrome?.offscreen;
  const runtime = globalThis.chrome?.runtime;
  if (!offscreen || typeof runtime?.sendMessage !== 'function') return null;
  return {
    hasDocument: () => offscreen.hasDocument(),
    createDocument: (options) => offscreen.createDocument(options),
    closeDocument: () => offscreen.closeDocument(),
    sendMessage: (message) => runtime.sendMessage(message),
    workersReason: chrome.offscreen.Reason.WORKERS,
    extensionId: runtime.id,
    offscreenDocumentUrl: runtime.getURL(OFFSCREEN_DOCUMENT_PATH),
    sendProgressToTab: (tabId, message, frameId) => chrome.tabs.sendMessage(tabId, message, { frameId }).then(() => undefined)
  };
}

const defaultDependencies = getDefaultDependencies();
const defaultBridge = defaultDependencies ? createLocalModelOffscreenBridge(defaultDependencies) : null;
let defaultVolunteer: { status(): Promise<VolunteerStatus> } | null = null;
export function sendLocalModelFromBackground(message: LocalModelOffscreenRequest): Promise<LocalModelOffscreenResponse> {
  if (!defaultBridge) return Promise.reject(new Error('Local model offscreen bridge is unavailable.'));
  return defaultBridge.handleRequest(message);
}
/** The service worker's own volunteer status; runtime messages from this context never reach its own listeners. */
export function getBackgroundVolunteerStatus(): Promise<VolunteerStatus> {
  return defaultVolunteer
    ? defaultVolunteer.status()
    : Promise.resolve({ state: 'error', detail: 'Volunteering isn’t available in this browser.' });
}
if (defaultDependencies && defaultBridge) {
  const bridge = defaultBridge;
  chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    if (isProgressMessage(message)) {
      void bridge.handleProgress(message, sender).then(sendResponse).catch((error: unknown) => {
        sendResponse({ ok: false, message: error instanceof Error ? error.message : String(error) });
      });
      return true;
    }
    if (!isLocalModelOffscreenRequest(message, 'background')) return false;
    void bridge.handleRequest(message, sender).then(sendResponse).catch((error) => {
      const response: LocalModelFailureResponse = createLocalModelFailure(
        message,
        'offscreen-unavailable',
        error
      );
      sendResponse(response);
    });
    return true;
  });
  const volunteer = createVolunteerLifecycle({
    loadSettings,
    hasDocument: defaultDependencies.hasDocument,
    ensureDocument: bridge.ensureDocument,
    sendMessage: (message) => chrome.runtime.sendMessage(message)
  });
  defaultVolunteer = volunteer;
  chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
    if (!isVolunteerMessage(message, 'background')) return false;
    void (message.action === 'settings' ? loadSettings() : volunteer.status())
      .then(sendResponse).catch((error) => {
        if (message.action === 'settings') sendResponse(null);
        else sendResponse({ state: 'error', detail: error instanceof Error ? error.message : String(error) });
      });
    return true;
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && SETTINGS_STORAGE_KEY in changes) void volunteer.reconcile();
  });
  chrome.runtime.onStartup?.addListener(() => { void volunteer.reconcile(); });
  chrome.runtime.onInstalled?.addListener(() => { void volunteer.reconcile(); });
  void volunteer.reconcile();
}

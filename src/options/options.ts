import { ensureUiStyles, confirmDialog } from '@nominy/babel-extension-frontend';
import {
  LOCAL_MODEL_BASE_URL,
  LOCAL_MODEL_SAMPLE_URL,
  IS_DEV_LOCAL_MODEL,
  PRIVATE_LOCAL_VALIDATION_NOTICE,
  isBrowserLocalMode,
  loadSettings,
  normalizeL0CustomBaseUrl,
  PUBLIC_L0_BASE_URL,
  saveSettings
} from '../core/settings';
import {
  getLocalModelStatus,
  getCachedBundleDescriptor,
  markLocalModelWebGpuTested,
  removeLocalModels,
  setupLocalModels,
  type LocalModelStatus,
  type LocalModelProgress,
  type CachedBundleDescriptor
} from '../core/local-model-bundle';
import { testLocalModelSample } from '../core/local-model-client';
import { formatOverallLabel, holdOverall, modelDownloadFraction, overallPercent } from '../core/overall-progress';
import type { LocalModelSampleTestResult } from '../core/local-model-offscreen-protocol';
import type { ExtensionSettings } from '../core/types';
import type { VolunteerStatus } from '../core/volunteer-protocol';
import { INFERENCE_RELEASE } from '../core/inference-release';
import { LFM3_TEXT_DECODER_PATH } from '../core/local-lfm3-decoder';
const MAX_TEST_AUDIO_SECONDS = 15;
export function assertLocalModelTestEvidence(
  execution: LocalModelSampleTestResult['execution'],
  descriptor: CachedBundleDescriptor
): void {
  const releasedPaths = Object.keys(INFERENCE_RELEASE.graphs);
  if (!execution || execution.provider !== 'webgpu' || execution.shaderF16 !== true ||
      execution.observedNeuralCpuFallback !== false ||
      !Array.isArray(execution.audioInputs) || execution.audioInputs.length === 0 ||
      execution.audioInputs.some(input => !input || typeof input.lane !== 'string' || !input.lane ||
        !['native-wav', 'browser-decoded'].includes(input.decoder) || !Number.isSafeInteger(input.decodedSampleRate) ||
        input.decodedSampleRate <= 0 || input.exactNativeRate !== (input.decoder === 'native-wav')) ||
      execution.bundleIdentity !== descriptor.identity ||
      !execution.model || execution.model.architecture !== 'babel-e2e-tag-webgpu-v1' ||
      !execution.adapter || execution.adapter.isFallbackAdapter !== false ||
      execution.adapter.shaderF16 !== true ||
      execution.placementAudit?.method !== 'source-nodes-and-webgpu-dispatch-profile' ||
      execution.placementAudit.auditScope !== 'every-run' ||
      execution.placementAudit.subsequentRuns !== 'profiled' ||
      execution.placementAudit.graphOptimizations !== 'disabled' ||
      execution.placementAudit.hostMetadataAllowed !== true ||
      execution.placementAudit.cpuAttemptsPrevented !== false ||
      execution.placementAudit.graphs.length !== releasedPaths.length ||
      releasedPaths.some((path) => {
        const graph = execution.placementAudit.graphs.find((candidate) => candidate.path === path);
        const file = descriptor.files.find((candidate) => candidate.path === path);
        return !graph || !file ||
          !Number.isSafeInteger(graph.requiredGpuNodes) || graph.requiredGpuNodes <= 0 ||
          graph.verifiedGpuNodes !== graph.requiredGpuNodes ||
          !Number.isSafeInteger(graph.gpuPrograms) || graph.gpuPrograms < graph.requiredGpuNodes ||
          !Number.isSafeInteger(graph.verifiedRuns) || graph.verifiedRuns < 1 ||
          !Number.isSafeInteger(graph.executedRuns) || graph.executedRuns !== graph.verifiedRuns;
      })) {
    throw new Error('The test didn’t fully run on your GPU. Download the models again, then retest.');
  }
  // An LLM-text bundle's test must also run its text decoder; every run ends on a stop id or at its length cap.
  const decoder = execution.textDecoder;
  if (descriptor.files.some(file => file.path === LFM3_TEXT_DECODER_PATH) && (!decoder || decoder.provider !== 'webgpu' ||
      !Number.isSafeInteger(decoder.runs) || decoder.runs < 1 || decoder.stopped + decoder.lengthLimited !== decoder.runs ||
      !Number.isSafeInteger(decoder.generatedTokens) || decoder.generatedTokens < 0)) {
    throw new Error('The test didn’t run the LLM text model on your GPU. Download the models again, then retest.');
  }
}

function requireElement<T extends HTMLElement>(selector: string): T {
  const element = document.querySelector(selector);
  if (!(element instanceof HTMLElement)) {
    throw new Error(`Missing required element: ${selector}`);
  }
  return element as T;
}
async function requestHostPermission(baseUrl: string, purpose: string): Promise<void> {
  if (!globalThis.chrome?.permissions?.request) {
    return;
  }
  const originPattern = `${new URL(baseUrl).origin}/*`;
  const granted = await chrome.permissions.request({ origins: [originPattern] });
  if (!granted) {
    throw new Error(`Chrome needs access to ${originPattern} to ${purpose}. Allow it and try again.`);
  }
}
function formatByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB'];
  const unitIndex = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** unitIndex).toFixed(unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}
export interface OptionsDependencies {
  fetchResource: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /** Runs the sample in the offscreen inference owner, which admits the not-yet-tested bundle. */
  transcribeAudio: (audio: Blob, options: { maxDurationSeconds: number }) => Promise<LocalModelSampleTestResult>;
  volunteerStatus?: () => Promise<VolunteerStatus>;
}
const DEFAULT_OPTIONS_DEPENDENCIES: OptionsDependencies = {
  fetchResource: globalThis.fetch.bind(globalThis),
  transcribeAudio: testLocalModelSample
};
export async function boot(overrides: Partial<OptionsDependencies> = {}): Promise<void> {
  ensureUiStyles();
  const dependencies = { ...DEFAULT_OPTIONS_DEPENDENCIES, ...overrides };
  const executionLocationSelect = requireElement<HTMLSelectElement>('#executionLocation');
  const localSettings = requireElement<HTMLElement>('[data-role="local-settings"]');
  const remoteSettings = requireElement<HTMLElement>('[data-role="remote-settings"]');
  const localModelSetup = requireElement<HTMLElement>('[data-role="local-model-setup"]');
  const llmSettings = requireElement<HTMLFieldSetElement>('[data-role="llm-settings"]');
  const llmRefinementEnabledInput = requireElement<HTMLInputElement>('#llmRefinementEnabled');
  const showsLocalModels = (): boolean => executionLocationSelect.value === 'local';
  const backendBaseUrlInput = requireElement<HTMLInputElement>('#backendBaseUrl');
  const openRouterApiKeyInput = requireElement<HTMLInputElement>('#openRouterApiKey');
  const modelInput = requireElement<HTMLInputElement>('#model');
  const serviceTierSelect = requireElement<HTMLSelectElement>('#serviceTier');
  const reasoningEffortSelect = requireElement<HTMLSelectElement>('#reasoningEffort');
  const aiBrokerProviderSelect = requireElement<HTMLSelectElement>('#aiBrokerProvider');
  const l0CustomBaseUrlInput = requireElement<HTMLInputElement>('#l0CustomBaseUrl');
  const remoteInferenceApiKeyInput = requireElement<HTMLInputElement>('#remoteInferenceApiKey');
  const audioInputEnabledInput = requireElement<HTMLInputElement>('#audioInputEnabled');
  const audioEnhancementBackendSelect = requireElement<HTMLSelectElement>('#audioEnhancementBackend');
  const audioEnhancementBaseUrlInput = requireElement<HTMLInputElement>('#audioEnhancementBaseUrl');
  const enhancementRemoteSettings = requireElement<HTMLElement>('[data-role="enhancement-remote-settings"]');
  const volunteerInferenceEnabledInput = requireElement<HTMLInputElement>('#volunteerInferenceEnabled');
  const localTextDecoderSelect = requireElement<HTMLSelectElement>('#localTextDecoder');
  const backgroundDraftTextInput = requireElement<HTMLInputElement>('#backgroundDraftText');
  const volunteerLabel = document.querySelector<HTMLElement>('[data-role="volunteer-label"]');
  const volunteerDescription = document.querySelector<HTMLElement>('[data-role="volunteer-description"]');
  if (volunteerLabel) volunteerLabel.textContent = "Lend my GPU to other users";
  if (volunteerDescription) volunteerDescription.textContent = 'Processes other users’ audio on this PC. Uses your GPU and network. Off by default.';
  const localModelDownloadButton = requireElement<HTMLButtonElement>('[data-role="local-model-download"]');
  const localModelStopButton = requireElement<HTMLButtonElement>('[data-role="local-model-stop"]');
  const localModelRemoveButton = requireElement<HTMLButtonElement>('[data-role="local-model-remove"]');
  const localModelTestAudioInput = requireElement<HTMLInputElement>('#localModelTestAudio');
  const localModelTestButton = requireElement<HTMLButtonElement>('[data-role="local-model-test"]');
  const localModelSuppliedTestButton = requireElement<HTMLButtonElement>('[data-role="local-model-supplied-test"]');
  const localModelStatusElement = requireElement<HTMLElement>('[data-role="local-model-status"]');
  const volunteerStatusElement = requireElement<HTMLElement>('[data-role="volunteer-status"]');
  const localModelProgress = requireElement<HTMLProgressElement>('[data-role="local-model-progress"]');
  const saveButton = requireElement<HTMLButtonElement>('[data-role="save"]');
  const status = requireElement<HTMLElement>('[data-role="status"]');
  let localModelStatus: LocalModelStatus = {
    state: 'not-installed',
    completedBytes: 0,
    totalBytes: 0
  };
  let localModelOperationRunning = false;
  let localModelDownloadController: AbortController | undefined;
  /** Overall value shown for the current install; reset only when a new install starts. */
  let localModelDownloadFraction: number | undefined;
  let localModelNotice = '';
  let localModelNoticeIsError = false;
  let localModelTestSucceeded = false;
  const renderLocalModelControls = (): void => {
    const hasAudioFile = Boolean(localModelTestAudioInput.files?.[0]);
    volunteerInferenceEnabledInput.disabled = IS_DEV_LOCAL_MODEL || localModelOperationRunning;
    localModelTestAudioInput.disabled = localModelOperationRunning || localModelStatus.state !== 'ready';
    localModelDownloadButton.disabled = localModelOperationRunning;
    localModelStopButton.hidden = !localModelDownloadController;
    localModelStopButton.disabled = !localModelDownloadController || localModelDownloadController.signal.aborted;
    localModelRemoveButton.disabled = localModelOperationRunning;
    localModelTestButton.disabled =
      localModelOperationRunning || localModelStatus.state !== 'ready' || !hasAudioFile;
    localModelSuppliedTestButton.disabled = localModelOperationRunning || localModelStatus.state !== 'ready';
    saveButton.disabled = localModelOperationRunning;
    executionLocationSelect.disabled = localModelOperationRunning;
    const downloading = localModelStatus.state === 'downloading';
    if (downloading) {
      localModelDownloadFraction = holdOverall(localModelDownloadFraction, modelDownloadFraction(localModelStatus));
    }
    localModelProgress.hidden = !downloading;
    localModelProgress.max = 100;
    if (downloading && localModelDownloadFraction !== undefined) {
      localModelProgress.value = overallPercent(localModelDownloadFraction);
    } else {
      localModelProgress.removeAttribute('value');
    }
    const statusIsError = localModelNoticeIsError || localModelStatus.state === 'error';
    localModelStatusElement.setAttribute('role', statusIsError ? 'alert' : 'status');
    localModelStatusElement.setAttribute('aria-live', statusIsError ? 'assertive' : 'polite');
    if (localModelNotice) {
      localModelStatusElement.textContent = localModelNotice;
    } else if (localModelStatus.state === 'ready') {
      localModelStatusElement.textContent =
        `Models ready (${formatByteCount(localModelStatus.totalBytes)}). ` +
        (localModelStatus.tested ? 'Test passed.' : 'Run a test before use.');
    } else if (downloading) {
      const { completedBytes, totalBytes } = localModelStatus;
      localModelStatusElement.textContent = formatOverallLabel('Downloading models', localModelDownloadFraction,
        totalBytes <= 0 ? '' : completedBytes >= totalBytes ? 'finishing'
          : `${formatByteCount(completedBytes)} of ${formatByteCount(totalBytes)}`);
    } else if (localModelStatus.state === 'stopped') {
      localModelStatusElement.textContent =
        'Download stopped. Click Download to resume.';
    } else if (localModelStatus.state === 'error') {
      localModelStatusElement.textContent =
        localModelStatus.error || 'Setup failed. Click Download to try again.';
    } else {
      localModelStatusElement.textContent = 'Not installed. Download the models, then run a test.';
    }
    if (localModelStatus.verification?.validationOnly) {
      localModelStatusElement.textContent = `${PRIVATE_LOCAL_VALIDATION_NOTICE} ${localModelStatusElement.textContent}`;
    }
  };
  const refreshLocalModelStatus = async (): Promise<void> => {
    localModelNotice = '';
    if (!showsLocalModels()) return;
    localModelNoticeIsError = false;
    try {
      localModelStatus = await getLocalModelStatus(LOCAL_MODEL_BASE_URL);
    } catch (error) {
      localModelStatus = {
        state: 'error',
        completedBytes: 0,
        totalBytes: 0,
        error: error instanceof Error ? error.message : String(error)
      };
    }
    renderLocalModelControls();
  };
  const writeSettingsToControls = (settings: ExtensionSettings): void => {
    executionLocationSelect.value = settings.executionLocation;
    backendBaseUrlInput.value = settings.backendBaseUrl;
    openRouterApiKeyInput.value = settings.openRouterApiKey;
    modelInput.value = settings.model;
    serviceTierSelect.value = settings.serviceTier;
    reasoningEffortSelect.value = settings.reasoningEffort;
    aiBrokerProviderSelect.value = settings.aiBrokerProvider;
    l0CustomBaseUrlInput.value = settings.l0CustomBaseUrl;
    remoteInferenceApiKeyInput.value = settings.remoteInferenceApiKey;
    llmRefinementEnabledInput.checked = settings.llmRefinementEnabled;
    audioInputEnabledInput.checked = settings.audioInputEnabled;
    audioEnhancementBackendSelect.value = settings.audioEnhancementBackend;
    audioEnhancementBaseUrlInput.value = settings.audioEnhancementBaseUrl;
    volunteerInferenceEnabledInput.checked = settings.volunteerInferenceEnabled;
    localTextDecoderSelect.value = settings.localTextDecoder;
    backgroundDraftTextInput.checked = settings.backgroundDraftText;
  };
  let persistedSettings = await loadSettings();
  const refreshVolunteerStatus = async (): Promise<void> => {
    if (!showsLocalModels()) return;
    if (IS_DEV_LOCAL_MODEL) {
      volunteerStatusElement.textContent = 'Volunteering isn’t available in this test build.';
      volunteerStatusElement.setAttribute('role', 'status');
      return;
    }
    const selectedLocal = showsLocalModels();
    const savedLocal = isBrowserLocalMode(persistedSettings);
    if (selectedLocal !== savedLocal ||
        volunteerInferenceEnabledInput.checked !== persistedSettings.volunteerInferenceEnabled) {
      const selected = selectedLocal && volunteerInferenceEnabledInput.checked;
      const saved = savedLocal && persistedSettings.volunteerInferenceEnabled;
      volunteerStatusElement.textContent = selected && !saved
        ? 'Save to start volunteering.'
        : !selected && saved
          ? 'Save to stop volunteering.'
          : 'Save to apply.';
      volunteerStatusElement.setAttribute('role', 'status');
      return;
    }
    let worker: VolunteerStatus;
    if (!savedLocal) {
      worker = { state: 'disabled' };
    } else if (!persistedSettings.volunteerInferenceEnabled) {
      worker = { state: 'disabled' };
    } else {
      try {
        worker = dependencies.volunteerStatus
          ? await dependencies.volunteerStatus()
          : await chrome.runtime.sendMessage({ type: 'babel-l0-volunteer', target: 'background', action: 'status' });
        if (!worker || !['disabled', 'connecting', 'connected', 'busy', 'error'].includes(worker.state)) {
          throw new Error('Unexpected status.');
        }
      } catch (error) {
        worker = { state: 'error', detail: error instanceof Error ? error.message : String(error) };
      }
    }
    const label: Record<VolunteerStatus['state'], string> = {
      disabled: 'Off.',
      connecting: 'Connecting…',
      connected: 'On. Waiting for work.',
      busy: 'Working on a task.',
      error: 'Disconnected. It will reconnect when it can.'
    };
    volunteerStatusElement.textContent = `Volunteering: ${label[worker.state]}${worker.detail ? ` ${worker.detail}` : ''}`;
    volunteerStatusElement.setAttribute('role', worker.state === 'error' ? 'alert' : 'status');
  };
  let localModelsInitialized = false;
  let volunteerStatusRunning = false;
  let stopVolunteerStatus = (): void => {};
  const renderSettings = async (): Promise<void> => {
    const local = showsLocalModels();
    localSettings.hidden = !local;
    remoteSettings.hidden = local;
    l0CustomBaseUrlInput.disabled = local;
    remoteInferenceApiKeyInput.disabled = local;
    llmSettings.hidden = !llmRefinementEnabledInput.checked;
    llmSettings.disabled = !llmRefinementEnabledInput.checked;
    enhancementRemoteSettings.hidden = audioEnhancementBackendSelect.value !== 'swarm';
    audioEnhancementBaseUrlInput.disabled = enhancementRemoteSettings.hidden;
    localModelSetup.hidden = !local;
    if (!showsLocalModels()) {
      stopVolunteerStatus();
      return;
    }
    if (!localModelsInitialized) {
      localModelsInitialized = true;
      await refreshLocalModelStatus();
      localModelTestSucceeded = localModelStatus.state === 'ready' && localModelStatus.tested === true;
    }
    renderLocalModelControls();
    if (!showsLocalModels()) return;
    await refreshVolunteerStatus();
    if (IS_DEV_LOCAL_MODEL || !showsLocalModels() || volunteerStatusRunning) return;
    const volunteerStatusTimer = setInterval(() => { void refreshVolunteerStatus(); }, 3_000);
    volunteerStatusRunning = true;
    stopVolunteerStatus = (): void => {
      clearInterval(volunteerStatusTimer);
      volunteerStatusRunning = false;
    };
    if (typeof volunteerStatusTimer === 'object' && 'unref' in volunteerStatusTimer) volunteerStatusTimer.unref();
  };
  writeSettingsToControls(persistedSettings);
  await renderSettings();
  window.addEventListener('pagehide', () => stopVolunteerStatus(), { once: true });
  executionLocationSelect.addEventListener('change', () => { void renderSettings(); });
  llmRefinementEnabledInput.addEventListener('change', () => { void renderSettings(); });
  audioEnhancementBackendSelect.addEventListener('change', () => { void renderSettings(); });
  localModelTestAudioInput.addEventListener('change', renderLocalModelControls);
  volunteerInferenceEnabledInput.addEventListener('change', () => { void refreshVolunteerStatus(); });
  const installModels = (): void => {
    if (!showsLocalModels() || localModelOperationRunning) return;
    localModelTestSucceeded = false;
    localModelOperationRunning = true;
    const controller = new AbortController();
    localModelDownloadController = controller;
    localModelDownloadFraction = undefined;
    localModelNotice = '';
    localModelNoticeIsError = false;
    localModelStatus = { state: 'downloading', completedBytes: 0, totalBytes: 0 };
    renderLocalModelControls();
    const checkStopped = (): void => {
      if (controller.signal.aborted) throw new DOMException('Download stopped', 'AbortError');
    };
    void requestHostPermission(LOCAL_MODEL_BASE_URL, 'download the models')
      .then(() => {
        checkStopped();
        void refreshVolunteerStatus();
        return setupLocalModels(LOCAL_MODEL_BASE_URL, (progress: LocalModelProgress) => {
          localModelStatus = { state: 'downloading', ...progress };
          renderLocalModelControls();
        }, controller.signal);
      })
      .then((readyStatus) => {
        if (readyStatus.state !== 'ready') {
          throw new Error(readyStatus.error || 'Download didn’t finish. Try again.');
        }
        localModelStatus = readyStatus;
        localModelTestSucceeded = readyStatus.tested === true;
        localModelNotice = localModelTestSucceeded
          ? 'Models ready. Drafting runs on this PC.'
          : 'Download complete. Run a test before use.';
        localModelNoticeIsError = false;
      })
      .catch((error) => {
        if (error instanceof Error && error.name === 'AbortError') {
          localModelStatus = { ...localModelStatus, state: 'stopped' };
          localModelNotice = 'Download stopped. Click Download to resume.';
          localModelNoticeIsError = false;
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        localModelStatus = { ...localModelStatus, state: 'error', error: message };
        localModelNotice = `Download failed. Check your connection and try again. (${message})`;
        localModelNoticeIsError = true;
      })
      .finally(() => {
        localModelDownloadController = undefined;
        localModelOperationRunning = false;
        renderLocalModelControls();
      });
  };
  localModelStopButton.addEventListener('click', () => {
    if (!localModelDownloadController || localModelDownloadController.signal.aborted) return;
    localModelDownloadController.abort();
    localModelNotice = 'Stopping…';
    localModelNoticeIsError = false;
    renderLocalModelControls();
  });
  localModelDownloadButton.addEventListener('click', installModels);
  localModelRemoveButton.addEventListener('click', async () => {
    if (!showsLocalModels() || localModelOperationRunning) return;
    if (!(await confirmDialog({ accent: 'purple', title: 'Remove models?', message: 'You’ll need to download and test them again to draft on this PC.', confirmLabel: 'Remove' }))) {
      return;
    }
    if (localModelOperationRunning) return;
    localModelOperationRunning = true;
    localModelNotice = 'Removing models…';
    localModelNoticeIsError = false;
    renderLocalModelControls();
    void removeLocalModels()
      .then(() => {
        localModelStatus = { state: 'not-installed', completedBytes: 0, totalBytes: 0 };
        localModelTestSucceeded = false;
        localModelTestAudioInput.value = '';
        localModelNotice = 'Models removed. Download them again to draft on this PC.';
        localModelNoticeIsError = false;
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        localModelNotice = `Couldn’t remove models. Reload this page and try again. (${message})`;
        localModelNoticeIsError = true;
      })
      .finally(() => {
        localModelOperationRunning = false;
        renderLocalModelControls();
      });
  });
  const runLocalModelTest = async (file: File): Promise<void> => {
    if (file.size === 0 || (!file.type.startsWith('audio/') && !file.name.toLowerCase().endsWith('.wav'))) {
      throw new Error('Choose an audio file.');
    }
    localModelNotice = 'Testing…';
    renderLocalModelControls();
    const descriptor = await getCachedBundleDescriptor(LOCAL_MODEL_BASE_URL);
    if (!descriptor) throw new Error('Download the models first.');
    const result = await dependencies.transcribeAudio(file, { maxDurationSeconds: MAX_TEST_AUDIO_SECONDS });
    assertLocalModelTestEvidence(result.execution, descriptor);
    const transcript = result.text.trim() || '[no speech heard]';
    localModelNotice = `Test passed (${result.durationSeconds.toFixed(1)}s): ${transcript}`;
    await markLocalModelWebGpuTested(LOCAL_MODEL_BASE_URL, descriptor.identity);
    localModelStatus = await getLocalModelStatus(LOCAL_MODEL_BASE_URL);
    localModelTestSucceeded = true;
    localModelNoticeIsError = false;
  };
  const startLocalModelTest = (loadFile: () => Promise<File>): void => {
    if (!showsLocalModels() || localModelOperationRunning) return;
    localModelOperationRunning = true;
    localModelNoticeIsError = false;
    renderLocalModelControls();
    void loadFile()
      .then(runLocalModelTest)
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        localModelNotice = `Test failed. ${message}`;
        localModelNoticeIsError = true;
      })
      .finally(() => {
        localModelOperationRunning = false;
        renderLocalModelControls();
      });
  };
  localModelTestButton.addEventListener('click', () => {
    if (!showsLocalModels() || localModelOperationRunning) return;
    const file = localModelTestAudioInput.files?.[0];
    if (!file) {
      localModelNotice = 'Choose an audio file first.';
      localModelNoticeIsError = true;
      renderLocalModelControls();
      return;
    }
    startLocalModelTest(() => Promise.resolve(file));
  });
  localModelSuppliedTestButton.addEventListener('click', () => {
    if (!showsLocalModels() || localModelOperationRunning) return;
    localModelNotice = 'Getting the sample…';
    startLocalModelTest(async () => {
      let response: Response;
      try {
        response = await dependencies.fetchResource(LOCAL_MODEL_SAMPLE_URL);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`Couldn’t get the sample. Check your connection and try again. (${detail})`);
      }
      if (!response.ok) {
        throw new Error(
          `Couldn’t get the sample (HTTP ${response.status}). Try again later.`
        );
      }
      const blob = await response.blob();
      if (blob.size === 0) {
        throw new Error('The sample was empty. Try again later.');
      }
      return new File([blob], 'sample-russian-15s.wav', { type: blob.type || 'audio/wav' });
    });
  });
  saveButton.addEventListener('click', () => {
    status.textContent = 'Saving…';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    const settingsToSave = {
      ...persistedSettings,
      executionLocation: showsLocalModels() ? 'local' : 'remote',
      llmRefinementEnabled: llmRefinementEnabledInput.checked,
      backendBaseUrl: backendBaseUrlInput.value,
      openRouterApiKey: openRouterApiKeyInput.value,
      model: modelInput.value,
      serviceTier: serviceTierSelect.value,
      reasoningEffort: reasoningEffortSelect.value,
      aiBrokerProvider: aiBrokerProviderSelect.value,
      l0CustomBaseUrl: l0CustomBaseUrlInput.value.trim() ? normalizeL0CustomBaseUrl(l0CustomBaseUrlInput.value) : PUBLIC_L0_BASE_URL,
      remoteInferenceApiKey: remoteInferenceApiKeyInput.value,
      audioInputEnabled: audioInputEnabledInput.checked,
      audioEnhancementBackend: audioEnhancementBackendSelect.value,
      audioEnhancementBaseUrl: normalizeL0CustomBaseUrl(audioEnhancementBaseUrlInput.value) || PUBLIC_L0_BASE_URL,
      volunteerInferenceEnabled: IS_DEV_LOCAL_MODEL
        ? persistedSettings.volunteerInferenceEnabled
        : volunteerInferenceEnabledInput.checked,
      localTextDecoder: localTextDecoderSelect.value,
      backgroundDraftText: backgroundDraftTextInput.checked
    };
    const requestRemoteAccess = async (): Promise<void> => {
      if (settingsToSave.executionLocation === 'remote') {
        if (!settingsToSave.l0CustomBaseUrl) throw new Error('Enter a server address for Remote GPU.');
        await requestHostPermission(settingsToSave.l0CustomBaseUrl, 'draft on the remote GPU');
      }
      if (settingsToSave.audioEnhancementBackend === 'swarm') {
        await requestHostPermission(settingsToSave.audioEnhancementBaseUrl, 'denoise remotely');
      }
    };
    void requestRemoteAccess()
      .then(() => saveSettings(settingsToSave))
      .then((saved) => {
        persistedSettings = saved;
        writeSettingsToControls(saved);
        renderLocalModelControls();
        void renderSettings();
        status.textContent = 'Saved. Reload Babel tabs to apply.';
        status.setAttribute('role', 'status');
        status.setAttribute('aria-live', 'polite');
      })
      .catch((error) => {
        status.textContent = error instanceof Error ? error.message : String(error);
        status.setAttribute('role', 'alert');
        status.setAttribute('aria-live', 'assertive');
      });
  });
}
if (globalThis.document?.currentScript) {
  void boot();
}

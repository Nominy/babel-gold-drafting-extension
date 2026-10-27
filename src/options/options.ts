import { ensureUiStyles, confirmDialog } from '@nominy/babel-extension-frontend';
import {
  LOCAL_MODEL_BASE_URL,
  LOCAL_MODEL_SAMPLE_URL,
  IS_DEV_LOCAL_MODEL,
  permitsPrivateLocalValidation,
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
import type { LocalModelSampleTestResult } from '../core/local-model-offscreen-protocol';
import type { ExtensionSettings } from '../core/types';
import type { VolunteerStatus } from '../core/volunteer-protocol';
import { INFERENCE_RELEASE, getLocalApplicationSourceSha256 } from '../core/inference-release';
const MAX_TEST_AUDIO_SECONDS = 15;
export function assertLocalModelTestEvidence(
  execution: LocalModelSampleTestResult['execution'],
  descriptor: CachedBundleDescriptor
): void {
  const releasedPaths = Object.keys(INFERENCE_RELEASE.graphs);
  const source = descriptor.source.e2e, release = INFERENCE_RELEASE.e2e;
  const applicationSourceSha256 = getLocalApplicationSourceSha256();
  if (!execution || execution.provider !== 'webgpu' || execution.shaderF16 !== true ||
      execution.observedNeuralCpuFallback !== false ||
      !applicationSourceSha256 || execution.applicationSourceSha256 !== applicationSourceSha256 ||
      !descriptor.verification || !execution.verification ||
      !descriptor.verification.productionApproved && !permitsPrivateLocalValidation(descriptor.baseUrl) ||
      Object.keys(execution.verification).length !== Object.keys(descriptor.verification).length ||
      Object.entries(descriptor.verification).some(([key, value]) =>
        (execution.verification as unknown as Record<string, unknown>)[key] !== value) ||
      !Array.isArray(execution.audioInputs) || execution.audioInputs.length === 0 ||
      execution.audioInputs.some(input => !input || typeof input.lane !== 'string' || !input.lane ||
        !['native-wav', 'browser-decoded'].includes(input.decoder) || !Number.isSafeInteger(input.decodedSampleRate) ||
        input.decodedSampleRate <= 0 || input.exactNativeRate !== (input.decoder === 'native-wav')) ||
      execution.bundleIdentity !== descriptor.identity ||
      typeof execution.runtimeBuildSha256 !== 'string' || !execution.runtimeBuildSha256 ||
      !execution.model || execution.model.architecture !== 'babel-e2e-tag-webgpu-v1' ||
      execution.model.releaseId !== INFERENCE_RELEASE.id || descriptor.releaseId !== INFERENCE_RELEASE.id ||
      execution.model.checkpointSha256 !== source.checkpointSha256 || source.checkpointSha256 !== release.checkpointSha256 ||
      execution.model.graphSha256 !== source.graphSha256 || source.graphSha256 !== release.graphSha256 ||
      execution.model.sidecarSha256 !== source.sidecarSha256 || source.sidecarSha256 !== release.sidecarSha256 ||
      execution.model.frontendSha256 !== (source as Record<string, string>).frontendSha256 ||
      execution.model.frontendSha256 !== (INFERENCE_RELEASE.resources as Record<string, string>)['e2e/asr-frontend.json'] ||
      execution.model.segmentationSha256 !== (source as Record<string, string>).segmentationSha256 ||
      execution.model.segmentationSha256 !== (INFERENCE_RELEASE.resources as Record<string, string>)['e2e/segmentation.json'] ||
      !execution.adapter || execution.adapter.isFallbackAdapter !== false ||
      execution.adapter.shaderF16 !== true ||
      execution.placementAudit?.method !== 'sha256-bound-source-nodes-and-webgpu-dispatch-profile' ||
      execution.placementAudit.auditScope !== 'every-run' ||
      execution.placementAudit.subsequentRuns !== 'profiled' ||
      execution.placementAudit.graphOptimizations !== 'disabled' ||
      execution.placementAudit.hostMetadataAllowed !== true ||
      execution.placementAudit.cpuAttemptsPrevented !== false ||
      execution.placementAudit.graphs.length !== releasedPaths.length ||
      releasedPaths.some((path) => {
        const graph = execution.placementAudit.graphs.find((candidate) => candidate.path === path);
        const file = descriptor.files.find((candidate) => candidate.path === path);
        const releasedSha256 = (INFERENCE_RELEASE.graphs as Record<string, string>)[path];
        return !graph || !file || graph.sha256 !== file.sha256 || file.sha256 !== releasedSha256 ||
          !Number.isSafeInteger(graph.requiredGpuNodes) || graph.requiredGpuNodes <= 0 ||
          graph.verifiedGpuNodes !== graph.requiredGpuNodes ||
          !Number.isSafeInteger(graph.gpuPrograms) || graph.gpuPrograms < graph.requiredGpuNodes ||
          !Number.isSafeInteger(graph.verifiedRuns) || graph.verifiedRuns < 1 ||
          !Number.isSafeInteger(graph.executedRuns) || graph.executedRuns !== graph.verifiedRuns;
      })) {
    throw new Error('The test did not prove complete local e2e-tag model WebGPU execution with the current bundle. No local activation or cloud fallback occurred.');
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
    throw new Error(`Host access is required to ${purpose}: ${originPattern}`);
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
  const volunteerLabel = document.querySelector<HTMLElement>('[data-role="volunteer-label"]');
  const volunteerDescription = document.querySelector<HTMLElement>('[data-role="volunteer-description"]');
  if (volunteerLabel) volunteerLabel.textContent = "Volunteer GPU for other users' ZipEnhancer / L0 audio";
  if (volunteerDescription) volunteerDescription.textContent = 'Off for new installs. This permits downloading other users’ audio and using your GPU/network. ZipEnhancer needs a supported GPU; L0 also needs its verified downloaded bundle. Save Settings to apply.';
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
  let localModelPhase: LocalModelProgress['phase'];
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
    const showProgress = localModelStatus.state === 'downloading' && localModelStatus.totalBytes > 0;
    localModelProgress.hidden = !showProgress;
    localModelProgress.max = Math.max(localModelStatus.totalBytes, 1);
    localModelProgress.value = Math.min(localModelStatus.completedBytes, localModelProgress.max);
    const statusIsError = localModelNoticeIsError || localModelStatus.state === 'error';
    localModelStatusElement.setAttribute('role', statusIsError ? 'alert' : 'status');
    localModelStatusElement.setAttribute('aria-live', statusIsError ? 'assertive' : 'polite');
    if (localModelNotice) {
      localModelStatusElement.textContent = localModelNotice;
    } else if (localModelStatus.state === 'ready') {
      const e2e = localModelStatus.source?.e2e;
      localModelStatusElement.textContent =
        `Local e2e-tag model ${INFERENCE_RELEASE.id} — ${formatByteCount(localModelStatus.totalBytes)} verified and cached. ` +
        (localModelStatus.tested ? 'WebGPU audio test passed for this bundle.' : 'Run the WebGPU audio test before use.') +
        ` Checkpoint ${e2e?.checkpointSha256 ?? 'unknown'}; graph ${e2e?.graphSha256 ?? 'unknown'}.`;
    } else if (localModelStatus.state === 'downloading') {
      const currentPath = localModelStatus.currentPath ? ` (${localModelStatus.currentPath})` : '';
      localModelStatusElement.textContent =
        `${localModelPhase === 'verifying' ? 'Verifying' : localModelPhase === 'saving' ? 'Saving' : 'Downloading'} ${formatByteCount(localModelStatus.completedBytes)} of ` +
        `${formatByteCount(localModelStatus.totalBytes)}${currentPath}`;
    } else if (localModelStatus.state === 'stopped') {
      localModelStatusElement.textContent =
        'Download stopped. Verified chunks are retained; click Download models to resume. No partial bundle was activated.';
    } else if (localModelStatus.state === 'error') {
      localModelStatusElement.textContent =
        localModelStatus.error || 'Local model setup failed. Click Download models to retry.';
    } else {
      localModelStatusElement.textContent = 'Not installed. Download the shared GigaAM E2E model bundle, then pass its WebGPU audio test. No LLM or API key is required for ASR. Hardware WebGPU is required.';
    }
    const verification = localModelStatus.verification;
    if (verification) {
      const warning = verification.validationOnly ? `${PRIVATE_LOCAL_VALIDATION_NOTICE} ` : '';
      const lm = verification.lmBackendTestedClips === undefined ? '' :
        ` Shipped-LM cross-backend exact: ${verification.lmBackendPassedClips}/${verification.lmBackendTestedClips} (diagnostic, not quality approval).`;
      const approval = verification.approvalMethod === 'explicit-owner-test-drive-approval' ||
        verification.approvalMethod === 'explicit-owner-reviewed-metrics-approval'
        ? ' Owner-approved release; benchmark figures are historical, not fresh automated native acceptance.' : '';
      localModelStatusElement.textContent = `${warning}${localModelStatusElement.textContent} ` +
        `Profile ${verification.profile}; strictNumericPass:${verification.strictNumericPass}; productionApproved:${verification.productionApproved}; ` +
        `strict comparisons ${verification.strictComparisonPassedClips}/${verification.evaluatedClips}.${lm}${approval}`;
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
  };
  let persistedSettings = await loadSettings();
  const refreshVolunteerStatus = async (): Promise<void> => {
    if (!showsLocalModels()) return;
    if (IS_DEV_LOCAL_MODEL) {
      volunteerStatusElement.textContent = 'Own-task WebGPU trial; shared coordinator not enabled. Your stored volunteer preference is preserved, but no shared jobs run in this dev build.';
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
        ? 'Volunteer: Save Settings to start volunteering.'
        : !selected && saved
          ? 'Volunteer: Save Settings to stop new volunteer work.'
          : 'Volunteer: Save Settings to apply your participation preference.';
      volunteerStatusElement.setAttribute('role', 'status');
      return;
    }
    let worker: VolunteerStatus;
    if (!savedLocal) {
      worker = { state: 'disabled' };
    } else if (!persistedSettings.volunteerInferenceEnabled) {
      worker = { state: 'disabled', detail: 'Swarm participation is off; local models remain available for your own tasks.' };
    } else {
      try {
        worker = dependencies.volunteerStatus
          ? await dependencies.volunteerStatus()
          : await chrome.runtime.sendMessage({ type: 'babel-l0-volunteer', target: 'background', action: 'status' });
        if (!worker || !['disabled', 'connecting', 'connected', 'busy', 'error'].includes(worker.state)) {
          throw new Error('Worker returned an invalid status.');
        }
      } catch (error) {
        worker = { state: 'error', detail: error instanceof Error ? error.message : String(error) };
      }
    }
    const label: Record<VolunteerStatus['state'], string> = {
      disabled: 'Not volunteering.',
      connecting: 'Connecting to the L0 coordinator…',
      connected: 'Connected and available for volunteer jobs.',
      busy: 'Busy processing a volunteer job.',
      error: 'Disconnected from the L0 coordinator.'
    };
    volunteerStatusElement.textContent = `Volunteer: ${label[worker.state]}${worker.detail ? ` ${worker.detail}` : ''}`;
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
    localModelPhase = 'downloading';
    localModelNotice = '';
    localModelNoticeIsError = false;
    localModelStatus = { state: 'downloading', completedBytes: 0, totalBytes: 0 };
    renderLocalModelControls();
    const checkStopped = (): void => {
      if (controller.signal.aborted) throw new DOMException('Download stopped', 'AbortError');
    };
    void requestHostPermission(LOCAL_MODEL_BASE_URL, 'download the model bundle')
      .then(() => {
        checkStopped();
        void refreshVolunteerStatus();
        return setupLocalModels(LOCAL_MODEL_BASE_URL, (progress: LocalModelProgress) => {
          localModelStatus = { state: 'downloading', ...progress };
          localModelPhase = progress.phase;
          renderLocalModelControls();
        }, controller.signal);
      })
      .then((readyStatus) => {
        if (readyStatus.state !== 'ready') {
          throw new Error(readyStatus.error || 'Download ended without a verified ready bundle.');
        }
        localModelStatus = readyStatus;
        localModelTestSucceeded = readyStatus.tested === true;
        localModelNotice = localModelTestSucceeded
          ? 'Installation verified. The e2e-tag model WebGPU audio test has already passed for this bundle. Subsequent drafting is fully local; no LLM or API key is required.'
          : 'Installation complete and verified; audio test not yet run. Run a short audio test of every released graph on hardware WebGPU before use. Subsequent drafting is fully local; no LLM or API key is required.';
        localModelNoticeIsError = false;
      })
      .catch((error) => {
        if (error instanceof Error && error.name === 'AbortError') {
          localModelStatus = { ...localModelStatus, state: 'stopped' };
          localModelNotice = 'Download stopped. Verified chunks are retained; click Download models to resume. No partial bundle was activated.';
          localModelNoticeIsError = false;
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        const context = `${localModelPhase ?? 'downloading'}${localModelStatus.currentPath ? ` ${localModelStatus.currentPath}` : ''}`;
        localModelStatus = { ...localModelStatus, state: 'error', error: message };
        localModelNotice = `Model download failed (${context}): ${message}`;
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
    localModelNotice = 'Stopping download… Waiting for the current network, checksum or cache operation to drain. Verified chunks will be retained for resume; no partial bundle will be activated.';
    localModelNoticeIsError = false;
    renderLocalModelControls();
  });
  localModelDownloadButton.addEventListener('click', installModels);
  localModelRemoveButton.addEventListener('click', async () => {
    if (!showsLocalModels() || localModelOperationRunning) return;
    if (!(await confirmDialog({ accent: 'purple', title: 'Remove local models?', message: 'Remove the downloaded local model bundle? This PC transcription will require download and testing again; no remote fallback will be enabled.', confirmLabel: 'Remove models' }))) {
      return;
    }
    if (localModelOperationRunning) return;
    localModelOperationRunning = true;
    localModelNotice = 'Removing downloaded local models…';
    localModelNoticeIsError = false;
    renderLocalModelControls();
    void removeLocalModels()
      .then(() => {
        localModelStatus = { state: 'not-installed', completedBytes: 0, totalBytes: 0 };
        localModelTestSucceeded = false;
        localModelTestAudioInput.value = '';
        localModelNotice = 'Downloaded models removed. This PC transcription remains selected and requires a verified, tested bundle before use.';
        localModelNoticeIsError = false;
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        localModelNotice = `Could not remove local models: ${message} Try again or reload the options page.`;
        localModelNoticeIsError = true;
      })
      .finally(() => {
        localModelOperationRunning = false;
        renderLocalModelControls();
      });
  });
  const runLocalModelTest = async (file: File): Promise<void> => {
    if (file.size === 0 || (!file.type.startsWith('audio/') && !file.name.toLowerCase().endsWith('.wav'))) {
      throw new Error('Choose a non-empty WAV or another supported audio file.');
    }
    localModelNotice = 'Decoding this sample and testing the local e2e-tag model on WebGPU…';
    renderLocalModelControls();
    const descriptor = await getCachedBundleDescriptor(LOCAL_MODEL_BASE_URL);
    if (!descriptor) throw new Error('Download and verify the local e2e-tag model bundle before testing.');
    const result = await dependencies.transcribeAudio(file, { maxDurationSeconds: MAX_TEST_AUDIO_SECONDS });
    assertLocalModelTestEvidence(result.execution, descriptor);
    const transcript = result.text.trim() || '[No speech recognized]';
    localModelNotice = `Test succeeded (${result.durationSeconds.toFixed(1)}s): ${transcript}`;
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
        localModelNotice = `Local model test failed: ${message}`;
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
      localModelNotice = 'Choose a WAV or another supported audio file before testing.';
      localModelNoticeIsError = true;
      renderLocalModelControls();
      return;
    }
    startLocalModelTest(() => Promise.resolve(file));
  });
  localModelSuppliedTestButton.addEventListener('click', () => {
    if (!showsLocalModels() || localModelOperationRunning) return;
    localModelNotice = 'Fetching the supplied public-domain sample…';
    startLocalModelTest(async () => {
      let response: Response;
      try {
        response = await dependencies.fetchResource(LOCAL_MODEL_SAMPLE_URL);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`Could not fetch the supplied sample from the Babel model supplier: ${detail}`);
      }
      if (!response.ok) {
        throw new Error(
          `The Babel model supplier returned HTTP ${response.status} while fetching the supplied sample. Try again later.`
        );
      }
      const blob = await response.blob();
      if (blob.size === 0) {
        throw new Error('The Babel model supplier returned an empty supplied sample. Try again later.');
      }
      return new File([blob], 'sample-russian-15s.wav', { type: blob.type || 'audio/wav' });
    });
  });
  saveButton.addEventListener('click', () => {
    status.textContent = 'Saving...';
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
      l0CustomBaseUrl: normalizeL0CustomBaseUrl(l0CustomBaseUrlInput.value),
      remoteInferenceApiKey: remoteInferenceApiKeyInput.value,
      audioInputEnabled: audioInputEnabledInput.checked,
      audioEnhancementBackend: audioEnhancementBackendSelect.value,
      audioEnhancementBaseUrl: normalizeL0CustomBaseUrl(audioEnhancementBaseUrlInput.value) || PUBLIC_L0_BASE_URL,
      volunteerInferenceEnabled: IS_DEV_LOCAL_MODEL
        ? persistedSettings.volunteerInferenceEnabled
        : volunteerInferenceEnabledInput.checked
    };
    const requestRemoteAccess = async (): Promise<void> => {
      if (settingsToSave.executionLocation === 'remote') {
        if (!settingsToSave.l0CustomBaseUrl) throw new Error('Enter a compatible Remote GPU base URL before selecting Remote GPU.');
        await requestHostPermission(settingsToSave.l0CustomBaseUrl, 'use the shared GigaAM E2E remote endpoint');
      }
      if (settingsToSave.audioEnhancementBackend === 'swarm') {
        await requestHostPermission(settingsToSave.audioEnhancementBaseUrl, 'use remote ZipEnhancer inference');
      }
    };
    void requestRemoteAccess()
      .then(() => saveSettings(settingsToSave))
      .then((saved) => {
        persistedSettings = saved;
        writeSettingsToControls(saved);
        renderLocalModelControls();
        void renderSettings();
        status.textContent = 'Saved. ZipEnhancer processing applies to the next enhancement; reload the current task to restart. Reload Babel tabs to pick up other settings.';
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

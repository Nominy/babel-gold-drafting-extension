import { setupLocalModels, getCachedBundleDescriptor, getLocalModelStatus, markLocalModelWebGpuTested, removeLocalModels } from '../core/local-model-bundle';
import { INFERENCE_RELEASE } from '../core/inference-release';
import { LOCAL_MODEL_BASE_URL, LOCAL_MODEL_SAMPLE_URL, DEFAULT_SETTINGS } from '../core/settings';
import { localInference } from '../core/inference-host';
import { enhanceAudioTracks, getAudioEnhancementModel } from '../core/audio-enhancement-runtime';
import { createHostApi, type HostGpu } from './host-api';

// Native hosts (Transcription Studio) use Gold's "This PC" settings: the bundle's default text model.
const hostApi = createHostApi({
  release: INFERENCE_RELEASE.id,
  modelBaseUrl: LOCAL_MODEL_BASE_URL,
  sampleUrl: LOCAL_MODEL_SAMPLE_URL,
  fetch: globalThis.fetch.bind(globalThis),
  gpu: (globalThis.navigator as Navigator & { gpu?: HostGpu }).gpu,
  modelStatus: () => getLocalModelStatus(LOCAL_MODEL_BASE_URL),
  bundle: () => getCachedBundleDescriptor(LOCAL_MODEL_BASE_URL),
  installModels: (onProgress, signal) => setupLocalModels(LOCAL_MODEL_BASE_URL, onProgress, signal),
  removeModels: removeLocalModels,
  markTested: identity => markLocalModelWebGpuTested(LOCAL_MODEL_BASE_URL, identity),
  transcribe: localInference.transcribe,
  timing: localInference.generateTiming,
  draftTextMode: () => localInference.resolveDraftTextMode(DEFAULT_SETTINGS),
  draftText: (job, tracks, callbacks, taskId, signal) => localInference.generateDraftText(DEFAULT_SETTINGS, job, tracks, callbacks, taskId, signal),
  renderDraft: localInference.renderDraft,
  enhance: enhanceAudioTracks,
  enhancementModel: getAudioEnhancementModel
});

Object.assign(globalThis, { babelInference: {
  release: INFERENCE_RELEASE.id,
  // Native host API (contract: envelope results, requestId + cancel, audio sources by URL).
  ...hostApi
} });

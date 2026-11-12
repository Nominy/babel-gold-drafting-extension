import { createInferenceRuntime } from '@nominy/babel-inference-runtime/runtime';
import { INFERENCE_RELEASE, getLocalApplicationSourceSha256, getLocalOrtRuntimeBuildSha256 } from './inference-release';
import { getCachedBundleDescriptor, getCachedLocalModelFile } from './local-model-bundle';
import { LOCAL_MODEL_BASE_URL } from './settings';
import { createPackagedAsrFrontendWorker } from './packaged-workers';
import { prepareL0TimingTracks, type L0TimingRequestCallbacks } from './l0-timing-client';
import { buildCanonicalTaskIdentity } from './transcript';
import type { CapturedAudioTrack, ExtensionSettings, TranscriptJob } from './types';
import type { MultiPeerMode } from '@nominy/babel-inference-core/contracts';

function runtimeAssetPath(decoder: 'ort' | 'ort-lfm3'): string {
  const runtime = (globalThis as typeof globalThis & { chrome?: { runtime?: { getURL?: (path: string) => string } } }).chrome?.runtime;
  if (typeof runtime?.getURL !== 'function') {
    throw new Error(decoder === 'ort'
      ? 'chrome.runtime.getURL is unavailable; cannot locate bundled ONNX Runtime WASM files.'
      : 'chrome.runtime.getURL is unavailable; cannot locate the bundled LFM3 ONNX Runtime files.');
  }
  return runtime.getURL(`dist/vendor/${decoder}/`);
}

// One instance per module realm: the offscreen host and its volunteer share sessions,
// retained encoder state, task caches and the same package-owned GPU admission queue.
const engine = createInferenceRuntime({
  release: INFERENCE_RELEASE,
  modelFiles: {
    getDescriptor: () => getCachedBundleDescriptor(LOCAL_MODEL_BASE_URL),
    getFile: path => getCachedLocalModelFile(path, LOCAL_MODEL_BASE_URL)
  },
  getRuntimeBuildSha256: getLocalOrtRuntimeBuildSha256,
  getApplicationSourceSha256: getLocalApplicationSourceSha256,
  getOrtWasmPaths: () => runtimeAssetPath('ort'),
  getLfm3WasmPaths: () => runtimeAssetPath('ort-lfm3'),
  createAsrFrontendWorker: createPackagedAsrFrontendWorker
});

export const localInference = {
  transcribe: engine.transcribe,
  /** `multiPeer`: the requester's mode for 3+ speaker tasks (its settings, or the leased/served request); none refuses them. */
  generateTiming(job: TranscriptJob, audioTracks: CapturedAudioTrack[], callbacks?: L0TimingRequestCallbacks,
    taskIdOverride?: string, signal?: AbortSignal, multiPeer?: MultiPeerMode) {
    return engine.generateTiming(taskIdOverride ?? buildCanonicalTaskIdentity(job),
      () => prepareL0TimingTracks(job, audioTracks, { allowMissingPeer: true, multiPeer }), callbacks, signal, { multiPeer });
  },
  generateDraftText(settings: ExtensionSettings, job: TranscriptJob, audioTracks: CapturedAudioTrack[] | null,
    callbacks?: L0TimingRequestCallbacks, taskIdOverride?: string, signal?: AbortSignal, multiPeer?: MultiPeerMode) {
    return engine.generateDraftText(taskIdOverride ?? buildCanonicalTaskIdentity(job),
      audioTracks?.length ? () => prepareL0TimingTracks(job, audioTracks, { allowMissingPeer: true, multiPeer }) : null,
      settings.localTextDecoder ?? 'bundle', callbacks, signal, { multiPeer });
  },
  resolveDraftTextMode: (settings: ExtensionSettings) => engine.resolveDraftTextMode(settings.localTextDecoder ?? 'bundle'),
  isTimingCurrent: engine.isTimingCurrent,
  isDraftTextCurrent: engine.isDraftTextCurrent,
  renderSegment: engine.renderSegment,
  renderDraft: engine.renderDraft,
  dispose: engine.dispose,
  testing: engine.testing
};

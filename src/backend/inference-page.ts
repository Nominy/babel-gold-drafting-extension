import { setupLocalModels, getCachedBundleDescriptor, getLocalModelStatus, markLocalModelWebGpuTested, removeLocalModels } from '../core/local-model-bundle';
import { INFERENCE_RELEASE, SHARED_E2E_PROTOCOL } from '../core/inference-release';
import { IS_PRIVATE_VALIDATION_BUILD, LOCAL_MODEL_BASE_URL, LOCAL_MODEL_SAMPLE_URL, DEFAULT_SETTINGS } from '../core/settings';
import {
  generateLocalDraftText, generateLocalL0Timing, generateLocalL0DraftFromTiming, resolveLocalDraftTextMode, transcribeLocalAudio
} from '../core/local-model-runtime';
import type { L0TimingResponse, LocalInferenceProgress } from '@nominy/babel-inference-core/contracts';
import type { TranscriptJob, TranscriptRow } from '../core/types';
import { enhanceAudioTracks, getAudioEnhancementModel } from '../core/audio-enhancement-runtime';
import { parseEnhancementPayload, parseEnhancementTrackMetadata, parseEnhancementWorkerProgress, sameEnhancementModel, verifyEnhancementWav } from '../core/audio-enhancement-swarm-protocol';
import type { EnhancementWorkerProgress } from '../core/audio-enhancement-swarm-protocol';
import { bytesToBase64, createHostApi, type HostGpu } from './host-api';

type BackendEvent = { progress: EnhancementWorkerProgress | LocalInferenceProgress } | { fieldName: string; offset: number; audio: string };
type BackendEmit = (event: BackendEvent) => Promise<void>;

async function prepare() {
  let descriptor = await getCachedBundleDescriptor(LOCAL_MODEL_BASE_URL);
  if (!descriptor) {
    await setupLocalModels(LOCAL_MODEL_BASE_URL);
    descriptor = await getCachedBundleDescriptor(LOCAL_MODEL_BASE_URL);
  }
  if (!descriptor) throw new Error('Backend model installation failed.');
  const response = await fetch(LOCAL_MODEL_SAMPLE_URL);
  if (!response.ok) throw new Error('Backend GPU preflight sample is unavailable.');
  const sample = await response.blob();
  // The shared remote protocol serves CTC text (`llm: false`), whatever text decoder the bundle defaults to.
  await transcribeLocalAudio(sample, { textDecoder: 'ctc' });
  await markLocalModelWebGpuTested(LOCAL_MODEL_BASE_URL, descriptor.identity);
  // Execute the packaged graph and DSP, not merely an adapter availability probe.
  const enhanced = await enhanceAudioTracks([0, 1].map(index => ({
    trackId: `preflight:${index}`, speakerKey: `preflight:${index}`, trackLabel: 'GPU preflight',
    source: 'trusted-backend', mimeType: 'audio/wav', blob: sample
  })), undefined, { allowRemote: false, cache: false, taskId: 'backend-preflight' });
  if (enhanced.provider !== 'browser-local' || enhanced.tracks.length !== 2 ||
      enhanced.tracks.some(track => track.bytes.byteLength !== track.metadata.totalBytes)) {
    throw new Error('ZipEnhancer GPU preflight did not return a complete pair.');
  }
  return { ...getAudioEnhancementModel(), provider: 'webgpu' };
}

async function prepareE2E(allowPrivateValidation = false, emit?: BackendEmit) {
  if (IS_PRIVATE_VALIDATION_BUILD && !allowPrivateValidation) {
    throw new Error('Private candidate hosting requires explicit host authorization; it is not production approval.');
  }
  const events: Promise<void>[] = [];
  let descriptor = await getCachedBundleDescriptor(LOCAL_MODEL_BASE_URL);
  if (!descriptor) {
    await setupLocalModels(LOCAL_MODEL_BASE_URL, progress => {
      if (emit) events.push(emit({ progress: { phase: 'loading-model', model: 'bundle-download', completed: progress.completedBytes, total: progress.totalBytes } }));
    });
    descriptor = await getCachedBundleDescriptor(LOCAL_MODEL_BASE_URL);
  }
  if (!descriptor) throw new Error('Shared E2E backend model installation failed.');
  const response = await fetch(LOCAL_MODEL_SAMPLE_URL);
  if (!response.ok) throw new Error('Shared E2E GPU preflight sample is unavailable.');
  const result = await transcribeLocalAudio(await response.blob(), { textDecoder: 'ctc',
    callbacks: emit ? { onInferenceProgress: progress => { events.push(emit({ progress })); } } : undefined });
  await Promise.all(events);
  await markLocalModelWebGpuTested(LOCAL_MODEL_BASE_URL, descriptor.identity);
  if (!result.execution) throw new Error('Shared E2E preflight did not return its executed runtime identity.');
  return { ready: true, protocol: SHARED_E2E_PROTOCOL, release: INFERENCE_RELEASE.id,
    provider: 'webgpu', neuralCpuFallback: false, audio: 'original', llm: false,
    privateValidation: IS_PRIVATE_VALIDATION_BUILD, verification: result.execution.verification,
    applicationSourceSha256: result.execution.applicationSourceSha256,
    runtimeBuildSha256: result.execution.runtimeBuildSha256, bundleIdentity: descriptor.identity,
    e2e: INFERENCE_RELEASE.e2e, graphs: INFERENCE_RELEASE.graphs, resources: INFERENCE_RELEASE.resources };
}

async function transcribe(payload: { taskId: string; tracks: Array<{ lane: string; fieldName: string }> }, audio: Record<string, string>, emit?: BackendEmit): Promise<L0TimingResponse> {
  const job: TranscriptJob = {
    jobId: payload.taskId,
    rows: payload.tracks.map((track, index) => ({ rowId: `backend:${index}`, speakerKey: track.lane, index, text: '', startSeconds: null, endSeconds: null }))
  };
  // Local e2e timing decodes only the original lane recording; the selected mix field is not used.
  const tracks = payload.tracks.map(track => {
    if (typeof audio[track.fieldName] !== 'string') throw new Error(`Original lane audio is missing for ${track.lane}.`);
    const original = new Blob([Uint8Array.from(atob(audio[track.fieldName]), char => char.charCodeAt(0))], { type: 'audio/wav' });
    return {
      trackId: track.fieldName, speakerKey: track.lane, trackLabel: track.lane, source: 'trusted-backend', mimeType: 'audio/wav',
      blob: original, originalBlob: original, originalSource: 'trusted-backend-original'
    };
  });
  const events: Promise<void>[] = [];
  try {
    return await generateLocalL0Timing({ ...DEFAULT_SETTINGS, localTextDecoder: 'ctc' }, job, tracks,
      emit ? { onInferenceProgress: progress => { events.push(emit({ progress })); } } : undefined, payload.taskId);
  } finally { await Promise.all(events); }
}

/** Gold's GPU backend worker: one swarm enhancement pair (base64 in, base64 chunks out). */
async function enhancePair(value: unknown, audio: Record<string, string>, emit: BackendEmit) {
  const payload = parseEnhancementPayload(value);
  if (!sameEnhancementModel(payload.model, getAudioEnhancementModel())) throw new Error('Backend enhancement model identity mismatch.');
  const tracks = await Promise.all(payload.tracks.map(async track => {
    const bytes = Uint8Array.from(atob(audio[track.fieldName]), char => char.charCodeAt(0));
    await verifyEnhancementWav(bytes.buffer, track, track.sourceSha256);
    return { trackId: track.trackId, speakerKey: track.speakerKey, trackLabel: track.trackLabel,
      source: 'trusted-backend', mimeType: 'audio/wav', blob: new Blob([bytes], { type: 'audio/wav' }) };
  }));
  let previous: EnhancementWorkerProgress | undefined;
  const batch = await enhanceAudioTracks(tracks, async progress => {
    if (!['loading-model', 'enhancing', 'encoding'].includes(progress.phase)) return;
    const { phase, trackId, trackIndex, trackCount, completedChunks, totalChunks } = progress;
    previous = parseEnhancementWorkerProgress({ phase, trackId, trackIndex, trackCount, completedChunks, totalChunks }, payload, previous);
    await emit({ progress: previous });
  }, { allowRemote: false, cache: false, taskId: payload.taskId });
  if (batch.provider !== 'browser-local' || batch.model !== payload.model.id ||
      batch.tracks.length !== 2) throw new Error('Invalid backend enhancement result.');
  for (let index = 0; index < batch.tracks.length; index++) {
    const track = batch.tracks[index], source = payload.tracks[index];
    parseEnhancementTrackMetadata(track.metadata, source);
    await verifyEnhancementWav(track.bytes.buffer, source, track.metadata.wavSha256, true);
    for (let offset = 0; offset < track.bytes.byteLength; offset += 512 * 1024) {
      await emit({ fieldName: source.fieldName, offset, audio: bytesToBase64(track.bytes.subarray(offset, offset + 512 * 1024)) });
    }
  }
  return { model: batch.model, modelSha256: batch.modelSha256, tracks: batch.tracks.map(track => track.metadata) };
}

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
  transcribe: transcribeLocalAudio,
  timing: (job, tracks, callbacks, taskId, signal) => generateLocalL0Timing(DEFAULT_SETTINGS, job, tracks, callbacks, taskId, signal),
  draftTextMode: () => resolveLocalDraftTextMode(DEFAULT_SETTINGS),
  draftText: (job, tracks, callbacks, taskId, signal) => generateLocalDraftText(DEFAULT_SETTINGS, job, tracks, callbacks, taskId, signal),
  renderDraft: generateLocalL0DraftFromTiming,
  enhance: enhanceAudioTracks,
  enhancementModel: getAudioEnhancementModel
});

Object.assign(globalThis, { babelInference: {
  release: INFERENCE_RELEASE.id,
  // Gold's Playwright GPU backend worker (scripts/inference-backend-worker.mjs); these throw on failure.
  prepare,
  prepareE2E,
  transcribe,
  enhancePair,
  /** CTC timing words of a timing record (the shared remote protocol's `llm: false` draft). */
  renderTimingDraft: (timing: L0TimingResponse, rows?: TranscriptRow[]) => generateLocalL0DraftFromTiming(timing, rows),
  // Native host API (contract: envelope results, requestId + cancel, audio sources by URL).
  ...hostApi
} });

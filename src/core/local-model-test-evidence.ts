import { INFERENCE_RELEASE } from './inference-release';
import { LFM3_TEXT_DECODER_PATH } from '@nominy/babel-lfm3/helpers';
import type { CachedBundleDescriptor } from './local-model-bundle';
import type { LocalTranscriptResult } from '@nominy/babel-inference-runtime/types';

/** A model test passes only when every released graph (and an LLM bundle's text decoder) provably ran on the hardware GPU. */
export function assertLocalModelTestEvidence(
  execution: LocalTranscriptResult['execution'],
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

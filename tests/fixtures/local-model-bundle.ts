import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { INFERENCE_RELEASE } from '../../src/core/inference-release';

const fixtureSources = Object.fromEntries(['src/core/local-e2e-lm.ts', 'src/core/local-e2e-decoder.ts',
  'src/core/local-e2e-text.ts', 'src/core/local-e2e-tag.ts', 'src/core/local-e2e-numerals.ts',
  'scripts/e2e-tag-parity.ts'].map(name => [name, 'a'.repeat(64)]));
const canonicalFixtureSha = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)).digest('hex');
export const SYNTHETIC_APPLICATION_SOURCE_SHA256 = canonicalFixtureSha({ schema: 'babel-e2e-inference-sources-v1', files: fixtureSources });

export interface SyntheticPrivateBundle {
  manifest: { schema: string; releaseId: string; targetBytes: number; totalBytes: number;
    files: Array<{ path: string; bytes: number; sha256?: string }>; source: { e2e: Record<string, string> } };
  contents: Record<string, Uint8Array<ArrayBuffer>>;
}

/** Tiny model-shaped test data with optional legacy hash metadata; never mutates release pins. */
export function createSyntheticPrivateBundle(label: string, options: {
  graph?: Uint8Array<ArrayBuffer>; sidecar?: (graph: { sha256: string; bytes: number }) => unknown;
} = {}): SyntheticPrivateBundle {
  const bytes = (value: string) => new TextEncoder().encode(value);
  const sha = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
  const paths = Object.keys({ ...INFERENCE_RELEASE.graphs, ...INFERENCE_RELEASE.resources });
  const contents = Object.fromEntries(paths.map((path, index) => [path, bytes(`${label}:${index}:${path}`)]));
  const graphPath = 'e2e/e2e-tag.fp16.onnx', sidecarPath = 'e2e/e2e-tag.json';
  if (options.graph) contents[graphPath] = options.graph;
  const graph = { sha256: sha(contents[graphPath]), bytes: contents[graphPath].byteLength };
  // LLM-text releases ship the CTC-target encoder, which activation checks against the sidecar's CTC head.
  const llm = 'e2e/text-decoder.json' in contents;
  const targets = llm ? JSON.parse(readFileSync(new URL(import.meta.resolve('@nominy/babel-inference-core/test-fixtures/e2e-encode/ctc-targets.json')), 'utf8')) : null;
  const head = targets ? { pieces: targets.pieces.map((item: { piece: string }, id: number) => id === targets.unkId ? '⁇' : item.piece.replaceAll('▁', ' ')),
    specialTokens: targets.specialTokens, spaceId: targets.spaceId, unkId: targets.unkId, blankId: targets.blankId,
    numClasses: targets.numClasses, angleClasses: targets.angleClasses } : {};
  contents[sidecarPath] = bytes(JSON.stringify(options.sidecar?.(graph) ??
    { schema: 'babel-e2e-tag-webgpu-v1', graphSha256: graph.sha256, graphBytes: graph.bytes, ...head }));
  if (targets) {
    contents['e2e/ctc-targets.json'] = bytes(JSON.stringify(targets));
    contents['e2e/text-decoder.json'] = bytes(JSON.stringify({ schema: 'babel-lfm3-text-decoder-v1', default: 'llm',
      llm: { precision: 'q8f16', requiredBufferBytes: 1, textAssets: 'lfm3/lfm3-text.json', vocab: 'lfm3/lfm3-vocab.bin',
        graph: 'lfm3/decoder_q8f16.onnx', externalData: [{ path: 'decoder_q8f16.onnx_data', file: 'lfm3/decoder_q8f16.onnx_data' }],
        staticKv: { maxPositions: 4096, localWindow: 256 } } }));
  }
  // Real frozen GigaAM coefficients, labelled with the pinned release checkpoint (frontend bytes bind it).
  const frontend = JSON.parse(readFileSync(new URL(import.meta.resolve('@nominy/babel-inference-core/test-fixtures/e2e/asr-frontend.json')), 'utf8'));
  contents['e2e/asr-frontend.json'] = bytes(JSON.stringify({ ...frontend, checkpointSha256: INFERENCE_RELEASE.e2e.checkpointSha256 }));
  const graphs: Record<string, unknown> = {};
  for (const name of ['segmentation', 'edges']) {
    const data = contents[`e2e/${name}.onnx`];
    graphs[name] = { file: `${name}.onnx`, bytes: data.byteLength, sha256: sha(data), precision: 'float32',
      inputs: name === 'segmentation' ? [
        { name: 'own_features', dtype: 'float16', shape: ['B', 'T', 768] }, { name: 'other_features', dtype: 'float16', shape: ['B', 'T', 768] },
        { name: 'energy', dtype: 'float32', shape: ['B', 'T', 6] }, { name: 'valid', dtype: 'bool', shape: ['B', 'T'] }
      ] : [{ name: 'windows', dtype: 'float32', shape: ['E', 61, 71] }],
      outputs: [{ name: 'logits', dtype: 'float32', shape: name === 'segmentation' ? ['B', 'T', 3] : ['E', 61] }] };
  }
  const sidecarSha256 = sha(contents[sidecarPath]), frontendSha256 = sha(contents['e2e/asr-frontend.json']);
  contents['e2e/segmentation.json'] = bytes(JSON.stringify({ schema: 'babel-e2e-segmentation-v1', graphs,
    weights: { encoderCheckpointSha256: INFERENCE_RELEASE.e2e.checkpointSha256 },
    deployment: { graphSha256: graph.sha256, sidecarSha256, frontendSha256 },
    encoderFeatures: { dtype: 'float16', sampleRate: 16000, frameSamples: 640, frameSeconds: 0.04, dimension: 768,
      sampleOrigin: 0, coreSamples: 320000, contextSamples: 64000, windowStartLatticeSamples: 640 },
    rowHead: { architecture: 'SegmentationHead v1', receptiveRadiusFrames: 126, inferenceCoreFrames: 750,
      inferenceContextFrames: 128, probabilityTransform: 'sigmoid', channels: ['inside', 'start', 'end'] },
    energy: { hopSamples: 160, amplitudeFloor: 1 / 32768, aggregationFrames: 4,
      channels: ['own_max', 'own_mean', 'other_max', 'other_mean', 'own_max-other_max', 'own_mean-other_mean'] },
    decoder: { refineWindowSeconds: 0.2, edgeDecoder: 'argmax', halfWindowFrames: 30, frameSeconds: 0.01,
      fallbackThreshold: 0, ordinaryOutwardPadSeconds: 0, exceptionalFallbackPadStartSeconds: 0.04,
      exceptionalFallbackPadEndSeconds: 0.045, maskLogit: -10000, groundTruthFiltering: false,
      coarse: { on: 0.6, off: 0.3, min_gap_seconds: 0.3, min_row_seconds: 0.2, boundary_peak: null, refine_window_seconds: 0, pad_seconds: 0 } },
    edgeFrontend: { bands: 64, hop: 160, window: 400, windowType: 'hann-symmetric', left: 120, fft: 512, fmin: 60, fmax: 7800,
      powerFloor: 1e-10, sampleRate: 16000, filterbankShape: [64, 257], filterbankLayout: 'row-major', cacheDtype: 'float16',
      inputWindowsFp16Roundtrip: true, v1_prob_inputs: false, normalization: { scope: 'per-lane per-band', decimalPlaces: 5, stdFloor: 0.001 },
      hann: new Array(400).fill(0), filterbank: new Array(64 * 257).fill(0) }, parity: { pass: true } }));
  // CTC (v4g-style) releases: strict-parity receipt, word LM decoder config and its parity receipt.
  if (!llm) {
  const comparison = { testedClips: 1, passedClips: 1, shapeAgreementClips: 1, finiteClips: 1, maxAbsError: 0, atol: 0, rtol: 0 };
  const publicVerification = { schema: 'babel-e2e-public-verification-v1', profile: 'strict-tensor-parity-v1',
    pass: true, complete: true, strictNumericPass: true, validationOnly: true, productionApproved: false,
    privateVerificationSha256: sha(bytes(`synthetic-private-verification:${label}`)), checkpointSha256: INFERENCE_RELEASE.e2e.checkpointSha256,
    files: { 'e2e-tag.fp16.onnx': graph.sha256, 'e2e-tag.json': sidecarSha256, 'asr-frontend.json': frontendSha256 },
    counts: { requestedClips: 1, completedClips: 1, passedClips: 1 },
    numeric: Object.fromEntries(['log_probs', 'encoded_lengths', 'angle_logits', 'encoder_features'].map(name => [name, comparison])),
    decoder: { canonicalExactCounts: Object.fromEntries(['labels', 'ids', 'runs', 'units', 'probs', 'spans', 'text'].map(name => [name, 1])),
      onnxExactCounts: Object.fromEntries(['labels', 'ids', 'runs', 'units', 'spans', 'text'].map(name => [name, 1])), probabilities: comparison } };
  contents['e2e/verification.json'] = bytes(JSON.stringify(publicVerification));
  const decoderContractSha256 = sha(bytes(`synthetic-decoder-contract:${label}`)), lmSha256 = sha(contents['e2e/e2e-lm.json']);
  const search = { semiring: 'max', beam: 8, prune: 8, topk: 6, alpha: 0.1, beta: 0.5 }, searchSha256 = sha(bytes(JSON.stringify(search)));
  contents['e2e/decoder.json'] = bytes(JSON.stringify({ schema: 'babel-e2e-tag-decoder-v1', sidecarSha256, decoderContractSha256,
    lm: { path: 'e2e/e2e-lm.json', schema: 'babel-e2e-trigram-kn-v1', sha256: lmSha256 }, search }));
  contents['e2e/lm-verification.json'] = bytes(JSON.stringify({ schema: 'babel-e2e-public-lm-verification-v1', pass: true, complete: true,
    privateParitySha256: sha(bytes(`synthetic-private-lm-parity:${label}`)), lmSha256, sidecarSha256, decoderContractSha256, search, searchSha256,
    counts: { clips: 1, identical: 1, frames: 10, fallbackClips: 0, mismatches: 0 } }));
  }
  const files = paths.map(path => ({ path, bytes: contents[path].byteLength, sha256: sha(contents[path]) }));
  const e2e = { ...INFERENCE_RELEASE.e2e, graphSha256: graph.sha256, sidecarSha256, frontendSha256,
    segmentationSha256: sha(contents['e2e/segmentation.json']),
    ...llm ? { textDecoderSha256: sha(contents['e2e/text-decoder.json']) } : { verificationSha256: sha(contents['e2e/verification.json']) } };
  const manifest = { schema: INFERENCE_RELEASE.bundleSchema, releaseId: INFERENCE_RELEASE.id, targetBytes: INFERENCE_RELEASE.bundleTargetBytes,
    totalBytes: files.reduce((total, file) => total + file.bytes, 0), files, source: { e2e: { ...e2e } } };
  return { manifest, contents };
}

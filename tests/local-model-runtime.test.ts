import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { localInference } from '../src/core/inference-host';
import { INFERENCE_RELEASE } from '../src/core/inference-release';
import { assembleLane, createE2EModel, decodeChunkOutputs, hydrateE2ETiming, renderTimingRows } from '@nominy/babel-inference-core/e2e-record';
import { LocalTimingUnavailableError } from '@nominy/babel-inference-core/errors';
import type { E2ETextResources } from '@nominy/babel-inference-core/e2e-numerals';
import type { L0E2EUnit, L0TimingResponse } from '@nominy/babel-inference-core/contracts';

const runtime = localInference.testing;

// Explicit unit-test backend identity; production uses the independently compiled build.
const TEST_RUNTIME_BUILD_SHA256 = '5'.repeat(64);
const TEST_APPLICATION_SOURCE_SHA256 = '6'.repeat(64);
const TEST_BUNDLE_IDENTITY = 'declared-unit-model-bundle';
Object.assign(globalThis, { __BABEL_ORT_RUNTIME_BUILD_SHA256__: TEST_RUNTIME_BUILD_SHA256,
  __BABEL_APPLICATION_SOURCE_SHA256__: TEST_APPLICATION_SOURCE_SHA256 });

const RATE = 16_000;
const sidecar = JSON.parse(readFileSync(new URL(import.meta.resolve('@nominy/babel-inference-core/test-fixtures/e2e/e2e-tag.json')), 'utf8'));
const INPUT_AUDIO = { decoder: 'native-wav' as const, decodedSampleRate: RATE, exactNativeRate: true };
const model = createE2EModel({ ...sidecar, geometry: { sample_rate: RATE, frame_stride_samples: 640 } });
const V = model.config.vocabularySize, K = model.config.angleClasses.length;
const resources: E2ETextResources = { numeralValues: {}, casefold: {}, morphology: { lookup: () => ({ lemma: '', yoForms: [], dateWord: false }) } };

/** Synthetic graph outputs: each piece wins one frame followed by one blank frame; angle class 0 is high on `laugh` frames. */
function syntheticChunk(pieces: string[], laugh: number[] = []) {
  const frames = pieces.length * 2, logProbs = new Float32Array(frames * V).fill(-30), angleLogits = new Float32Array(frames * K).fill(-10);
  pieces.forEach((piece, index) => {
    const id = model.config.tokenizer.strings.indexOf(piece);
    assert.ok(id >= 0, piece);
    logProbs[2 * index * V + id] = 0;
    logProbs[(2 * index + 1) * V + model.config.blankId] = 0;
  });
  for (const frame of laugh) angleLogits[frame * K] = 10;
  return decodeChunkOutputs(logProbs, angleLogits, frames, model, resources);
}

/** Lane A: speech segments [1, 3) s and [5, 6) s plus [8, 9) s where the graph decoded nothing; lane B is silent. */
async function syntheticTiming() {
  const first = syntheticChunk([' Ну', ',', ' на', ' по', 'ка', '.'], [4, 5, 6, 7, 8, 9, 10]);
  const second = syntheticChunk([' на', ' по', 'ка', '[смех]']);
  const segments = [[1, 3], [5, 6], [8, 9]].map(([start, end]) => ({ startSample: start * RATE, endSample: end * RATE }));
  const lane = await assembleLane('task', 'A', 'a'.repeat(64), segments, [
    { segmentIndex: 0, ...segments[0], frameOriginSample: segments[0].startSample, ...first },
    { segmentIndex: 1, ...segments[1], frameOriginSample: segments[1].startSample, ...second },
    { segmentIndex: 2, ...segments[2], frameOriginSample: segments[2].startSample, frames: 4, units: [] }
  ], model, runtime.recordProvenance(TEST_BUNDLE_IDENTITY, TEST_RUNTIME_BUILD_SHA256), INPUT_AUDIO);
  const silent = await assembleLane('task', 'B', 'b'.repeat(64), [], [], model, runtime.recordProvenance(TEST_BUNDLE_IDENTITY, TEST_RUNTIME_BUILD_SHA256), INPUT_AUDIO);
  const timing: L0TimingResponse = { taskId: 'task', tracks: [lane.track, silent.track], summary: {},
    models: { release: INFERENCE_RELEASE.id, execution: { bundleIdentity: TEST_BUNDLE_IDENTITY,
      runtimeBuildSha256: TEST_RUNTIME_BUILD_SHA256, applicationSourceSha256: TEST_APPLICATION_SOURCE_SHA256 } } };
  return { timing, lanes: new Map([['A', lane.cached], ['B', silent.cached]]) };
}

test('timing records bind this release, its model bundle and the build identities', async () => {
  const { timing } = await syntheticTiming();
  const [lane] = timing.tracks;
  assert.deepEqual(lane.e2e && { ...lane.e2e, segments: lane.e2e.segments.length }, { releaseId: INFERENCE_RELEASE.id,
    bundleIdentity: TEST_BUNDLE_IDENTITY, runtimeBuildSha256: TEST_RUNTIME_BUILD_SHA256, graphSha256: INFERENCE_RELEASE.e2e.graphSha256,
    applicationSourceSha256: TEST_APPLICATION_SOURCE_SHA256,
    decodeConfigSha256: (INFERENCE_RELEASE.resources as Record<string, string>)['e2e/decoder.json'],
    segmentationSha256: (INFERENCE_RELEASE.resources as Record<string, string>)['e2e/segmentation.json'],
    frontendSha256: (INFERENCE_RELEASE.resources as Record<string, string>)['e2e/asr-frontend.json'],
    pipeline: 'shared-encoder-learned-rows-v1', inputAudio: INPUT_AUDIO, frameStrideSamples: 640, segments: 3 });
});

test('another worker restores the persisted e2e record and renders identical rows', async () => {
  const { timing, lanes } = await syntheticTiming();
  const persisted = JSON.parse(JSON.stringify(timing)) as L0TimingResponse, snapshot = structuredClone(persisted);
  const restored = hydrateE2ETiming(persisted, model);
  assert.deepEqual(persisted, snapshot);
  assert.deepEqual([...restored.keys()], ['A', 'B']);
  assert.equal(restored.get('A')!.signature, lanes.get('A')!.signature);
  assert.deepEqual(renderTimingRows(persisted, restored, model), renderTimingRows(timing, lanes, model));
  const cached = { identity: TEST_BUNDLE_IDENTITY, timing, lanes };
  assert.equal(runtime.timingMatchesCached(persisted, cached), true);
  const edited = structuredClone(persisted);
  (edited.tracks[0].e2e!.segments[0].chunks[0].units[1] as L0E2EUnit).angleProbs[0] = 0;
  assert.equal(runtime.timingMatchesCached(edited, cached), false);
});

test('persisted timing remains usable after model and application metadata changes', async () => {
  const { timing, lanes } = await syntheticTiming();
  const changed = structuredClone(timing);
  changed.models = { release: 'older-release', execution: {} };
  for (const track of changed.tracks) {
    Object.assign(track.e2e!, { releaseId: 'older-release', bundleIdentity: 'older-cache',
      runtimeBuildSha256: 'old-runtime', applicationSourceSha256: 'old-application',
      graphSha256: 'old-graph', decodeConfigSha256: 'old-decoder',
      frontendSha256: 'old-frontend', segmentationSha256: 'old-segmentation' });
  }
  Object.assign(globalThis, { __BABEL_ORT_RUNTIME_BUILD_SHA256__: undefined, __BABEL_APPLICATION_SOURCE_SHA256__: undefined });
  try {
    const restored = hydrateE2ETiming(changed, model);
    assert.deepEqual(renderTimingRows(changed, restored, model), renderTimingRows(timing, lanes, model));
    const cached = { identity: TEST_BUNDLE_IDENTITY, timing, lanes };
    assert.equal(runtime.timingMatchesCached(changed, cached), true);
    const otherTask = { ...changed, taskId: 'other-task' };
    assert.equal(runtime.timingMatchesCached(otherTask, cached), false);
    assert.throws(() => hydrateE2ETiming(otherTask, model), LocalTimingUnavailableError);
    const otherAudio = structuredClone(changed);
    otherAudio.tracks[0].pcmSha256 = 'different-recording';
    assert.equal(runtime.timingMatchesCached(otherAudio, cached), false);
  } finally {
    Object.assign(globalThis, { __BABEL_ORT_RUNTIME_BUILD_SHA256__: TEST_RUNTIME_BUILD_SHA256,
      __BABEL_APPLICATION_SOURCE_SHA256__: TEST_APPLICATION_SOURCE_SHA256 });
  }
});

test('graph scores are taken as exact fp16 bits or float32 and must match the declared geometry', () => {
  const NativeFloat16Array = Reflect.get(globalThis, 'Float16Array') as { from(values: ArrayLike<number>): ArrayLike<number> & ArrayBufferView } | undefined;
  const tensor = (type: string, data: ArrayLike<number>, dims: number[]) => ({ type, data, dims }) as never;
  const bits = Uint16Array.of(0x3e00, 0xc000, 0x3c00, 0);
  assert.deepEqual(runtime.tensorScores(tensor('float16', bits, [1, 2, 2]), 2, 2, 'log_probs'), bits);
  if (NativeFloat16Array) {
    const native = NativeFloat16Array.from([1.5, -2, 1, 0]);
    assert.deepEqual(runtime.tensorScores(tensor('float16', native, [1, 2, 2]), 2, 2, 'log_probs'), bits);
  }
  const floats = Float32Array.of(1, 2, 3, 4);
  assert.equal(runtime.tensorScores(tensor('float32', floats, [1, 2, 2]), 1, 2, 'angle_logits'), floats);
  assert.throws(() => runtime.tensorScores(tensor('float32', floats, [1, 2, 2]), 3, 2, 'log_probs'), /T>=3/);
  assert.throws(() => runtime.tensorScores(tensor('float32', floats, [1, 1, 4]), 1, 2, 'log_probs'), /shape/);
  assert.throws(() => runtime.tensorScores(tensor('int32', Int32Array.of(1, 2, 3, 4), [1, 2, 2]), 1, 2, 'log_probs'), /float16 or float32/);
});

test('stage profiles use monotonic phase bounds and accumulate repeated phases', () => {
  const profile = new runtime.LocalStageProfile();
  assert.deepEqual(profile.record({ phase: 'loading', model: 'e2e', completed: 0, total: 1 }, 10), {
    phase: 'loading', model: 'e2e', completed: 0, total: 1, phaseStartedAtMs: 10, phaseEndedAtMs: 10, phaseCompleted: false
  });
  profile.record({ phase: 'loading', model: 'e2e', completed: 1, total: 1 }, 25);
  profile.record({ phase: 'inference', model: 'e2e', completed: 0, total: 2 }, 30);
  profile.record({ phase: 'inference', model: 'e2e', completed: 1, total: 2 }, 50);
  profile.record({ phase: 'inference', model: 'e2e', completed: 2, total: 2 }, 60);
  profile.record({ phase: 'loading', model: 'e2e', completed: 0, total: 1 }, 70);
  assert.deepEqual(profile.snapshot(80), { loading: 25, inference: 30 });
  assert.deepEqual(profile.snapshot(90), { loading: 35, inference: 30 });
});

test('short-audio limits reject the complete source instead of silently transcribing a clipped prefix', async () => {
  const rate = 8_000, frames = rate + 1;
  const bytes = new ArrayBuffer(44 + frames * 2), view = new DataView(bytes);
  for (const [offset, text] of [[0, 'RIFF'], [8, 'WAVE'], [12, 'fmt '], [36, 'data']] as const) {
    for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index));
  }
  view.setUint32(4, bytes.byteLength - 8, true); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  view.setUint32(40, frames * 2, true); view.setInt16(44 + (frames - 1) * 2, 127, true);
  const blob = new Blob([bytes], { type: 'audio/wav' });
  await assert.rejects(runtime.prepareDraftAudio(blob, 1), /Choose one up to 1 seconds/);
  const full = await runtime.prepareDraftAudio(blob);
  assert.equal(full.durationSeconds, frames / rate);
  assert.equal(full.raw.length, Math.round(frames * 2));
  assert.equal((await runtime.prepareDraftAudio(blob, frames / rate)).pcmSha256, full.pcmSha256);
});

test('original stereo floating WAV is averaged before resampling without PCM16 quantization or filtering', async () => {
  const values = [0.000001, 0.000003, 0.125001, -0.125, 0.1, 0.3], buffer = new ArrayBuffer(44 + values.length * 4);
  const view = new DataView(buffer);
  for (const [offset, value] of [[0, 'RIFF'], [8, 'WAVE'], [12, 'fmt '], [36, 'data']] as const) {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  }
  view.setUint32(4, buffer.byteLength - 8, true); view.setUint32(16, 16, true);
  view.setUint16(20, 3, true); view.setUint16(22, 2, true); view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 8, true); view.setUint16(32, 8, true); view.setUint16(34, 32, true);
  view.setUint32(40, values.length * 4, true);
  values.forEach((value, index) => view.setFloat32(44 + index * 4, value, true));
  const audio = await runtime.prepareDraftAudio(new Blob([buffer]));
  const expected = Float32Array.from([0, 1, 2], index => Math.fround(Math.fround(values[index * 2]) + Math.fround(values[index * 2 + 1])) / 2);
  assert.deepEqual(audio.raw, expected);
  assert.ok(audio.raw[0] > 0 && audio.raw[0] < 1 / 32768);
  assert.equal(audio.durationSeconds, 3 / RATE);
});

test('supported browser-decoded audio remains available but never claims native-rate input parity', async () => {
  const previous = globalThis.AudioContext;
  let closed = false;
  class BrowserDecoder {
    async decodeAudioData() {
      return { length: 3, sampleRate: RATE, numberOfChannels: 1, getChannelData: () => Float32Array.of(0.1, 0.2, 0.3) };
    }
    async close() { closed = true; }
  }
  Object.assign(globalThis, { AudioContext: BrowserDecoder });
  try {
    const audio = await runtime.prepareDraftAudio(new Blob([Uint8Array.of(1, 2, 3)], { type: 'audio/mpeg' }));
    assert.deepEqual(audio.raw, Float32Array.of(0.1, 0.2, 0.3));
    assert.deepEqual(audio.inputAudio, { decoder: 'browser-decoded', decodedSampleRate: RATE, exactNativeRate: false });
    assert.equal(closed, true);
  } finally { Object.assign(globalThis, { AudioContext: previous }); }
});

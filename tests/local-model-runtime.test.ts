import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  __localModelRuntimeTesting as runtime, getLocalOrtRuntimeBuildSha256, hydrateE2ETiming, isLocalTimingCurrent, LocalTimingUnavailableError
} from '../src/core/local-model-runtime';
import { INFERENCE_RELEASE } from '../src/core/inference-release';
import { extractLogMelFeatures } from '../src/core/local-asr-frontend';
import { float32ToFloat16 } from '../src/core/audio-dsp';
import { float16ToFloat32 } from '../src/core/local-e2e-decoder';
import type { E2ETextResources } from '../src/core/local-e2e-numerals';
import type { L0TimingResponse, TranscriptRow } from '../src/core/types';

// Explicit unit-test backend identity; production uses the independently compiled build.
const TEST_RUNTIME_BUILD_SHA256 = '5'.repeat(64);
const TEST_BUNDLE_IDENTITY = 'declared-unit-model-bundle';
Object.assign(globalThis, { __BABEL_ORT_RUNTIME_BUILD_SHA256__: TEST_RUNTIME_BUILD_SHA256 });

const RATE = 16_000;
const sidecar = JSON.parse(readFileSync(new URL('./fixtures/e2e/e2e-tag.json', import.meta.url), 'utf8'));
const model = runtime.createE2EModel({ ...sidecar, geometry: { sample_rate: RATE, frame_stride_samples: 640 } });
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
  return runtime.decodeChunkOutputs(logProbs, angleLogits, frames, model, resources);
}

/** Lane A: speech segments [1, 3) s and [5, 6) s plus [8, 9) s where the graph decoded nothing; lane B is silent. */
async function syntheticTiming() {
  const first = syntheticChunk([' Ну', ',', ' на', ' по', 'ка', '.'], [4, 5, 6, 7, 8, 9, 10]);
  const second = syntheticChunk([' на', ' по', 'ка', '[смех]']);
  const segments = [[1, 3], [5, 6], [8, 9]].map(([start, end]) => ({ startSample: start * RATE, endSample: end * RATE }));
  const lane = await runtime.assembleLane('task', 'A', 'a'.repeat(64), segments, [
    { segmentIndex: 0, ...segments[0], ...first },
    { segmentIndex: 1, ...segments[1], ...second },
    { segmentIndex: 2, ...segments[2], frames: 4, units: [] }
  ], model, TEST_BUNDLE_IDENTITY, TEST_RUNTIME_BUILD_SHA256);
  const silent = await runtime.assembleLane('task', 'B', 'b'.repeat(64), [], [], model, TEST_BUNDLE_IDENTITY, TEST_RUNTIME_BUILD_SHA256);
  const timing: L0TimingResponse = { taskId: 'task', tracks: [lane.track, silent.track], summary: {},
    models: { release: INFERENCE_RELEASE.id, execution: { bundleIdentity: TEST_BUNDLE_IDENTITY, runtimeBuildSha256: TEST_RUNTIME_BUILD_SHA256 } } };
  return { timing, lanes: new Map([['A', lane.cached], ['B', silent.cached]]) };
}
const row = (startSeconds: number, endSeconds: number, rowId = `row-${startSeconds}`): TranscriptRow =>
  ({ rowId, speakerKey: 'A', startSeconds, endSeconds, text: 'human text is never an input', index: 0 });
const LAUGH = (text: string) => `<смех-в-речи>${text}</смех-в-речи>`;

test('synthetic log-probs decode to units whose record reproduces the decoder text', () => {
  const chunk = syntheticChunk([' Ну', ',', ' на', ' по', 'ка', '.'], [4, 5, 6, 7, 8, 9, 10]);
  assert.equal(chunk.frames, 12);
  assert.deepEqual(chunk.units.map(unit => [unit.text, unit.startFrame, unit.endFrame, unit.angleProbs[0]]),
    [['Ну,', 0, 3, 0], ['на', 4, 5, 1], ['пока.', 6, 11, 1]]);
  assert.ok(chunk.units.every(unit => unit.angleProbs.length === K));
});

test('timing places units on the lane clock and keeps one row per activity segment that decoded units', async () => {
  const { timing, lanes } = await syntheticTiming();
  const [lane, silent] = timing.tracks;
  assert.deepEqual(lane.tokens.map(token => [token.id, token.text, token.startSeconds, token.endSeconds]), [
    ['task:A:0', 'Ну,', 1, 1.12], ['task:A:1', 'на', 1.16, 1.2], ['task:A:2', 'пока.', 1.24, 1.44],
    ['task:A:3', 'на', 5, 5.04], ['task:A:4', 'пока', 5.08, 5.2], ['task:A:5', '[смех]', 5.24, 5.28]
  ]);
  assert.deepEqual(lane.segments.map(segment => [segment.startSeconds, segment.endSeconds, segment.startSample, segment.endSample]),
    [[1, 3, RATE, 3 * RATE], [5, 6, 5 * RATE, 6 * RATE]]);
  assert.equal(lane.segments[0].id, await runtime.draftRowId('task', 'A', 'a'.repeat(64), RATE, 3 * RATE));
  assert.deepEqual(lane.e2e && { ...lane.e2e, segments: lane.e2e.segments.length }, { releaseId: INFERENCE_RELEASE.id,
    bundleIdentity: TEST_BUNDLE_IDENTITY, runtimeBuildSha256: TEST_RUNTIME_BUILD_SHA256, graphSha256: INFERENCE_RELEASE.e2e.graphSha256,
    decodeConfigSha256: INFERENCE_RELEASE.e2e.sidecarSha256, frameStrideSamples: 640, segments: 2 });
  assert.deepEqual([silent.tokens, silent.segments, silent.e2e?.segments], [[], [], []]);
  const { rows, units } = runtime.renderTimingRows(timing, lanes, model);
  assert.equal(units, 6);
  assert.deepEqual(rows.map(({ id, lane: owner, startSeconds, endSeconds, text }) => [id, owner, startSeconds, endSeconds, text]), [
    [lane.segments[0].id, 'A', 1, 3, `Ну, ${LAUGH('на пока.')}`],
    [lane.segments[1].id, 'A', 5, 6, 'на пока [смех]']
  ]);
});

test('preserved rows re-render the units owned by half-open midpoints, with tags recomputed per graph call', async () => {
  const { timing, lanes } = await syntheticTiming();
  const { rows, units } = runtime.renderTimingRows(timing, lanes, model, [row(1.13, 1.3), row(1, 5.1, 'span'), row(5.22, 5.3)]);
  assert.deepEqual(rows.map(({ id, startSeconds, endSeconds, text }) => [id, startSeconds, endSeconds, text]), [
    ['row-1.13', 1.13, 1.3, LAUGH('на')],
    ['span', 1, 5.1, `Ну, ${LAUGH('на пока.')} на`],
    ['row-5.22', 5.22, 5.3, '[смех]']
  ]);
  assert.equal(units, 1 + 4 + 1);
  // A unit whose midpoint equals the end belongs to the next interval, never to both.
  assert.equal(runtime.renderLaneInterval(lanes.get('A')!, 1, 1.18, model).text, 'Ну,');
  assert.equal(runtime.renderLaneInterval(lanes.get('A')!, 1.18, 1.2, model).text, LAUGH('на'));
  assert.throws(() => runtime.renderTimingRows(timing, lanes, model, [row(6, 7)]), /no decoded e2e units/);
  assert.throws(() => runtime.renderTimingRows(timing, lanes, model, [{ ...row(1, 2), speakerKey: 'C' }]), LocalTimingUnavailableError);
  assert.throws(() => runtime.renderTimingRows(timing, lanes, model, [{ ...row(1, 2), startSeconds: null }]), /finite positive row timestamps/);
});

test('another worker restores the persisted e2e record and renders identical rows', async () => {
  const { timing, lanes } = await syntheticTiming();
  const persisted = JSON.parse(JSON.stringify(timing)) as L0TimingResponse, snapshot = structuredClone(persisted);
  const restored = hydrateE2ETiming(persisted, model);
  assert.deepEqual(persisted, snapshot);
  assert.deepEqual([...restored.keys()], ['A', 'B']);
  assert.equal(restored.get('A')!.signature, lanes.get('A')!.signature);
  assert.deepEqual(runtime.renderTimingRows(persisted, restored, model), runtime.renderTimingRows(timing, lanes, model));
  const cached = { identity: TEST_BUNDLE_IDENTITY, runtimeBuildSha256: TEST_RUNTIME_BUILD_SHA256, timing, lanes };
  assert.equal(runtime.timingMatchesCached(persisted, cached), true);
  const edited = structuredClone(persisted);
  edited.tracks[0].e2e!.segments[0].chunks[0].units[1].angleProbs[0] = 0;
  assert.equal(runtime.timingMatchesCached(edited, cached), false);
});

test('hydration rejects a tampered or foreign e2e record instead of rendering it', async () => {
  const { timing } = await syntheticTiming();
  const tampered: Array<[string, (value: L0TimingResponse) => void]> = [
    ['unit text', value => { value.tracks[0].e2e!.segments[0].chunks[0].units[0].text = 'Да,'; }],
    ['token text', value => { value.tracks[0].tokens[0].text = 'Да,'; }],
    ['token time', value => { value.tracks[0].tokens[1].endSeconds += 0.04; }],
    ['token id', value => { value.tracks[0].tokens[1].id = 'other:A:1'; }],
    ['missing token', value => { value.tracks[0].tokens.pop(); }],
    ['angle width', value => { value.tracks[0].e2e!.segments[0].chunks[0].units[0].angleProbs.pop(); }],
    ['angle range', value => { value.tracks[0].e2e!.segments[0].chunks[0].units[0].angleProbs[0] = 1.5; }],
    ['frame beyond chunk', value => { value.tracks[0].e2e!.segments[0].chunks[0].units[2].endFrame = 13; }],
    ['overlapping units', value => { value.tracks[0].e2e!.segments[0].chunks[0].units[1].startFrame = 2; }],
    ['chunk outside segment', value => { value.tracks[0].e2e!.segments[1].chunks[0].endSample = 7 * RATE; }],
    ['segment without units', value => { value.tracks[0].e2e!.segments[1].chunks[0].units = []; }],
    ['dropped segment record', value => { value.tracks[0].e2e!.segments.pop(); }],
    ['segment clock', value => { value.tracks[0].segments[0].endSeconds = 2.5; }],
    ['graph', value => { value.tracks[0].e2e!.graphSha256 = 'd'.repeat(64); }],
    ['decode config', value => { value.tracks[0].e2e!.decodeConfigSha256 = 'd'.repeat(64); }],
    ['frame stride', value => { value.tracks[0].e2e!.frameStrideSamples = 320; }],
    ['record release', value => { value.tracks[0].e2e!.releaseId = 'local-ensemble-fp32-v1-2026-10-23-r1'; }],
    ['record backend', value => { value.tracks[0].e2e!.runtimeBuildSha256 = '6'.repeat(64); }],
    ['record bundle', value => { value.tracks[0].e2e!.bundleIdentity = 'different-unit-model-bundle'; }],
    ['missing record', value => { delete value.tracks[0].e2e; }],
    ['timing release', value => { value.models.release = 'old'; }],
    ['timing backend', value => { value.models.execution = { bundleIdentity: TEST_BUNDLE_IDENTITY, runtimeBuildSha256: '6'.repeat(64) }; }],
    ['duplicate lane', value => { value.tracks[1] = structuredClone(value.tracks[0]); }]
  ];
  for (const [label, tamper] of tampered) {
    const value = structuredClone(timing);
    tamper(value);
    assert.throws(() => hydrateE2ETiming(value, model), LocalTimingUnavailableError, label);
  }
  assert.throws(() => hydrateE2ETiming(timing, { ...model, frameStrideSamples: 320 }), LocalTimingUnavailableError);
});

test('stale backends are refused before storage or model loading', async () => {
  const { timing } = await syntheticTiming();
  const stale = structuredClone(timing);
  stale.models.execution = { bundleIdentity: TEST_BUNDLE_IDENTITY, runtimeBuildSha256: '6'.repeat(64) };
  assert.equal(await isLocalTimingCurrent(stale), false);
  const staleRecord = structuredClone(timing);
  staleRecord.tracks[0].e2e!.runtimeBuildSha256 = '6'.repeat(64);
  assert.equal(await isLocalTimingCurrent(staleRecord), false);
  Object.assign(globalThis, { __BABEL_ORT_RUNTIME_BUILD_SHA256__: undefined });
  try {
    assert.equal(getLocalOrtRuntimeBuildSha256(), undefined);
    assert.throws(() => hydrateE2ETiming(timing, model), LocalTimingUnavailableError);
    assert.equal(await isLocalTimingCurrent(timing), false);
  } finally { Object.assign(globalThis, { __BABEL_ORT_RUNTIME_BUILD_SHA256__: TEST_RUNTIME_BUILD_SHA256 }); }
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

test('the sidecar must declare the 16 kHz frame geometry the record is bound to', () => {
  assert.throws(() => runtime.createE2EModel({ ...sidecar, geometry: { sample_rate: 8000, frame_stride_samples: 640 } }), /frame geometry/);
  assert.throws(() => runtime.createE2EModel({ ...sidecar, geometry: { sample_rate: RATE, frame_stride_samples: 0 } }), /frame geometry/);
  assert.throws(() => runtime.createE2EModel({ ...sidecar, schema: 'babel-local-ensemble-v1', geometry: { sample_rate: RATE, frame_stride_samples: 640 } }), /schema/);
});

test('graph-call boundaries cover a long lane exactly in <=24 s chunks without VAD filtering', () => {
  const samples = new Float32Array(31 * RATE).fill(0.001);
  samples.fill(0, 21 * RATE, 21 * RATE + 1_920);
  const boundaries = runtime.silenceChunkBoundaries(samples);
  assert.equal(boundaries[0], 0);
  assert.equal(boundaries.at(-1), samples.length);
  boundaries.slice(1).forEach((end, index) => assert.ok(end - boundaries[index] > 0 && end - boundaries[index] <= 24 * RATE));
  assert.ok(boundaries[1] >= 20 * RATE && boundaries[1] <= 24 * RATE);
  assert.deepEqual(runtime.silenceChunkBoundaries(new Float32Array(24 * RATE)), [0, 24 * RATE]);
});

const FRONTEND_FIXTURE_INDICES = [
  0, 1, 2, 3, 10, 31, 32, 33, 47, 63, 64, 95, 96, 127, 128, 159, 160, 191
];

// Calculated with the accepted GigaAM checkpoint's restored BF16 window and
// mel-bank buffers; freshly constructed torchaudio buffers produce different logits.
const PYTHON_LOG_MEL_FIXTURE = [
  -10.334663391113281,
  -9.317130088806152,
  -9.445328712463379,
  -9.088786125183105,
  -8.891809463500977,
  4.438273906707764,
  4.438173294067383,
  5.587215423583984,
  -3.8078739643096924,
  3.0221946239471436,
  3.1961851119995117,
  -9.170083045959473,
  -3.6744611263275146,
  -8.618334770202637,
  -8.568355560302734,
  -9.405864715576172,
  -10.097670555114746,
  -5.2834320068359375
];

test('GigaAM frontend matches restored checkpoint buffers on the Python numeric fixture', () => {
  const samples = new Float32Array(640);
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] =
      0.3 * Math.sin((2 * Math.PI * 440 * index) / 16_000) +
      0.1 * Math.cos((2 * Math.PI * 1_000 * index) / 16_000) +
      ((index % 17) - 8) * 0.001;
  }

  const features = extractLogMelFeatures(samples);
  assert.equal(features.frames, 3);
  assert.equal(features.melBins, 64);
  assert.equal(features.data.length, 64 * 3);
  FRONTEND_FIXTURE_INDICES.forEach((index, fixtureIndex) => {
    assert.ok(
      Math.abs(features.data[index] - PYTHON_LOG_MEL_FIXTURE[fixtureIndex]) < 2e-4,
      `feature ${index}: browser=${features.data[index]}, python=${PYTHON_LOG_MEL_FIXTURE[fixtureIndex]}`
    );
  });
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
  await assert.rejects(runtime.prepareDraftAudio(blob, 1), /Choose a sample no longer than 1 seconds/);
  const full = await runtime.prepareDraftAudio(blob);
  assert.equal(full.durationSeconds, frames / rate);
  assert.equal(full.raw.length, Math.round(frames * 2));
  assert.equal((await runtime.prepareDraftAudio(blob, frames / rate)).pcmSha256, full.pcmSha256);
});

test('float16 feature packing uses IEEE-754 round-to-nearest-even values', () => {
  assert.equal(float32ToFloat16(0), 0x0000);
  assert.equal(float32ToFloat16(1), 0x3c00);
  assert.equal(float32ToFloat16(-2), 0xc000);
  assert.equal(float32ToFloat16(65_504), 0x7bff);
  assert.equal(float32ToFloat16(2 ** -14), 0x0400);
  assert.equal(float32ToFloat16(2 ** -24), 0x0001);
  assert.equal(float16ToFloat32(0x3c00), 1);
  assert.equal(float16ToFloat32(0xc000), -2);
});

test('draft rows retain the service UUID for identical prepared PCM and boundaries', async () => {
  const rowId = await runtime.draftRowId('parity-RU-tx-gold-bg-noise', 'track-2',
    'fec29e8d1bb38a0018d20a1633b2840c1fccdd4c415b87ab5ae5bfc914cd6fec', 4_000, 505_600);
  assert.equal(rowId, '2263f035-ecb5-5d9e-9df2-280bcb91adbc');
  assert.notEqual(await runtime.draftRowId('parity-RU-tx-gold-bg-noise', 'track-2',
    'fec29e8d1bb38a0018d20a1633b2840c1fccdd4c415b87ab5ae5bfc914cd6fec', 4_000, 505_760), rowId);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  __localModelRuntimeTesting as runtime, hydrateE2ETiming, LocalTimingUnavailableError
} from '../src/core/local-model-runtime';
import { INFERENCE_RELEASE } from '../src/core/inference-release';
import { float32ToFloat16 } from '../src/core/audio-dsp';
import { float16ToFloat32 } from '../src/core/local-e2e-decoder';
import { parseE2ELanguageModel } from '../src/core/local-e2e-lm';
import { polishLaneRows, polishRowText } from '../src/core/local-e2e-polish';
import type { E2ETextResources } from '../src/core/local-e2e-numerals';
import type { L0E2EUnit, L0TimingResponse, TranscriptRow } from '../src/core/types';

// Explicit unit-test backend identity; production uses the independently compiled build.
const TEST_RUNTIME_BUILD_SHA256 = '5'.repeat(64);
const TEST_APPLICATION_SOURCE_SHA256 = '6'.repeat(64);
const TEST_BUNDLE_IDENTITY = 'declared-unit-model-bundle';
Object.assign(globalThis, { __BABEL_ORT_RUNTIME_BUILD_SHA256__: TEST_RUNTIME_BUILD_SHA256,
  __BABEL_APPLICATION_SOURCE_SHA256__: TEST_APPLICATION_SOURCE_SHA256 });

const RATE = 16_000;
const sidecar = JSON.parse(readFileSync(new URL('./fixtures/e2e/e2e-tag.json', import.meta.url), 'utf8'));
const INPUT_AUDIO = { decoder: 'native-wav' as const, decodedSampleRate: RATE, exactNativeRate: true };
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
    { segmentIndex: 0, ...segments[0], frameOriginSample: segments[0].startSample, ...first },
    { segmentIndex: 1, ...segments[1], frameOriginSample: segments[1].startSample, ...second },
    { segmentIndex: 2, ...segments[2], frameOriginSample: segments[2].startSample, frames: 4, units: [] }
  ], model, TEST_BUNDLE_IDENTITY, TEST_RUNTIME_BUILD_SHA256, INPUT_AUDIO);
  const silent = await runtime.assembleLane('task', 'B', 'b'.repeat(64), [], [], model, TEST_BUNDLE_IDENTITY, TEST_RUNTIME_BUILD_SHA256, INPUT_AUDIO);
  const timing: L0TimingResponse = { taskId: 'task', tracks: [lane.track, silent.track], summary: {},
    models: { release: INFERENCE_RELEASE.id, execution: { bundleIdentity: TEST_BUNDLE_IDENTITY,
      runtimeBuildSha256: TEST_RUNTIME_BUILD_SHA256, applicationSourceSha256: TEST_APPLICATION_SOURCE_SHA256 } } };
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

test('timing words decode from CTC scores alone when the graph has no angle logits', () => {
  const pieces = [' Ну', ',', ' на', ' по', 'ка', '.'], frames = pieces.length * 2, logProbs = new Float32Array(frames * V).fill(-30);
  pieces.forEach((piece, index) => {
    logProbs[2 * index * V + model.config.tokenizer.strings.indexOf(piece)] = 0;
    logProbs[(2 * index + 1) * V + model.config.blankId] = 0;
  });
  const chunk = runtime.decodeChunkOutputs(logProbs, null, frames, model, resources);
  assert.deepEqual(chunk.units.map(unit => [unit.text, unit.startFrame, unit.endFrame]), [['Ну,', 0, 3], ['на', 4, 5], ['пока.', 6, 11]]);
  assert.ok(chunk.units.every(unit => unit.angleProbs.length === K && unit.angleProbs.every(probability => probability === 0)));
});

test('timing places cached units on the lane clock and keeps every learned row; drafts omit empty ones', async () => {
  const { timing, lanes } = await syntheticTiming();
  const [lane, silent] = timing.tracks;
  assert.deepEqual(lane.tokens.map(token => [token.id, token.text, token.startSeconds, token.endSeconds]), [
    ['task:A:0', 'Ну,', 1, 1.12], ['task:A:1', 'на', 1.16, 1.2], ['task:A:2', 'пока.', 1.24, 1.44],
    ['task:A:3', 'на', 5, 5.04], ['task:A:4', 'пока', 5.08, 5.2], ['task:A:5', '[смех]', 5.24, 5.28]
  ]);
  assert.deepEqual(lane.segments.map(segment => [segment.startSeconds, segment.endSeconds, segment.startSample, segment.endSample]),
    [[1, 3, RATE, 3 * RATE], [5, 6, 5 * RATE, 6 * RATE], [8, 9, 8 * RATE, 9 * RATE]]);
  assert.equal(lane.segments[0].id, await runtime.draftRowId('task', 'A', 'a'.repeat(64), RATE, 3 * RATE));
  assert.deepEqual(lane.e2e && { ...lane.e2e, segments: lane.e2e.segments.length }, { releaseId: INFERENCE_RELEASE.id,
    bundleIdentity: TEST_BUNDLE_IDENTITY, runtimeBuildSha256: TEST_RUNTIME_BUILD_SHA256, graphSha256: INFERENCE_RELEASE.e2e.graphSha256,
    applicationSourceSha256: TEST_APPLICATION_SOURCE_SHA256,
    decodeConfigSha256: (INFERENCE_RELEASE.resources as Record<string, string>)['e2e/decoder.json'],
    segmentationSha256: (INFERENCE_RELEASE.resources as Record<string, string>)['e2e/segmentation.json'],
    frontendSha256: (INFERENCE_RELEASE.resources as Record<string, string>)['e2e/asr-frontend.json'],
    pipeline: 'shared-encoder-learned-rows-v1', inputAudio: INPUT_AUDIO, frameStrideSamples: 640, segments: 3 });
  assert.deepEqual([silent.tokens, silent.segments, silent.e2e?.segments], [[], [], []]);
  const { rows, units } = runtime.renderTimingRows(timing, lanes, model);
  assert.equal(units, 6);
  // The empty third learned row stays in timing (above) but is not an editor row: native replacement rejects empty text.
  // Draft rows follow the project rules: spaced tags, a capital after a finished row, an unfinished row trails off.
  assert.deepEqual(rows.map(({ id, lane: owner, startSeconds, endSeconds, text }) => [id, owner, startSeconds, endSeconds, text]), [
    [lane.segments[0].id, 'A', 1, 3, 'Ну, <смех-в-речи> на пока. </смех-в-речи>'],
    [lane.segments[1].id, 'A', 5, 6, 'На пока... [смех]']
  ]);
});

test('preserved rows re-render midpoint-owned units with tags recomputed within learned rows', async () => {
  const { timing, lanes } = await syntheticTiming();
  const { rows, units } = runtime.renderTimingRows(timing, lanes, model, [row(1.13, 1.3), row(1, 5.1, 'span'), row(5.22, 5.3)]);
  // Preserved rows keep their order; continuation follows the speaker's time order (span, then row-1.13).
  assert.deepEqual(rows.map(({ id, startSeconds, endSeconds, text }) => [id, startSeconds, endSeconds, text]), [
    ['row-1.13', 1.13, 1.3, '<смех-в-речи> ...на... </смех-в-речи>'],
    ['span', 1, 5.1, 'Ну, <смех-в-речи> на пока. </смех-в-речи> на--'],
    ['row-5.22', 5.22, 5.3, '[смех]']
  ]);
  assert.equal(units, 1 + 4 + 1);
  // A unit whose midpoint equals the end belongs to the next interval, never to both.
  assert.equal(runtime.renderLaneInterval(lanes.get('A')!, 1, 1.18, model).text, 'Ну,');
  assert.equal(runtime.renderLaneInterval(lanes.get('A')!, 1.18, 1.2, model).text, LAUGH('на'));
  assert.equal(runtime.renderTimingRows(timing, lanes, model, [row(6, 7)]).rows[0].text, '');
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
  const cached = { identity: TEST_BUNDLE_IDENTITY, timing, lanes };
  assert.equal(runtime.timingMatchesCached(persisted, cached), true);
  const edited = structuredClone(persisted);
  (edited.tracks[0].e2e!.segments[0].chunks[0].units[1] as L0E2EUnit).angleProbs[0] = 0;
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
    ['angle width', value => { (value.tracks[0].e2e!.segments[0].chunks[0].units[0] as L0E2EUnit).angleProbs.pop(); }],
    ['angle range', value => { (value.tracks[0].e2e!.segments[0].chunks[0].units[0] as L0E2EUnit).angleProbs[0] = 1.5; }],
    ['frame beyond chunk', value => { value.tracks[0].e2e!.segments[0].chunks[0].units[2].endFrame = 13; }],
    ['overlapping units', value => { value.tracks[0].e2e!.segments[0].chunks[0].units[1].startFrame = 2; }],
    ['chunk outside segment', value => { value.tracks[0].e2e!.segments[1].chunks[0].endSample = 7 * RATE; }],
    ['segment without units', value => { value.tracks[0].e2e!.segments[1].chunks[0].units = []; }],
    ['dropped segment record', value => { value.tracks[0].e2e!.segments.pop(); }],
    ['segment clock', value => { value.tracks[0].segments[0].endSeconds = 2.5; }],
    ['old row pipeline', value => { Reflect.deleteProperty(value.tracks[0].e2e!, 'pipeline'); }],
    ['off-lattice origin', value => { value.tracks[0].e2e!.segments[0].chunks[0].frameOriginSample += 1; }],
    ['frame stride', value => { value.tracks[0].e2e!.frameStrideSamples = 320; }],
    ['missing record', value => { delete value.tracks[0].e2e; }],
    ['duplicate lane', value => { value.tracks[1] = structuredClone(value.tracks[0]); }]
  ];
  for (const [label, tamper] of tampered) {
    const value = structuredClone(timing);
    tamper(value);
    assert.throws(() => hydrateE2ETiming(value, model), LocalTimingUnavailableError, label);
  }
  assert.throws(() => hydrateE2ETiming(timing, { ...model, frameStrideSamples: 320 }), LocalTimingUnavailableError);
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
    assert.deepEqual(runtime.renderTimingRows(changed, restored, model), runtime.renderTimingRows(timing, lanes, model));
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

test('the sidecar must declare the 16 kHz frame geometry the record is bound to', () => {
  assert.throws(() => runtime.createE2EModel({ ...sidecar, geometry: { sample_rate: 8000, frame_stride_samples: 640 } }), /frame geometry/);
  assert.throws(() => runtime.createE2EModel({ ...sidecar, geometry: { sample_rate: RATE, frame_stride_samples: 0 } }), /frame geometry/);
  assert.throws(() => runtime.createE2EModel({ ...sidecar, schema: 'babel-local-ensemble-v1', geometry: { sample_rate: RATE, frame_stride_samples: 640 } }), /schema/);
});

test('20s owned/4s context windows tile all original frames including exact-core and tiny tails', () => {
  for (const samples of [319, 320, 321, 320000, 320001, 320319, 320320, 640000, 640001, 31 * RATE]) {
    const windows = runtime.sharedEncoderWindows(samples);
    let cursor = 0;
    for (const window of windows) {
      assert.equal(window.startSample % 640, 0);
      assert.equal(window.keepFrom, cursor);
      assert.ok(window.endSample - window.startSample <= 28 * RATE);
      assert.ok(window.endSample <= samples);
      cursor = window.keepTo;
    }
    const expected = samples < 320 ? 0 : Math.ceil((Math.floor((samples - 320) / 160) + 1) / 4);
    assert.equal(cursor, expected);
  }
  assert.deepEqual(runtime.sharedEncoderWindows(41 * RATE)[1], { startSample: 16 * RATE, endSample: 41 * RATE, keepFrom: 500, keepTo: 1000 });
});

test('learned edge clocks retain their lattice origin and whole-row decode without replaying acoustics', async () => {
  const window = runtime.rowDecodeWindow({ startSample: 160, endSample: 1000 }, 2);
  assert.deepEqual(window, { startSample: 160, endSample: 1000, firstFrame: 0, frames: 2, frameOriginSample: 0 });
  const result = await runtime.assembleLane('tail', 'A', 'a'.repeat(64),
    [{ startSample: 160, endSample: 1000 }, { startSample: 1010, endSample: 1120 }],
    [{ segmentIndex: 0, startSample: 160, endSample: 1000, frameOriginSample: 0, frames: 2,
      units: [{ text: 'да', startFrame: 0, endFrame: 2, angleProbs: new Array(K).fill(0) }] }],
    model, TEST_BUNDLE_IDENTITY, TEST_RUNTIME_BUILD_SHA256, INPUT_AUDIO);
  assert.deepEqual(result.track.tokens.map(token => [token.startSeconds, token.endSeconds]), [[0.01, 0.0625]]);
  assert.deepEqual(result.cached.segmentUnits, [[0, 1], [1, 1]]);
  assert.equal(result.track.segments[1].endSample, 1120);
  assert.deepEqual(runtime.rowDecodeWindow({ startSample: 0, endSample: 121 * RATE }, 3025),
    { startSample: 0, endSample: 121 * RATE, firstFrame: 0, frames: 3025, frameOriginSample: 0 });
  assert.equal(runtime.rowDecodeWindow({ startSample: 1100, endSample: 1120 }, 1), null);
});

test('row decode reads a bounded margin for edge sounds/punctuation without sharing frames with a neighbour', async () => {
  // Tight learned edges at frames 10..20 of 100: the decode sees 8 extra frames on each side.
  const lone = runtime.rowDecodeWindow({ startSample: 10 * 640, endSample: 20 * 640 }, 100)!;
  assert.deepEqual([lone.firstFrame, lone.frames, lone.frameOriginSample], [2, 26, 2 * 640]);
  // Neighbours 4 frames away on each side: each row stops at the midpoint of the gap.
  const left = runtime.rowDecodeWindow({ startSample: 0, endSample: 10 * 640 }, 100, null, 14 * 640)!;
  const middle = runtime.rowDecodeWindow({ startSample: 14 * 640, endSample: 20 * 640 }, 100, 10 * 640, 24 * 640)!;
  assert.equal(left.firstFrame + left.frames, 12);
  assert.deepEqual([middle.firstFrame, middle.firstFrame + middle.frames], [12, 22]);
  // Units crossing a row edge keep their margin sounds/punctuation; punctuation-only units wholly in the margin
  // (e.g. the other speaker's bleed decoded as a stray ". ") are dropped.
  const probs = new Array(K).fill(0);
  const decoded = [
    { text: '.', startFrame: 0, endFrame: 1, angleProbs: probs },
    { text: 'Вот', startFrame: 1, endFrame: 4, angleProbs: probs },
    { text: 'да.', startFrame: 4, endFrame: 9, angleProbs: probs },
    { text: ',', startFrame: 9, endFrame: 10, angleProbs: probs }];
  const row = { startSample: 14 * 640, endSample: 20 * 640 };
  const units = runtime.unitsOwnedByRow(decoded, 12, 14, 20);
  assert.deepEqual(units.map(unit => unit.text), ['Вот', 'да.']);
  // A punctuation unit overlapping the row's first frame is still not allowed to open the row,
  // but a continuation ellipsis is.
  const overlapping = [{ text: ',', startFrame: 1, endFrame: 3, angleProbs: probs }, { text: 'Слушай', startFrame: 3, endFrame: 6, angleProbs: probs }];
  assert.deepEqual(runtime.unitsOwnedByRow(overlapping, 12, 14, 20).map(unit => unit.text), ['Слушай']);
  const continuation = [{ text: '...и', startFrame: 2, endFrame: 6, angleProbs: probs }];
  assert.deepEqual(runtime.unitsOwnedByRow(continuation, 12, 14, 20).map(unit => unit.text), ['...и']);
  assert.deepEqual(runtime.unitsOwnedByRow([{ text: '.', startFrame: 2, endFrame: 4, angleProbs: probs }], 12, 14, 20), []);
  // A word whose CTC spike lies wholly in a margin is the row's own word ("Ну да." with "Ну" emitted at the first
  // audio frame while the learned start is a frame later): it is kept and timed as an instant at that row edge.
  const marginWords = [{ text: 'Ну', startFrame: 0, endFrame: 1, angleProbs: probs }, { text: 'да', startFrame: 4, endFrame: 7, angleProbs: probs },
    { text: 'вот.', startFrame: 9, endFrame: 10, angleProbs: probs }];
  const kept = runtime.unitsOwnedByRow(marginWords, 12, 14, 20);
  assert.deepEqual(kept.map(unit => unit.text), ['Ну', 'да', 'вот.']);
  const edges = await runtime.assembleLane('margin-words', 'A', 'a'.repeat(64), [row],
    [{ segmentIndex: 0, ...row, frameOriginSample: 12 * 640, frames: 10, units: kept }],
    model, TEST_BUNDLE_IDENTITY, TEST_RUNTIME_BUILD_SHA256, INPUT_AUDIO);
  assert.deepEqual(edges.track.tokens.map(token => [token.text, Math.round(token.startSeconds * RATE), Math.round(token.endSeconds * RATE)]),
    [['Ну', 14 * 640, 14 * 640 + 1], ['да', 16 * 640, 19 * 640], ['вот.', 20 * 640 - 1, 20 * 640]]);
  const result = await runtime.assembleLane('margin', 'A', 'a'.repeat(64), [row],
    [{ segmentIndex: 0, ...row, frameOriginSample: 12 * 640, frames: 10, units }],
    model, TEST_BUNDLE_IDENTITY, TEST_RUNTIME_BUILD_SHA256, INPUT_AUDIO);
  assert.deepEqual(result.track.tokens.map(token => token.text), ['Вот', 'да.']);
  for (const token of result.track.tokens) {
    assert.ok(token.startSeconds >= row.startSample / RATE && token.endSeconds <= row.endSample / RATE && token.endSeconds > token.startSeconds);
  }
});

test('one row-level LM decode preserves repeated CTC labels, wordpieces and SKAZ across frame 500 and hydration', async () => {
  const mini = JSON.parse(readFileSync(new URL('./fixtures/e2e/lm-mini.json', import.meta.url), 'utf8'));
  const rowModel = runtime.createE2EModel({ ...sidecar, geometry: { sample_rate: RATE, frame_stride_samples: 640 } }, {
    lm: parseE2ELanguageModel(mini.model), params: { semiring: 'max', beam: 8, topk: 4, prune: 20, alpha: 0, beta: 0 }
  });
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/e2e/cases.json', import.meta.url), 'utf8'));
  const textFixture = JSON.parse(readFileSync(new URL('./fixtures/e2e/text-resources.json', import.meta.url), 'utf8'));
  const fixtureResources: E2ETextResources = { ...textFixture, morphology: { lookup: word => {
    const answer = textFixture.morphology[word];
    assert.ok(answer, `Python morphology fixture lacks ${word}`);
    return answer;
  } } };
  const grouped = fixture.grouping[0], skazIndex = grouped.units.findIndex((text: string) => text.startsWith('{СКАЗ:'));
  assert.ok(skazIndex >= 0);
  const skazIds: number[] = grouped.ids.slice(...grouped.ranges[skazIndex]);
  const id = (piece: string) => {
    const token = rowModel.config.tokenizer.strings.indexOf(piece);
    assert.ok(token >= 0, piece);
    return token;
  };
  const cases = [
    { name: 'repeated-label', emissions: [[499, id(' на')], [500, id(' на')]], expected: 'на', resources },
    { name: 'wordpieces', emissions: [[499, id(' по')], [500, id('ка')]], expected: 'пока', resources },
    { name: 'skaz', emissions: skazIds.map((token, index) => [496 + 2 * index, token]),
      expected: grouped.rendered[skazIndex] as string, resources: fixtureResources }
  ];
  for (const item of cases) {
    const frames = 620, scores = new Float32Array(frames * V).fill(-100), angles = new Float32Array(frames * K).fill(-10);
    for (let frame = 0; frame < frames; frame++) scores[frame * V + rowModel.config.blankId] = 0;
    for (const [frame, token] of item.emissions) {
      scores[frame * V + rowModel.config.blankId] = -100;
      scores[frame * V + token] = 0;
    }
    const row = { startSample: 0, endSample: frames * 640 }, window = runtime.rowDecodeWindow(row, frames)!;
    assert.equal(window.frames, frames, 'memory policy must not split the row at frame 500');
    const decoded = runtime.decodeChunkOutputs(scores, angles, window.frames, rowModel, item.resources);
    assert.deepEqual(decoded.units.map(unit => unit.text), [item.expected], item.name);
    assert.ok(decoded.units[0].startFrame <= 499 && decoded.units[0].endFrame > 500, item.name);
    const taskId = `boundary-${item.name}`, lane = await runtime.assembleLane(taskId, 'A', 'a'.repeat(64), [row],
      [{ segmentIndex: 0, ...row, frameOriginSample: window.frameOriginSample, ...decoded }], rowModel,
      TEST_BUNDLE_IDENTITY, TEST_RUNTIME_BUILD_SHA256, INPUT_AUDIO);
    const timing: L0TimingResponse = { taskId, tracks: [lane.track], summary: {},
      models: { release: INFERENCE_RELEASE.id, execution: { bundleIdentity: TEST_BUNDLE_IDENTITY,
        runtimeBuildSha256: TEST_RUNTIME_BUILD_SHA256, applicationSourceSha256: TEST_APPLICATION_SOURCE_SHA256 } } };
    assert.equal(lane.track.e2e!.segments[0].chunks.length, 1);
    const drafted = polishLaneRows([polishRowText(item.expected)])[0];
    assert.equal(runtime.renderTimingRows(timing, new Map([['A', lane.cached]]), rowModel).rows[0].text, drafted);
    const restored = hydrateE2ETiming(JSON.parse(JSON.stringify(timing)), rowModel);
    assert.equal(runtime.renderTimingRows(timing, restored, rowModel).rows[0].text, drafted);
  }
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

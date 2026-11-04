import test from 'node:test';
import assert from 'node:assert/strict';
import {
  advanceDraftTextOverall,
  advanceL0TimingOverall,
  DRAFT_STAGE_WEIGHTS_WITH_TEXT,
  draftOverallFraction,
  formatOverallLabel,
  holdOverall,
  modelDownloadFraction,
  overallPercent,
  type DraftStage,
  type DraftTextOverall,
  type L0TimingOverall,
  type L0TimingProgressPlan
} from '../src/core/overall-progress';
import type { LocalInferenceProgress } from '@nominy/babel-inference-core/contracts';

const event = (phase: string, completed: number, total: number, extra: Partial<LocalInferenceProgress> = {}): LocalInferenceProgress =>
  ({ phase, completed, total, ...extra });

/** A local pipeline's event order for two lanes, with per-window/per-row counters that restart. */
function pipelineRun(): LocalInferenceProgress[] {
  const events: LocalInferenceProgress[] = [
    event('waiting-local-pipeline', 0, 1), event('waiting-local-pipeline', 1, 1),
    event('loading-text-decoder', 0, 4, { unit: 'files' }), event('loading-text-decoder', 4, 4, { unit: 'files' }),
    event('loading-neural-session', 0, 1), event('loading-neural-session', 1, 1)
  ];
  for (const lane of ['Speaker 1', 'Speaker 2']) {
    events.push(event('decoding-audio', 0, 1, { lane }), event('decoding-audio', 1, 1, { lane }));
    for (let window = 0; window <= 3; window++) {
      events.push(event('shared-encoder', window, 3, { lane }));
      // The ASR frontend restarts per window: it must not move the overall value back.
      if (window < 3) events.push(event('asr-frontend', 0, 2799, { lane }), event('asr-frontend', 2799, 2799, { lane }),
        event('inference-kernels', 10, 20, { lane }));
    }
  }
  for (const lane of ['Speaker 1', 'Speaker 2']) {
    events.push(event('learned-rows', 0, 500, { lane }), event('learned-rows', 500, 500, { lane }),
      event('edge-mel', 250, 500, { lane }), event('edge-statistics', 500, 500, { lane }), event('learned-edges', 4, 4, { lane }));
    for (let row = 1; row <= 3; row++) {
      // Two pieces per row: the token counter restarts for the second piece.
      for (let piece = 0; piece < 2; piece++) {
        for (const tokens of [0, 20, 40]) events.push(event('row-llm', tokens, 40, { lane, clip: row }));
        events.push(event('asr-frontend', 0, 1800, { lane }), event('asr-frontend', 1800, 1800, { lane }));
      }
      events.push(event('row-text', row, 3, { lane }));
    }
  }
  return events;
}

function run(events: readonly LocalInferenceProgress[], plan: L0TimingProgressPlan): L0TimingOverall[] {
  const states: L0TimingOverall[] = [];
  let state: L0TimingOverall | undefined;
  for (const item of events) states.push(state = advanceL0TimingOverall(state, item, plan));
  return states;
}

test('timing overall never decreases across phases, windows, rows, pieces and lanes', () => {
  const states = run(pipelineRun(), { laneCount: 2 });
  let shown = 0;
  for (const state of states) {
    if (state.fraction === undefined) continue;
    assert.ok(state.fraction >= shown, `${state.fraction} fell below ${shown} at "${state.step}"`);
    shown = state.fraction;
  }
  // Every structural transition moves forward: the second lane's encoder, then each lane's rows.
  const at = (phase: string, lane: string) => states.find((_, index) => {
    const item = pipelineRun()[index]!;
    return item.phase === phase && item.lane === lane;
  })!.fraction!;
  assert.ok(at('decoding-audio', 'Speaker 2') > at('decoding-audio', 'Speaker 1'));
  assert.ok(at('learned-rows', 'Speaker 1') > at('decoding-audio', 'Speaker 2'));
  assert.ok(at('learned-rows', 'Speaker 2') > at('learned-rows', 'Speaker 1'));
});

test('timing overall reaches 100% only at completion', () => {
  const states = run(pipelineRun(), { laneCount: 2 });
  const last = states.at(-1)!.fraction!;
  assert.ok(last < 1, 'the last pipeline event still leaves result assembly');
  assert.equal(overallPercent(last), 99);
  assert.ok(states.every(state => state.fraction === undefined || overallPercent(state.fraction) < 100));
  assert.equal(overallPercent(holdOverall(last, 1)!), 100);
});

test('timing overall is indeterminate through setup, then determinate, then held', () => {
  const plan: L0TimingProgressPlan = { laneCount: 2 };
  let state = advanceL0TimingOverall(undefined, event('waiting-local-pipeline', 0, 1), plan);
  assert.equal(state.fraction, undefined);
  assert.equal(state.step, 'waiting for the GPU');
  state = advanceL0TimingOverall(state, event('loading-neural-session', 0, 1), plan);
  assert.equal(state.fraction, undefined);
  assert.equal(state.step, 'loading models');
  state = advanceL0TimingOverall(state, event('shared-encoder', 1, 4, { lane: 'Speaker 1' }), plan);
  const determinate = state.fraction;
  assert.ok(determinate !== undefined && determinate > 0);
  assert.equal(state.step, 'encoding speaker 1');
  // Sub-phases without counts in the structure keep the value instead of returning to indeterminate.
  for (const item of [event('loading-neural-session', 0, 1, { lane: 'Speaker 1' }), event('inference-kernels', 0, 900),
    event('asr-frontend', 0, 2799, { lane: 'Speaker 1' }), event('unknown-phase', 0, 0)]) {
    state = advanceL0TimingOverall(state, item, plan);
    assert.equal(state.fraction, determinate);
  }
  assert.equal(state.step, 'encoding speaker 1');
  assert.equal(holdOverall(determinate, undefined), determinate);
  assert.equal(holdOverall(determinate, 0), determinate);
});

test('a server-side model download makes the setup share determinate', () => {
  const plan: L0TimingProgressPlan = { laneCount: 1 };
  const half = advanceL0TimingOverall(undefined, event('loading-model', 50, 100, { model: 'bundle-download' }), plan);
  assert.ok(half.fraction! > 0 && half.fraction! < 0.05);
  const encoding = advanceL0TimingOverall(half, event('decoding-audio', 0, 1, { lane: 'A' }), plan);
  assert.ok(encoding.fraction! >= 0.05);
  assert.equal(encoding.step, 'encoding', 'one lane needs no speaker number');
});

test('row text is placed by row once the lane row count is known', () => {
  const plan: L0TimingProgressPlan = { laneCount: 1 };
  let state = advanceL0TimingOverall(undefined, event('learned-edges', 1, 1, { lane: 'A' }), plan);
  const textStart = advanceL0TimingOverall(state, event('row-text-decode', 30, 40, { lane: 'A', clip: 1 }), plan).fraction;
  assert.equal(textStart, state.fraction, 'before the row count is known, row decoding holds');
  state = advanceL0TimingOverall(state, event('row-text', 1, 4, { lane: 'A' }), plan);
  const afterRow1 = state.fraction!;
  state = advanceL0TimingOverall(state, event('row-text-decode', 20, 40, { lane: 'A', clip: 2 }), plan);
  assert.ok(state.fraction! > afterRow1);
  assert.equal(state.step, 'decoding');
  const midRow2 = state.fraction!;
  state = advanceL0TimingOverall(state, event('row-text', 2, 4, { lane: 'A' }), plan);
  assert.ok(state.fraction! > midRow2);
});

function runDraftText(events: readonly LocalInferenceProgress[], laneCount: number): DraftTextOverall[] {
  const states: DraftTextOverall[] = [];
  let state: DraftTextOverall | undefined;
  for (const item of events) states.push(state = advanceDraftTextOverall(state, item, laneCount));
  return states;
}

test('draft text with retained encoder state is row text only, placed by LLM row tokens', () => {
  let state = advanceDraftTextOverall(undefined, event('loading-text-decoder', 0, 4, { unit: 'files' }), 1);
  assert.equal(state.fraction, undefined);
  assert.equal(state.step, 'loading the text model');
  state = advanceDraftTextOverall(state, event('row-text', 0, 4, { lane: 'A' }), 1);
  assert.equal(state.fraction, 0, 'no encoder pass: the first row starts the pass');
  assert.equal(state.reencoding, false);
  state = advanceDraftTextOverall(state, event('row-llm', 20, 40, { lane: 'A', clip: 1 }), 1);
  assert.equal(state.fraction, 0.125);
  assert.equal(state.step, 'writing text');
  state = advanceDraftTextOverall(state, event('row-llm', 40, 40, { lane: 'A', clip: 4 }), 1);
  assert.equal(state.fraction, 1);
});

test('draft text that re-encodes gives the encoder its share and never decreases', () => {
  const states = runDraftText(pipelineRun(), 2);
  let shown = 0;
  for (const state of states) {
    if (state.fraction === undefined) continue;
    assert.ok(state.fraction >= shown, `${state.fraction} fell below ${shown} at "${state.step}"`);
    shown = state.fraction;
  }
  const firstRow = states.find((_, index) => pipelineRun()[index]!.phase === 'row-llm')!;
  assert.equal(firstRow.reencoding, true);
  assert.ok(firstRow.fraction! > 0.19, 'the encoder pass and segmentation came first');
  assert.ok(states.at(-1)!.fraction! > 0.99);
});

test('draft overall advances through its stages and stays below 100% while in progress', () => {
  const stages: DraftStage[] = ['timestamps', 'drafting', 'writing', 'refining'];
  const values = [
    draftOverallFraction(stages, 'timestamps', 0), draftOverallFraction(stages, 'timestamps', 0.99),
    draftOverallFraction(stages, 'drafting', 0), draftOverallFraction(stages, 'writing', 0),
    draftOverallFraction(stages, 'refining', 0), draftOverallFraction(stages, 'refining', 1)
  ];
  for (let index = 1; index < values.length; index++) assert.ok(values[index]! >= values[index - 1]!);
  assert.ok(values.every(value => value! < 1));
  assert.equal(draftOverallFraction(['timestamps', 'drafting', 'writing'], 'refining', 0.5), undefined);
  // A retried refinement is its own operation: its bar starts again at zero.
  assert.equal(draftOverallFraction(['refining'], 'refining', 0), 0);
});

test('drafting is a substantial share while Local draft text still has to be prepared', () => {
  const stages: DraftStage[] = ['timestamps', 'drafting', 'writing'];
  const prepared = draftOverallFraction(stages, 'writing', 0)! - draftOverallFraction(stages, 'drafting', 0)!;
  const unprepared = draftOverallFraction(stages, 'writing', 0, DRAFT_STAGE_WEIGHTS_WITH_TEXT)! -
    draftOverallFraction(stages, 'drafting', 0, DRAFT_STAGE_WEIGHTS_WITH_TEXT)!;
  assert.ok(prepared < 0.1);
  assert.ok(unprepared > 0.5);
});

test('model download is one byte-weighted bar that leaves finishing for completion', () => {
  assert.equal(modelDownloadFraction({ completedBytes: 0, totalBytes: 0 }), undefined);
  const quarter = modelDownloadFraction({ completedBytes: 250, totalBytes: 1000 })!;
  const allBytes = modelDownloadFraction({ completedBytes: 1000, totalBytes: 1000 })!;
  assert.ok(quarter > 0 && quarter < allBytes);
  assert.ok(allBytes < 1);
  assert.equal(overallPercent(allBytes), 98);
});

test('labels report the overall percent and the sub-step', () => {
  assert.equal(formatOverallLabel('Timestamps', undefined, 'loading models'), 'Timestamps… loading models');
  assert.equal(formatOverallLabel('Timestamps', 0.452, 'decoding speaker 2'), 'Timestamps… 45% · decoding speaker 2');
  assert.equal(formatOverallLabel('Drafting', 0.3), 'Drafting… 30%');
  assert.equal(formatOverallLabel('Drafting', undefined), 'Drafting…');
  assert.equal(overallPercent(0.996), 99);
});

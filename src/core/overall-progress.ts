import type { LocalInferenceProgress } from '@nominy/babel-inference-core/contracts';

/**
 * One progress bar per operation. `fraction` is the share (0..1) of the whole operation done so far, `undefined`
 * while the operation has not reported any determinate value yet; `step` is the current sub-step in plain words.
 */
export interface OverallProgress {
  fraction?: number;
  step: string;
}

/**
 * Within one operation the shown value never decreases and, once determinate, never becomes indeterminate again:
 * an `undefined` or smaller next value holds the previous one.
 */
export function holdOverall(previous: number | undefined, next: number | undefined): number | undefined {
  if (next === undefined || !Number.isFinite(next)) return previous;
  const clamped = Math.min(1, Math.max(0, next));
  return previous === undefined ? clamped : Math.max(previous, clamped);
}

/** Whole percent of an overall fraction; 100 only for a completed operation (fraction exactly 1). */
export function overallPercent(fraction: number): number {
  if (fraction >= 1) return 100;
  return Math.min(99, Math.max(0, Math.round(fraction * 100)));
}

/** "Action… 45% · sub-step"; without a determinate value "Action… sub-step". */
export function formatOverallLabel(action: string, fraction: number | undefined, step = ''): string {
  const percent = fraction === undefined ? '' : `${overallPercent(fraction)}%`;
  return [`${action}…`, percent, percent && step ? `· ${step}` : step].filter(Boolean).join(' ');
}

export interface L0TimingProgressPlan {
  /** Speaker lanes sent to the model (1 or 2). */
  laneCount: number;
}

export interface L0TimingOverall extends OverallProgress {
  /** Lanes in the order the pipeline first reported them. */
  lanes: readonly string[];
  /** Learned rows per lane, known from the lane's first `row-text` event. */
  rowTotals: Readonly<Record<string, number>>;
}

export interface DraftTextOverall extends L0TimingOverall {
  /** The pass re-encodes the audio (no encoder state was retained from the timing run). */
  reencoding: boolean;
}

// Whole timing run: model loading/queueing 5% (determinate only for a server-side bundle download), the speaker
// lanes 94%, and the final 1% for assembling and validating the result, which reports no counts. Event-derived
// values therefore stop at 99%; only completion is 100%.
const TIMING_SETUP_SHARE = 0.05;
const TIMING_LANES_SHARE = 0.94;

type LaneStage = 'encode' | 'segment' | 'text';
type LaneShares = Readonly<Record<LaneStage, number>>;

// Pipeline order (babel-inference-runtime recognizeSharedLanes): every lane's encoder pass first, then per lane the
// learned segmentation and the row text. Timing rows are always CTC words (Local, remote and volunteer alike), with
// shares from measured stageTimingsMs of the sample test (encode = decoding-audio + asr-frontend + shared-encoder
// ≈ 80 ms; segmentation = learned-rows + edge-mel + edge-statistics + learned-edges and their graph runs ≈ 50 ms;
// text = row-text-decode + row-text ≈ 30 ms).
const TIMING_LANE_SHARES: LaneShares = { encode: 0.5, segment: 0.3, text: 0.2 };
// Local LLM draft text (LFM3): every row re-featurizes its own audio, re-runs the encoder for audio embeddings and
// then decodes greedily token by token, so row text is most of the pass. With the timing run's encoder state
// retained the pass is row text only; otherwise it first repeats the encoder pass and segmentation as in timing.
const DRAFT_TEXT_REENCODE_SHARES: LaneShares = { encode: 0.15, segment: 0.1, text: 0.75 };
const DRAFT_TEXT_RETAINED_SHARES: LaneShares = { encode: 0, segment: 0, text: 1 };

// Segmentation sub-phases in order, [start, share] of the segmentation stage (edge-mel is the CPU mel pass, the
// largest measured part; edge-statistics a short variance pass).
const SEGMENT_PHASES: Record<string, readonly [number, number]> = {
  'learned-rows': [0, 0.35],
  'edge-mel': [0.35, 0.4],
  'edge-statistics': [0.75, 0.05],
  'learned-edges': [0.8, 0.2]
};

const LANE_PHASE_STAGE: Record<string, LaneStage> = {
  'decoding-audio': 'encode',
  'shared-encoder': 'encode',
  'learned-rows': 'segment',
  'edge-mel': 'segment',
  'edge-statistics': 'segment',
  'learned-edges': 'segment',
  'row-text': 'text',
  'row-llm': 'text',
  'row-text-decode': 'text'
};

function ratio(completed: number, total: number): number {
  return total > 0 && Number.isFinite(completed) ? Math.min(1, Math.max(0, completed / total)) : 0;
}

function speaker(action: string, index: number, laneCount: number): string {
  return laneCount > 1 ? `${action} speaker ${index + 1}` : action;
}

/**
 * Share (0..1) of all lane work done at one lane event: every encoder pass, then each lane's segmentation and text
 * in turn. Records the lane order and its row total in the given (copied) state.
 */
function laneWork(
  progress: LocalInferenceProgress, stage: LaneStage, laneCount: number, shares: LaneShares,
  lanes: string[], rowTotals: Record<string, number>, textAction: string
): { work: number; step: string } {
  const { phase, completed, total } = progress;
  const lane = progress.lane ?? '';
  if (!lanes.includes(lane)) lanes.push(lane);
  const index = lanes.indexOf(lane), count = Math.max(1, laneCount, lanes.length);
  if (stage === 'encode') {
    return { work: shares.encode * (index + (phase === 'shared-encoder' ? ratio(completed, total) : 0)) / count,
      step: speaker('encoding', index, count) };
  }
  let rowsPart: number, step: string;
  if (stage === 'segment') {
    const [start, share] = SEGMENT_PHASES[phase]!;
    rowsPart = shares.segment * (start + share * ratio(completed, total));
    step = speaker('segmenting', index, count);
  } else {
    let text = 0;
    if (phase === 'row-text') {
      if (total > 0) rowTotals[lane] = total;
      text = ratio(completed, total);
    } else {
      // Per-row decoding (clip = 1-based row): placed once the lane's row count is known.
      const rows = rowTotals[lane], clip = progress.clip;
      if (rows && clip !== undefined && clip >= 1) text = Math.min(1, (clip - 1 + ratio(completed, total)) / rows);
    }
    rowsPart = shares.segment + shares.text * text;
    step = speaker(textAction, index, count);
  }
  return { work: shares.encode + ((shares.segment + shares.text) * index + rowsPart) / count, step };
}

/**
 * Advances the overall timing progress by one pipeline event. Pure: returns a new state. The lane count fixes the
 * stage weights for the whole run; phases without a place in that structure (kernel audits, frontend frames,
 * session loads) only keep the current value.
 */
export function advanceL0TimingOverall(
  previous: L0TimingOverall | undefined,
  progress: LocalInferenceProgress,
  plan: L0TimingProgressPlan
): L0TimingOverall {
  const lanes = [...previous?.lanes ?? []];
  const rowTotals = { ...previous?.rowTotals ?? {} };
  let step = previous?.step ?? '';
  let next: number | undefined;
  const { phase, completed, total } = progress;
  const stage = Object.hasOwn(LANE_PHASE_STAGE, phase) ? LANE_PHASE_STAGE[phase] : undefined;

  if (phase === 'waiting-local-pipeline') {
    if (completed < total) step = 'waiting for the GPU';
  } else if (phase === 'loading-model') {
    step = 'loading models';
    if (total > 0) next = TIMING_SETUP_SHARE * ratio(completed, total);
  } else if (phase.startsWith('loading-')) {
    if (previous?.fraction === undefined) step = 'loading models';
  } else if (stage) {
    const lane = laneWork(progress, stage, plan.laneCount, TIMING_LANE_SHARES, lanes, rowTotals, 'decoding');
    step = lane.step;
    next = TIMING_SETUP_SHARE + TIMING_LANES_SHARE * lane.work;
  }
  const held = holdOverall(previous?.fraction, next);
  return { ...(held === undefined ? {} : { fraction: held }), step, lanes, rowTotals };
}

/**
 * Advances the overall progress of a Local draft-text pass (the LLM row text Draft renders) by one event: 'row-text'
 * gives each lane's learned row count and 'row-llm' (clip = 1-based row) the tokens of the current row. Encoder or
 * segmentation events mean the pass re-encodes the audio, which then takes its share of the pass. Pure.
 */
export function advanceDraftTextOverall(
  previous: DraftTextOverall | undefined,
  progress: LocalInferenceProgress,
  laneCount: number
): DraftTextOverall {
  const lanes = [...previous?.lanes ?? []];
  const rowTotals = { ...previous?.rowTotals ?? {} };
  let step = previous?.step ?? '';
  let next: number | undefined;
  const { phase, completed, total } = progress;
  const stage = Object.hasOwn(LANE_PHASE_STAGE, phase) ? LANE_PHASE_STAGE[phase] : undefined;
  const reencoding = previous?.reencoding === true || stage === 'encode' || stage === 'segment';

  if (phase === 'waiting-local-pipeline') {
    if (completed < total) step = 'waiting for the GPU';
  } else if (phase.startsWith('loading-')) {
    if (previous?.fraction === undefined) step = 'loading the text model';
  } else if (stage) {
    const lane = laneWork(progress, stage, laneCount,
      reencoding ? DRAFT_TEXT_REENCODE_SHARES : DRAFT_TEXT_RETAINED_SHARES, lanes, rowTotals, 'writing text');
    step = lane.step;
    next = lane.work;
  }
  const held = holdOverall(previous?.fraction, next);
  return { ...(held === undefined ? {} : { fraction: held }), step, lanes, rowTotals, reencoding };
}

/** Draft stages after the user starts a draft, in order. */
export type DraftStage = 'timestamps' | 'drafting' | 'writing' | 'refining';

export type DraftStageWeights = Readonly<Record<DraftStage, number>>;

// Typical shares of a Gold draft whose row text is ready (remote, CTC text, or Local LLM text prepared in the
// background): the model run behind the timestamps dominates the model draft; drafting renders rows from the cached
// timing and text and writing replaces the rows through Helper, both seconds; optional LLM refinement streams
// provider calls over every row and takes about as long as the model run.
export const DRAFT_STAGE_WEIGHTS: DraftStageWeights = {
  timestamps: 0.55,
  drafting: 0.025,
  writing: 0.025,
  refining: 0.4
};

// Local LLM text not prepared yet: drafting first runs the draft-text pass, LFM3 decoding every learned row token by
// token, several times the CTC timing run (encoder, segmentation and CTC words) behind the timestamps.
export const DRAFT_STAGE_WEIGHTS_WITH_TEXT: DraftStageWeights = {
  timestamps: 0.15,
  drafting: 0.55,
  writing: 0.02,
  refining: 0.28
};

/** Largest in-progress share of one stage: a stage completes only when the next one (or the operation) does. */
const STAGE_IN_PROGRESS_LIMIT = 0.99;

/**
 * Overall fraction of a draft operation made of `stages` (in order) while `stage` is `stageFraction` done.
 * Stages outside the operation return `undefined`. An in-progress operation never reaches 1.
 */
export function draftOverallFraction(
  stages: readonly DraftStage[], stage: DraftStage, stageFraction: number, weights: DraftStageWeights = DRAFT_STAGE_WEIGHTS
): number | undefined {
  const index = stages.indexOf(stage);
  if (index < 0) return undefined;
  const total = stages.reduce((sum, item) => sum + weights[item], 0);
  const before = stages.slice(0, index).reduce((sum, item) => sum + weights[item], 0);
  const inner = Math.min(STAGE_IN_PROGRESS_LIMIT, Math.max(0, Number.isFinite(stageFraction) ? stageFraction : 0));
  return (before + weights[stage] * inner) / total;
}

// Bytes in place (downloaded, or read back from a resumed staging cache) are 98% of a model install; the last 2% is
// the whole-bundle completeness/shape validation and atomic activation after the last file, which has no counts.
const MODEL_FILES_SHARE = 0.98;

/** Overall fraction of a model install from its byte counters; `undefined` until the manifest total is known. */
export function modelDownloadFraction(progress: { completedBytes: number; totalBytes: number }): number | undefined {
  if (!(progress.totalBytes > 0)) return undefined;
  return MODEL_FILES_SHARE * ratio(progress.completedBytes, progress.totalBytes);
}

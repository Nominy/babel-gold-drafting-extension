import type { LocalInferenceProgress } from './types';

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

export type L0TimingTextDecoder = 'llm' | 'ctc';

export interface L0TimingProgressPlan {
  /** Speaker lanes sent to the model (1 or 2). */
  laneCount: number;
  /** Row text decoder the run uses; the remote protocol and volunteer leases are always CTC. */
  textDecoder: L0TimingTextDecoder;
}

export interface L0TimingOverall extends OverallProgress {
  /** Lanes in the order the pipeline first reported them. */
  lanes: readonly string[];
  /** Learned rows per lane, known from the lane's first `row-text` event. */
  rowTotals: Readonly<Record<string, number>>;
}

// Whole timing run: model loading/queueing 5% (determinate only for a server-side bundle download), the speaker
// lanes 94%, and the final 1% for assembling and validating the result, which reports no counts. Event-derived
// values therefore stop at 99%; only completion is 100%.
const TIMING_SETUP_SHARE = 0.05;
const TIMING_LANES_SHARE = 0.94;

// Pipeline order (local-model-runtime recognizeSharedLanes): every lane's encoder pass first, then per lane the
// learned segmentation and the row text. Shares of one lane's work by stage:
// - CTC: from measured stageTimingsMs of the sample test (encode = decoding-audio + asr-frontend + shared-encoder
//   ≈ 80 ms; segmentation = learned-rows + edge-mel + edge-statistics + learned-edges and their graph runs ≈ 50 ms;
//   text = row-text-decode + row-text ≈ 30 ms).
// - LLM (LFM3): every row re-featurizes its own audio, re-runs the encoder for audio embeddings and then decodes
//   greedily token by token, so row text is most of the run; the encoder pass and segmentation are as in CTC.
const LANE_STAGE_SHARES: Record<L0TimingTextDecoder, { encode: number; segment: number; text: number }> = {
  ctc: { encode: 0.5, segment: 0.3, text: 0.2 },
  llm: { encode: 0.15, segment: 0.1, text: 0.75 }
};

// Segmentation sub-phases in order, [start, share] of the segmentation stage (edge-mel is the CPU mel pass, the
// largest measured part; edge-statistics a short variance pass).
const SEGMENT_PHASES: Record<string, readonly [number, number]> = {
  'learned-rows': [0, 0.35],
  'edge-mel': [0.35, 0.4],
  'edge-statistics': [0.75, 0.05],
  'learned-edges': [0.8, 0.2]
};

const LANE_PHASE_STAGE: Record<string, 'encode' | 'segment' | 'text'> = {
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
 * Advances the overall timing progress by one pipeline event. Pure: returns a new state. The lane count and the
 * text decoder fix the stage weights for the whole run; phases without a place in that structure (kernel audits,
 * frontend frames, session loads) only keep the current value.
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
    const lane = progress.lane ?? '';
    if (!lanes.includes(lane)) lanes.push(lane);
    const index = lanes.indexOf(lane), count = Math.max(1, plan.laneCount, lanes.length);
    const shares = LANE_STAGE_SHARES[plan.textDecoder];
    // Share of all lane work done: every encoder pass, then each lane's segmentation and text in turn.
    let laneWork: number;
    if (stage === 'encode') {
      laneWork = shares.encode * (index + (phase === 'shared-encoder' ? ratio(completed, total) : 0)) / count;
      step = speaker('encoding', index, count);
    } else {
      let rowsPart: number;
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
        step = speaker('decoding', index, count);
      }
      laneWork = shares.encode + ((shares.segment + shares.text) * index + rowsPart) / count;
    }
    next = TIMING_SETUP_SHARE + TIMING_LANES_SHARE * laneWork;
  }
  const held = holdOverall(previous?.fraction, next);
  return { ...(held === undefined ? {} : { fraction: held }), step, lanes, rowTotals };
}

/** Draft stages after the user starts a draft, in order. */
export type DraftStage = 'timestamps' | 'drafting' | 'writing' | 'refining';

// Typical shares of a Gold draft: the L0 model run behind the timestamps dominates the model draft; drafting
// re-derives rows from the cached timing and writing replaces the rows through Helper, both seconds; optional LLM
// refinement streams provider calls over every row and takes about as long as the model run.
const DRAFT_STAGE_WEIGHTS: Record<DraftStage, number> = {
  timestamps: 0.55,
  drafting: 0.025,
  writing: 0.025,
  refining: 0.4
};

/** Largest in-progress share of one stage: a stage completes only when the next one (or the operation) does. */
const STAGE_IN_PROGRESS_LIMIT = 0.99;

/**
 * Overall fraction of a draft operation made of `stages` (in order) while `stage` is `stageFraction` done.
 * Stages outside the operation return `undefined`. An in-progress operation never reaches 1.
 */
export function draftOverallFraction(stages: readonly DraftStage[], stage: DraftStage, stageFraction: number): number | undefined {
  const index = stages.indexOf(stage);
  if (index < 0) return undefined;
  const total = stages.reduce((sum, item) => sum + DRAFT_STAGE_WEIGHTS[item], 0);
  const before = stages.slice(0, index).reduce((sum, item) => sum + DRAFT_STAGE_WEIGHTS[item], 0);
  const inner = Math.min(STAGE_IN_PROGRESS_LIMIT, Math.max(0, Number.isFinite(stageFraction) ? stageFraction : 0));
  return (before + DRAFT_STAGE_WEIGHTS[stage] * inner) / total;
}

// Bytes in place (downloaded, or read back from a resumed staging cache) are 98% of a model install; the last 2% is
// the whole-bundle completeness/shape validation and atomic activation after the last file, which has no counts.
const MODEL_FILES_SHARE = 0.98;

/** Overall fraction of a model install from its byte counters; `undefined` until the manifest total is known. */
export function modelDownloadFraction(progress: { completedBytes: number; totalBytes: number }): number | undefined {
  if (!(progress.totalBytes > 0)) return undefined;
  return MODEL_FILES_SHARE * ratio(progress.completedBytes, progress.totalBytes);
}

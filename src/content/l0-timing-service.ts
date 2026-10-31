import {
  AUDIO_ENHANCEMENT_STATE_ATTRIBUTE, AUDIO_ENHANCEMENT_STATE_EVENT, isL0TimingStatus, isL0TimingStatusProgress,
  L0_TIMING_REPLAY_REQUEST, L0_TIMING_STATUS_ATTRIBUTE, L0_TIMING_STATUS_VERSION, readAudioEnhancementState,
  type L0TimingStatus, type L0TimingStatusProgress
} from '@nominy/babel-babel-runtime';
import { captureAudioTracksForDrafting, captureOriginalAudioTracksForEnhancement, HelperAudioNotReadyError, isAudioSelectionReady, subscribeAudioArrival } from '../core/audio-cues';
import { AUDIO_ENABLE_CAPTURE_MESSAGE_TYPE } from '../core/audio-intercept-protocol';
import { generateL0Timing, lookupL0Timing, prepareL0TimingTracks, type L0TimingQueueStatus, type L0TimingRequestCallbacks } from '../core/l0-timing-client';
import { generateLocalL0Draft, generateLocalL0Timing, lookupLocalL0Timing, LocalModelBridgeError } from '../core/local-model-client';
import type { L0TimingReceipt } from '../core/local-model-offscreen-protocol';
import { isBrowserLocalMode, loadSettings, normalizeSettings, SETTINGS_STORAGE_KEY } from '../core/settings';
import { buildCanonicalTaskIdentity, captureTranscriptJob, readTranscriptTaskIdentity } from '../core/transcript';
import { advanceL0TimingOverall, overallPercent, type L0TimingOverall } from '../core/overall-progress';
import type { CapturedAudioTrack, ExtensionSettings, LocalInferenceProgress, TranscriptJob } from '../core/types';
import {
  getL0TimingAvailability,
  publishL0TimingAvailability,
  setL0TimingRetryHandler,
  subscribeL0TimingAvailability,
  type L0TimingAvailability
} from './l0-timing-availability';

export const L0_TIMING_UPDATE_MESSAGE_TYPE = 'babel-gold-drafting:l0-timing-update' as const;
const INITIAL_RETRY_DELAY_MS = 5_000;
const MAX_RETRY_DELAY_MS = 120_000;
const MAX_AUTOMATIC_RETRIES = 3;
const MAX_STATUS_ERROR_LENGTH = 2000;
export const UNUSABLE_TRANSCRIPT_TIMING_ERROR = 'Gold Drafting could not read speaker-labelled transcript rows for this task, ' +
  'so word timestamps cannot be generated. Reload the task page; if this keeps happening, check for a Gold Drafting update.';

/** Terminal reasons must tell the user what to do; native error text is kept verbatim. */
function unavailableReason(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message.trim() : typeof error === 'string' ? error.trim() : '';
  const reason = message || fallback;
  return reason.length > MAX_STATUS_ERROR_LENGTH ? `${reason.slice(0, MAX_STATUS_ERROR_LENGTH - 1)}…` : reason;
}

function exhaustedRetriesReason(error: Error | null): string {
  return unavailableReason(error, 'Couldn’t create timestamps. ' +
    'Check the remote server in settings, then regenerate.');
}

type TimingTaskState = {
  completed: boolean;
  inFlight: boolean;
  failureCount: number;
  retryNotBefore: number;
  retryScheduled: boolean;
  audioWaitCount: number;
  /** Wakes a missing-audio wait early when page audio arrives; the scheduled fallback calls it too. */
  audioWake: (() => void) | null;
  generation: number;
  attempt: Promise<void> | null;
  explicitAttempt: boolean;
  publishPlayback: boolean;
  error: Error | null;
  validation?: L0TimingReceipt['validation'];
};
export type L0TimingGenerators = {
  remote: typeof generateL0Timing;
  local: typeof generateLocalL0Timing;
};

const DEFAULT_L0_TIMING_GENERATORS: L0TimingGenerators = {
  remote: generateL0Timing,
  local: generateLocalL0Timing
};

export function requestConfiguredL0Timing(
  settings: ExtensionSettings,
  job: TranscriptJob,
  tracks: CapturedAudioTrack[],
  callbacks: L0TimingRequestCallbacks,
  generators: L0TimingGenerators = DEFAULT_L0_TIMING_GENERATORS
): Promise<L0TimingReceipt> {
  return isBrowserLocalMode(settings)
    ? generators.local(settings, job, tracks, callbacks)
    : generators.remote(settings, job, tracks, callbacks);
}


export interface L0TimingServiceDependencies {
  captureTranscript: () => TranscriptJob;
  currentTaskId: () => string;
  currentPathname: () => string;
  isErrorTask?: () => boolean;
  captureAudio: (selection: 'original' | 'active') => Promise<CapturedAudioTrack[]>;
  getSettings: () => Promise<ExtensionSettings>;
  isAudioSelectionReady?: () => boolean;
  lookupTiming: (settings: ExtensionSettings, taskId: string) => Promise<L0TimingReceipt | null>;
  requestLocalDraft: typeof generateLocalL0Draft;
  requestTiming: (
    settings: ExtensionSettings,
    job: TranscriptJob,
    tracks: CapturedAudioTrack[],
    callbacks: L0TimingRequestCallbacks
  ) => Promise<L0TimingReceipt>;
  publish: (message: {
    type: typeof L0_TIMING_UPDATE_MESSAGE_TYPE;
    version: 1;
    taskId: string;
    tracks: L0TimingReceipt['tracks'];
  }) => void;
  /** Mirrors the current task's Original/playback timing status on <html>; null removes it. */
  writeStatus?: (status: L0TimingStatus | null) => void;
  now: () => number;
  schedule: (callback: () => void, delayMs: number) => void;
}

export function isUsableL0TimingJob(job: TranscriptJob): boolean {
  if (!job.jobId.trim()) return false;
  if (!job.rows.length) return job.taskScoped === true;
  return job.rows.some((row) => Boolean(row.speakerKey.trim()));
}

export class L0TimingService {
  private readonly taskStates = new Map<string, TimingTaskState>();
  private readonly taskChecks = new Set<() => void>();
  private activeEngine = '';
  private generation = 0;
  private currentSettings: ExtensionSettings | null = null;
  private draftTiming: L0TimingReceipt | null = null;
  private readonly manualRequests = new Set<string>();
  /** Last playback-publishing result, kept so a missed update can be reposted without inference. */
  private playbackTiming: { taskId: string; message: Parameters<L0TimingServiceDependencies['publish']>[0] } | null = null;
  private statusRevision = 0;
  private statusBaseTaskId: string | null = null;

  constructor(private readonly dependencies: L0TimingServiceDependencies) {}

  get generationId(): number {
    return this.generation;
  }

  onSettingsChanged(settings: ExtensionSettings): void {
    this.activateSettings(settings);
    this.onLifecycleOpportunity();
  }

  private engine(settings: ExtensionSettings): string {
    return isBrowserLocalMode(settings) ? 'local' : `remote:${settings.l0CustomBaseUrl}`;
  }

  private activateSettings(settings: ExtensionSettings): void {
    const remoteKeyChanged = !isBrowserLocalMode(settings) &&
      this.currentSettings?.remoteInferenceApiKey !== settings.remoteInferenceApiKey;
    this.currentSettings = settings;
    const engine = this.engine(settings);
    if (engine === this.activeEngine && !remoteKeyChanged) return;
    this.activeEngine = engine;
    this.generation += 1;
    this.draftTiming = null;
    this.playbackTiming = null;
    for (const check of this.taskChecks) check();
  }

  onLifecycleOpportunity(): void {
    this.clearStaleStatus();
    // Availability publication is deduplicated; restore the mirror when a task becomes current again.
    const availability = getL0TimingAvailability();
    if (this.statusBaseTaskId === null && availability) this.onAvailability(availability);
    for (const check of this.taskChecks) check();
    void this.lifecycleOpportunity().catch(() => undefined);
  }

  private async lifecycleOpportunity(): Promise<void> {
    // Error labeling owns its explicit, bounded target-speaker clip pipeline.
    if (this.dependencies.isErrorTask?.()) return;
    // Automatic timing belongs to the Original source, never to a slider mix.
    const captured = this.dependencies.captureTranscript();
    if (this.draftTiming && this.draftTiming.taskId !== buildCanonicalTaskIdentity(captured)) this.draftTiming = null;
    const job = { ...captured, audioVariantKey: undefined };
    const taskId = buildCanonicalTaskIdentity(job);
    const settings = await this.dependencies.getSettings();
    this.activateSettings(settings);
    if (!this.isBaseTaskCurrent(taskId)) return;
    const state = this.getTaskState(taskId, settings);
    // Babel temporarily redraws rows without speaker labels. The canonical task
    // remains the same; its valid request/cache must survive that DOM transition.
    if (state.inFlight) return;
    if (!isUsableL0TimingJob(job) && !state.completed) {
      publishL0TimingAvailability({ taskId, status: 'unavailable', error: UNUSABLE_TRANSCRIPT_TIMING_ERROR });
      return;
    }
    if (state.completed) {
      publishL0TimingAvailability({ taskId, status: 'available', ...state.validation });
      return;
    }
    if (state.failureCount > MAX_AUTOMATIC_RETRIES) {
      publishL0TimingAvailability({ taskId, status: 'unavailable', error: exhaustedRetriesReason(state.error) });
      return;
    }
    if (state.retryScheduled || this.dependencies.now() < state.retryNotBefore) {
      publishL0TimingAvailability({ taskId, status: state.audioWaitCount ? 'preparing' : 'retrying' });
      return;
    }
    await this.startAttempt(job, taskId, settings, state, false);
  }

  private getTaskState(taskId: string, settings: ExtensionSettings): TimingTaskState {
    const key = `${this.engine(settings)}:${taskId}`;
    const existing = this.taskStates.get(key);
    if (existing?.generation === this.generation) return existing;
    const created: TimingTaskState = {
      completed: false, inFlight: false, failureCount: 0, retryNotBefore: 0,
      retryScheduled: false, audioWaitCount: 0, audioWake: null, generation: this.generation,
      attempt: null, error: null, explicitAttempt: false, publishPlayback: false
    };
    this.taskStates.set(key, created);
    return created;
  }

  private isTaskCurrent(taskId: string): boolean {
    try {
      return this.dependencies.currentTaskId() === taskId;
    } catch {
      return false;
    }
  }

  private isBaseTaskCurrent(taskId: string): boolean {
    try {
      const { audioVariantKey: _variant, ...identity } = JSON.parse(this.dependencies.currentTaskId());
      return JSON.stringify(identity) === taskId;
    } catch {
      return false;
    }
  }

  private isOwnerCurrent(taskId: string, state: TimingTaskState): boolean {
    return state.generation === this.generation && (this.isBaseTaskCurrent(taskId) ||
      (this.isTaskCurrent(taskId) && this.dependencies.isAudioSelectionReady?.() !== false));
  }

  private async verifyOwner(taskId: string, state: TimingTaskState): Promise<boolean> {
    this.activateSettings(await this.dependencies.getSettings());
    return this.isOwnerCurrent(taskId, state);
  }

  private scheduleRetry(taskId: string, state: TimingTaskState): void {
    if (!this.isOwnerCurrent(taskId, state)) return;
    publishL0TimingAvailability({ taskId, status: 'retrying' });
    state.failureCount += 1;
    if (state.failureCount > MAX_AUTOMATIC_RETRIES) {
      state.retryNotBefore = Number.POSITIVE_INFINITY;
      publishL0TimingAvailability({ taskId, status: 'unavailable', error: exhaustedRetriesReason(state.error) });
      return;
    }
    const delayMs = Math.min(INITIAL_RETRY_DELAY_MS * 2 ** (state.failureCount - 1), MAX_RETRY_DELAY_MS);
    if (state.retryScheduled) return;
    state.retryScheduled = true;
    try {
      this.dependencies.schedule(() => {
        state.retryScheduled = false;
        if (this.isOwnerCurrent(taskId, state)) this.onLifecycleOpportunity();
      }, delayMs);
    } catch {
      state.retryScheduled = false;
    }
  }

  private startAttempt(
    job: TranscriptJob, taskId: string, settings: ExtensionSettings,
    state: TimingTaskState, explicit: boolean, publishPlayback = false
  ): Promise<void> {
    if (state.attempt) return state.attempt;
    state.inFlight = true;
    state.explicitAttempt = explicit;
    state.publishPlayback = !job.audioVariantKey || publishPlayback;
    state.error = null;
    publishL0TimingAvailability({ taskId, status: 'preparing' });
    const attempt = this.runAttempt(job, taskId, settings, state);
    state.attempt = attempt;
    return attempt;
  }

  private async runAttempt(
    job: TranscriptJob, taskId: string, settings: ExtensionSettings,
    state: TimingTaskState
  ): Promise<void> {
    try {
      // Every engine checks its validated cache before capturing or uploading audio;
      // Local's lives in the extension worker and survives content reloads.
      const cached = await this.dependencies.lookupTiming(settings, taskId);
      if (!(await this.verifyOwner(taskId, state))) return;
      if (cached?.taskId === taskId) {
        this.publishTiming(taskId, cached, state);
        return;
      }
      state.completed = false;
      if (!(await this.verifyOwner(taskId, state))) return;
      const audioTracks = (await this.dependencies.captureAudio('original')).filter((track) => track.blob.size > 0);
      // ASR always uses Original; ZipEnhancer only changes independent playback.
      for (const track of audioTracks) {
        track.originalBlob = track.blob;
        track.originalSource = track.source;
      }
      if (!(await this.verifyOwner(taskId, state))) return;
      let laneCount: number;
      try {
        laneCount = prepareL0TimingTracks(job, audioTracks, { allowMissingPeer: true }).length;
      } catch (error) {
        if (job.audioVariantKey) throw error;
        state.audioWaitCount += 1;
        publishL0TimingAvailability({ taskId, status: 'preparing' });
        this.scheduleAudioWait(taskId, state);
        return;
      }
      state.audioWaitCount = 0;
      // One overall bar per attempt; a retry is a new attempt and starts again from indeterminate.
      const plan = {
        laneCount,
        // Remote servers always serve CTC text; This PC runs LFM3 unless CTC is forced (the 0.4.0 bundle default).
        textDecoder: isBrowserLocalMode(settings) && settings.localTextDecoder !== 'ctc' ? 'llm' as const : 'ctc' as const
      };
      let overall: L0TimingOverall | undefined;
      let latest: LocalInferenceProgress | undefined;
      const publishRunning = (): void => {
        publishL0TimingAvailability({ taskId, status: 'running', progress: latest,
          overall: overall && { ...(overall.fraction === undefined ? {} : { fraction: overall.fraction }), step: overall.step } });
      };
      const response = await this.dependencies.requestTiming(settings, job, audioTracks, {
        onQueueStatus: (status: L0TimingQueueStatus) => {
          if (!this.isOwnerCurrent(taskId, state)) return;
          // Once the bar is determinate it holds its value: queue polls never reset it to indeterminate.
          if (overall?.fraction !== undefined) {
            if (status.status !== 'completed') publishRunning();
          } else if (status.status === 'queued') {
            publishL0TimingAvailability({ taskId, status: 'queued', position: status.position });
          } else if (status.status === 'running' || status.status === 'preparing') {
            publishL0TimingAvailability({ taskId, status: status.status });
          }
        },
        onInferenceProgress: progress => {
          overall = advanceL0TimingOverall(overall, progress, plan);
          latest = progress;
          if (this.isOwnerCurrent(taskId, state)) publishRunning();
        }
      });
      if (!(await this.verifyOwner(taskId, state)) || response.taskId !== taskId) return;
      this.publishTiming(taskId, response, state);
    } catch (error) {
      if (!(await this.verifyOwner(taskId, state))) return;
      if (error instanceof HelperAudioNotReadyError) {
        // Helper is still capturing this task's audio; its next state change retries.
        state.audioWaitCount += 1;
        publishL0TimingAvailability({ taskId, status: 'preparing' });
        this.scheduleAudioWait(taskId, state);
        return;
      }
      state.error = error instanceof Error ? error : new Error(String(error));
      if (isBrowserLocalMode(settings) || job.audioVariantKey) {
        state.failureCount = MAX_AUTOMATIC_RETRIES + 1;
        publishL0TimingAvailability({ taskId, status: 'unavailable', error: unavailableReason(state.error, 'Couldn’t create timestamps.') });
      } else {
        console.error(`[Babel Gold] word timing attempt ${state.failureCount + 1} failed for task ${taskId}.`, error);
        this.scheduleRetry(taskId, state);
      }
    } finally {
      state.inFlight = false;
      state.attempt = null;
      // A free Original lookup may have been pending when explicit Draft
      // completed. If it found no pins, expose that real selected-source result.
      if (state.generation === this.generation && !state.completed && !state.retryScheduled &&
          this.isBaseTaskCurrent(taskId) && this.draftTiming) {
        const draft = this.draftTiming;
        const draftState = this.getTaskState(draft.taskId, settings);
        if (draftState.completed && !draftState.publishPlayback && this.isOwnerCurrent(draft.taskId, draftState)) {
          this.publishTiming(draft.taskId, draft, draftState);
        }
      }
    }
  }

  private scheduleAudioWait(taskId: string, state: TimingTaskState): void {
    const wake = (): void => {
      if (state.audioWake !== wake) return;
      state.audioWake = null;
      state.retryScheduled = false;
      if (this.isOwnerCurrent(taskId, state)) this.onLifecycleOpportunity();
    };
    state.audioWake = wake;
    state.retryScheduled = true;
    try {
      // Bounded fallback for an arrival this content script never observed.
      this.dependencies.schedule(wake, Math.min(INITIAL_RETRY_DELAY_MS * state.audioWaitCount, 30_000));
    } catch {
      state.audioWake = null;
      state.retryScheduled = false;
    }
  }

  /** Page audio arrived: retry tasks that were waiting for missing tracks now. */
  onAudioArrival(): void {
    for (const state of this.taskStates.values()) state.audioWake?.();
  }

  private publishTiming(taskId: string, response: L0TimingReceipt, state: TimingTaskState): void {
    // Preserve any completed or pending Original startup anchor; an explicit
    // request may publish its pins only when no startup result owns playback.
    if (!state.publishPlayback) {
      const { audioVariantKey: _variant, ...base } = JSON.parse(taskId);
      const original = this.taskStates.get(`${this.activeEngine}:${JSON.stringify(base)}`);
      state.publishPlayback = !original || original.generation !== this.generation ||
        !(original.completed || original.inFlight || original.retryScheduled);
    }
    if (state.publishPlayback) {
      const message = {
        type: L0_TIMING_UPDATE_MESSAGE_TYPE, version: 1 as const, taskId,
        tracks: response.tracks.map(({ lane, tokens }) => ({ lane, tokens }))
      };
      this.playbackTiming = { taskId, message };
      this.dependencies.publish(message);
    }
    // Retain only the latest unpublished source, not every slider mix, so an
    // explicit timestamp action can publish its genuine pins without re-inference.
    if (!state.publishPlayback) this.draftTiming = response;
    else if (this.draftTiming?.taskId === taskId) this.draftTiming = null;
    state.completed = true;
    state.validation = response.validation;
    publishL0TimingAvailability({ taskId, status: 'available', ...state.validation });
  }

  async waitForTiming(
    job: TranscriptJob, settings: ExtensionSettings,
    { signal, publishPlayback = false }: { signal?: AbortSignal; publishPlayback?: boolean } = {}
  ): Promise<void> {
    const taskId = buildCanonicalTaskIdentity(job);
    const pathname = this.dependencies.currentPathname();
    signal?.throwIfAborted();
    if (this.dependencies.isAudioSelectionReady?.() === false) {
      throw new Error('Audio is still loading. Wait, then try again.');
    }
    const saved = await this.dependencies.getSettings();
    if (this.engine(saved) !== this.engine(settings)) throw new Error('Settings changed. Try again.');
    // CacheStorage here belongs to the task website, not the extension. The
    // extension-origin inference worker validates the current tested bundle
    // in ensureCurrentBundle() before any learned computation.
    this.activateSettings(saved);
    const state = this.getTaskState(taskId, settings);
    const isCurrent = () => !signal?.aborted && this.dependencies.currentPathname() === pathname &&
      this.isTaskCurrent(taskId) && this.dependencies.isAudioSelectionReady?.() !== false &&
      this.isOwnerCurrent(taskId, state);
    const changedError = () => signal?.aborted ? signal.reason as Error :
      new Error('The task or settings changed. Try again.');
    if (!isCurrent()) throw changedError();
    if (publishPlayback && state.completed && this.draftTiming?.taskId === taskId) {
      state.publishPlayback = true;
      this.publishTiming(taskId, this.draftTiming, state);
      return;
    }
    const completed = () => state.completed && (!publishPlayback || state.publishPlayback);
    if (completed()) return;
    {
      // Join an existing attempt before checking its validated durable cache.
      const existing = state.attempt;
      const alreadyExplicit = state.explicitAttempt;
      if (existing) {
        await this.waitWithOwnership(existing, isCurrent, changedError, signal);
        if (!isCurrent()) throw changedError();
        if (alreadyExplicit) {
          if (state.error) throw state.error;
          if (!state.completed) throw new Error('Timestamps aren’t available for this task.');
          return;
        }
        if (completed()) return;
      }
      if (!isCurrent()) throw changedError();
      const attempt = this.startAttempt(job, taskId, saved, state, true, publishPlayback);
      await this.waitWithOwnership(attempt, isCurrent, changedError, signal);
      if (!isCurrent()) throw changedError();
      if (state.error) throw state.error;
      if (!state.completed) throw new Error('Timestamps aren’t available for this task.');
      return;
    }
  }

  private waitWithOwnership(
    attempt: Promise<void>, isCurrent: () => boolean, changedError: () => Error, signal?: AbortSignal
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const check = () => { if (!isCurrent()) finish(changedError()); };
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        this.taskChecks.delete(check);
        signal?.removeEventListener('abort', check);
        unsubscribe();
        if (error) reject(error); else resolve();
      };
      const unsubscribe = subscribeL0TimingAvailability(() => {
        if (!isCurrent()) queueMicrotask(check);
      });
      this.taskChecks.add(check);
      signal?.addEventListener('abort', check, { once: true });
      check();
      void attempt.then(() => finish(), (error: Error) => finish(error));
    });
  }

  async recoverLocalTiming(settings: ExtensionSettings, job: TranscriptJob): Promise<void> {
    const taskId = buildCanonicalTaskIdentity(job);
    if (!isBrowserLocalMode(settings) || !this.isTaskCurrent(taskId)) throw new Error('The task changed. Try again.');
    const state = this.getTaskState(taskId, settings);
    state.completed = false;
    state.failureCount = 0;
    state.audioWaitCount = 0;
    state.retryNotBefore = 0;
    publishL0TimingAvailability({ taskId, status: 'preparing' });
    await this.waitForTiming(job, settings);
    if (!this.isTaskCurrent(taskId)) throw new Error('The task changed. Try again.');
  }

  async generateLocalDraft(settings: ExtensionSettings, job: TranscriptJob) {
    const taskId = buildCanonicalTaskIdentity(job);
    if (!this.isTaskCurrent(taskId)) throw new Error('The task changed. Try again.');
    try {
      return await this.dependencies.requestLocalDraft(settings, job);
    } catch (error) {
      if (!(error instanceof LocalModelBridgeError) || error.code !== 'timing-unavailable') throw error;
      await this.recoverLocalTiming(settings, job);
      return this.dependencies.requestLocalDraft(settings, job);
    }
  }

  retryCurrentTask(): boolean {
    let job: TranscriptJob;
    try { job = this.dependencies.captureTranscript(); } catch { return false; }
    const taskId = buildCanonicalTaskIdentity(job);
    if (this.manualRequests.has(taskId)) return false;
    if (!isUsableL0TimingJob(job) || !this.isTaskCurrent(taskId)) return false;
    const settings = this.currentSettings;
    if (settings) {
      const state = this.getTaskState(taskId, settings);
      if (state.inFlight || state.retryScheduled) return false;
      state.failureCount = 0;
      state.audioWaitCount = 0;
      state.retryNotBefore = 0;
    }
    this.manualRequests.add(taskId);
    publishL0TimingAvailability({ taskId, status: 'preparing' });
    void this.dependencies.getSettings().then(async (saved) => {
      this.activateSettings(saved);
      await this.waitForTiming(job, saved, { publishPlayback: true });
    }).catch((error) => {
      if (this.isTaskCurrent(taskId)) {
        publishL0TimingAvailability({
          taskId, status: 'unavailable',
          error: unavailableReason(error, 'Couldn’t create timestamps. Try again.')
        });
        console.error('[Babel Gold] explicit timing request failed.', error);
      }
    }).finally(() => this.manualRequests.delete(taskId));
    return true;
  }

  /**
   * Reposts the completed playback update for the current Babel review action.
   * Memory only: a replay never looks up, captures, or starts inference.
   */
  replayTiming(reviewActionId: string): boolean {
    const playback = this.playbackTiming;
    if (!playback) return false;
    const base = this.baseIdentity(playback.taskId);
    if (!base || base.reviewActionId !== reviewActionId || !this.isBaseTaskCurrent(base.taskId)) return false;
    const state = this.taskStates.get(`${this.activeEngine}:${playback.taskId}`);
    if (!state?.completed || !state.publishPlayback || state.generation !== this.generation) return false;
    this.dependencies.publish(playback.message);
    return true;
  }

  /**
   * Mirrors availability for the current task's playback-owning identity: the
   * Original identity used by startup timing, or a variant only while it is an
   * explicit playback request (or published playback). Other explicit variant
   * requests (Draft on an enhanced mix) never overwrite the startup status.
   */
  onAvailability(availability: L0TimingAvailability): void {
    const write = this.dependencies.writeStatus;
    const settings = this.currentSettings;
    if (!write || !settings) return;
    const base = this.baseIdentity(availability.taskId);
    if (!base || !this.isBaseTaskCurrent(base.taskId)) return;
    if (base.taskId !== availability.taskId && !this.manualRequests.has(availability.taskId)) {
      const state = this.taskStates.get(`${this.engine(settings)}:${availability.taskId}`);
      if (!state?.publishPlayback || state.generation !== this.generation) return;
    }
    const status: L0TimingStatus = {
      version: L0_TIMING_STATUS_VERSION, revision: ++this.statusRevision,
      reviewActionId: base.reviewActionId, taskId: availability.taskId, status: availability.status,
      mode: isBrowserLocalMode(settings) ? 'local' : 'advanced', updatedAt: this.dependencies.now()
    };
    if (availability.status === 'queued') status.position = availability.position;
    if (availability.status === 'running' && availability.progress) {
      // Helper's task-setup dialog shows this as its bar: completed/total is the whole run's overall percent (the
      // same value as Gold's own bar) and phase the current sub-step in plain words; lane/model name the raw unit.
      const { phase, lane, model } = availability.progress;
      const overall = availability.overall;
      const progress: L0TimingStatusProgress = { phase: overall?.step || phase };
      if (overall?.fraction !== undefined) {
        progress.completed = overallPercent(overall.fraction);
        progress.total = 100;
        progress.unit = '%';
      }
      if (lane !== undefined) progress.lane = lane;
      if (model !== undefined) progress.model = model;
      if (isL0TimingStatusProgress(progress)) status.progress = progress;
    }
    if (availability.status === 'unavailable') {
      status.error = unavailableReason(availability.error, 'Timestamps aren’t available. ' +
        'Regenerate them; if this keeps happening, update Gold Drafting.');
    }
    if (!isL0TimingStatus(status)) return;
    this.statusBaseTaskId = base.taskId;
    write(status);
  }

  /** Removes the mirrored status once its task is no longer the current page task. */
  private clearStaleStatus(): void {
    if (this.statusBaseTaskId === null || this.isBaseTaskCurrent(this.statusBaseTaskId)) return;
    this.statusBaseTaskId = null;
    this.dependencies.writeStatus?.(null);
  }

  private baseIdentity(taskId: string): { taskId: string; reviewActionId: string } | null {
    try {
      const { audioVariantKey: _variant, ...identity } = JSON.parse(taskId);
      const reviewActionId = typeof identity.baseTaskId === 'string' ? identity.baseTaskId.trim() : '';
      return reviewActionId ? { taskId: JSON.stringify(identity), reviewActionId } : null;
    } catch {
      return null;
    }
  }
}

export function enableL0TimingAudioCapture(): void {
  try {
    window.postMessage({ type: AUDIO_ENABLE_CAPTURE_MESSAGE_TYPE }, '*');
  } catch {
    // Timing capture is intentionally invisible and must not affect the drafting surface.
  }
}

let activeTimingService: L0TimingService | null = null;

export function getCurrentL0TimingGeneration(): number {
  if (!activeTimingService) throw new Error('Timestamps aren’t ready. Reload the page.');
  return activeTimingService.generationId;
}

export function waitForCurrentL0Timing(job: TranscriptJob, settings: ExtensionSettings, signal?: AbortSignal): Promise<void> {
  if (!activeTimingService) throw new Error('Timestamps aren’t ready. Reload the page.');
  return activeTimingService.waitForTiming(job, settings, { signal });
}

export function recoverCurrentLocalL0Timing(settings: ExtensionSettings, job: TranscriptJob): Promise<void> {
  if (!activeTimingService) throw new Error('Timestamps aren’t ready. Reload the page.');
  return activeTimingService.recoverLocalTiming(settings, job);
}

export function generateCurrentLocalL0Draft(settings: ExtensionSettings, job: TranscriptJob) {
  if (!activeTimingService) throw new Error('Timestamps aren’t ready. Reload the page.');
  return activeTimingService.generateLocalDraft(settings, job);
}

export function registerL0TimingService(): L0TimingService {
  const service = new L0TimingService({
    captureTranscript: () => captureTranscriptJob(),
    currentTaskId: () => buildCanonicalTaskIdentity(readTranscriptTaskIdentity()),
    currentPathname: () => window.location.pathname,
    isErrorTask: () => Boolean(document.querySelector('[data-babel-error-focus]')),
    captureAudio: (selection) => selection === 'original'
      ? captureOriginalAudioTracksForEnhancement() : captureAudioTracksForDrafting(),
    getSettings: () => loadSettings(),
    isAudioSelectionReady: () => isAudioSelectionReady(),
    lookupTiming: (settings, taskId) => isBrowserLocalMode(settings)
      ? lookupLocalL0Timing(taskId) : lookupL0Timing(settings, taskId),
    requestLocalDraft: generateLocalL0Draft,
    requestTiming: requestConfiguredL0Timing,
    publish: (message) => window.postMessage(message, '*'),
    writeStatus: (status) => {
      if (status) document.documentElement.setAttribute(L0_TIMING_STATUS_ATTRIBUTE, JSON.stringify(status));
      else document.documentElement.removeAttribute(L0_TIMING_STATUS_ATTRIBUTE);
    },
    now: () => Date.now(),
    schedule: (callback, delayMs) => {
      window.setTimeout(callback, delayMs);
    }
  });
  globalThis.chrome?.storage?.onChanged?.addListener((changes, areaName) => {
    if (areaName === 'local' && changes[SETTINGS_STORAGE_KEY]) {
      service.onSettingsChanged(normalizeSettings(changes[SETTINGS_STORAGE_KEY].newValue));
    }
  });
  setL0TimingRetryHandler(() => service.retryCurrentTask());
  const unsubscribeAvailability = subscribeL0TimingAvailability((availability) => service.onAvailability(availability));
  const onReplayRequest = (event: MessageEvent) => {
    const data = event.data as { type?: unknown; version?: unknown; reviewActionId?: unknown } | null;
    if (event.source !== window || !data || data.type !== L0_TIMING_REPLAY_REQUEST || data.version !== 1 ||
        typeof data.reviewActionId !== 'string') return;
    service.replayTiming(data.reviewActionId);
  };
  window.addEventListener('message', onReplayRequest);
  let lastAudioSelection = '';
  const onAudioSelection = () => {
    const state = readAudioEnhancementState();
    const selection = state ? JSON.stringify([state.taskId, state.status, state.strength, state.desiredStrength, state.variantKey]) : '';
    if (selection === lastAudioSelection) return;
    lastAudioSelection = selection;
    service.onLifecycleOpportunity();
    // Helper publishing new audio state is also the moment its captured audio may be ready.
    service.onAudioArrival();
  };
  const audioObserver = new MutationObserver(onAudioSelection);
  audioObserver.observe(document.documentElement, { attributes: true, attributeFilter: [AUDIO_ENHANCEMENT_STATE_ATTRIBUTE] });
  window.addEventListener(AUDIO_ENHANCEMENT_STATE_EVENT, onAudioSelection);
  const unsubscribeAudioArrival = subscribeAudioArrival(() => service.onAudioArrival());
  window.addEventListener('pagehide', () => {
    audioObserver.disconnect();
    window.removeEventListener(AUDIO_ENHANCEMENT_STATE_EVENT, onAudioSelection);
    unsubscribeAudioArrival();
    unsubscribeAvailability();
    window.removeEventListener('message', onReplayRequest);
  }, { once: true });
  activeTimingService = service;
  return service;
}

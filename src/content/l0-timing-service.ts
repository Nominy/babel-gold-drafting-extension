import { AUDIO_ENHANCEMENT_STATE_ATTRIBUTE, AUDIO_ENHANCEMENT_STATE_EVENT, readAudioEnhancementState } from '@nominy/babel-babel-runtime';
import { captureAudioTracksForDrafting, captureOriginalAudioTracksForEnhancement, isAudioSelectionReady, subscribeAudioArrival } from '../core/audio-cues';
import { AUDIO_ENABLE_CAPTURE_MESSAGE_TYPE } from '../core/audio-intercept-protocol';
import { generateL0Timing, lookupL0Timing, prepareL0TimingTracks, type L0TimingQueueStatus, type L0TimingRequestCallbacks } from '../core/l0-timing-client';
import { generateLocalL0Draft, generateLocalL0Timing, lookupLocalL0Timing, LocalModelBridgeError } from '../core/local-model-client';
import type { L0TimingReceipt } from '../core/local-model-offscreen-protocol';
import { generateMaiL0Timing, lookupMaiL0Timing } from '../core/mai-client';
import { isBrowserLocalMode, loadSettings, normalizeSettings, SETTINGS_STORAGE_KEY } from '../core/settings';
import { buildCanonicalTaskIdentity, captureTranscriptJob, readTranscriptTaskIdentity } from '../core/transcript';
import type { CapturedAudioTrack, ExtensionSettings, TranscriptJob } from '../core/types';
import {
  publishL0TimingAvailability,
  setL0TimingRetryHandler,
  subscribeL0TimingAvailability,
  type L0TimingAvailability
} from './l0-timing-availability';

export const L0_TIMING_UPDATE_MESSAGE_TYPE = 'babel-gold-drafting:l0-timing-update';
const INITIAL_RETRY_DELAY_MS = 5_000;
const MAX_RETRY_DELAY_MS = 120_000;
const MAX_AUTOMATIC_RETRIES = 3;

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
};
export type L0TimingGenerators = {
  remote: typeof generateL0Timing;
  local: typeof generateLocalL0Timing;
  mai: typeof generateMaiL0Timing;
};

const DEFAULT_L0_TIMING_GENERATORS: L0TimingGenerators = {
  remote: generateL0Timing,
  local: generateLocalL0Timing,
  mai: generateMaiL0Timing
};

export function requestConfiguredL0Timing(
  settings: ExtensionSettings,
  job: TranscriptJob,
  tracks: CapturedAudioTrack[],
  callbacks: L0TimingRequestCallbacks,
  generators: L0TimingGenerators = DEFAULT_L0_TIMING_GENERATORS
): Promise<L0TimingReceipt> {
  if (settings.mode === 'simple') return generators.mai(settings, job, tracks, callbacks);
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

  constructor(private readonly dependencies: L0TimingServiceDependencies) {}

  get generationId(): number {
    return this.generation;
  }

  onSettingsChanged(settings: ExtensionSettings): void {
    this.activateSettings(settings);
    this.onLifecycleOpportunity();
  }

  private engine(settings: ExtensionSettings): string {
    return settings.mode === 'simple' ? 'mai' : isBrowserLocalMode(settings) ? 'local' : 'remote';
  }

  private activateSettings(settings: ExtensionSettings): void {
    this.currentSettings = settings;
    const engine = this.engine(settings);
    if (engine === this.activeEngine) return;
    this.activeEngine = engine;
    this.generation += 1;
    this.draftTiming = null;
    for (const check of this.taskChecks) check();
  }

  onLifecycleOpportunity(): void {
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
    if (!isUsableL0TimingJob(job) && !(state.completed && settings.mode !== 'simple')) {
      publishL0TimingAvailability({ taskId, status: 'unavailable' });
      return;
    }
    // Simple lifecycle only inspects the durable background cache. Even a previously
    // completed content state is not evidence that the session cache still exists.
    if (settings.mode === 'simple') {
      await this.startAttempt(job, taskId, settings, state, false);
      return;
    }
    if (state.completed) {
      publishL0TimingAvailability({ taskId, status: 'available' });
      return;
    }
    if (state.failureCount > MAX_AUTOMATIC_RETRIES) {
      publishL0TimingAvailability({ taskId, status: 'unavailable', ...(state.error ? { error: state.error.message } : {}) });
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
      publishL0TimingAvailability({ taskId, status: 'unavailable', ...(state.error ? { error: state.error.message } : {}) });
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
    if (explicit || settings.mode === 'advanced') publishL0TimingAvailability({ taskId, status: 'preparing' });
    const attempt = this.runAttempt(job, taskId, settings, state, explicit);
    state.attempt = attempt;
    return attempt;
  }

  private async runAttempt(
    job: TranscriptJob, taskId: string, settings: ExtensionSettings,
    state: TimingTaskState, explicit: boolean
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
      if (settings.mode === 'simple' && !explicit) {
        publishL0TimingAvailability({ taskId, status: 'unavailable' });
        return;
      }
      if (settings.mode === 'simple' && !settings.openRouterApiKey.trim()) {
        throw new Error('Simple mode requires an OpenRouter API key. Add your key in the Babel Gold Drafting extension options, then try again.');
      }
      if (!(await this.verifyOwner(taskId, state))) return;
      const selection = job.audioDependent !== false && job.audioVariantKey ? 'active' : 'original';
      const audioTracks = (await this.dependencies.captureAudio(selection)).filter((track) => track.blob.size > 0);
      if (isBrowserLocalMode(settings) && selection === 'active') {
        // The ASR consumes the selected mix, while the approved event model consumes the original lane.
        // Capture both under the same task ownership guard; never silently substitute the mix for the original.
        const originals = await this.dependencies.captureAudio('original');
        prepareL0TimingTracks(job, originals);
        for (const track of audioTracks) {
          const original = originals.find(candidate => candidate.trackId === track.trackId);
          if (!original || original.blob.size === 0 ||
              track.speakerKey && original.speakerKey && track.speakerKey !== original.speakerKey) {
            throw new Error(`Original acoustic-event audio is missing or belongs to a different lane (${track.trackId}).`);
          }
          track.originalBlob = original.blob;
          track.originalSource = original.source;
        }
      } else if (isBrowserLocalMode(settings)) {
        for (const track of audioTracks) {
          track.originalBlob = track.blob;
          track.originalSource = track.source;
        }
      }
      if (!(await this.verifyOwner(taskId, state))) return;
      try {
        prepareL0TimingTracks(job, audioTracks);
      } catch (error) {
        if (settings.mode === 'simple' || job.audioVariantKey) throw error;
        // Advanced retains its existing audio-readiness lifecycle.
        state.audioWaitCount += 1;
        publishL0TimingAvailability({ taskId, status: 'preparing' });
        this.scheduleAudioWait(taskId, state);
        return;
      }
      state.audioWaitCount = 0;
      const response = await this.dependencies.requestTiming(settings, job, audioTracks, {
        onQueueStatus: (status: L0TimingQueueStatus) => {
          if (!this.isOwnerCurrent(taskId, state)) return;
          if (status.status === 'queued') {
            publishL0TimingAvailability({ taskId, status: 'queued', position: status.position });
          } else if (status.status === 'running' || status.status === 'preparing') {
            publishL0TimingAvailability({ taskId, status: status.status });
          }
        },
        onInferenceProgress: progress => {
          if (this.isOwnerCurrent(taskId, state)) publishL0TimingAvailability({ taskId, status: 'running', progress });
        }
      });
      if (!(await this.verifyOwner(taskId, state)) || response.taskId !== taskId) return;
      this.publishTiming(taskId, response, state);
    } catch (error) {
      if (!(await this.verifyOwner(taskId, state))) return;
      state.error = error instanceof Error ? error : new Error(String(error));
      if (settings.mode === 'simple' || job.audioVariantKey) {
        publishL0TimingAvailability({ taskId, status: 'unavailable', error: state.error.message });
      } else if (settings.mode === 'local') {
        state.failureCount = MAX_AUTOMATIC_RETRIES + 1;
        publishL0TimingAvailability({ taskId, status: 'unavailable', error: state.error.message });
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
    // Preserve any completed or pending Original startup anchor. If there is
    // none (notably Simple's free cache miss), an explicit Draft can provide the
    // first real playback pins, under its genuine selected-source identity.
    if (!state.publishPlayback) {
      const { audioVariantKey: _variant, ...base } = JSON.parse(taskId);
      const original = this.taskStates.get(`${this.activeEngine}:${JSON.stringify(base)}`);
      state.publishPlayback = !original || original.generation !== this.generation ||
        !(original.completed || original.inFlight || original.retryScheduled);
    }
    if (state.publishPlayback) this.dependencies.publish({
      type: L0_TIMING_UPDATE_MESSAGE_TYPE, version: 1, taskId,
      tracks: response.tracks.map(({ lane, tokens }) => ({ lane, tokens }))
    });
    // Retain only the latest unpublished source, not every slider mix, so an
    // explicit timestamp action can publish its genuine pins without re-inference.
    if (!state.publishPlayback) this.draftTiming = response;
    else if (this.draftTiming?.taskId === taskId) this.draftTiming = null;
    state.completed = true;
    publishL0TimingAvailability({ taskId, status: 'available' });
  }

  async waitForTiming(
    job: TranscriptJob, settings: ExtensionSettings,
    { signal, publishPlayback = false }: { signal?: AbortSignal; publishPlayback?: boolean } = {}
  ): Promise<void> {
    const taskId = buildCanonicalTaskIdentity(job);
    const pathname = this.dependencies.currentPathname();
    signal?.throwIfAborted();
    if (this.dependencies.isAudioSelectionReady?.() === false) {
      throw new Error('Audio enhancement is preparing or switching. Wait for the selected audio to finish loading, then generate again.');
    }
    const saved = await this.dependencies.getSettings();
    if (this.engine(saved) !== this.engine(settings)) throw new Error('The drafting mode changed while waiting for L0 timing.');
    // CacheStorage here belongs to the task website, not the extension. The
    // extension-origin inference worker validates the current tested bundle
    // in ensureCurrentBundle() before any learned computation.
    this.activateSettings(saved);
    const state = this.getTaskState(taskId, settings);
    const isCurrent = () => !signal?.aborted && this.dependencies.currentPathname() === pathname &&
      this.isTaskCurrent(taskId) && this.dependencies.isAudioSelectionReady?.() !== false &&
      this.isOwnerCurrent(taskId, state);
    const changedError = () => signal?.aborted ? signal.reason as Error :
      new Error('The task changed or drafting mode changed while waiting for L0 timing.');
    if (!isCurrent()) throw changedError();
    if (publishPlayback && settings.mode !== 'simple' && state.completed && this.draftTiming?.taskId === taskId) {
      state.publishPlayback = true;
      this.publishTiming(taskId, this.draftTiming, state);
      return;
    }
    const localCompleted = () => isBrowserLocalMode(settings) && state.completed && (!publishPlayback || state.publishPlayback);
    if (localCompleted()) return;
    if (settings.mode === 'simple' || settings.mode === 'local' || job.audioVariantKey) {
      // A free lifecycle lookup may already be running. Await it, then explicitly
      // recheck durable cache and generate only if absent; never trust completed.
      const existing = state.attempt;
      const alreadyExplicit = state.explicitAttempt;
      if (existing) {
        await this.waitWithOwnership(existing, isCurrent, changedError, signal);
        if (!isCurrent()) throw changedError();
        if (alreadyExplicit) {
          if (state.error) throw state.error;
          if (!state.completed) throw new Error(`L0 timing for task ${taskId} is unavailable.`);
          return;
        }
        // The joined automatic attempt already produced this exact Local source
        // under the same generation; do not recapture and reupload its audio.
        if (localCompleted()) return;
      }
      if (!isCurrent()) throw changedError();
      const attempt = this.startAttempt(job, taskId, saved, state, true, publishPlayback);
      await this.waitWithOwnership(attempt, isCurrent, changedError, signal);
      if (!isCurrent()) throw changedError();
      if (state.error) throw state.error;
      if (!state.completed) throw new Error(`L0 timing for task ${taskId} is unavailable.`);
      return;
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let unsubscribe: (() => void) | undefined;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        unsubscribe?.();
        this.taskChecks.delete(checkTask);
        signal?.removeEventListener('abort', checkTask);
        if (error) reject(error); else resolve();
      };
      const checkTask = () => { if (!isCurrent()) finish(changedError()); };
      const onAvailability = (availability: L0TimingAvailability) => {
        if (!isCurrent() || availability.taskId !== taskId) return checkTask();
        if (availability.status === 'unavailable') finish(state.error ?? new Error(`L0 timing for task ${taskId} is unavailable.`));
        else if (availability.status === 'available' ||
          (!isBrowserLocalMode(settings) && (availability.status === 'queued' || availability.status === 'running'))) finish();
      };
      this.taskChecks.add(checkTask);
      signal?.addEventListener('abort', checkTask, { once: true });
      // Reset an unrelated engine's replay before subscribing.
      if (!state.completed && !state.inFlight) publishL0TimingAvailability({ taskId, status: 'preparing' });
      unsubscribe = subscribeL0TimingAvailability(onAvailability);
      if (settled) unsubscribe();
      else this.onLifecycleOpportunity();
    });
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
    if (!isBrowserLocalMode(settings) || !this.isTaskCurrent(taskId)) throw new Error('The local task changed while recovering its acoustic cache.');
    const state = this.getTaskState(taskId, settings);
    state.completed = false;
    state.failureCount = 0;
    state.audioWaitCount = 0;
    state.retryNotBefore = 0;
    publishL0TimingAvailability({ taskId, status: 'preparing' });
    await this.waitForTiming(job, settings);
    if (!this.isTaskCurrent(taskId)) throw new Error('The task changed while recovering local timing.');
  }

  async generateLocalDraft(settings: ExtensionSettings, job: TranscriptJob) {
    const taskId = buildCanonicalTaskIdentity(job);
    if (!this.isTaskCurrent(taskId)) throw new Error('The task changed while drafting.');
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
      if (state.inFlight || state.retryScheduled ||
          (settings.mode === 'advanced' && state.completed && state.publishPlayback)) return false;
      state.failureCount = 0;
      state.audioWaitCount = 0;
      state.retryNotBefore = 0;
    }
    this.manualRequests.add(taskId);
    publishL0TimingAvailability({ taskId, status: 'preparing' });
    void this.dependencies.getSettings().then(async (saved) => {
      this.activateSettings(saved);
      if (saved.mode === 'simple' || job.audioVariantKey) await this.waitForTiming(job, saved, { publishPlayback: true });
      else this.onLifecycleOpportunity();
    }).catch((error) => {
      if (this.isTaskCurrent(taskId)) {
        publishL0TimingAvailability({ taskId, status: 'unavailable' });
        console.error('[Babel Gold] explicit timing request failed.', error);
      }
    }).finally(() => this.manualRequests.delete(taskId));
    return true;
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
  if (!activeTimingService) throw new Error('L0 timing service is not initialized.');
  return activeTimingService.generationId;
}

export function waitForCurrentL0Timing(job: TranscriptJob, settings: ExtensionSettings, signal?: AbortSignal): Promise<void> {
  if (!activeTimingService) throw new Error('L0 timing service is not initialized.');
  return activeTimingService.waitForTiming(job, settings, { signal });
}

export function recoverCurrentLocalL0Timing(settings: ExtensionSettings, job: TranscriptJob): Promise<void> {
  if (!activeTimingService) throw new Error('L0 timing service is not initialized.');
  return activeTimingService.recoverLocalTiming(settings, job);
}

export function generateCurrentLocalL0Draft(settings: ExtensionSettings, job: TranscriptJob) {
  if (!activeTimingService) throw new Error('L0 timing service is not initialized.');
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
    lookupTiming: (settings, taskId) => settings.mode === 'simple'
      ? lookupMaiL0Timing(settings, taskId)
      : isBrowserLocalMode(settings) ? lookupLocalL0Timing(taskId) : lookupL0Timing(settings, taskId),
    requestLocalDraft: generateLocalL0Draft,
    requestTiming: requestConfiguredL0Timing,
    publish: (message) => window.postMessage(message, '*'),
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
  let lastAudioSelection = '';
  const onAudioSelection = () => {
    const state = readAudioEnhancementState();
    const selection = state ? JSON.stringify([state.taskId, state.status, state.strength, state.desiredStrength, state.variantKey]) : '';
    if (selection === lastAudioSelection) return;
    lastAudioSelection = selection;
    service.onLifecycleOpportunity();
  };
  const audioObserver = new MutationObserver(onAudioSelection);
  audioObserver.observe(document.documentElement, { attributes: true, attributeFilter: [AUDIO_ENHANCEMENT_STATE_ATTRIBUTE] });
  window.addEventListener(AUDIO_ENHANCEMENT_STATE_EVENT, onAudioSelection);
  const unsubscribeAudioArrival = subscribeAudioArrival(() => service.onAudioArrival());
  window.addEventListener('pagehide', () => {
    audioObserver.disconnect();
    window.removeEventListener(AUDIO_ENHANCEMENT_STATE_EVENT, onAudioSelection);
    unsubscribeAudioArrival();
  }, { once: true });
  activeTimingService = service;
  return service;
}

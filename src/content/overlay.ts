import { ensureUiStyles, themeRoot, applyComponent } from '@nominy/babel-extension-frontend';
import { generateDraftStream } from '../core/backend-client';
import { prepareProofreadDraft } from './draft-proofreading';
import { generateL0Draft } from '../core/l0-client';
import { prepareL0TimingTracks } from '../core/l0-timing-client';
import { keepUntimedLaneRows, replaceTranscriptWithL0Rows, requireL0ReplacementConsumer } from '../core/l0-replacement-bridge';
import { joinL0CreatedRows } from '../core/l0-created-row-matcher';
import { assessAudioCaptureForDrafting, untimedSpeakerLanes, type AudioCaptureIssue } from '../core/audio-capture-guard';
import { PAGE_RECORDING_LANES_ATTRIBUTE } from '../core/audio-intercept-protocol';
import { captureAudioTracksForDrafting, isAudioSelectionReady, waitForAudioSelection } from '../core/audio-cues';
import { isBrowserLocalMode, loadSettings, multiPeerMode, PRIVATE_LOCAL_VALIDATION_NOTICE } from '../core/settings';
import {
  advanceDraftTextOverall, DRAFT_STAGE_WEIGHTS, DRAFT_STAGE_WEIGHTS_WITH_TEXT, draftOverallFraction, formatOverallLabel,
  holdOverall, overallPercent, type DraftStage, type DraftStageWeights, type DraftTextOverall
} from '../core/overall-progress';
import { applyDraftRows, buildCanonicalTaskIdentity, buildDiffPreviewItems, captureTranscriptJob, readTranscriptTaskIdentity, removeWordFinalEllipsis, restoreCapturedRows } from '../core/transcript';
import {
  captureCurrentOriginalAudio, currentProofTracks, generateCurrentLocalL0Draft, getCurrentL0TimingGeneration, isCurrentLocalDraftTextReady, waitForCurrentL0Timing,
  type DraftTextOptions
} from './l0-timing-service';
import {
  getL0TimingAvailability,
  requestL0TimingRegeneration,
  subscribeL0TimingAvailability,
  type L0TimingAvailability
} from './l0-timing-availability';
import { readPublishedPageTaskId } from './page-task-identity';
import { readErrorTaskState, subscribeErrorTaskState } from '@nominy/babel-babel-runtime';
import { runErrorTaskInitialFill } from './error-task-content';
import type {
  CapturedAudioTrack,
  DraftRowResult,
  DraftSessionState,
  DraftSummary,
  ExtensionSettings,
  GenerateDraftResponse,
  TranscriptJob
} from '../core/types';
import { MAX_SPEAKER_LANES, type LocalModelVerification } from '@nominy/babel-inference-core/contracts';
import { LEARNED_SEGMENTATION_MAX_LANES } from '@nominy/babel-inference-core/lane-errors';

const STYLE_ID = 'babel-gold-drafting-style';
const BUTTON_ID = 'babel-gold-drafting-magic-button';
const OVERLAY_ID = 'babel-gold-drafting-overlay';
const TOOLBAR_BUTTON_SELECTOR = 'button[aria-label="Play all tracks"], button[aria-label="Pause all tracks"]';
export function shouldRunGoldLlmAfterL0(settings: ExtensionSettings): boolean {
  return settings.llmRefinementEnabled;
}

export type L0DraftGenerators = {
  remote: typeof generateL0Draft;
  local: typeof generateCurrentLocalL0Draft;
};

const DEFAULT_L0_DRAFT_GENERATORS: L0DraftGenerators = {
  remote: generateL0Draft,
  local: generateCurrentLocalL0Draft
};

export function generateConfiguredL0Draft(
  settings: ExtensionSettings,
  job: TranscriptJob,
  generators: L0DraftGenerators = DEFAULT_L0_DRAFT_GENERATORS,
  draftText?: Omit<DraftTextOptions, 'refresh'>
) {
  return isBrowserLocalMode(settings)
    ? generators.local(settings, job, draftText)
    : generators.remote(settings, job, captureCurrentOriginalAudio);
}


function createDraftSessionId(jobId: string): string {
  const randomId =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${jobId}:${randomId}`;
}

export interface DialogTask {
  pathname: string;
  reviewActionId: string;
}

/**
 * A dialog belongs to the task it was opened on. Search and hash are router
 * noise on live; only a different pathname or a different, non-empty published
 * review action ID means the user is now on another task.
 */
export function hasDialogTaskChanged(
  task: DialogTask,
  location: Pick<Location, 'pathname'>,
  publishedReviewActionId: string
): boolean {
  if (task.pathname !== location.pathname) return true;
  return Boolean(task.reviewActionId && publishedReviewActionId && publishedReviewActionId !== task.reviewActionId);
}

function createElement<K extends keyof HTMLElementTagNameMap>(
  tagName: K,
  className?: string,
  textContent?: string
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tagName);
  if (className) {
    element.className = className;
  }
  if (typeof textContent === 'string') {
    element.textContent = textContent;
  }
  return element;
}

/** One determinate bar (`fraction` of the whole operation) or an indeterminate one until the first value. */
function renderProgressBar(activity: HTMLElement, fraction: number | undefined, label: string): void {
  activity.dataset.indeterminate = String(fraction === undefined);
  activity.setAttribute('role', 'progressbar');
  activity.setAttribute('aria-label', label);
  activity.removeAttribute('aria-hidden');
  const fill = activity.querySelector<HTMLElement>('.bui-progress-fill');
  if (fraction !== undefined) {
    const percent = overallPercent(fraction);
    activity.setAttribute('aria-valuemin', '0');
    activity.setAttribute('aria-valuemax', '100');
    activity.setAttribute('aria-valuenow', String(percent));
    if (fill) fill.style.width = `${percent}%`;
  } else {
    activity.removeAttribute('aria-valuemin');
    activity.removeAttribute('aria-valuemax');
    activity.removeAttribute('aria-valuenow');
    if (fill) fill.style.removeProperty('width');
  }
}

function ensureStyles(): void {
  ensureUiStyles();
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .bgd-toolbar-button[data-state="loading"] { cursor: wait; }
    .bgd-toolbar-button .bgd-spinner { display: none; }
    .bgd-toolbar-button[data-state="loading"] .bgd-spinner { display: inline-block; }
    .bgd-toolbar-button[data-state="loading"] .bgd-icon { display: none; }
    .bgd-toolbar-button .bgd-icon { font-size: 16px; line-height: 1; }
    .bgd-toolbar-button .bgd-error-label { display: none; }
    .bgd-toolbar-button[data-error-task="true"] { width: auto; padding-inline: 10px; }
    .bgd-toolbar-button[data-error-task="true"] .bgd-error-label { display: inline; }
    .bgd-toolbar-button[data-error-task="true"] .bgd-icon { display: none; }
    .bgd-timing-hover-panel { position: fixed; z-index: 2147483647; display: flex; align-items: center;
      opacity: 0; pointer-events: none; }
    .bgd-timing-hover-panel[data-open="true"] { opacity: 1; pointer-events: auto; }
    .bgd-timing-dot { display: none; }
    .bgd-timing-retry { margin-left: 10px; }
    .bgd-diff-list { max-height: 56vh; overflow: auto; }
    .bgd-card-top { justify-content: space-between; }
    .bgd-card.failed { border-color: var(--bui-danger); }
  `;
  document.documentElement.appendChild(style);
}

export class DraftingOverlayController {
  private button: HTMLButtonElement | null = null;
  private overlay: HTMLDivElement | null = null;
  private dialogEl: HTMLDivElement | null = null;
  private dialogTask: DialogTask | null = null;
  private statusEl: HTMLDivElement | null = null;
  private audioGuardEl: HTMLDivElement | null = null;
  private summaryEl: HTMLDivElement | null = null;
  private previewEl: HTMLDivElement | null = null;
  private applyButton: HTMLButtonElement | null = null;
  private restoreButton: HTMLButtonElement | null = null;
  private closeButton: HTMLButtonElement | null = null;
  private refinementRetryButton: HTMLButtonElement | null = null;
  private refinementPending = false;
  private timingPanel: HTMLDivElement | null = null;
  private timingAvailability: L0TimingAvailability | null = null;
  private timingAvailabilityDispose: (() => void) | null = null;
  private errorTaskDispose: (() => void) | null = null;
  private timingPanelHideTimer: number | null = null;
  private state: DraftSessionState = {
    capturedJob: null,
    draftResponse: null,
  };
  private streamedRows: DraftRowResult[] = [];
  private streamedSummary: DraftSummary | null = null;
  private streamedCompletedRows = 0;
  private streamedTotalRows = 0;
  /** The current draft operation's stages, their weights and its monotonic overall value (undefined while indeterminate). */
  private draftProgress: {
    stages: readonly DraftStage[]; weights: DraftStageWeights; fraction?: number; timingTaskId?: string; timingAction?: string;
  } | null = null;
  private activeDraftLabel = 'Draft';
  private busy = false;
  private draftAbort: AbortController | null = null;
  private mutationBusy = false;
  private pendingAudioDraft: {
    capturedJob: TranscriptJob;
    settings: ExtensionSettings;
    audioTracks: CapturedAudioTrack[];
    issue: AudioCaptureIssue;
  } | null = null;

  mount(): void {
    ensureStyles();
    if (!this.timingAvailabilityDispose) {
      this.timingAvailability = getL0TimingAvailability();
      this.timingAvailabilityDispose = subscribeL0TimingAvailability((availability) => {
        this.timingAvailability = availability;
        this.renderTimingPanel();
        this.renderDraftTiming();
      });
    }
    this.errorTaskDispose ??= subscribeErrorTaskState(() => this.syncErrorTaskButton());
    this.ensureMagicButton();
    this.ensureOverlay();
    this.render();
  }

  ensureMagicButton(): void {
    ensureStyles();
    if (this.dialogTask && hasDialogTaskChanged(this.dialogTask, window.location, readPublishedPageTaskId())) {
      this.cancelDraft();
      this.dialogTask = null;
      if (this.overlay) this.overlay.hidden = true;
      this.cancelTimingPanelHide();
      if (this.button) { this.button.dataset.timingOpen = 'false'; this.button.dataset.attachedOpen = 'false'; }
      if (this.timingPanel) this.timingPanel.dataset.open = 'false';
    }
    this.ensureButton();
    this.syncErrorTaskButton();
  }

  unmount(): void {
    this.draftAbort?.abort(new DOMException('Draft closed', 'AbortError'));
    this.button?.remove();
    this.overlay?.remove();
    this.timingPanel?.remove();
    this.timingAvailabilityDispose?.();
    this.errorTaskDispose?.();
    this.errorTaskDispose = null;
    if (this.timingPanelHideTimer !== null) window.clearTimeout(this.timingPanelHideTimer);
    this.button = null;
    this.overlay = null;
    this.dialogEl = null;
    this.dialogTask = null;
    this.statusEl = null;
    this.audioGuardEl = null;
    this.summaryEl = null;
    this.previewEl = null;
    this.applyButton = null;
    this.restoreButton = null;
    this.closeButton = null;
    this.timingPanel = null;
    this.timingAvailabilityDispose = null;
    this.timingPanelHideTimer = null;
  }

  private syncErrorTaskButton(): void {
    if (!this.button) return;
    const state = readErrorTaskState();
    const wasErrorTask = this.button.dataset.errorTask === 'true';
    this.button.dataset.errorTask = String(Boolean(state));
    if (!this.busy) {
      if (state || wasErrorTask) this.button.dataset.state =
        state && ['waiting-audio', 'aligning', 'drafting'].includes(state.phase) ? 'loading' : state?.phase === 'error' ? 'error' : 'idle';
      this.button.disabled = state?.phase === 'waiting-audio' || state?.phase === 'drafting';
      this.button.setAttribute('aria-label', state ? 'Initial fill' : 'Gold Draft');
      this.button.title = state ? 'Fill unanswered choices. Review before Submit.' : '';
    }
  }

  private ensureButton(): void {
    const host = this.findToolbarHost();
    if (!host) {
      return;
    }

    if (this.button?.isConnected && this.button.parentElement === host) {
      return;
    }

    this.button?.remove();

    const button = document.createElement('button');
    button.id = BUTTON_ID;
    button.type = 'button';
    button.className = 'bgd-toolbar-button bui-icon-button';
    themeRoot(button, 'purple');
    applyComponent(button, 'icon-button', { variant: 'soft' });
    button.setAttribute('aria-label', 'Gold Draft');
    button.innerHTML = `
      <span class="bgd-icon">\u{1FA84}</span>
      <span class="bgd-spinner bui-spinner"></span>
      <span class="bgd-error-label">Initial fill</span>
    `;
    button.addEventListener('click', () => {
      void this.runMagicDraft();
    });
    button.addEventListener('mouseenter', () => { if (!readErrorTaskState()) this.showTimingPanel(); });
    button.addEventListener('mouseleave', () => this.scheduleTimingPanelHide());
    button.addEventListener('focus', () => { if (!readErrorTaskState()) this.showTimingPanel(); });
    button.addEventListener('blur', () => this.scheduleTimingPanelHide());

    host.appendChild(button);
    this.button = button;
  }

  private ensureTimingPanel(): HTMLDivElement {
    if (this.timingPanel?.isConnected) return this.timingPanel;
    const panel = createElement('div', 'bgd-timing-hover-panel bui-attached-status');
    themeRoot(panel, 'purple');
    panel.dataset.open = 'false';
    panel.setAttribute('role', 'status');
    panel.setAttribute('aria-live', 'polite');
    const state = createElement('div', 'bgd-timing-state bui-row');
    state.append(
      createElement('span', 'bgd-timing-dot'),
      createElement('span', 'bgd-timing-copy bui-status-copy')
    );
    const activity = createElement('div', 'bgd-timing-activity bui-progress');
    activity.dataset.indeterminate = 'true';
    activity.style.width = '140px';
    activity.setAttribute('aria-hidden', 'true');
    activity.append(createElement('div', 'bui-progress-fill'));
    activity.hidden = true;
    state.append(activity);
    const retry = createElement('button', 'bgd-timing-retry bui-button', 'Regenerate timestamps');
    retry.type = 'button';
    retry.addEventListener('click', () => {
      void Promise.resolve().then(() => {
        if (requestL0TimingRegeneration()) {
          this.timingAvailability = getL0TimingAvailability();
          this.renderTimingPanel();
        }
      }).catch((error) => {
        this.openDialog();
        this.setStatus(error instanceof Error ? error.message : String(error), true);
      });
    });
    panel.addEventListener('mouseenter', () => this.cancelTimingPanelHide());
    panel.addEventListener('mouseleave', () => this.scheduleTimingPanelHide());
    panel.append(state, retry);
    document.body.appendChild(panel);
    this.timingPanel = panel;
    this.renderTimingPanel();
    return panel;
  }

  private showTimingPanel(): void {
    this.cancelTimingPanelHide();
    const panel = this.ensureTimingPanel();
    const buttonRect = this.button?.getBoundingClientRect();
    if (buttonRect) {
      panel.style.top = `${buttonRect.top}px`;
      panel.style.left = `${buttonRect.right - 1}px`;
    }
    if (this.button) { this.button.dataset.timingOpen = 'true'; this.button.dataset.attachedOpen = 'true'; }
    panel.dataset.open = 'true';
  }

  private scheduleTimingPanelHide(): void {
    this.cancelTimingPanelHide();
    this.timingPanelHideTimer = window.setTimeout(() => {
      this.timingPanelHideTimer = null;
      if (this.button) { this.button.dataset.timingOpen = 'false'; this.button.dataset.attachedOpen = 'false'; }
      if (this.timingPanel) this.timingPanel.dataset.open = 'false';
    }, 180);
  }

  private cancelTimingPanelHide(): void {
    if (this.timingPanelHideTimer === null) return;
    window.clearTimeout(this.timingPanelHideTimer);
    this.timingPanelHideTimer = null;
  }

  private renderTimingPanel(): void {
    if (!this.timingPanel) return;
    const availability = this.timingAvailability;
    const status = availability?.status ?? 'unavailable';
    const running = availability?.status === 'running' ? availability : undefined;
    const copyByStatus: Record<L0TimingAvailability['status'], string> = {
      available: 'Timestamps ready',
      unavailable: availability?.status === 'unavailable' && availability.error
        ? `No timestamps. ${availability.error}`
        : 'No timestamps',
      preparing: 'Timestamps…',
      queued:
        availability?.status === 'queued'
          ? `Timestamps queued · #${availability.position}`
          : 'Timestamps queued',
      running: formatOverallLabel('Timestamps', running?.overall?.fraction, running?.overall?.step),
      retrying: 'Timestamps… trying again'
    };
    const statusLabel = [
      (availability?.validationOnly ?? running?.progress?.validationOnly) ? PRIVATE_LOCAL_VALIDATION_NOTICE : '',
      copyByStatus[status]
    ].filter(Boolean).join(' ');
    this.timingPanel.dataset.status = status;
    this.timingPanel.dataset.taskId = availability?.taskId ?? '';
    const copy = this.timingPanel.querySelector<HTMLElement>('.bgd-timing-copy');
    const loading = ['preparing', 'queued', 'running', 'retrying'].includes(status);
    if (copy) { copy.textContent = statusLabel; copy.hidden = false; }
    this.timingPanel.setAttribute('aria-label', statusLabel);
    const activity = this.timingPanel.querySelector<HTMLElement>('.bgd-timing-activity');
    if (activity) {
      activity.hidden = !loading;
      renderProgressBar(activity, running?.overall?.fraction, statusLabel);
    }
    const retry = this.timingPanel.querySelector<HTMLButtonElement>('.bgd-timing-retry');
    if (retry) retry.hidden = status !== 'unavailable';
  }

  /**
   * Starts a new draft operation: its bar is indeterminate until the first stage reports a value. `weights` size the
   * stages; a Local Draft whose text is not prepared yet runs the draft-text pass inside 'drafting'.
   */
  private beginDraftProgress(stages: readonly DraftStage[], weights: DraftStageWeights = DRAFT_STAGE_WEIGHTS): void {
    this.draftProgress = { stages, weights };
    const activity = this.overlay?.querySelector<HTMLElement>('.bgd-activity');
    if (activity) renderProgressBar(activity, undefined, this.statusEl?.textContent ?? '');
  }

  /** Moves the draft bar to `stageFraction` of `stage` (held when undefined) and shows "action… N% · step". */
  private advanceDraft(stage: DraftStage, stageFraction: number | undefined, action: string, step = ''): void {
    const draft = this.draftProgress;
    if (draft) {
      const next = stageFraction === undefined ? undefined : draftOverallFraction(draft.stages, stage, stageFraction, draft.weights);
      draft.fraction = holdOverall(draft.fraction, next);
      if (stage !== 'timestamps') {
        draft.timingTaskId = undefined;
        draft.timingAction = undefined;
      }
    }
    this.setDraftStatus(action, step);
  }

  /** Draft status text with the current overall percent; the draft bar shows the same value. */
  private setDraftStatus(action: string, step = ''): void {
    const label = formatOverallLabel(action, this.draftProgress?.fraction, step);
    this.setStatus(label);
    const activity = this.overlay?.querySelector<HTMLElement>('.bgd-activity');
    if (activity) renderProgressBar(activity, this.draftProgress?.fraction, label);
  }

  /** While a draft waits for its timestamps, the timing run's overall progress drives the draft bar. */
  private renderDraftTiming(): void {
    const draft = this.draftProgress, availability = this.timingAvailability;
    if (!draft?.timingAction || !availability || availability.taskId !== draft.timingTaskId) return;
    const step = availability.status === 'running' ? availability.overall?.step
      : availability.status === 'queued' ? `queued #${availability.position}`
        : availability.status === 'retrying' ? 'trying again' : '';
    this.advanceDraft('timestamps', availability.status === 'running' ? availability.overall?.fraction : undefined,
      draft.timingAction, step);
  }


  private findToolbarHost(): HTMLElement | null {
    const anchor = document.querySelector(TOOLBAR_BUTTON_SELECTOR);
    if (!(anchor instanceof HTMLButtonElement)) {
      return null;
    }

    return anchor.parentElement instanceof HTMLElement ? anchor.parentElement : null;
  }

  private ensureOverlay(): void {
    if (this.overlay?.isConnected) {
      return;
    }

    const overlay = createElement('div');
    overlay.id = OVERLAY_ID;
    themeRoot(overlay, 'purple');
    applyComponent(overlay, 'overlay', { variant: 'tinted' });
    overlay.hidden = true;

    const backdrop = createElement('div', 'bgd-backdrop bui-backdrop');
    backdrop.addEventListener('click', () => this.closeDialog());

    const shell = createElement('div', 'bgd-shell bui-dialog-position');
    const dialog = createElement('div', 'bgd-dialog bui-dialog');
    dialog.addEventListener('click', (event) => event.stopPropagation());

    const header = createElement('div', 'bgd-header bui-header');
    const titleWrap = createElement('div');
    const titleRow = createElement('div', 'bgd-header-title-row bui-row');
    const supportLink = createElement(
      'a',
      'bgd-support-link bui-link',
      'Saves you time? Support on Ko-fi',
    );
    supportLink.href = 'https://ko-fi.com/naftsan';
    supportLink.target = '_blank';
    supportLink.rel = 'noopener noreferrer';
    titleRow.append(createElement('div', 'bgd-header-title bui-title', 'Gold Draft'), supportLink);
    titleWrap.append(titleRow, createElement('div', 'bgd-header-subtitle bui-subtitle', 'Review before you save or submit.'));
    const closeButton = createElement('button', 'bgd-close bui-button', 'Close');
    closeButton.type = 'button';
    closeButton.addEventListener('click', () => this.closeDialog());
    header.append(titleWrap, closeButton);

    const main = createElement('div', 'bgd-main bui-body');
    const statusEl = createElement('div', 'bgd-status bui-status', 'Click the wand to draft.');
    const activity = createElement('div', 'bgd-activity bui-progress');
    activity.dataset.indeterminate = 'true';
    activity.setAttribute('aria-hidden', 'true');
    activity.hidden = !this.busy;
    activity.append(createElement('div', 'bui-progress-fill'));
    const audioGuardEl = createElement('div', 'bgd-audio-guard bui-notice');
    audioGuardEl.dataset.tone = 'warning';
    audioGuardEl.hidden = true;

    const summaryBlock = createElement('section', 'bgd-block bui-panel');
    summaryBlock.append(createElement('div', 'bgd-block-header bui-section-title', 'Summary'));
    const summaryBody = createElement('div', 'bgd-block-body bui-body');
    const summaryEl = createElement('div', 'bgd-empty bui-empty', 'No draft yet.');
    summaryBody.append(summaryEl);
    summaryBlock.append(summaryBody);

    const previewBlock = createElement('section', 'bgd-block bui-panel');
    previewBlock.append(createElement('div', 'bgd-block-header bui-section-title', 'Changes'));
    const previewBody = createElement('div', 'bgd-block-body bui-body');
    const previewEl = createElement('div', 'bgd-empty bui-empty', 'Changes will appear here.');
    previewBody.append(previewEl);
    previewBlock.append(previewBody);

    main.append(statusEl, activity, audioGuardEl, summaryBlock, previewBlock);

    const footer = createElement('div', 'bgd-footer bui-footer');
    const restoreButton = createElement('button', 'bgd-button bui-button', 'Restore original');
    restoreButton.type = 'button';
    restoreButton.addEventListener('click', () => void this.restoreOriginal());
    const applyButton = createElement('button', 'bgd-button bui-button', 'Apply draft');
    applyButton.type = 'button';
    applyButton.dataset.variant = 'primary';
    applyButton.addEventListener('click', () => void this.applyDraft());
    const refinementRetryButton = createElement('button', 'bgd-button bui-button', 'Retry refinement');
    refinementRetryButton.type = 'button';
    refinementRetryButton.hidden = true;
    refinementRetryButton.addEventListener('click', () => void this.retryRefinement());
    footer.append(restoreButton, refinementRetryButton, applyButton);

    dialog.append(header, main, footer);
    shell.append(dialog);
    overlay.append(backdrop, shell);
    document.documentElement.appendChild(overlay);

    this.overlay = overlay;
    this.dialogEl = dialog;
    this.statusEl = statusEl;
    this.audioGuardEl = audioGuardEl;
    this.summaryEl = summaryEl;
    this.previewEl = previewEl;
    this.applyButton = applyButton;
    this.restoreButton = restoreButton;
    this.refinementRetryButton = refinementRetryButton;
    this.closeButton = closeButton;
  }

  private openDialog(): void {
    if (this.overlay) {
      this.overlay.hidden = false;
    }
  }

  private cancelDraft(): void {
    this.draftAbort?.abort(new DOMException('Draft cancelled', 'AbortError'));
    this.refinementPending = false;
    this.state = { capturedJob: null, draftResponse: null };
    this.draftProgress = null;
    this.streamedRows = [];
    this.streamedSummary = null;
    this.clearAudioGuard();
    this.setBusy(false);
    this.setButtonState('idle', 'Gold Draft');
  }

  private closeDialog(): void {
    if (this.mutationBusy) return;
    if (this.busy) this.cancelDraft();
    if (this.overlay) this.overlay.hidden = true;
  }

  private setButtonState(mode: 'idle' | 'loading' | 'done' | 'error', label: string): void {
    if (mode === 'idle' && this.busy) return;
    if (!(this.button instanceof HTMLButtonElement)) {
      return;
    }

    this.button.dataset.state = mode;
    this.button.disabled = mode === 'loading';
    this.button.setAttribute('aria-label', label);
  }

  private setBusy(nextBusy: boolean): void {
    this.busy = nextBusy;
    const activity = this.overlay?.querySelector<HTMLElement>('.bgd-activity');
    if (activity) activity.hidden = !nextBusy;
    if (this.applyButton) {
      this.applyButton.disabled = nextBusy || !this.state.draftResponse;
    }
    if (this.restoreButton) {
      this.restoreButton.disabled = nextBusy || !this.state.capturedJob;
    }
    if (this.closeButton) {
      this.closeButton.disabled = this.mutationBusy;
    }
    if (this.refinementRetryButton) {
      this.refinementRetryButton.hidden = !this.refinementPending;
      this.refinementRetryButton.disabled = nextBusy;
    }
    this.audioGuardEl
      ?.querySelectorAll<HTMLButtonElement>('button[data-bgd-audio-action]')
      .forEach((button) => {
        button.disabled = nextBusy;
      });
  }

  private setStatus(message: string, isError = false): void {
    if (this.statusEl) {
      this.statusEl.textContent = message;
      this.statusEl.dataset.error = isError ? 'true' : 'false';
    }
  }

  private clearAudioGuard(): void {
    this.pendingAudioDraft = null;
    if (this.audioGuardEl) {
      this.audioGuardEl.hidden = true;
      this.audioGuardEl.replaceChildren();
    }
  }

  private showAudioGuard(
    capturedJob: TranscriptJob,
    settings: ExtensionSettings,
    audioTracks: CapturedAudioTrack[],
    issue: AudioCaptureIssue
  ): void {
    if (!this.audioGuardEl) {
      return;
    }

    this.pendingAudioDraft = {
      capturedJob,
      settings,
      audioTracks,
      issue
    };

    const problem =
      issue.kind === 'missing'
        ? 'Couldn’t capture speaker audio.'
        : `Captured audio for ${issue.capturedSpeakerLanes} of ${issue.expectedSpeakerLanes} speakers.`;
    const message = createElement(
      'div',
      '',
      `${problem} The draft may miss laughter and other sounds.`
    );
    const actions = createElement('div', 'bgd-audio-actions bui-row');
    const retryButton = createElement('button', 'bgd-button bui-button', 'Retry audio');
    retryButton.type = 'button';
    retryButton.dataset.bgdAudioAction = 'retry';
    retryButton.addEventListener('click', () => void this.retryPendingAudioCapture());

    actions.append(retryButton);

    if (issue.kind === 'partial' && audioTracks.length) {
      const usePartialButton = createElement('button', 'bgd-button bui-button', 'Use captured audio');
      usePartialButton.type = 'button';
      usePartialButton.dataset.bgdAudioAction = 'use-partial';
      usePartialButton.addEventListener('click', () => void this.continuePendingDraft('captured-audio'));
      actions.append(usePartialButton);
    }

    const textOnlyButton = createElement('button', 'bgd-button bui-button', 'Continue without audio');
    textOnlyButton.type = 'button';
    textOnlyButton.dataset.bgdAudioAction = 'text-only';
    textOnlyButton.addEventListener('click', () => void this.continuePendingDraft('text-only'));
    actions.append(textOnlyButton);

    this.audioGuardEl.hidden = false;
    this.audioGuardEl.replaceChildren(message, actions);
    this.setStatus('Audio is incomplete. Choose how to continue.');
  }

  private logCapturedAudioTracks(tracks: CapturedAudioTrack[]): void {
    console.info(
      '[Babel Gold Drafting] captured audio tracks',
      tracks.map((track) => ({
        trackId: track.trackId,
        speakerKey: track.speakerKey || '',
        trackLabel: track.trackLabel || '',
        source: track.source,
        bytes: track.blob.size
      }))
    );
  }

  private async captureAudioTracksWithStatus(): Promise<CapturedAudioTrack[]> {
    this.setDraftStatus('Capturing audio');
    const tracks = await captureAudioTracksForDrafting();
    this.logCapturedAudioTracks(tracks);
    return tracks;
  }

  private renderSummary(draftResponse: GenerateDraftResponse | null): void {
    if (!this.summaryEl) {
      return;
    }

    if (!this.state.capturedJob) {
      this.summaryEl.className = 'bgd-empty bui-empty';
      this.summaryEl.textContent = 'No transcript yet.';
      return;
    }

    const summary = createElement('div', 'bgd-summary bui-row');
    summary.append(this.createSummaryPill(this.activeDraftLabel));
    summary.append(
      this.createSummaryPill(`Task ${this.state.capturedJob.jobId}`),
      this.createSummaryPill(`${this.state.capturedJob.rows.length} segments`)
    );

    if (draftResponse) {
      summary.append(
        this.createSummaryPill(`${draftResponse.summary.rewrittenRows} rewritten`),
        this.createSummaryPill(`${draftResponse.summary.unchangedRows} unchanged`),
        this.createSummaryPill(`${draftResponse.summary.failedRows} failed`)
      );
    } else if (this.streamedTotalRows > 0) {
      summary.append(this.createSummaryPill(`${this.streamedCompletedRows}/${this.streamedTotalRows} done`));
      if (this.streamedSummary) {
        summary.append(
          this.createSummaryPill(`${this.streamedSummary.rewrittenRows} rewritten`),
          this.createSummaryPill(`${this.streamedSummary.unchangedRows} unchanged`),
          this.createSummaryPill(`${this.streamedSummary.failedRows} failed`)
        );
      }
    }

    this.summaryEl.className = '';
    this.summaryEl.replaceChildren(summary);
  }

  private createSummaryPill(text: string): HTMLDivElement {
    const pill = createElement('div', 'bgd-summary-pill bui-row');
    pill.append(createElement('span', 'bgd-summary-dot bui-dot'), createElement('span', '', text));
    return pill;
  }

  private renderPreview(): void {
    if (!this.previewEl) {
      return;
    }

    const previousList =
      this.previewEl.firstElementChild instanceof HTMLDivElement &&
      this.previewEl.firstElementChild.classList.contains('bgd-diff-list')
        ? this.previewEl.firstElementChild
        : null;
    const previousListScrollTop = previousList?.scrollTop ?? 0;

    const captured = this.state.capturedJob;
    const draft = this.state.draftResponse;
    if (!captured) {
      this.previewEl.className = 'bgd-empty bui-empty';
      this.previewEl.textContent = 'Changes will appear here.';
      return;
    }

    const sourceRows = draft ? draft.draftRows : this.streamedRows;
    if (!sourceRows.length) {
      this.previewEl.className = 'bgd-empty bui-empty';
      this.previewEl.textContent = 'Waiting for the first segment…';
      return;
    }

    const diffItems = buildDiffPreviewItems(captured.rows, sourceRows);
    if (!diffItems.length) {
      this.previewEl.className = 'bgd-empty bui-empty';
      this.previewEl.textContent = draft ? 'No changes.' : 'No changes yet.';
      return;
    }

    const list = createElement('div', 'bgd-diff-list bui-stack');
    for (const item of diffItems.slice(0, 40)) {
      const card = createElement('article', `bgd-card bui-card ${item.status === 'failed' ? 'failed' : ''}`);
      const top = createElement('div', 'bgd-card-top bui-row');
      top.append(
        createElement('div', 'bgd-card-title bui-title', `Segment ${item.index + 1}`),
        createElement('div', 'bgd-badge bui-badge', item.status)
      );
      card.append(top);

      const diffView = createElement('div', 'bgd-diff-view bui-diff');
      const beforePane = createElement('div', 'bgd-diff-pane bui-diff-pane');
      beforePane.append(
        createElement('div', 'bgd-diff-label bui-diff-label', 'Before'),
        this.createDiffContent(item.before)
      );
      const afterPane = createElement('div', 'bgd-diff-pane bui-diff-pane');
      afterPane.append(
        createElement('div', 'bgd-diff-label bui-diff-label', 'After'),
        this.createDiffContent(item.after)
      );
      diffView.append(beforePane, afterPane);
      card.append(diffView);

      if (item.warnings.length) {
        const warnings = createElement('ul', 'bgd-warning-list bui-list');
        for (const warning of item.warnings) {
          warnings.append(createElement('li', '', warning));
        }
        card.append(warnings);
      }

      list.append(card);
    }

    if (diffItems.length > 40) {
      list.append(createElement('div', 'bgd-empty bui-empty', `Showing 40 of ${diffItems.length} changes.`));
    }

    this.previewEl.className = '';
    this.previewEl.replaceChildren(list);
    list.scrollTop = previousListScrollTop;
  }

  private createDiffContent(text: string): HTMLDivElement {
    const content = createElement('div', 'bgd-diff-content bui-diff-text');
    content.textContent = text || '(empty)';
    return content;
  }

  private render(): void {
    const dialogScrollTop = this.dialogEl?.scrollTop ?? 0;
    this.renderSummary(this.state.draftResponse);
    this.renderPreview();
    this.setBusy(this.busy);
    if (this.dialogEl) {
      this.dialogEl.scrollTop = dialogScrollTop;
    }
  }

  private async runMagicDraft(): Promise<void> {
    if (readErrorTaskState()) {
      this.draftAbort?.abort(new DOMException('Initial fill superseded', 'AbortError'));
      const controller = new AbortController();
      this.draftAbort = controller;
      this.setBusy(true);
      this.setButtonState('loading', 'Initial fill…');
      try {
        if (await runErrorTaskInitialFill(controller.signal)) return;
      } catch (error) {
        if (!controller.signal.aborted) this.setButtonState('error', error instanceof Error ? error.message : 'Initial fill failed');
        return;
      } finally {
        if (this.draftAbort === controller) { this.setBusy(false); this.syncErrorTaskButton(); }
      }
    }
    this.draftAbort?.abort(new DOMException('Draft superseded', 'AbortError'));
    const controller = new AbortController();
    this.draftAbort = controller;
    this.dialogTask = { pathname: window.location.pathname, reviewActionId: readPublishedPageTaskId() };
    this.openDialog();
    this.activeDraftLabel = 'Draft';
    this.refinementPending = false;
    this.clearAudioGuard();
    this.state = {
      capturedJob: null,
      draftResponse: null,
    };
    this.streamedRows = [];
    this.streamedSummary = null;
    this.streamedCompletedRows = 0;
    this.streamedTotalRows = 0;
    this.draftProgress = null;
    this.render();

    try {
      this.setBusy(true);
      this.setButtonState('loading', 'Drafting…');
      this.setDraftStatus('Reading transcript');

      let capturedJob: TranscriptJob = { ...captureTranscriptJob(), audioDependent: false };
      if (capturedJob.readOnly) throw new Error('This transcript is read-only or still loading.');
      const settings = await loadSettings();
      controller.signal.throwIfAborted();
      this.state.capturedJob = capturedJob;
      if (capturedJob.taskScoped) this.dialogTask = { pathname: window.location.pathname, reviewActionId: capturedJob.jobId };
      this.streamedTotalRows = capturedJob.rows.length;
      this.beginDraftProgress(shouldRunGoldLlmAfterL0(settings)
        ? ['timestamps', 'drafting', 'writing', 'refining']
        : ['timestamps', 'drafting', 'writing'],
      isCurrentLocalDraftTextReady(settings, capturedJob) ? DRAFT_STAGE_WEIGHTS : DRAFT_STAGE_WEIGHTS_WITH_TEXT);
      this.render();

      this.activeDraftLabel = isBrowserLocalMode(settings)
        ? 'This PC'
        : 'Remote GPU';
      capturedJob = await this.runL0Replacement(capturedJob, settings);
      this.state.capturedJob = capturedJob;
      if (!shouldRunGoldLlmAfterL0(settings)) {
        this.setButtonState('done', 'Draft ready');
        window.setTimeout(() => this.setButtonState('idle', 'Gold Draft'), 1600);
        return;
      }
      this.refinementPending = true;
      await this.runRefinement(capturedJob, settings);
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      this.setStatus(message, true);
      this.setButtonState('error', 'Draft failed');
      window.setTimeout(() => this.setButtonState('idle', 'Gold Draft'), 2200);
    } finally {
      if (!controller.signal.aborted) {
        this.setBusy(false);
        this.render();
      }
    }
  }

  private requireCurrentTask(capturedJob: TranscriptJob): void {
    if (capturedJob !== this.state.capturedJob || this.draftAbort?.signal.aborted) {
      throw new DOMException('Draft cancelled or superseded', 'AbortError');
    }
    const current = { ...readTranscriptTaskIdentity(), audioDependent: capturedJob.audioDependent };
    if (buildCanonicalTaskIdentity(current) !== buildCanonicalTaskIdentity(capturedJob) ||
        (capturedJob.audioDependent !== false && !isAudioSelectionReady(document, capturedJob.jobId))) {
      throw new Error('The task or audio changed. Generate a new draft.');
    }
  }

  private async prepareSelectedAudio(capturedJob: TranscriptJob): Promise<TranscriptJob> {
    if (capturedJob !== this.state.capturedJob || this.draftAbort?.signal.aborted) {
      throw new DOMException('Draft cancelled or superseded', 'AbortError');
    }
    const pendingJob = { ...capturedJob, audioDependent: false };
    this.state.capturedJob = pendingJob;
    this.requireCurrentTask(pendingJob);
    this.setDraftStatus('Waiting for audio');
    const ready = await waitForAudioSelection(pendingJob, {
      signal: this.draftAbort?.signal,
      isCurrent: () => this.state.capturedJob === pendingJob
    });
    if (this.state.capturedJob !== pendingJob || this.draftAbort?.signal.aborted) {
      throw new DOMException('Draft cancelled or superseded', 'AbortError');
    }
    this.state.capturedJob = ready;
    this.requireCurrentTask(ready);
    return ready;
  }

  private async requireCurrentDraft(capturedJob: TranscriptJob, settings: ExtensionSettings, timingGeneration?: number): Promise<void> {
    this.requireCurrentTask(capturedJob);
    const saved = await loadSettings();
    if (saved.executionLocation !== settings.executionLocation ||
      saved.l0CustomBaseUrl !== settings.l0CustomBaseUrl ||
      (!isBrowserLocalMode(settings) && saved.remoteInferenceApiKey !== settings.remoteInferenceApiKey) ||
      saved.llmRefinementEnabled !== settings.llmRefinementEnabled ||
      saved.draftProofreading !== settings.draftProofreading ||
      (settings.draftProofreading && settings.draftProofreading !== 'local' && (saved.audioInputEnabled !== settings.audioInputEnabled ||
        saved.openRouterApiKey !== settings.openRouterApiKey)) ||
      saved.multiSpeakerDrafts !== settings.multiSpeakerDrafts ||
      (timingGeneration !== undefined && getCurrentL0TimingGeneration() !== timingGeneration)) {
      throw new Error('Settings changed. Generate again.');
    }
    this.requireCurrentTask(capturedJob);
  }

  private async runL0Replacement(
    capturedJob: TranscriptJob,
    settings: ExtensionSettings
  ): Promise<TranscriptJob> {
    this.setDraftStatus('Checking Babel Helper');
    const helperConfirmed = await requireL0ReplacementConsumer(this.draftAbort?.signal);
    this.requireCurrentTask(capturedJob);
    if (!helperConfirmed) {
      throw new Error('Gold Drafting needs Babel Helper. Install or enable it, then reload this task.');
    }
    capturedJob = await this.prepareSelectedAudio(capturedJob);
    await this.requireCurrentDraft(capturedJob, settings);
    const timingAction = isBrowserLocalMode(settings)
      ? 'Creating timestamps on this PC'
      : 'Creating timestamps on the remote GPU';
    if (this.draftProgress) {
      this.draftProgress.timingTaskId = buildCanonicalTaskIdentity(capturedJob);
      this.draftProgress.timingAction = timingAction;
    }
    this.setDraftStatus(timingAction);
    this.renderDraftTiming();
    await waitForCurrentL0Timing(capturedJob, settings, this.draftAbort?.signal);
    const timingGeneration = getCurrentL0TimingGeneration();
    await this.requireCurrentDraft(capturedJob, settings, timingGeneration);
    this.advanceDraft('drafting', 0, 'Drafting');
    // A Local LLM Draft first waits for (or runs) the draft-text pass; its rows drive the drafting share of the bar.
    const laneCount = Math.min(MAX_SPEAKER_LANES, Math.max(1,
      new Set(capturedJob.rows.map(row => row.speakerKey.trim().toLocaleLowerCase()).filter(Boolean)).size));
    let draftText: DraftTextOverall | undefined;
    const generated = await generateConfiguredL0Draft(settings, capturedJob, undefined, {
      signal: this.draftAbort?.signal,
      onProgress: progress => {
        if (capturedJob !== this.state.capturedJob) return;
        draftText = advanceDraftTextOverall(draftText, progress, laneCount);
        // Rendering the prepared rows is the small remainder of the stage.
        this.advanceDraft('drafting', draftText.fraction === undefined ? undefined : 0.95 * draftText.fraction,
          'Writing Draft text', draftText.step);
      }
    });
    // LLM rows stay verbatim (the A/B that chose the LLM judged its raw output); CTC rows keep the ellipsis rule.
    const textModel = generated.models.e2e;
    const llmText = typeof textModel === 'object' && textModel !== null && 'llm' in textModel && textModel.llm === true;
    const drafted = llmText ? generated.rows
      : generated.rows.map((row) => ({ ...row, text: removeWordFinalEllipsis(row.text) }));
    // Only lanes whose Original audio was captured are timed and drafted (timing admits a missing peer).
    const tracks = prepareL0TimingTracks(capturedJob, await captureCurrentOriginalAudio(),
      { allowMissingPeer: true, multiPeer: multiPeerMode(settings) });
    const timedLanes = tracks.map(track => track.lane);
    let checked = { rows: drafted, note: '' };
    if (settings.draftProofreading && !settings.llmRefinementEnabled) {
      const checkCurrent = async () => {
        await this.requireCurrentDraft(capturedJob, settings, timingGeneration);
        const current = captureTranscriptJob();
        if (!capturedJob.taskScoped || !current.taskScoped || current.readOnly || current.jobId !== capturedJob.jobId ||
            JSON.stringify(current.rows) !== JSON.stringify(capturedJob.rows)) {
          throw new Error('The transcript changed. Generate a new draft.');
        }
      };
      await checkCurrent();
      this.advanceDraft('drafting', 0.96, 'Proofreading draft');
      checked = await prepareProofreadDraft(drafted, capturedJob.rows, tracks.map(t => t.audio.originalBlob),
        settings, this.draftAbort!.signal, checkCurrent, undefined, undefined,
        {jobId: capturedJob.jobId, lanes: timedLanes, timing: currentProofTracks(capturedJob)});
      await checkCurrent();
    }
    const response = { ...generated, rows: keepUntimedLaneRows(checked.rows, capturedJob, timedLanes) };
    await this.requireCurrentDraft(capturedJob, settings, timingGeneration);

    this.advanceDraft('writing', 0, `Writing ${response.rows.length} segments`);
    this.mutationBusy = true;
    this.setBusy(true);
    let created;
    try {
      created = await replaceTranscriptWithL0Rows(response.rows, capturedJob);
    } finally {
      this.mutationBusy = false;
      this.setBusy(this.busy);
    }
    await this.requireCurrentDraft(capturedJob, settings, timingGeneration);
    const populatedJob = captureTranscriptJob();
    const matchedRows = joinL0CreatedRows(response.rows, created, populatedJob.rows);
    this.state.capturedJob = populatedJob;
    const verification = (response.models.execution as { verification?: LocalModelVerification } | undefined)?.verification;
    const validationLabel = [
      verification?.validationOnly ? PRIVATE_LOCAL_VALIDATION_NOTICE : '',
      verification?.strictNumericPass === false ? 'Reduced precision.' : ''
    ].filter(Boolean).join(' ');
    this.state.draftResponse = {
      draftRows: matchedRows.map(({ engineRow, capturedRow }) => ({
        rowId: capturedRow.rowId,
        rewrittenText: engineRow.text,
        status: 'rewritten',
        warnings: []
      })),
      summary: {
        totalRows: created.length,
        rewrittenRows: created.length,
        unchangedRows: 0,
        failedRows: 0,
        anomalyCounts: {}
      },
      generationMeta: {
        model: `${llmText ? 'LFM3-Audio LLM' : 'GigaAM E2E'} / ${isBrowserLocalMode(settings) ? 'WebGPU' : 'Remote GPU'}` +
          (validationLabel ? ` — ${validationLabel}` : ''),
        rulePackVersion: 'l0-replacement',
        generatedAt: new Date().toISOString()
      }
    };
    const multiSpeakerNote = timedLanes.length <= LEARNED_SEGMENTATION_MAX_LANES ? ''
      : settings.multiSpeakerDrafts === 'loudest' ? 'Experimental: 3+ speakers, timestamps may be less accurate.'
        : '3+ speakers: each speaker is timed on their own.';
    const untimedNote = untimedSpeakersNote(capturedJob, timedLanes);
    this.setStatus((validationLabel ? `${validationLabel} ` : '') + (multiSpeakerNote ? `${multiSpeakerNote} ` : '') +
      `Draft ready: ${created.length} segments.` + checked.note + (untimedNote ? ` ${untimedNote}` : '') +
      (settings.llmRefinementEnabled ? ' Refining next.' : ''));
    this.render();
    return populatedJob;
  }

  private async runRefinement(capturedJob: TranscriptJob, settings: ExtensionSettings): Promise<void> {
    try {
      if (!settings.llmRefinementEnabled) throw new Error('Refinement is off in settings.');
      if (!settings.openRouterApiKey.trim()) throw new Error('Refinement needs an OpenRouter API key in settings.');
      if (settings.audioInputEnabled) capturedJob = await this.prepareSelectedAudio(capturedJob);
      const tracks = settings.audioInputEnabled ? await this.captureAudioTracksWithStatus() : [];
      this.requireCurrentTask(capturedJob);
      const issue = settings.audioInputEnabled ? assessAudioCaptureForDrafting(capturedJob, tracks) : null;
      if (issue) {
        this.showAudioGuard(capturedJob, settings, tracks, issue);
        return;
      }
      await this.generateDraftFromCapture(capturedJob, settings, tracks);
    } catch (error) {
      if (this.draftAbort?.signal.aborted) return;
      this.setStatus(`Draft kept. Refinement failed: ${error instanceof Error ? error.message : String(error)} Apply the draft or retry refinement.`, true);
      this.setButtonState('error', 'Draft kept');
    }
  }

  private async retryRefinement(): Promise<void> {
    if (this.busy || !this.refinementPending || !this.state.capturedJob) return;
    try {
      this.setBusy(true);
      this.beginDraftProgress(['refining']);
      const settings = await loadSettings();
      await this.runRefinement(this.state.capturedJob, settings);
    } catch (error) {
      this.setStatus(`Draft kept. ${error instanceof Error ? error.message : String(error)}`, true);
    } finally {
      this.setBusy(false);
      this.render();
    }
  }


  private async generateDraftFromCapture(
    capturedJob: TranscriptJob,
    settings: ExtensionSettings,
    audioTracks: CapturedAudioTrack[]
  ): Promise<void> {
    if (capturedJob !== this.state.capturedJob || this.draftAbort?.signal.aborted) {
      throw new DOMException('Draft cancelled or superseded', 'AbortError');
    }
    if (!audioTracks.length && capturedJob.audioDependent !== false) {
      capturedJob = { ...capturedJob, audioDependent: false };
      this.state.capturedJob = capturedJob;
    }
    await this.requireCurrentDraft(capturedJob, settings);
    this.clearAudioGuard();
    this.advanceDraft('refining', 0, 'Refining', `${capturedJob.rows.length} segments`);

    const draftResponse = await generateDraftStream(settings.backendBaseUrl, {
      projectPreset: settings.projectPreset,
      jobId: capturedJob.jobId,
      draftSessionId: createDraftSessionId(capturedJob.jobId),
      rows: capturedJob.rows,
      openRouterApiKey: settings.openRouterApiKey,
      model: settings.model || undefined,
      serviceTier: settings.serviceTier,
      reasoningEffort: settings.reasoningEffort
    }, {
      onStarted: ({ totalRows }) => {
        this.requireCurrentTask(capturedJob);
        this.streamedTotalRows = totalRows;
        this.advanceDraft('refining', 0, 'Refining', `0/${totalRows} segments`);
        this.render();
      },
      onRow: ({ row, completedRows, totalRows, summary }) => {
        this.requireCurrentTask(capturedJob);
        const existingIndex = this.streamedRows.findIndex((candidate) => candidate.rowId === row.rowId);
        if (existingIndex >= 0) {
          this.streamedRows[existingIndex] = row;
        } else {
          this.streamedRows.push(row);
        }
        this.streamedCompletedRows = completedRows;
        this.streamedTotalRows = totalRows;
        this.streamedSummary = summary;
        this.advanceDraft('refining', totalRows > 0 ? completedRows / totalRows : undefined, 'Refining',
          `${completedRows}/${totalRows} segments`);
        this.render();
      },
      onDone: (response) => {
        this.requireCurrentTask(capturedJob);
        this.streamedRows = response.draftRows;
        this.streamedSummary = response.summary;
        this.streamedCompletedRows = response.summary.totalRows;
        this.streamedTotalRows = response.summary.totalRows;
      },
      onReconnect: () => {
        this.requireCurrentTask(capturedJob);
        this.setDraftStatus('Refining', 'connection lost, reconnecting');
        this.render();
      }
    }, audioTracks, this.draftAbort?.signal);
    await this.requireCurrentDraft(capturedJob, settings);

    const draftRows = draftResponse.draftRows.map((row) => ({ ...row, rewrittenText: removeWordFinalEllipsis(row.rewrittenText) }));
    this.streamedRows = draftRows;
    this.state.draftResponse = { ...draftResponse, draftRows };
    this.refinementPending = false;
    this.setStatus(
      `Draft ready. ${draftResponse.summary.rewrittenRows} changed, ${draftResponse.summary.failedRows} left as is.`
    );
    this.setButtonState('done', 'Draft ready');
    window.setTimeout(() => this.setButtonState('idle', 'Gold Draft'), 1600);
  }

  private async retryPendingAudioCapture(): Promise<void> {
    const pending = this.pendingAudioDraft;
    if (!pending) {
      this.setStatus('Nothing to retry.', true);
      return;
    }
    const signal = this.draftAbort?.signal;

    try {
      this.setBusy(true);
      this.beginDraftProgress(['refining']);
      this.setButtonState('loading', 'Retrying audio…');
      pending.capturedJob = await this.prepareSelectedAudio(pending.capturedJob);
      const audioTracks = await this.captureAudioTracksWithStatus();
      this.requireCurrentTask(pending.capturedJob);
      const audioIssue = assessAudioCaptureForDrafting(pending.capturedJob, audioTracks);
      if (audioIssue) {
        this.showAudioGuard(pending.capturedJob, pending.settings, audioTracks, audioIssue);
        this.setButtonState('error', 'Audio incomplete');
        window.setTimeout(() => this.setButtonState('idle', 'Gold Draft'), 2200);
        return;
      }

      await this.generateDraftFromCapture(pending.capturedJob, pending.settings, audioTracks);
    } catch (error) {
      if (signal?.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      this.setStatus(`Draft kept. Refinement failed: ${message} Apply the draft or retry refinement.`, true);
      this.setButtonState('error', 'Draft kept');
      window.setTimeout(() => this.setButtonState('idle', 'Gold Draft'), 2200);
    } finally {
      if (!signal?.aborted) {
        this.setBusy(false);
        this.render();
      }
    }
  }

  private async continuePendingDraft(mode: 'captured-audio' | 'text-only'): Promise<void> {
    const pending = this.pendingAudioDraft;
    if (!pending) {
      this.setStatus('Nothing to continue.', true);
      return;
    }
    const signal = this.draftAbort?.signal;

    try {
      this.setBusy(true);
      this.beginDraftProgress(['refining']);
      this.setButtonState('loading', 'Drafting…');
      await this.generateDraftFromCapture(
        pending.capturedJob,
        pending.settings,
        mode === 'captured-audio' ? pending.audioTracks : []
      );
    } catch (error) {
      if (signal?.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      this.setStatus(`Draft kept. Refinement failed: ${message} Apply the draft or retry refinement.`, true);
      this.setButtonState('error', 'Draft kept');
      window.setTimeout(() => this.setButtonState('idle', 'Gold Draft'), 2200);
    } finally {
      if (!signal?.aborted) {
        this.setBusy(false);
        this.render();
      }
    }
  }

  private async applyDraft(): Promise<void> {
    if (!this.state.draftResponse) {
      this.setStatus('No draft yet.', true);
      return;
    }
    if (!this.state.capturedJob) return;
    try {
      this.requireCurrentTask(this.state.capturedJob);
      this.mutationBusy = true;
      this.setBusy(true);
      const result = await applyDraftRows(this.state.draftResponse.draftRows, this.state.capturedJob);
      this.setStatus(`Applied to ${result.appliedCount} segments.`);
      this.setButtonState('done', 'Applied');
      this.mutationBusy = false;
      this.setBusy(false);
      this.closeDialog();
      window.setTimeout(() => this.setButtonState('idle', 'Gold Draft'), 1600);
    } catch (error) {
      this.setStatus(error instanceof Error ? error.message : String(error), true);
    } finally {
      this.mutationBusy = false;
      this.setBusy(false);
      this.render();
    }
  }

  private async restoreOriginal(): Promise<void> {
    if (!this.state.capturedJob) {
      this.setStatus('Nothing to restore.', true);
      return;
    }
    try {
      this.requireCurrentTask(this.state.capturedJob);
      this.mutationBusy = true;
      this.setBusy(true);
      const result = await restoreCapturedRows(this.state.capturedJob, captureTranscriptJob());
      this.setStatus(`Restored ${result.appliedCount} segments.`);
      this.setButtonState('done', 'Restored');
      window.setTimeout(() => this.setButtonState('idle', 'Gold Draft'), 1600);
    } catch (error) {
      this.setStatus(error instanceof Error ? error.message : String(error), true);
    } finally {
      this.mutationBusy = false;
      this.setBusy(false);
      this.render();
    }
  }
}

/** Native lane labels published by the page bridge for this task (`Speaker 3`), keyed by recording id. */
function publishedLaneLabels(taskId: string): Map<string, string> {
  try {
    const value = JSON.parse(document.documentElement.getAttribute(PAGE_RECORDING_LANES_ATTRIBUTE) ?? 'null') as
      { reviewActionId?: unknown; tracks?: unknown } | null;
    if (value?.reviewActionId !== taskId || !Array.isArray(value.tracks)) return new Map();
    return new Map(value.tracks.flatMap((track: { id?: unknown; label?: unknown }) =>
      typeof track?.id === 'string' && typeof track.label === 'string' ? [[track.id, track.label] as const] : []));
  } catch {
    // An unreadable label attribute only loses the speaker names; the lane ids still name them.
    return new Map();
  }
}

/** Says which speakers a Draft left untouched because their Original audio was not captured. */
function untimedSpeakersNote(job: TranscriptJob, timedLanes: readonly string[]): string {
  const untimed = untimedSpeakerLanes(job, timedLanes);
  if (!untimed.length) return '';
  const labels = publishedLaneLabels(job.jobId);
  const names = untimed.map((lane) => labels.get(lane) ?? lane).join(', ');
  return `Not drafted (no audio captured): ${names}. Play the task audio, then run Draft again.`;
}

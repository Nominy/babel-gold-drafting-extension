// Edit analytics (development builds only): records what the annotator does to the transcript and hands it to the
// background, which posts it to the collector on this machine. It reads the native transcript through the same bridge
// as drafting (captureTranscriptJob) and never writes to the page; every failure is swallowed so that editing is never
// affected. Events:
//   task-open   every row of a task when it is first seen on this page
//   row-text / row-times / row-added / row-removed   differences between two captures (diffTranscriptRows)
//   key         a key press: key, modifiers, the focused field's caret and length
//   focus       the focused field changed
// Each event carries wall-clock ms, a per-page session id, a sequence number, the task id and the audio position.
import { captureTranscriptJob } from '../core/transcript';
import { EDIT_ANALYTICS_MESSAGE_TYPE, EDIT_ANALYTICS_PLAYBACK_REQUEST_EVENT, EDIT_ANALYTICS_PLAYBACK_RESPONSE_EVENT, diffTranscriptRows,
  type EditAnalyticsRow } from '../core/edit-analytics-protocol';
import { IS_PRIVATE_VALIDATION_BUILD } from '../core/settings';

const CAPTURE_INTERVAL_MS = 1000, AFTER_INPUT_MS = 120, FLUSH_INTERVAL_MS = 2000, MAX_BUFFER = 5000;
/** A full snapshot follows changes after this long, and at once after a capture with this many changes (a draft applied). */
const SNAPSHOT_INTERVAL_MS = 30000, BULK_CHANGES = 20;

export function registerEditAnalytics(documentRef: Document = document, windowRef: Window = window): void {
  if (!IS_PRIVATE_VALIDATION_BUILD) return;
  const session = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  let sequence = 0, taskId = '', rows: EditAnalyticsRow[] = [], buffer: Record<string, unknown>[] = [];
  let pendingCapture = 0, sending = false, lastFocus = '', dirty = false, snapshotAt = 0;

  /** Playback position of Babel's waveform, asked from the MAIN-world bridge (synchronous event round trip). */
  let playbackRequests = 0;
  const audio = (): { audioSeconds: number | null; audioPlaying: boolean | null; audioRate: number | null } => {
    const requestId = `${session}:${playbackRequests++}`;
    let answer: { seconds: number | null; playing: boolean | null; rate: number | null } = { seconds: null, playing: null, rate: null };
    const receive = (event: Event) => {
      try {
        const value = JSON.parse(String((event as CustomEvent<unknown>).detail));
        if (value?.requestId === requestId) answer = value;
      } catch (_error) { /* not an answer */ }
    };
    documentRef.addEventListener(EDIT_ANALYTICS_PLAYBACK_RESPONSE_EVENT, receive);
    try {
      const request = documentRef.createEvent('CustomEvent');
      request.initCustomEvent(EDIT_ANALYTICS_PLAYBACK_REQUEST_EVENT, false, false, requestId);
      documentRef.dispatchEvent(request);
    } catch (_error) { /* position unknown for this event */ } finally {
      documentRef.removeEventListener(EDIT_ANALYTICS_PLAYBACK_RESPONSE_EVENT, receive);
    }
    return { audioSeconds: answer.seconds, audioPlaying: answer.playing, audioRate: answer.rate };
  };
  const push = (event: Record<string, unknown>) => {
    buffer.push({ t: Date.now(), session, seq: sequence++, task: taskId, ...audio(), ...event });
    if (buffer.length > MAX_BUFFER) buffer = buffer.slice(-MAX_BUFFER);
  };
  const field = () => {
    const element = documentRef.activeElement as (HTMLElement & { value?: unknown; selectionStart?: unknown; selectionEnd?: unknown }) | null;
    if (!element || element === documentRef.body) return { field: '' };
    const value = typeof element.value === 'string' ? element.value : element.isContentEditable ? element.textContent ?? '' : null;
    return { field: element.tagName.toLowerCase(), ...(value === null ? {} : { fieldLength: value.length, fieldText: value }),
      ...(typeof element.selectionStart === 'number' ? { caret: element.selectionStart, caretEnd: element.selectionEnd } : {}) };
  };

  /** Attributes the Babel extensions publish on <html> (versions, editor mode, task id): which editor this was. */
  const pageMarks = () => Object.fromEntries(Array.from(documentRef.documentElement.attributes)
    .filter(attribute => attribute.name.startsWith('data-')).map(attribute => [attribute.name, attribute.value.slice(0, 200)]));
  const snapshot = (reason: string) => {
    dirty = false;
    snapshotAt = Date.now();
    push({ kind: 'snapshot', reason, rows });
  };
  const capture = () => {
    pendingCapture = 0;
    try {
      const job = captureTranscriptJob(documentRef);
      if (!job.jobId || !job.rows.length) return;
      const current = job.rows.map(({ rowId, speakerKey, startSeconds, endSeconds, text }) => ({ rowId, speakerKey, startSeconds, endSeconds, text }));
      if (job.jobId !== taskId) {
        taskId = job.jobId;
        rows = current;
        dirty = false;
        snapshotAt = Date.now();
        push({ kind: 'task-open', readOnly: Boolean(job.readOnly), path: windowRef.location.pathname, page: pageMarks(), rows: current });
        return;
      }
      const changes = diffTranscriptRows(rows, current);
      for (const change of changes) push(change);
      rows = current;
      if (changes.length) dirty = true;
      if (changes.length >= BULK_CHANGES) snapshot('bulk-change');
      else if (dirty && Date.now() - snapshotAt >= SNAPSHOT_INTERVAL_MS) snapshot('interval');
    } catch (_error) {
      // The transcript is not mounted or the bridge is busy; the next capture retries.
    }
  };
  const captureSoon = () => {
    if (!pendingCapture) pendingCapture = windowRef.setTimeout(capture, AFTER_INPUT_MS);
  };
  const flush = () => {
    if (sending || !buffer.length) return;
    const events = buffer;
    buffer = [];
    sending = true;
    const restore = () => { buffer = [...events, ...buffer].slice(-MAX_BUFFER); };
    try {
      chrome.runtime.sendMessage({ type: EDIT_ANALYTICS_MESSAGE_TYPE, events }, (response?: { ok?: boolean }) => {
        sending = false;
        if (chrome.runtime.lastError || !response?.ok) restore();
      });
    } catch (_error) {
      sending = false;
      restore();
    }
  };

  windowRef.addEventListener('keydown', (event: KeyboardEvent) => {
    try {
      push({ kind: 'key', key: event.key, code: event.code, ctrl: event.ctrlKey, alt: event.altKey, shift: event.shiftKey, meta: event.metaKey,
        repeat: event.repeat, ...field() });
    } catch (_error) { /* never disturb typing */ }
    captureSoon();
  }, true);
  for (const type of ['input', 'pointerup', 'paste', 'cut'] as const) windowRef.addEventListener(type, captureSoon, true);
  // Mouse actions (word clicks, waveform seeks, tag panel buttons): what was pressed, described by the element.
  windowRef.addEventListener('pointerdown', (event: PointerEvent) => {
    try {
      const target = event.target instanceof Element ? event.target : null;
      const named = target?.closest('button, [role], a, textarea, canvas, [aria-label], [title]') ?? target;
      push({ kind: 'pointer', button: event.button, ctrl: event.ctrlKey, alt: event.altKey, shift: event.shiftKey,
        x: Math.round(event.clientX), y: Math.round(event.clientY), viewport: [windowRef.innerWidth, windowRef.innerHeight],
        target: target ? target.tagName.toLowerCase() : '', element: named ? named.tagName.toLowerCase() : '',
        role: named?.getAttribute('role') ?? '', label: (named?.getAttribute('aria-label') ?? named?.getAttribute('title') ?? '').slice(0, 80),
        classes: String(named?.getAttribute('class') ?? '').slice(0, 120),
        text: named && named.tagName !== 'TEXTAREA' ? (named.textContent ?? '').trim().slice(0, 60) : '' });
    } catch (_error) { /* never disturb the click */ }
  }, true);
  windowRef.addEventListener('focusin', () => {
    try {
      const now = field(), signature = `${now.field}:${'fieldText' in now ? now.fieldText : ''}`;
      if (signature !== lastFocus) { lastFocus = signature; push({ kind: 'focus', ...now }); }
    } catch (_error) { /* never disturb focus */ }
    captureSoon();
  }, true);
  windowRef.setInterval(capture, CAPTURE_INTERVAL_MS);
  windowRef.setInterval(flush, FLUSH_INTERVAL_MS);
  windowRef.addEventListener('pagehide', () => { capture(); if (dirty) snapshot('page-hide'); flush(); });
}

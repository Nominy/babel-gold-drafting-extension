import bundled from '../core/update-announcements.json';
import { UPDATE_ANNOUNCEMENT_REQUEST_EVENT, UPDATE_ANNOUNCEMENT_RESPONSE_EVENT,
  parseAnnouncementConfig, parseAnnouncementResponse, pickActiveAnnouncement, getAnnouncementDelay,
  type Announcement, type AnnouncementConfig } from '../core/update-announcement';

export const ANNOUNCEMENT_DISMISSALS_KEY = 'babel_gold_update_announcement_dismissals';
type Store = {
  get(key: string): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
};

/** No site onboarding state is read or changed. Only Gold's own announcement dismissals are stored. */
export function createAnnouncementScheduler(options: {
  config: AnnouncementConfig;
  document: Document;
  storage: Store;
  now?: () => number;
  setTimer?: (callback: () => void, delay: number) => number;
  clearTimer?: (timer: number) => void;
  requestId?: () => string;
}) {
  const { document: doc, storage, config } = options;
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((callback: () => void, delay: number) => doc.defaultView!.setTimeout(callback, delay));
  const clearTimer = options.clearTimer ?? ((timer: number) => doc.defaultView!.clearTimeout(timer));
  const requestId = options.requestId ?? (() => crypto.randomUUID());
  let timer: number | undefined;
  let current: { id: string; requestId: string; shown: boolean } | null = null;
  let stopped = false, refreshing = false, refreshAgain = false;
  let unavailableUntil = 0, unavailableCount = 0;
  const dismissed = new Set<string>();

  const dismissedLocally = new Set<string>();
  function send(operation: 'show' | 'close', announcement?: Announcement) {
    const id = requestId();
    // Publish ownership before dispatch: MAIN can reply synchronously.
    if (operation === 'show') current = { id: announcement!.id, requestId: id, shown: false };
    doc.dispatchEvent(new doc.defaultView!.CustomEvent(UPDATE_ANNOUNCEMENT_REQUEST_EVENT, {
      detail: JSON.stringify({ version: 1, requestId: id, operation, ...(announcement ? { announcement } : {}) })
    }));
    return current;
  }
  function close() {
    if (!current) return;
    current = null;
    send('close');
  }
  function arm(delay: number | null) {
    if (timer !== undefined) clearTimer(timer);
    timer = delay === null ? undefined : setTimer(() => {
      timer = undefined;
      if (current && !current.shown) close();
      void refresh();
    }, delay);
  }
  async function refresh(): Promise<void> {
    if (stopped) return;
    if (refreshing) { refreshAgain = true; return; }
    refreshing = true;
    try {
      const saved = (await storage.get(ANNOUNCEMENT_DISMISSALS_KEY))[ANNOUNCEMENT_DISMISSALS_KEY];
      dismissed.clear();
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        for (const [id, timestamp] of Object.entries(saved)) if (typeof timestamp === 'number' && Number.isFinite(timestamp)) dismissed.add(id);
      }
      for (const id of dismissedLocally) dismissed.add(id);
      if (stopped) return;
      const timestamp = now();
      const active = doc.visibilityState === 'hidden' ? null : pickActiveAnnouncement(config.announcements, timestamp, dismissed,
        doc.defaultView?.location.pathname ?? '');
      if (current && current.id !== active?.id) close();
      if (!active) {
        unavailableCount = 0;
        arm(doc.visibilityState === 'hidden' ? null : getAnnouncementDelay(config.announcements, timestamp, dismissed));
        return;
      }
      const boundary = getAnnouncementDelay(config.announcements, timestamp, dismissed);
      if (current) { arm(boundary); return; }
      if (timestamp < unavailableUntil) { arm(Math.min(unavailableUntil - timestamp, boundary ?? Infinity)); return; }
      // Never stack over native dialogs, Gold Draft or a browser fullscreen surface.
      const blockingDialog = Array.from(doc.querySelectorAll<HTMLElement>(
        '[role="dialog"], [role="alertdialog"], dialog[open], #babel-gold-drafting-overlay'
      )).some(element => {
        if (element.closest('[hidden], [aria-hidden="true"], [data-state="closed"]')) return false;
        const style = doc.defaultView!.getComputedStyle(element);
        return style.display !== 'none' && style.visibility !== 'hidden';
      });
      if (blockingDialog || doc.fullscreenElement) {
        arm(Math.min(1000, boundary ?? Infinity));
        return;
      }
      const pending = send('show', active);
      // Missing MAIN bridge or missing native modules must not silently eat this announcement.
      if (pending && !pending.shown) arm(Math.min(2000, boundary ?? Infinity));
      else if (pending?.shown) arm(boundary);
      else if (unavailableUntil > timestamp) arm(Math.min(unavailableUntil - timestamp, boundary ?? Infinity));
    } catch (error) {
      close();
      arm(null);
      console.warn('[Babel Gold] Update announcement deferred:', error instanceof Error ? error.message : 'Storage unavailable');
    } finally {
      refreshing = false;
      if (refreshAgain) { refreshAgain = false; void refresh(); }
    }
  }
  function onResponse(event: Event) {
    const response = parseAnnouncementResponse((event as CustomEvent).detail);
    if (!response || !current || response.requestId !== current.requestId) return;
    if (response.status === 'shown') {
      current.shown = true;
      unavailableCount = 0;
      arm(getAnnouncementDelay(config.announcements, now(), dismissed));
    } else if (response.status === 'dismissed' && current.shown) {
      const id = current.id;
      dismissedLocally.add(id);
      current = null;
      void (async () => {
        const saved = (await storage.get(ANNOUNCEMENT_DISMISSALS_KEY))[ANNOUNCEMENT_DISMISSALS_KEY];
        const previous = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
        await storage.set({ [ANNOUNCEMENT_DISMISSALS_KEY]: { ...previous, [id]: now() } });
        unavailableUntil = 0;
        await refresh();
      })().catch(error => console.warn('[Babel Gold] Could not save announcement dismissal:', error));
    } else if (response.status === 'unavailable' || response.status === 'closed') {
      current = null;
      // Back off when Babel has changed or has not loaded its native dialog yet.
      unavailableUntil = now() + Math.min(30000, 1000 * 2 ** Math.min(unavailableCount++, 5));
      arm(unavailableUntil - now());
    }
  }
  function wake() { void refresh(); }
  doc.addEventListener(UPDATE_ANNOUNCEMENT_RESPONSE_EVENT, onResponse);
  doc.addEventListener('visibilitychange', wake);
  doc.defaultView?.addEventListener('pageshow', wake);
  return {
    refresh: wake,
    start: () => { void refresh(); },
    stop() {
      stopped = true;
      close(); arm(null);
      doc.removeEventListener(UPDATE_ANNOUNCEMENT_RESPONSE_EVENT, onResponse);
      doc.removeEventListener('visibilitychange', wake);
      doc.defaultView?.removeEventListener('pageshow', wake);
    }
  };
}

export function registerUpdateAnnouncements() {
  const config = parseAnnouncementConfig(bundled);
  if (!config.announcements.length) return { refresh() {}, stop() {} };
  const scheduler = createAnnouncementScheduler({ config, document, storage: {
    get: key => chrome.storage.local.get(key), set: values => chrome.storage.local.set(values)
  } });
  const changed = (_changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area === 'local' && ANNOUNCEMENT_DISMISSALS_KEY in _changes) scheduler.refresh();
  };
  chrome.storage.onChanged.addListener(changed);
  scheduler.start();
  return { refresh: scheduler.refresh, stop() { chrome.storage.onChanged.removeListener(changed); scheduler.stop(); } };
}

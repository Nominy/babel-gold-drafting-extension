import {
  UPDATE_ANNOUNCEMENT_REQUEST_EVENT, UPDATE_ANNOUNCEMENT_RESPONSE_EVENT,
  parseAnnouncementRequest, type Announcement, type AnnouncementResponse
} from '../core/update-announcement';

type Props = Record<string, unknown>;
type ComponentInstance = { props: Props; state: Props; render(): unknown };
type PageReact = {
  createElement(type: unknown, props: Props | null, ...children: unknown[]): unknown;
  Component: new (props: Props) => ComponentInstance;
};
type PageRoot = { render(node: unknown): void; unmount(): void };
type PageRequire = ((id: string) => unknown) & { m: Record<string, unknown> };
type PageChunk = [string[], Record<string, never>, (require: PageRequire) => void];
type PageWindow = Window & typeof globalThis & { webpackChunk_N_E?: { push(chunk: PageChunk): unknown } };
type DialogParts = { Dialog: unknown; Content: unknown; Title: unknown; Description: unknown; Header: unknown };
type NativeModules = {
  react: PageReact;
  createRoot(host: HTMLElement): PageRoot;
  dialog: DialogParts;
  button: unknown;
};
type ActivePopup = {
  requestId: string;
  host: HTMLElement;
  root: PageRoot;
  content: HTMLElement | null;
  previousFocus: HTMLElement | null;
  shown: boolean;
  ending: boolean;
  timer: number;
  observer: MutationObserver;
};
const registrations = new WeakMap<Document, () => void>();
let chunkSequence = 0;

function record(value: unknown): value is Props {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function component(value: unknown): boolean {
  return typeof value === 'function' || record(value) &&
    (value.$$typeof === Symbol.for('react.forward_ref') || value.$$typeof === Symbol.for('react.memo'));
}
function factorySource(value: unknown): string {
  return typeof value === 'function' ? Function.prototype.toString.call(value) : '';
}
// Babel renumbers every webpack module and re-mangles every export on each build. The bridge therefore
// recognises the four modules it needs by what their factory source declares, never by id or export name,
// and refuses to render unless each is found exactly once.
// The Sheet wrapper shares the dialog classes; only the centred Dialog content positions itself with a translate.
const centredContent = /["'`]fixed [^"'`]*-translate-/;
const moduleMarkers = {
  react: (source: string) => source.includes('Symbol.for("react.transitional.element")') &&
    source.includes('Symbol.for("react.forward_ref")') && source.includes('.createElement=') && source.includes('.Component='),
  dom: (source: string) => source.includes('.createRoot=') && source.includes('.hydrateRoot='),
  dialog: (source: string) => source.includes('leading-none tracking-tight') && source.includes('text-muted-foreground') &&
    source.includes('space-y-1.5') && source.includes('sr-only') && centredContent.test(source),
  button: (source: string) => source.includes('Button:()=>') && source.includes('buttonVariants:()=>')
} satisfies Record<string, (source: string) => boolean>;
const dialogRoles = {
  // The app wrapper normalises Radix's Root props; Content is the only export that positions itself.
  Dialog: (source: string, callable: boolean) => callable && /\{\s*modal\s*[:,}]/.test(source),
  Content: (source: string) => centredContent.test(source),
  Title: (source: string) => source.includes('leading-none tracking-tight'),
  Description: (source: string) => source.includes('text-muted-foreground'),
  Header: (source: string) => source.includes('space-y-1.5')
} satisfies Record<keyof DialogParts, (source: string, callable: boolean) => boolean>;

function findModules(factories: Record<string, unknown>): { [Kind in keyof typeof moduleMarkers]: string } | null {
  const found: Record<string, string[]> = { react: [], dom: [], dialog: [], button: [] };
  for (const [id, factory] of Object.entries(factories)) {
    if (typeof factory !== 'function') continue;
    const source = factorySource(factory);
    for (const kind of Object.keys(moduleMarkers) as Array<keyof typeof moduleMarkers>) {
      if (moduleMarkers[kind](source)) found[kind].push(id);
    }
  }
  const { react, dom, dialog, button } = found;
  return react.length === 1 && dom.length === 1 && dialog.length === 1 && button.length === 1
    ? { react: react[0], dom: dom[0], dialog: dialog[0], button: button[0] } : null;
}

function dialogParts(exports: Props): DialogParts | null {
  const parts: Partial<Record<keyof DialogParts, unknown>> = {};
  const taken = new Set<string>();
  for (const role of Object.keys(dialogRoles) as Array<keyof DialogParts>) {
    const matches = Object.keys(exports).filter(key => {
      const value = exports[key];
      if (!component(value)) return false;
      const callable = typeof value === 'function';
      return dialogRoles[role](factorySource(callable ? value : record(value) ? value.render : null), callable);
    });
    if (matches.length !== 1 || taken.has(matches[0])) return null;
    taken.add(matches[0]);
    parts[role] = exports[matches[0]];
  }
  return parts as DialogParts;
}

/** Capture only an already installed Next runtime; never fetch or inject page modules. */
function nativeModules(windowRef: PageWindow): NativeModules | null {
  const chunks = windowRef.webpackChunk_N_E;
  if (!chunks || typeof chunks.push !== 'function' || chunks.push === Array.prototype.push) return null;
  let captured: PageRequire | null = null;
  try {
    chunks.push([[`babel-gold-update-${Date.now()}-${++chunkSequence}`], {}, require => { captured = require; }]);
    const require = captured as PageRequire | null;
    if (typeof require !== 'function' || !record(require.m)) return null;
    // Select all four factories by source before executing any of them; only those four are ever required.
    const ids = findModules(require.m);
    if (!ids) return null;
    const react = require(ids.react), dom = require(ids.dom), dialog = require(ids.dialog), button = require(ids.button);
    if (!record(react) || typeof react.createElement !== 'function' || typeof react.Component !== 'function' ||
        !record(dom) || typeof dom.createRoot !== 'function' || !record(dialog) || !record(button) || !component(button.Button)) return null;
    const parts = dialogParts(dialog);
    if (!parts) return null;
    return { react: react as PageReact, createRoot: dom.createRoot as NativeModules['createRoot'],
      dialog: parts, button: button.Button };
  } catch { return null; }
}

function projectsPage(documentRef: Document, windowRef: Window): boolean {
  return windowRef.location.origin === 'https://dashboard.babel.audio' &&
    /^\/projects\/?$/.test(windowRef.location.pathname) && documentRef.visibilityState === 'visible';
}

function otherDialog(documentRef: Document, own: HTMLElement | null): boolean {
  return Array.from(documentRef.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"], dialog[open], [aria-modal="true"]'))
    .some(element => element !== own && !own?.contains(element) &&
      !element.closest('[hidden], [aria-hidden="true"], [data-state="closed"]'));
}

/** MAIN-world only. The bridge accepts data, never HTML, URLs, module IDs, or page commands. */
export function registerNativeAnnouncementBridge(documentRef: Document = document): () => void {
  const registered = registrations.get(documentRef);
  if (registered) return registered;
  const windowRef = documentRef.defaultView as PageWindow | null;
  if (!windowRef) return () => {};
  let active: ActivePopup | null = null;
  let disposed = false;
  const respond = (requestId: string, status: AnnouncementResponse['status'], reason?: string) => {
    documentRef.dispatchEvent(new windowRef.CustomEvent(UPDATE_ANNOUNCEMENT_RESPONSE_EVENT, {
      detail: JSON.stringify({ version: 1, requestId, status, ...(reason ? { reason } : {}) } satisfies AnnouncementResponse)
    }));
  };
  const end = (popup: ActivePopup, status: 'dismissed' | 'closed' | 'unavailable', reason?: string) => {
    if (popup.ending) return;
    popup.ending = true;
    windowRef.clearInterval(popup.timer);
    popup.observer.disconnect();
    // Stop playback immediately, including while React is waiting to unmount its native portal.
    popup.content?.querySelectorAll('iframe').forEach(iframe => iframe.removeAttribute('src'));
    windowRef.queueMicrotask(() => {
      try { popup.root.unmount(); }
      finally {
        popup.host.remove();
        if (active === popup) active = null;
        respond(popup.requestId, status, reason);
      }
    });
  };
  const valid = (popup: ActivePopup): boolean => projectsPage(documentRef, windowRef) &&
    popup.host.isConnected && (!popup.shown || !!popup.content?.isConnected) && !otherDialog(documentRef, popup.content);
  const check = () => {
    const popup = active;
    if (popup && !popup.ending && !valid(popup)) end(popup, 'closed', 'page-unavailable');
  };
  const show = (requestId: string, announcement: Announcement) => {
    if (active) { respond(requestId, 'unavailable', 'announcement-open'); return; }
    if (!projectsPage(documentRef, windowRef) || !documentRef.body || otherDialog(documentRef, null)) {
      respond(requestId, 'unavailable', 'page-unavailable'); return;
    }
    const modules = nativeModules(windowRef);
    if (!modules) { respond(requestId, 'unavailable', 'native-modules-unavailable'); return; }
    // Loading an existing factory may itself change page state. Recheck before mounting.
    if (!projectsPage(documentRef, windowRef) || otherDialog(documentRef, null)) {
      respond(requestId, 'unavailable', 'page-unavailable'); return;
    }
    const host = documentRef.createElement('div');
    host.dataset.babelGoldUpdateAnnouncement = announcement.id;
    documentRef.body.append(host);
    let root: PageRoot;
    try {
      root = modules.createRoot(host);
      if (!root || typeof root.render !== 'function' || typeof root.unmount !== 'function') throw new Error('Unsupported native React root');
    } catch { host.remove(); respond(requestId, 'unavailable', 'native-render-unavailable'); return; }
    const popup: ActivePopup = { requestId, root, host, content: null,
      previousFocus: documentRef.activeElement instanceof windowRef.HTMLElement ? documentRef.activeElement : null,
      shown: false, ending: false, timer: 0, observer: new windowRef.MutationObserver(check) };
    active = popup;
    const h = modules.react.createElement;
    const dismiss = () => {
      if (!popup.ending) end(popup, popup.shown && valid(popup) ? 'dismissed' : 'closed');
    };
    const mounted = (content: HTMLElement | null) => {
      if (!content || popup.ending) return;
      popup.content = content;
      windowRef.queueMicrotask(() => {
        if (popup.ending || popup.shown) return;
        if (!valid(popup)) { end(popup, 'closed', 'page-unavailable'); return; }
        popup.shown = true;
        respond(requestId, 'shown');
      });
    };
    const restoreFocus = (event: Event) => {
      // There is no native Dialog.Trigger in this separate root. Keep Radix's normal close-autofocus lifecycle.
      if (popup.previousFocus?.isConnected && projectsPage(documentRef, windowRef) && !otherDialog(documentRef, popup.content)) {
        event.preventDefault();
        popup.previousFocus.focus({ preventScroll: true });
      }
    };
    const { Dialog, Content, Title, Description, Header } = modules.dialog;
    class RenderBoundary extends modules.react.Component {
      state = { failed: false };
      static getDerivedStateFromError() { return { failed: true }; }
      componentDidCatch() { end(popup, 'unavailable', 'native-render-unavailable'); }
      render() { return this.state.failed ? null : this.props.children; }
    }
    popup.observer.observe(documentRef.documentElement, { childList: true, subtree: true,
      attributes: true, attributeFilter: ['hidden', 'aria-hidden', 'aria-modal', 'role', 'data-state'] });
    const startedAt = Date.now();
    popup.timer = windowRef.setInterval(() => {
      check();
      if (!popup.shown && !popup.ending && Date.now() - startedAt >= 3000) end(popup, 'unavailable', 'native-render-timeout');
    }, 250);
    try {
      root.render(h(RenderBoundary, null, h(Dialog, { open: true, onOpenChange: (open: boolean) => { if (!open) dismiss(); } },
        h(Content, { ref: mounted, onCloseAutoFocus: restoreFocus,
          className: 'flex max-h-[90vh] w-[95vw] max-w-4xl flex-col gap-0 overflow-hidden p-0',
          // Page CSS only ships the classes Babel itself uses; size the text-only dialog inline.
          ...(announcement.youtubeVideoId ? {} : { style: { maxWidth: '32rem' } }) },
        h(Header, { className: 'p-6 pb-4' }, h(Title, null, announcement.title), h(Description, null, announcement.description)),
        announcement.youtubeVideoId ? h('iframe', { src: `https://www.youtube-nocookie.com/embed/${announcement.youtubeVideoId}?autoplay=0&rel=0`,
          title: announcement.title, className: 'aspect-video w-full shrink-0 border-0', allowFullScreen: true,
          allow: 'encrypted-media; picture-in-picture; fullscreen', referrerPolicy: 'strict-origin-when-cross-origin' }) : null,
        h('div', { className: 'flex justify-end p-6 pt-4' }, h(modules.button, { type: 'button', onClick: dismiss }, 'Dismiss'))))));
    } catch { end(popup, 'unavailable', 'native-render-unavailable'); }
  };
  const receive = (event: Event) => {
    if (disposed || event.target !== documentRef || !(event instanceof windowRef.CustomEvent)) return;
    const request = parseAnnouncementRequest(event.detail);
    if (!request) return;
    if (request.operation === 'show') { show(request.requestId, request.announcement); return; }
    if (active && !active.ending) end(active, 'closed', 'requested');
    respond(request.requestId, 'closed');
  };
  const pagehide = () => { if (active) end(active, 'closed', 'page-hidden'); };
  documentRef.addEventListener(UPDATE_ANNOUNCEMENT_REQUEST_EVENT, receive);
  documentRef.addEventListener('visibilitychange', check);
  windowRef.addEventListener('popstate', check);
  windowRef.addEventListener('hashchange', check);
  windowRef.addEventListener('pagehide', pagehide);
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    documentRef.removeEventListener(UPDATE_ANNOUNCEMENT_REQUEST_EVENT, receive);
    documentRef.removeEventListener('visibilitychange', check);
    windowRef.removeEventListener('popstate', check);
    windowRef.removeEventListener('hashchange', check);
    windowRef.removeEventListener('pagehide', pagehide);
    if (active) end(active, 'closed', 'bridge-disposed');
    registrations.delete(documentRef);
  };
  registrations.set(documentRef, dispose);
  return dispose;
}

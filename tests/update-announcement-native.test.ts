import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { registerNativeAnnouncementBridge } from '../src/content/update-announcement-native';
import {
  UPDATE_ANNOUNCEMENT_REQUEST_EVENT, UPDATE_ANNOUNCEMENT_RESPONSE_EVENT,
  parseAnnouncementResponse, type Announcement, type AnnouncementResponse
} from '../src/core/update-announcement';

type Props = Record<string, unknown>;
type ElementNode = { type: unknown; props: Props };
const announcement: Announcement = { id: 'test-release', title: 'Gold Drafting update', description: 'What changed in drafting.',
  youtubeVideoId: 'AbCdEfGhI_1', startsAt: '2026-10-01T00:00:00Z', endsAt: null };

function harness(path = '/projects') {
  const dom = new JSDOM('<!doctype html><html><body><button id="previous">Projects</button></body></html>', {
    url: `https://dashboard.babel.audio${path}`, pretendToBeVisual: true
  });
  const { window } = dom;
  const document = window.document;
  const responses: AnnouncementResponse[] = [];
  const required: string[] = [];
  let roots = 0;
  let unmounts = 0;
  let nativeClose: ((open: boolean) => void) | undefined;
  let closeAutoFocus: ((event: Event) => void) | undefined;
  class Component {
    state: Props = {};
    constructor(public props: Props) {}
    render(): unknown { return null; }
  }
  const react = { Component, createElement(type: unknown, props: Props | null, ...children: unknown[]): ElementNode {
    return { type, props: { ...props, children: children.length === 1 ? children[0] : children } };
  } };
  // Deliberately small page-module doubles: these tests exercise bridge lifecycle, not Radix internals.
  // Export names are arbitrary on purpose: the bridge must classify parts by their source, as Babel re-mangles them per build.
  const dialog = {
    a(props: Props) { const { modal, ...rest } = props; void modal; nativeClose = rest.onOpenChange as typeof nativeClose; return rest.children; },
    b(props: Props) { closeAutoFocus = props.onCloseAutoFocus as typeof closeAutoFocus;
      return react.createElement('section', { ...props, className: `fixed left-1/2 top-1/2 -translate-x-1/2 ${props.className}`,
        role: 'dialog', 'aria-modal': 'true' }, props.children); },
    c(props: Props) { return react.createElement('h2', { ...props, className: 'text-lg font-semibold leading-none tracking-tight' }, props.children); },
    d(props: Props) { return react.createElement('p', { ...props, className: 'text-sm text-muted-foreground' }, props.children); },
    e(props: Props) { return react.createElement('header', { ...props, className: `flex flex-col space-y-1.5 ${props.className}` }, props.children); }
  };
  const modules: Record<string, unknown> = {
    701: react, 703: dialog,
    704: { Button(props: Props) { return react.createElement('button', props, props.children); } },
    702: { createRoot(host: HTMLElement) {
      roots++;
      return {
        render(tree: unknown) {
          const refs: Array<() => void> = [];
          const append = (value: unknown, parent: HTMLElement): void => {
            if (Array.isArray(value)) { value.forEach(child => append(child, parent)); return; }
            if (value === null || value === undefined || value === false) return;
            if (typeof value === 'string' || typeof value === 'number') { parent.append(String(value)); return; }
            const { type, props } = value as ElementNode;
            if (typeof type === 'function') {
              if (type.prototype instanceof Component) append(new (type as typeof Component)(props).render(), parent);
              else append(type(props), parent);
              return;
            }
            assert.equal(typeof type, 'string');
            const element = document.createElement(type as string);
            for (const [key, entry] of Object.entries(props)) {
              if (key === 'children' || key === 'ref' || key === 'onCloseAutoFocus') continue;
              if (key === 'onClick') element.addEventListener('click', entry as EventListener);
              else if (entry !== undefined && entry !== false) element.setAttribute(key === 'className' ? 'class' : key, String(entry));
            }
            append(props.children, element);
            parent.append(element);
            if (typeof props.ref === 'function') refs.push(() => (props.ref as (element: HTMLElement) => void)(element));
          };
          append(tree, host);
          refs.forEach(ref => ref());
        },
        unmount() { unmounts++; host.replaceChildren(); closeAutoFocus?.(new window.Event('closeAutoFocus', { cancelable: true })); }
      };
    } }
  };
  // Webpack factories are only ever read as source here; the markers are what the real Babel factories declare.
  const factory = (...markers: string[]) => new Function(markers.map(marker => `void \`${marker}\`;`).join('\n')) as () => unknown;
  const dialogClasses = ['leading-none tracking-tight', 'text-muted-foreground', 'space-y-1.5', 'sr-only'];
  const factories: Record<string, () => unknown> = {
    701: factory('Symbol.for("react.transitional.element")', 'Symbol.for("react.forward_ref")', '.createElement=', '.Component='),
    702: factory('.createRoot=', '.hydrateRoot='),
    703: factory(...dialogClasses, '"fixed left-1/2 top-1/2 -translate-x-1/2"'),
    704: factory('Button:()=>', 'buttonVariants:()=>'),
    // Same classes as the dialog, but it is the Sheet wrapper (no centring translate); and an unrelated module.
    705: factory(...dialogClasses, '"fixed z-50 gap-4 inset-y-0"'),
    706: () => {}
  };
  const require = Object.assign((id: string) => { required.push(id); return modules[id]; }, { m: factories });
  Object.assign(window, { webpackChunk_N_E: {
    push(chunk: [string[], unknown, (runtime: typeof require) => void]) { chunk[2](require); }
  } });
  document.addEventListener(UPDATE_ANNOUNCEMENT_RESPONSE_EVENT, event => {
    const response = parseAnnouncementResponse((event as CustomEvent).detail);
    assert.ok(response); responses.push(response);
  });
  const dispose = registerNativeAnnouncementBridge(document);
  const request = (value: unknown) => document.dispatchEvent(new window.CustomEvent(UPDATE_ANNOUNCEMENT_REQUEST_EVENT, {
    detail: typeof value === 'string' ? value : JSON.stringify(value)
  }));
  return { dom, window, document, responses, required, require, modules, dispose, request,
    roots: () => roots, unmounts: () => unmounts, nativeClose: () => nativeClose?.(false),
    show: (requestId = 'show-1', value = announcement) => request({ version: 1, requestId, operation: 'show', announcement: value }),
    turn() { const { promise, resolve } = Promise.withResolvers<void>(); window.queueMicrotask(resolve); return promise; },
    cleanup() { dispose(); window.queueMicrotask(() => dom.window.close()); }
  };
}

test('native content shows safe text and no-autoplay video; Dismiss tears down once and restores focus', async () => {
  const h = harness();
  try {
    const previous = h.document.getElementById('previous')!;
    previous.focus();
    h.show('show-1', { ...announcement, title: '<img src=x onerror=alert(1)>', description: '<script>not HTML</script>' });
    await h.turn();
    assert.deepEqual(h.responses.map(value => value.status), ['shown']);
    assert.equal(h.document.querySelector('h2')?.textContent, '<img src=x onerror=alert(1)>');
    assert.equal(h.document.querySelector('script, img'), null);
    const iframe = h.document.querySelector('iframe')!;
    assert.equal(iframe.src, 'https://www.youtube-nocookie.com/embed/AbCdEfGhI_1?autoplay=0&rel=0');
    assert.equal(iframe.hasAttribute('srcdoc'), false);
    const dismiss = Array.from(h.document.querySelectorAll('button')).find(button => button.textContent === 'Dismiss')!;
    dismiss.focus(); dismiss.click(); h.nativeClose();
    await h.turn();
    assert.deepEqual(h.responses.map(value => [value.requestId, value.status]), [['show-1', 'shown'], ['show-1', 'dismissed']]);
    assert.equal(iframe.hasAttribute('src'), false);
    assert.equal(h.document.querySelector('iframe, [role="dialog"]'), null);
    assert.equal(h.unmounts(), 1);
    assert.equal(h.document.activeElement, previous);
  } finally { h.cleanup(); }
});

test('a text-only instruction renders title, description and Dismiss without any embed', async () => {
  const h = harness();
  try {
    h.show('text-1', { ...announcement, youtubeVideoId: null, description: 'Update the extension, then download the model.' });
    await h.turn();
    assert.deepEqual(h.responses.map(value => value.status), ['shown']);
    assert.equal(h.document.querySelector('p')?.textContent, 'Update the extension, then download the model.');
    assert.equal(h.document.querySelector('iframe'), null);
    Array.from(h.document.querySelectorAll('button')).find(button => button.textContent === 'Dismiss')!.click();
    await h.turn();
    assert.equal(h.responses.at(-1)?.status, 'dismissed');
    assert.equal(h.document.querySelector('[role="dialog"]'), null);
  } finally { h.cleanup(); }
});

test('programmatic close and native navigation cleanup never become user dismissals', async () => {
  const h = harness();
  try {
    h.show(); await h.turn();
    h.request({ version: 1, requestId: 'close-1', operation: 'close' });
    await h.turn();
    assert.ok(h.responses.some(value => value.requestId === 'close-1' && value.status === 'closed'));
    assert.ok(h.responses.some(value => value.requestId === 'show-1' && value.status === 'closed'));
    h.show('show-2'); await h.turn();
    h.window.history.pushState({}, '', '/tasks/editor');
    h.window.dispatchEvent(new h.window.PopStateEvent('popstate'));
    await h.turn();
    assert.equal(h.document.querySelector('iframe'), null);
    assert.equal(h.responses.at(-1)?.status, 'closed');
    assert.equal(h.responses.some(value => value.status === 'dismissed'), false);
    assert.equal(h.unmounts(), 2);
  } finally { h.cleanup(); }
});

test('a newly opened page dialog or hidden page closes the video without recording dismissal', async () => {
  const h = harness();
  try {
    h.show(); await h.turn();
    const other = h.document.createElement('div');
    other.setAttribute('role', 'alertdialog'); h.document.body.append(other);
    await h.turn();
    assert.equal(h.document.querySelector('iframe'), null);
    assert.equal(h.responses.at(-1)?.status, 'closed');
    assert.equal(other.isConnected, true);
    other.remove();
    h.show('show-2'); await h.turn();
    Object.defineProperty(h.document, 'visibilityState', { configurable: true, value: 'hidden' });
    h.document.dispatchEvent(new h.window.Event('visibilitychange'));
    await h.turn();
    assert.equal(h.document.querySelector('iframe'), null);
    assert.equal(h.responses.at(-1)?.status, 'closed');
    assert.equal(h.responses.some(value => value.status === 'dismissed'), false);
  } finally { h.cleanup(); }
});

test('exact Projects route, existing dialogs and missing native factories defer without executing modules', async () => {
  for (const path of ['/tasks/editor', '/projects/project-1', '/projects-extra']) {
    const h = harness(path);
    try { h.show(); assert.equal(h.responses[0]?.status, 'unavailable'); assert.deepEqual(h.required, []); }
    finally { h.cleanup(); }
  }
  const h = harness();
  try {
    const other = h.document.createElement('div'); other.setAttribute('role', 'dialog'); h.document.body.append(other);
    h.show(); assert.equal(h.responses.at(-1)?.status, 'unavailable'); assert.deepEqual(h.required, []);
    other.remove();
    delete h.require.m['703'];
    h.show('show-2'); assert.equal(h.responses.at(-1)?.reason, 'native-modules-unavailable');
    assert.deepEqual(h.required, []); assert.equal(h.roots(), 0);
  } finally { h.cleanup(); }
});

test('modules are found by factory source under any ids and export names; only the four selected factories run', async () => {
  const h = harness();
  try {
    h.show(); await h.turn();
    assert.equal(h.responses.at(-1)?.status, 'shown');
    assert.deepEqual([...h.required].sort(), ['701', '702', '703', '704']);
  } finally { h.cleanup(); }
});

test('ambiguous native modules or dialog parts fail closed instead of guessing', async () => {
  const sheetTwin = harness();
  try {
    sheetTwin.require.m['705'] = sheetTwin.require.m['703'];
    sheetTwin.show();
    assert.equal(sheetTwin.responses.at(-1)?.reason, 'native-modules-unavailable');
    assert.deepEqual(sheetTwin.required, []);
  } finally { sheetTwin.cleanup(); }
  const twoTitles = harness();
  try {
    (twoTitles.modules['703'] as Props).f = () => twoTitles.document.createElement('h3', { is: 'leading-none tracking-tight' });
    twoTitles.show();
    assert.equal(twoTitles.responses.at(-1)?.reason, 'native-modules-unavailable');
    assert.equal(twoTitles.roots(), 0);
  } finally { twoTitles.cleanup(); }
});

test('invalid bridge payloads cannot supply arbitrary URLs, HTML or commands; registration is idempotent', async () => {
  const h = harness('/projects/');
  try {
    assert.equal(registerNativeAnnouncementBridge(h.document), h.dispose);
    h.request('{broken');
    h.request({ version: 1, requestId: 'bad', operation: 'execute', script: 'alert(1)' });
    h.show('bad-video', { ...announcement, youtubeVideoId: 'https://evil.example/embed/anything' });
    h.request({ version: 1, requestId: 'bad-html', operation: 'show', announcement, html: '<dialog>bad</dialog>' });
    assert.equal(h.responses.length, 0); assert.equal(h.required.length, 0);
    h.show(); await h.turn();
    h.show('duplicate');
    assert.equal(h.roots(), 1);
    assert.equal(h.responses.at(-1)?.reason, 'announcement-open');
    h.nativeClose(); await h.turn();
    assert.equal(h.responses.filter(value => value.status === 'dismissed').length, 1);
  } finally { h.cleanup(); }
});

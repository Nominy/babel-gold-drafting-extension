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
  const required: number[] = [];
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
  const dialog = {
    Vq(props: Props) { nativeClose = props.onOpenChange as typeof nativeClose; return props.children; },
    cZ(props: Props) { closeAutoFocus = props.onCloseAutoFocus as typeof closeAutoFocus;
      return react.createElement('section', { ...props, role: 'dialog', 'aria-modal': 'true' }, props.children); },
    $N(props: Props) { return react.createElement('h2', props, props.children); },
    Be(props: Props) { return react.createElement('p', props, props.children); },
    fK(props: Props) { return react.createElement('header', props, props.children); }
  };
  const modules: Record<number, unknown> = {
    24289: react, 8689: dialog,
    82977: { Button(props: Props) { return react.createElement('button', props, props.children); } },
    19792: { createRoot(host: HTMLElement) {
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
  const require = Object.assign((id: number) => { required.push(id); return modules[id]; }, {
    m: Object.fromEntries(Object.keys(modules).map(id => [id, () => {}]))
  });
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
  return { dom, window, document, responses, required, require, dispose, request,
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
    delete h.require.m['8689'];
    h.show('show-2'); assert.equal(h.responses.at(-1)?.reason, 'native-modules-unavailable');
    assert.deepEqual(h.required, []); assert.equal(h.roots(), 0);
  } finally { h.cleanup(); }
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

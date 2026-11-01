import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  AUDIO_ENABLE_CAPTURE_MESSAGE_TYPE,
  AUDIO_FLUSH_COMPLETE_MESSAGE_TYPE,
  AUDIO_FLUSH_REQUEST_MESSAGE_TYPE,
  AUDIO_RESPONSE_MESSAGE_TYPE,
  AUDIO_SOURCE_MESSAGE_TYPE,
  PAGE_TASK_ID_ATTRIBUTE,
  PAGE_TASK_ID_REQUEST_MESSAGE_TYPE,
  PAGE_TASK_ID_RESPONSE_MESSAGE_TYPE
} from '../src/core/audio-intercept-protocol';

function installEditor(dom: JSDOM, url: string) {
  const recordings = [{ processedRecordingId: 'speaker-1', speaker: 1, processedRecordingUrl: url }];
  const editor = { memoizedProps: { reviewActionId: 'task-a', transcriptionChunkProcessedRecordings: recordings } };
  const root: any = { child: editor };
  root.stateNode = { current: root };
  Object.assign(dom.window.document.querySelector('main')!, { __reactFiber$test: root });
  return recordings;
}

test('main-world audio interceptor stays dormant until the extension enables capture', async () => {
  const dom = new JSDOM('<main></main>', { url: 'https://dashboard.babel.audio/transcription/RU-transcription' });
  const originalFetch = (async () => new Response('ok')) as typeof fetch;
  dom.window.fetch = originalFetch;

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    XMLHttpRequest: dom.window.XMLHttpRequest
  });

  // Module-load listeners must bind to this test's window, not the import-time global.
  const moduleUrl = new URL('../src/content/audio-request-interceptor.ts', import.meta.url);
  moduleUrl.search = `?case=${Date.now()}`;
  await import(moduleUrl.href);

  assert.equal(dom.window.fetch, originalFetch);

  dom.window.dispatchEvent(
    new dom.window.MessageEvent('message', {
      source: dom.window as unknown as MessageEventSource,
      data: { type: AUDIO_ENABLE_CAPTURE_MESSAGE_TYPE }
    })
  );

  assert.notEqual(dom.window.fetch, originalFetch);
});

test('native waveform blob URLs retain their speaker lane mapping', async () => {
  const dom = new JSDOM('<main><div id="wave"></div></main>', {
    url: 'https://dashboard.babel.audio/transcription/RU-transcription'
  });
  const host = dom.window.document.getElementById('wave')!;
  host.attachShadow({ mode: 'open' }).innerHTML = '<div part="wrapper"></div>';
  const blobUrl = 'blob:https://dashboard.babel.audio/9f3dc4ef-a467-44b5-9551-c5311a49e317';
  installEditor(dom, blobUrl);
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    ShadowRoot: dom.window.ShadowRoot,
    XMLHttpRequest: dom.window.XMLHttpRequest
  });
  // Reload the side-effect entrypoint after installing this test's page world.
  const moduleUrl = new URL('../src/content/audio-request-interceptor.ts', import.meta.url);
  moduleUrl.search = '?case=native-blob-lane';
  await import(moduleUrl.href);
  const sources: Array<{ url: string; speakerKey?: string; trackLabel?: string }> = [];
  const flushed = new Promise<void>((resolve) => {
    dom.window.addEventListener('message', (event) => {
      if (event.data?.type === AUDIO_SOURCE_MESSAGE_TYPE) sources.push(event.data);
      if (event.data?.type === 'test:flush-complete') resolve();
    });
  });
  for (const type of [AUDIO_ENABLE_CAPTURE_MESSAGE_TYPE, AUDIO_FLUSH_REQUEST_MESSAGE_TYPE]) {
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      source: dom.window as unknown as MessageEventSource,
      data: { type }
    }));
  }
  dom.window.postMessage({ type: 'test:flush-complete' }, '*');
  await flushed;
  assert.deepEqual(sources.map(({ url, speakerKey, trackLabel }) => ({ url, speakerKey, trackLabel })), [
    { url: blobUrl, speakerKey: 'speaker-1', trackLabel: 'Speaker 1' }
  ]);
  dom.window.close();
});

test('native task identity survives deleting every annotation and follows the committed root', async () => {
  const dom = new JSDOM('<main><div data-transcript-scroll><section data-annotation-id="annotation-a"><div role="textbox" aria-label="Edit turn text"></div></section></div></main>', {
    url: 'https://dashboard.babel.audio/transcription/RU-transcription'
  });
  const body = dom.window.document.querySelector('[data-transcript-scroll]')!;
  const turn = dom.window.document.querySelector('[data-annotation-id]')!;
  type NativeFiber = {
    memoizedProps?: { reviewActionId: string; transcriptionChunkProcessedRecordings: unknown[] };
    return?: NativeFiber;
    child?: NativeFiber;
    alternate?: NativeFiber;
    stateNode?: { current: NativeFiber };
  };
  const rootA: NativeFiber = {};
  const rootB: NativeFiber = {};
  const rootState = { current: rootA };
  rootA.stateNode = rootState;
  rootB.stateNode = rootState;
  const actionA: NativeFiber = { memoizedProps: { reviewActionId: 'task-a', transcriptionChunkProcessedRecordings: [] }, return: rootA };
  const actionB: NativeFiber = { memoizedProps: { reviewActionId: 'task-b', transcriptionChunkProcessedRecordings: [] }, return: rootB };
  actionA.alternate = actionB;
  actionB.alternate = actionA;
  rootA.child = actionA;
  rootB.child = actionB;
  const bodyA: NativeFiber = { return: actionA };
  const bodyB: NativeFiber = { return: actionB };
  bodyA.alternate = bodyB;
  bodyB.alternate = bodyA;
  actionA.child = bodyA;
  actionB.child = bodyB;
  const turnFiber: NativeFiber = { return: bodyA };
  bodyA.child = turnFiber;
  Object.assign(dom.window.document.querySelector('main')!, { __reactFiber$test: bodyA });
  Object.assign(turn, { __reactFiber$test: turnFiber });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    XMLHttpRequest: dom.window.XMLHttpRequest
  });
  // The entrypoint must install its listener in this test's native page world.
  const moduleUrl = new URL('../src/content/audio-request-interceptor.ts', import.meta.url);
  moduleUrl.search = '?case=empty-native-action';
  await import(moduleUrl.href);
  dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
    source: dom.window as unknown as MessageEventSource,
    data: { type: AUDIO_ENABLE_CAPTURE_MESSAGE_TYPE }
  }));
  let requestSequence = 0;
  const readTaskId = () => new Promise<string>((resolve) => {
    const requestId = `identity-${++requestSequence}`;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== PAGE_TASK_ID_RESPONSE_MESSAGE_TYPE || event.data.requestId !== requestId) return;
      dom.window.removeEventListener('message', onMessage);
      resolve(event.data.reviewActionId);
    };
    dom.window.addEventListener('message', onMessage);
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      source: dom.window as unknown as MessageEventSource,
      data: { type: PAGE_TASK_ID_REQUEST_MESSAGE_TYPE, requestId }
    }));
  });

  assert.equal(await readTaskId(), 'task-a');
  body.replaceChildren();
  delete bodyA.child;
  assert.equal(await readTaskId(), 'task-a');
  assert.equal(dom.window.document.documentElement.getAttribute(PAGE_TASK_ID_ATTRIBUTE), 'task-a');

  // React reuses the DOM anchor; its expando still points at task A's branch.
  rootState.current = rootB;
  assert.equal(await readTaskId(), 'task-b');
  assert.equal(dom.window.document.documentElement.getAttribute(PAGE_TASK_ID_ATTRIBUTE), 'task-b');

  // Missing committed editor state must not resurrect the stale alternate.
  delete rootB.child;
  assert.equal(await readTaskId(), '');
  assert.equal(dom.window.document.documentElement.hasAttribute(PAGE_TASK_ID_ATTRIBUTE), false);
  dom.window.close();
});

test('intercepted audio keeps its capture-time lane when the registry URL rotates', async () => {
  const dom = new JSDOM('<main><div id="wave"></div></main>', {
    url: 'https://dashboard.babel.audio/transcription/RU-transcription'
  });
  const host = dom.window.document.getElementById('wave')!;
  host.attachShadow({ mode: 'open' }).innerHTML = '<div part="wrapper"></div>';
  const signedUrl = 'https://audio.example.com/job-42/speaker-1.wav?X-Amz-Signature=first';
  const recordings = installEditor(dom, signedUrl);
  dom.window.fetch = (async () =>
    new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': 'audio/wav' } })) as typeof fetch;
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    ShadowRoot: dom.window.ShadowRoot,
    XMLHttpRequest: dom.window.XMLHttpRequest
  });
  const moduleUrl = new URL('../src/content/audio-request-interceptor.ts', import.meta.url);
  moduleUrl.search = '?case=capture-time-lane';
  await import(moduleUrl.href);
  const responses: Array<{ url: string; speakerKey?: string; trackLabel?: string }> = [];
  const captured = new Promise<void>((resolve) => {
    dom.window.addEventListener('message', (event) => {
      if (event.data?.type !== AUDIO_RESPONSE_MESSAGE_TYPE) return;
      responses.push(event.data);
      resolve();
    });
  });
  const post = (data: Record<string, unknown>) => dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
    source: dom.window as unknown as MessageEventSource,
    data
  }));
  const flush = async () => {
    const requestId = crypto.randomUUID();
    const { promise: done, resolve } = Promise.withResolvers<void>();
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== AUDIO_FLUSH_COMPLETE_MESSAGE_TYPE || event.data.requestId !== requestId) return;
      dom.window.removeEventListener('message', onMessage);
      resolve();
    };
    dom.window.addEventListener('message', onMessage);
    post({ type: AUDIO_FLUSH_REQUEST_MESSAGE_TYPE, requestId });
    await done;
  };

  post({ type: AUDIO_ENABLE_CAPTURE_MESSAGE_TYPE });
  await dom.window.fetch(signedUrl);
  // The interceptor reads the cloned body off the fetch promise chain.
  await captured;
  assert.deepEqual(responses.map(({ url, speakerKey, trackLabel }) => ({ url, speakerKey, trackLabel })), [
    { url: signedUrl, speakerKey: 'speaker-1', trackLabel: 'Speaker 1' }
  ]);
  responses.length = 0;
  await flush();
  assert.deepEqual(responses.map(({ url, speakerKey, trackLabel }) => ({ url, speakerKey, trackLabel })), [
    { url: signedUrl, speakerKey: 'speaker-1', trackLabel: 'Speaker 1' }
  ]);

  // The presigned URL rotated: the flush-time lookup misses, the lane stays.
  recordings[0].processedRecordingUrl = signedUrl.replace('first', 'second');
  responses.length = 0;
  await flush();
  assert.deepEqual(responses.map(({ url, speakerKey, trackLabel }) => ({ url, speakerKey, trackLabel })), [
    { url: signedUrl, speakerKey: 'speaker-1', trackLabel: 'Speaker 1' }
  ]);

  // A flush-time hit is authoritative and replaces the capture-time lane.
  recordings[0].processedRecordingUrl = signedUrl;
  recordings[0].speaker = 2;
  responses.length = 0;
  await flush();
  assert.deepEqual(responses.map(({ url, speakerKey, trackLabel }) => ({ url, speakerKey, trackLabel })), [
    { url: signedUrl, speakerKey: 'speaker-1', trackLabel: 'Speaker 2' }
  ]);
  dom.window.close();
});

test('flush completes only after the replay and any audio body still being read', async () => {
  const dom = new JSDOM('<main></main>', { url: 'https://dashboard.babel.audio/transcription/RU-transcription' });
  const audioUrl = 'https://audio.example.com/job-7/speaker-1.wav';
  let releaseBody!: () => void;
  dom.window.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      releaseBody = () => { controller.enqueue(new Uint8Array([5, 6, 7])); controller.close(); };
    }
  }), { headers: { 'content-type': 'audio/wav' } })) as typeof fetch;
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, XMLHttpRequest: dom.window.XMLHttpRequest });
  const moduleUrl = new URL('../src/content/audio-request-interceptor.ts', import.meta.url);
  moduleUrl.search = '?case=flush-complete';
  await import(moduleUrl.href);
  const events: string[] = [];
  const { promise: completed, resolve } = Promise.withResolvers<void>();
  const { promise: sentinel, resolve: sentinelSeen } = Promise.withResolvers<void>();
  dom.window.addEventListener('message', (event) => {
    if (event.data?.type === AUDIO_RESPONSE_MESSAGE_TYPE) events.push(`audio:${[...new Uint8Array(event.data.bytes)].join(',')}`);
    if (event.data?.type === 'test:sentinel') sentinelSeen();
    if (event.data?.type === AUDIO_FLUSH_COMPLETE_MESSAGE_TYPE && event.data.requestId === 'flush-1') {
      events.push('complete');
      resolve();
    }
  });
  const post = (data: Record<string, unknown>) => dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
    source: dom.window as unknown as MessageEventSource, data
  }));

  post({ type: AUDIO_ENABLE_CAPTURE_MESSAGE_TYPE });
  await dom.window.fetch(audioUrl);
  post({ type: AUDIO_FLUSH_REQUEST_MESSAGE_TYPE, requestId: 'flush-1' });
  // An immediate completion would be queued before this later message.
  dom.window.postMessage({ type: 'test:sentinel' }, '*');
  await sentinel;
  assert.deepEqual(events, [], 'completion waits for the pending body read');
  releaseBody();
  await completed;
  assert.deepEqual(events, ['audio:5,6,7', 'complete']);
  dom.window.close();
});

test('a reused XHR captures its completed audio response once, despite earlier aborted sends', async () => {
  const dom = new JSDOM('<main></main>', { url: 'https://dashboard.babel.audio/transcription/RU-transcription' });
  const audioUrl = 'https://audio.example.com/job-8/speaker-1.wav';
  class FakeXhr extends EventTarget {
    status = 0;
    responseURL = '';
    response: unknown = null;
    open(): void {}
    send(): void {}
    getResponseHeader(name: string): string | null { return name === 'content-type' ? 'audio/wav' : null; }
  }
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, XMLHttpRequest: FakeXhr });
  // Reload the side-effect entrypoint so it patches this test's XHR prototype.
  const moduleUrl = new URL('../src/content/audio-request-interceptor.ts', import.meta.url);
  moduleUrl.search = '?case=xhr-reuse';
  await import(moduleUrl.href);
  let captures = 0;
  const { promise: sentinel, resolve: sentinelSeen } = Promise.withResolvers<void>();
  dom.window.addEventListener('message', (event) => {
    if (event.data?.type === AUDIO_RESPONSE_MESSAGE_TYPE) captures += 1;
    if (event.data?.type === 'test:sentinel') sentinelSeen();
  });
  dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
    source: dom.window as unknown as MessageEventSource, data: { type: AUDIO_ENABLE_CAPTURE_MESSAGE_TYPE }
  }));

  const fake = new FakeXhr();
  const xhr = fake as unknown as XMLHttpRequest; // The patched prototype methods run against this page-owned fake.
  for (let attempt = 0; attempt < 3; attempt++) {
    xhr.open('GET', audioUrl);
    xhr.send();
    fake.dispatchEvent(new Event('abort'));
  }
  xhr.open('GET', audioUrl);
  xhr.send();
  Object.assign(fake, { status: 200, responseURL: audioUrl, response: new Uint8Array([1, 2, 3]).buffer });
  fake.dispatchEvent(new Event('load'));
  dom.window.postMessage({ type: 'test:sentinel' }, '*');
  await sentinel;
  assert.equal(captures, 1);
  dom.window.close();
});

test('a 206 fragment is not captured as the lane recording, while a full-range 206 still is', async () => {
  const dom = new JSDOM('<main></main>', { url: 'https://dashboard.babel.audio/transcription/RU-transcription' });
  const ranges: Record<string, string | null> = {
    'https://audio.example.com/job-9/fragment.wav': 'bytes 0-2/10',
    'https://audio.example.com/job-9/tail.wav': 'bytes 7-9/10',
    'https://audio.example.com/job-9/full-range.wav': 'bytes 0-2/3',
    'https://audio.example.com/job-9/hidden-range.wav': null
  };
  dom.window.fetch = (async (input: string) => new Response(new Uint8Array([1, 2, 3]), {
    status: 206,
    headers: { 'content-type': 'audio/wav', ...(ranges[input] ? { 'content-range': ranges[input] } : {}) }
  })) as typeof fetch;
  const xhrUrls = { fragment: 'https://audio.example.com/job-9/xhr-fragment.wav', full: 'https://audio.example.com/job-9/xhr-full.wav' };
  class FakeXhr extends EventTarget {
    status = 206;
    responseURL = '';
    response: unknown = new Uint8Array([4, 5, 6]).buffer;
    open(): void {}
    send(): void {}
    getResponseHeader(name: string): string | null {
      if (name === 'content-type') return 'audio/wav';
      return name === 'content-range' ? (this.responseURL === xhrUrls.full ? 'bytes 0-2/3' : 'bytes 0-2/64') : null;
    }
  }
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, XMLHttpRequest: FakeXhr });
  // A fresh side-effect entrypoint must patch this test's window and fake XHR.
  const moduleUrl = new URL('../src/content/audio-request-interceptor.ts', import.meta.url);
  moduleUrl.search = '?case=partial-content';
  await import(moduleUrl.href);
  const captured = new Set<string>();
  const { promise: completed, resolve } = Promise.withResolvers<void>();
  dom.window.addEventListener('message', (event) => {
    if (event.data?.type === AUDIO_RESPONSE_MESSAGE_TYPE) captured.add(event.data.url);
    if (event.data?.type === AUDIO_FLUSH_COMPLETE_MESSAGE_TYPE && event.data.requestId === 'flush-partial') resolve();
  });
  const post = (data: Record<string, unknown>) => dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
    source: dom.window as unknown as MessageEventSource, data
  }));
  post({ type: AUDIO_ENABLE_CAPTURE_MESSAGE_TYPE });
  for (const url of Object.keys(ranges)) await dom.window.fetch(url);
  for (const url of Object.values(xhrUrls)) {
    const fake = new FakeXhr();
    const xhr = fake as unknown as XMLHttpRequest;
    xhr.open('GET', url);
    xhr.send();
    fake.responseURL = url;
    fake.dispatchEvent(new Event('load'));
  }
  post({ type: AUDIO_FLUSH_REQUEST_MESSAGE_TYPE, requestId: 'flush-partial' });
  await completed;
  assert.deepEqual([...captured].sort(), [
    'https://audio.example.com/job-9/full-range.wav',
    'https://audio.example.com/job-9/hidden-range.wav',
    xhrUrls.full
  ].sort());
  dom.window.close();
});

test('a flush for a new task without lane sources yet does not replay the previous task\'s audio', async () => {
  const dom = new JSDOM('<main><div id="wave"></div></main>', { url: 'https://dashboard.babel.audio/transcription/RU-transcription' });
  const host = dom.window.document.getElementById('wave')!;
  host.attachShadow({ mode: 'open' }).innerHTML = '<div part="wrapper"></div>';
  const audioA = 'https://audio.example.com/task-a/speaker-1.wav';
  const taskA = { reviewActionId: 'task-a', transcriptionChunkProcessedRecordings: [{ processedRecordingId: 'speaker-1', speaker: 1, processedRecordingUrl: audioA }] };
  const editor: { memoizedProps: { reviewActionId: string; transcriptionChunkProcessedRecordings: unknown[] } } = { memoizedProps: taskA };
  const root: { child: typeof editor; stateNode?: { current: unknown } } = { child: editor };
  root.stateNode = { current: root };
  Object.assign(dom.window.document.querySelector('main')!, { __reactFiber$test: root });
  dom.window.fetch = (async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/wav' } })) as typeof fetch;
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    ShadowRoot: dom.window.ShadowRoot, XMLHttpRequest: dom.window.XMLHttpRequest
  });
  // A fresh side-effect entrypoint must patch this test's window.
  const moduleUrl = new URL('../src/content/audio-request-interceptor.ts', import.meta.url);
  moduleUrl.search = '?case=old-task-replay';
  await import(moduleUrl.href);
  const replayed: string[] = [];
  const post = (data: Record<string, unknown>) => dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
    source: dom.window as unknown as MessageEventSource, data
  }));
  const flush = async () => {
    const requestId = crypto.randomUUID();
    const { promise: done, resolve } = Promise.withResolvers<void>();
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === AUDIO_RESPONSE_MESSAGE_TYPE) replayed.push(event.data.url);
      if (event.data?.type !== AUDIO_FLUSH_COMPLETE_MESSAGE_TYPE || event.data.requestId !== requestId) return;
      dom.window.removeEventListener('message', onMessage);
      resolve();
    };
    dom.window.addEventListener('message', onMessage);
    post({ type: AUDIO_FLUSH_REQUEST_MESSAGE_TYPE, requestId });
    await done;
  };
  post({ type: AUDIO_ENABLE_CAPTURE_MESSAGE_TYPE });
  await dom.window.fetch(audioA);
  await flush();
  assert.deepEqual(replayed, [audioA], 'the current task replays its own capture');

  // SPA navigation: task B is mounted but its recordings are not loaded yet.
  editor.memoizedProps = { reviewActionId: 'task-b', transcriptionChunkProcessedRecordings: [] };
  replayed.length = 0;
  await flush();
  assert.deepEqual(replayed, []);

  // Returning to task A replays its retained capture again.
  editor.memoizedProps = taskA;
  replayed.length = 0;
  await flush();
  assert.deepEqual(replayed, [audioA]);
  dom.window.close();
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as waitForImmediate } from 'node:timers/promises';
import { DEFAULT_SETTINGS, SETTINGS_STORAGE_KEY } from '../src/core/settings';
import {
  AI_BROKER_EXTERNAL_MESSAGE_TYPE,
  AI_BROKER_INTERNAL_MESSAGE_TYPE,
  AI_BROKER_PORT_NAME,
  AI_BROKER_INTERNAL_PORT_NAME
} from '../src/core/ai-broker-protocol';
import type { AiBrokerPortMessage, AiBrokerResponse } from '../src/core/ai-broker-protocol';
import type { ExtensionSettings } from '../src/core/types';
import { registerAiBrokerContentHandler } from '../src/content/ai-broker-content';

interface TestEvent<Args extends unknown[]> {
  addListener(listener: (...args: Args) => unknown): void;
  removeListener(listener: (...args: Args) => unknown): void;
  emit(...args: Args): unknown[];
}

interface TestPort {
  name: string;
  sender: chrome.runtime.MessageSender;
  messages: AiBrokerPortMessage[];
  onMessage: TestEvent<[unknown]>;
  onDisconnect: TestEvent<[]>;
  postMessage(message: AiBrokerPortMessage): void;
  disconnect(): void;
  readonly disconnected: boolean;
}

function event<Args extends unknown[]>(): TestEvent<Args> {
  const listeners: Array<(...args: Args) => unknown> = [];
  return {
    addListener(listener: (...args: Args) => unknown) { listeners.push(listener); },
    removeListener(listener: (...args: Args) => unknown) { const index = listeners.indexOf(listener); if (index >= 0) listeners.splice(index, 1); },
    emit(...args: Args) { return listeners.map((listener) => listener(...args)); }
  };
}

function port(name: string, sender: chrome.runtime.MessageSender = {}): TestPort {
  const messages: AiBrokerPortMessage[] = [];
  const onMessage = event<[unknown]>();
  const onDisconnect = event<[]>();
  let disconnected = false;
  return {
    name, sender, messages, onMessage, onDisconnect,
    postMessage(message: AiBrokerPortMessage) {
      if (disconnected) throw new Error('Port closed');
      messages.push(message);
    },
    disconnect() {
      if (disconnected) return;
      disconnected = true;
      onDisconnect.emit();
    },
    get disconnected() { return disconnected; }
  };
}

test('broker transports preserve admission, failure policy and disconnect framing', async (t) => {
  const previousChrome = globalThis.chrome;
  const previousFetch = globalThis.fetch;
  const previousConsoleError = console.error;
  t.after(() => {
    Object.assign(globalThis, { chrome: previousChrome, fetch: previousFetch });
    console.error = previousConsoleError;
  });
  let settings: ExtensionSettings = { ...DEFAULT_SETTINGS, mode: 'advanced', openRouterApiKey: 'test-key' };
  let storageFailure = false;
  const onMessageExternal = event<[unknown, chrome.runtime.MessageSender, (response: AiBrokerResponse) => void]>();
  const onConnectExternal = event<[TestPort]>();
  const onMessage = event<[unknown, chrome.runtime.MessageSender, (response: AiBrokerResponse) => void]>();
  const onConnect = event<[TestPort]>();
  const onInstalled = event<[]>();
  let openedOptions = 0;
  let tabPort = port(AI_BROKER_INTERNAL_PORT_NAME);
  Object.assign(globalThis, {
    chrome: {
      runtime: { id: 'gold-drafting-test', onMessageExternal, onConnectExternal, onMessage, onConnect, onInstalled,
        getManifest: () => ({ content_scripts: [] }), getPlatformInfo: async () => ({}),
        openOptionsPage: async () => { openedOptions += 1; } },
      storage: { local: { get(_key: string, callback?: (items: object) => void) {
        if (storageFailure) throw new Error('Storage unavailable');
        const items = { [SETTINGS_STORAGE_KEY]: settings };
        if (callback) callback(items);
        else return Promise.resolve(items);
      } } },
      tabs: {
        sendMessage: async () => { throw new Error('Tab unavailable'); },
        connect: () => tabPort
      }
    }
  });
  // The service worker registers listeners at import time, after Chrome becomes available.
  await import('../src/background/ai-broker');
  registerAiBrokerContentHandler();
  const request = { type: AI_BROKER_EXTERNAL_MESSAGE_TYPE, version: 1, operation: 'redistributeText', groups: [], requestId: 'request-1' };
  const sender = { tab: { id: 12 } } as chrome.runtime.MessageSender;
  const sendMessage = (message: unknown, source = sender, internal = false) => new Promise<AiBrokerResponse>((resolve) => {
    const accepted = (internal ? onMessage : onMessageExternal).emit(message, source, resolve);
    assert.ok(accepted.includes(true));
  });
  const sendPort = async (message: unknown, source = sender, internal = false) => {
    const connection = port(internal ? AI_BROKER_INTERNAL_PORT_NAME : AI_BROKER_PORT_NAME, source);
    (internal ? onConnect : onConnectExternal).emit(connection);
    connection.onMessage.emit(message);
    await waitForImmediate();
    return connection;
  };
  const terminal = (connection: TestPort) => {
    const message = connection.messages.at(-1);
    assert.ok(message && (message.type === 'result' || message.type === 'error'));
    return message;
  };

  await t.test('install opens setup for Local without weights, but respects Simple and Advanced modes', async () => {
    settings = { ...DEFAULT_SETTINGS, mode: 'local' };
    onInstalled.emit();
    await waitForImmediate();
    assert.equal(openedOptions, 1);
    for (const mode of ['simple', 'advanced'] as const) {
      settings = { ...DEFAULT_SETTINGS, mode, localModelsEnabled: false };
      onInstalled.emit();
      await waitForImmediate();
      assert.equal(openedOptions, 1);
    }
  });

  await t.test('ping and rejected admissions agree across transports, with accepted before port results', async () => {
    for (const scenario of [
      { provider: 'auto', key: '', operation: 'ping', reason: undefined, fallback: undefined },
      { provider: 'local-gemini-nano', key: '', operation: 'redistributeText', reason: 'provider-local-gemini-nano', fallback: true },
      { provider: 'auto', key: '', operation: 'redistributeText', reason: 'remote-not-configured', fallback: true },
      { provider: 'remote-openrouter', key: '', operation: 'redistributeText', reason: 'remote-not-configured', fallback: false },
      { provider: 'remote-openrouter', key: 'key', operation: 'redistributeText', reason: 'missing-tab', fallback: false },
      { provider: 'local-gemini-nano', key: '', operation: 'transcribeSegmentL0', reason: 'missing-tab', fallback: false }
    ] as const) {
      settings = { ...DEFAULT_SETTINGS, mode: 'advanced', aiBrokerProvider: scenario.provider, openRouterApiKey: scenario.key };
      const message = { ...request, operation: scenario.operation };
      const response = await sendMessage(message, {});
      const connection = await sendPort(message, {});
      const accepted = connection.messages[0];
      assert.ok(accepted?.type === 'event');
      assert.equal(accepted.event, 'accepted');
      assert.deepEqual(terminal(connection).response, response);
      assert.equal(terminal(connection).type, response.ok ? 'result' : 'error');
      if (!response.ok) {
        assert.equal(response.reason, scenario.reason);
        assert.equal(response.fallbackAllowed, scenario.fallback);
      } else {
        assert.deepEqual(response, {
          ok: true, provider: 'auto', remoteConfigured: false,
          capabilities: { transcribeSegment: false, transcribeSegmentL0: true, redistributeText: false, enhanceAudio: true }
        });
      }
    }
  });

  await t.test('unreadable settings preserve the transport error without allowing another provider charge', async (t) => {
    storageFailure = true;
    t.after(() => { storageFailure = false; });
    const response = await sendMessage(request);
    const connection = await sendPort(request);
    assert.deepEqual(connection.messages, [{ type: 'error', response }]);
    assert.deepEqual(response, { ok: false, reason: 'broker-error', message: 'Storage unavailable', fallbackAllowed: false });
    storageFailure = false;
  });

  await t.test('tab failure keeps remote-only policy and disconnected forwarding emits one terminal error', async () => {
    settings = { ...DEFAULT_SETTINGS, mode: 'advanced', aiBrokerProvider: 'remote-openrouter', openRouterApiKey: 'key' };
    const response = await sendMessage(request);
    assert.equal(response.ok, false);
    if (response.ok) throw new Error('Expected tab failure');
    assert.equal(response.reason, 'tab-broker-unavailable');
    assert.equal(response.fallbackAllowed, false);
    tabPort = port(AI_BROKER_INTERNAL_PORT_NAME);
    const connection = await sendPort(request);
    assert.deepEqual(tabPort.messages, [{ ...request, type: AI_BROKER_INTERNAL_MESSAGE_TYPE }]);
    tabPort.disconnect();
    const result = terminal(connection);
    assert.equal(result.type, 'error');
    assert.equal(result.response.ok, false);
    if (result.response.ok) throw new Error('Expected disconnect failure');
    assert.equal(result.response.reason, 'tab-broker-unavailable');
    assert.equal(result.response.fallbackAllowed, false);
    tabPort.onDisconnect.emit();
    assert.equal(connection.messages.filter((message) => message.type === 'error').length, 1);
  });

  await t.test('success and caller disconnect close the tab port without a synthetic error', async () => {
    tabPort = port(AI_BROKER_INTERNAL_PORT_NAME);
    const connection = await sendPort(request);
    const result = { type: 'result', response: { ok: true, provider: 'remote-openrouter', results: [], model: 'test' } } as const;
    tabPort.onMessage.emit(result);
    assert.equal(tabPort.disconnected, true);
    assert.deepEqual(connection.messages.slice(1), [result]);
    tabPort = port(AI_BROKER_INTERNAL_PORT_NAME);
    const closed = await sendPort(request);
    closed.disconnect();
    assert.equal(tabPort.disconnected, true);
    assert.equal(closed.messages.length, 1);
  });

  await t.test('a Helper port that disconnects during admission never starts the tab request', async () => {
    settings = { ...DEFAULT_SETTINGS, mode: 'advanced', aiBrokerProvider: 'remote-openrouter', openRouterApiKey: 'key' };
    tabPort = port(AI_BROKER_INTERNAL_PORT_NAME);
    let connects = 0;
    const connect = chrome.tabs.connect;
    Object.assign(chrome.tabs, { connect: () => { connects += 1; return tabPort; } });
    try {
      const connection = port(AI_BROKER_PORT_NAME, sender);
      onConnectExternal.emit(connection);
      connection.onMessage.emit(request);
      // Settings are still loading; the caller is gone before admission completes.
      connection.disconnect();
      await waitForImmediate();
      assert.equal(connects, 0, 'a paid tab request must not start for a disconnected Helper');
      assert.deepEqual(tabPort.messages, []);
    } finally {
      Object.assign(chrome.tabs, { connect });
    }
  });

  await t.test('a failed initial tab send closes the tab port after its single terminal error', async () => {
    tabPort = port(AI_BROKER_INTERNAL_PORT_NAME);
    tabPort.postMessage = () => { throw new Error('Tab port send failed'); };
    const connection = await sendPort(request);
    const result = terminal(connection);
    assert.equal(result.type, 'error');
    if (result.response.ok) throw new Error('Expected send failure');
    assert.equal(result.response.reason, 'tab-broker-unavailable');
    assert.equal(tabPort.disconnected, true, 'the abandoned tab request must not keep its port open');
    tabPort.onMessage.emit({ type: 'result', response: { ok: true, provider: 'remote-openrouter', results: [], model: 'late' } });
    assert.equal(connection.messages.filter((message) => message.type === 'result' || message.type === 'error').length, 1);
  });

  await t.test('enhancement bypasses ASR/provider/key setup and relays bounded audio chunks over the port only', async () => {
    const enhancement = { type: AI_BROKER_EXTERNAL_MESSAGE_TYPE, version: 1, operation: 'enhanceAudio', taskId: 'native-review-1' };
    for (const mode of ['simple', 'advanced', 'local'] as const) {
      settings = { ...DEFAULT_SETTINGS, mode, openRouterApiKey: '', aiBrokerProvider: 'local-gemini-nano' };
      const nonStreaming = await sendMessage(enhancement);
      assert.equal(nonStreaming.ok, false);
      if (nonStreaming.ok) throw new Error('Enhancement must use the audio stream');
      assert.equal(nonStreaming.fallbackAllowed, false);
      tabPort = port(AI_BROKER_INTERNAL_PORT_NAME);
      const connection = await sendPort(enhancement);
      assert.deepEqual(tabPort.messages, [{ ...enhancement, type: AI_BROKER_INTERNAL_MESSAGE_TYPE }]);
      const chunk = { type: 'audio-chunk', trackId: 'track-1', chunkIndex: 0, chunkCount: 1, totalBytes: 2, dataBase64: 'AAA=' } as const;
      tabPort.onMessage.emit(chunk);
      assert.deepEqual(connection.messages.at(-1), chunk);
      assert.equal(tabPort.disconnected, false, 'An audio chunk is not a terminal broker result');
      tabPort.onMessage.emit({ type: 'error', response: { ok: false, reason: 'stale-task', fallbackAllowed: false } });
      assert.equal(tabPort.disconnected, true);
    }
    storageFailure = true;
    tabPort = port(AI_BROKER_INTERNAL_PORT_NAME);
    const connection = await sendPort(enhancement);
    assert.deepEqual(tabPort.messages, [{ ...enhancement, type: AI_BROKER_INTERNAL_MESSAGE_TYPE }]);
    connection.disconnect();
    storageFailure = false;
    const invalid = await sendPort({ ...enhancement, audioTracks: [{ dataBase64: 'AAA=' }] });
    const rejection = terminal(invalid).response;
    assert.equal(rejection.ok, false);
    if (rejection.ok) throw new Error('Helper must not supply enhancement audio to the external broker');
    assert.equal(rejection.reason, 'invalid-request');
    assert.equal(rejection.fallbackAllowed, false);
  });

  await t.test('content reloads policy after backend failure and logs once for either transport', async () => {
    const logged: unknown[][] = [];
    console.error = (...args) => { logged.push(args); };
    for (const internalPort of [false, true]) {
      for (const reloadFails of [false, true]) {
        settings = { ...DEFAULT_SETTINGS, mode: 'advanced', aiBrokerProvider: 'auto', openRouterApiKey: 'key' };
        storageFailure = false;
        globalThis.fetch = async () => {
          settings.aiBrokerProvider = 'remote-openrouter';
          storageFailure = reloadFails;
          return new Response(JSON.stringify({ error: 'Backend rejected request' }), { status: 502 });
        };
        const message = { ...request, type: AI_BROKER_INTERNAL_MESSAGE_TYPE };
        const before = logged.length;
        const response = internalPort
          ? terminal(await sendPort(message, sender, true)).response
          : await sendMessage(message, sender, true);
        assert.deepEqual(response, {
          ok: false, reason: 'broker-error', message: 'Backend rejected request', fallbackAllowed: false
        });
        assert.equal(logged.length, before + 1);
      }
    }
    storageFailure = false;
  });

  await t.test('content rechecks provider policy independently and frames ordinary rejections as results', async () => {
    settings = { ...DEFAULT_SETTINGS, mode: 'advanced', aiBrokerProvider: 'local-gemini-nano', openRouterApiKey: 'key' };
    globalThis.fetch = async () => { throw new Error('Backend must not be called'); };
    const message = { ...request, type: AI_BROKER_INTERNAL_MESSAGE_TYPE };
    const response = await sendMessage(message, sender, true);
    const result = terminal(await sendPort(message, sender, true));
    assert.equal(result.type, 'result');
    assert.deepEqual(result.response, response);
    assert.equal(response.ok, false);
    if (response.ok) throw new Error('Expected local provider rejection');
    assert.equal(response.reason, 'provider-local-gemini-nano');
    assert.equal(response.fallbackAllowed, true);
  });

  await t.test('Simple key errors never permit a local fallback for either segment shortcut or redistribution', async () => {
    settings = { ...DEFAULT_SETTINGS, mode: 'simple', openRouterApiKey: '', localModelsEnabled: true, aiBrokerProvider: 'local-gemini-nano' };
    for (const operation of ['transcribeSegment', 'transcribeSegmentL0', 'redistributeText']) {
      const message = { ...request, operation, type: AI_BROKER_INTERNAL_MESSAGE_TYPE };
      const response = await sendMessage(message, sender, true);
      assert.equal(response.ok, false);
      if (response.ok) throw new Error('Expected missing Simple key');
      assert.equal(response.reason, 'remote-not-configured');
      assert.equal(response.fallbackAllowed, false);
      assert.match(response.message ?? '', /OpenRouter API key.*extension options/i);
    }
  });

  await t.test('a Simple action that fails after switching to Advanced still cannot fall back to local rewriting', async () => {
    settings = { ...DEFAULT_SETTINGS, mode: 'simple', openRouterApiKey: 'key' };
    Object.assign(chrome.runtime, {
      sendMessage: async () => {
        settings = { ...DEFAULT_SETTINGS, mode: 'advanced', aiBrokerProvider: 'auto' };
        throw new Error('Background disconnected during mode change');
      }
    });
    const response = await sendMessage({ ...request, type: AI_BROKER_INTERNAL_MESSAGE_TYPE }, sender, true);
    assert.equal(response.ok, false);
    if (response.ok) throw new Error('Expected Simple cloud failure');
    assert.equal(response.reason, 'broker-error');
    assert.equal(response.fallbackAllowed, false);
  });

  await t.test('backend-waiting ticks stop once the Helper port disconnects mid-request', async (t) => {
    settings = { ...DEFAULT_SETTINGS, mode: 'advanced', aiBrokerProvider: 'remote-openrouter', openRouterApiKey: 'key' };
    const backend = Promise.withResolvers<Response>();
    const settle = () => backend.resolve(new Response(JSON.stringify({ results: [], model: 'test' }), { status: 200 }));
    t.after(settle);
    globalThis.fetch = async () => backend.promise;
    t.mock.timers.enable({ apis: ['setInterval'] });
    const connection = await sendPort({ ...request, type: AI_BROKER_INTERNAL_MESSAGE_TYPE }, sender, true);
    t.mock.timers.tick(5000);
    assert.equal(connection.messages.filter(message => message.type === 'event' && message.event === 'backend-waiting').length, 1);
    connection.disconnect();
    // Before the fix every later tick threw from the timer because the port was gone.
    assert.doesNotThrow(() => t.mock.timers.tick(5000));
    assert.doesNotThrow(() => t.mock.timers.tick(5000));
    settle();
    await waitForImmediate();
    assert.equal(connection.messages.filter(message => message.type === 'event' && message.event === 'backend-waiting').length, 1);
  });

});

import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { createAnnouncementScheduler, ANNOUNCEMENT_DISMISSALS_KEY } from '../src/content/update-announcements';
import { parseAnnouncementConfig, parseAnnouncementRequest, UPDATE_ANNOUNCEMENT_SCHEMA,
  UPDATE_ANNOUNCEMENT_REQUEST_EVENT, UPDATE_ANNOUNCEMENT_RESPONSE_EVENT, type AnnouncementRequest } from '../src/core/update-announcement';

const starts = Date.parse('2026-11-01T12:00:00Z');
const config = parseAnnouncementConfig({ schema: UPDATE_ANNOUNCEMENT_SCHEMA, announcements: [{
  id: 'update-1', title: 'Gold update', description: 'New model walkthrough', youtubeVideoId: 'M8AYA6PFab8',
  startsAt: '2026-11-01T12:00:00Z', endsAt: '2026-11-01T13:00:00Z'
}] });
async function flush() { await setImmediate(); await setImmediate(); }
function fixture(t: TestContext, initial = starts) {
  const dom = new JSDOM('<main></main>', { url: 'https://dashboard.babel.audio/projects', pretendToBeVisual: true });
  let clock = initial, sequence = 0;
  const values: Record<string, unknown> = {};
  const requests: AnnouncementRequest[] = [];
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let beforeSave: (() => Promise<void>) | null = null;
  const scheduler = createAnnouncementScheduler({ config, document: dom.window.document,
    now: () => clock, requestId: () => `request-${++sequence}`,
    storage: { get: async () => ({ ...values }), set: async next => { await beforeSave?.(); Object.assign(values, next); } },
    setTimer: (callback, delay) => { const id = ++sequence; timers.set(id, { callback, delay }); return id; },
    clearTimer: id => { timers.delete(id); }
  });
  dom.window.document.addEventListener(UPDATE_ANNOUNCEMENT_REQUEST_EVENT, event => {
    const request = parseAnnouncementRequest((event as CustomEvent).detail);
    if (request) requests.push(request);
  });
  t.after(() => { scheduler.stop(); dom.window.close(); });
  const respond = (status: 'shown' | 'dismissed' | 'unavailable' | 'closed') => {
    const request = requests.findLast(request => request.operation === 'show')!;
    dom.window.document.dispatchEvent(new dom.window.CustomEvent(UPDATE_ANNOUNCEMENT_RESPONSE_EVENT, {
      detail: JSON.stringify({ version: 1, requestId: request.requestId, status })
    }));
  };
  return { dom, scheduler, requests, values, respond, blockSave: (wait: () => Promise<void>) => { beforeSave = wait; },
    tick: async (next: number) => {
      clock = next;
      const timer = timers.values().next().value;
      if (timer) { timers.clear(); timer.callback(); }
      await flush();
    }, timers };
}

test('scheduled announcement waits for its start and dismissal is durable without a redisplay race', async t => {
  const f = fixture(t, starts - 1000);
  f.scheduler.start(); await flush();
  assert.equal(f.requests.length, 0);
  assert.equal([...f.timers.values()][0].delay, 1000);
  await f.tick(starts);
  assert.equal(f.requests.filter(request => request.operation === 'show').length, 1);
  f.respond('shown');
  const save = Promise.withResolvers<void>();
  f.blockSave(() => save.promise);
  f.respond('dismissed');
  f.scheduler.refresh(); await flush();
  assert.equal(f.requests.filter(request => request.operation === 'show').length, 1, 'DOM lifecycle must not reopen before storage commits');
  save.resolve(); await flush();
  assert.equal((f.values[ANNOUNCEMENT_DISMISSALS_KEY] as Record<string, number>)['update-1'], starts);
  f.scheduler.refresh(); await flush();
  assert.equal(f.requests.filter(request => request.operation === 'show').length, 1);
});

test('existing dialog defers the announcement and navigation closes without recording dismissal', async t => {
  const f = fixture(t);
  const native = f.dom.window.document.createElement('div'); native.setAttribute('role', 'dialog');
  f.dom.window.document.body.append(native);
  f.scheduler.start(); await flush();
  assert.equal(f.requests.length, 0);
  native.remove(); f.scheduler.refresh(); await flush(); f.respond('shown');
  f.dom.window.history.pushState({}, '', '/transcription/project');
  f.scheduler.refresh(); await flush();
  assert.equal(f.requests.at(-1)?.operation, 'close');
  assert.equal(f.values[ANNOUNCEMENT_DISMISSALS_KEY], undefined);
  f.dom.window.history.pushState({}, '', '/projects');
  f.scheduler.refresh(); await flush();
  assert.equal(f.requests.filter(request => request.operation === 'show').length, 2);
});

test('expiry closes an open popup without pretending that it was dismissed', async t => {
  const f = fixture(t); f.scheduler.start(); await flush(); f.respond('shown');
  await f.tick(Date.parse('2026-11-01T13:00:00Z'));
  assert.equal(f.requests.at(-1)?.operation, 'close');
  assert.equal(f.values[ANNOUNCEMENT_DISMISSALS_KEY], undefined);
  assert.equal(f.timers.size, 0);
});

test('missing native renderer retries instead of consuming the scheduled announcement', async t => {
  const f = fixture(t); f.scheduler.start(); await flush();
  f.respond('unavailable');
  await f.tick(starts + 1000);
  assert.equal(f.requests.filter(request => request.operation === 'show').length, 2);
  assert.equal(f.values[ANNOUNCEMENT_DISMISSALS_KEY], undefined);
  await f.tick(starts + 3000);
  assert.ok(f.requests.some(request => request.operation === 'close'), 'unacknowledged request is closed before retry');
});

for (const hiddenBy of ['attribute', 'css'] as const) {
  test(`the permanently mounted Gold overlay does not block announcements when hidden by ${hiddenBy}`, async t => {
    const f = fixture(t);
    const overlay = f.dom.window.document.createElement('div');
    overlay.id = 'babel-gold-drafting-overlay';
    if (hiddenBy === 'attribute') overlay.hidden = true;
    else overlay.style.display = 'none';
    f.dom.window.document.body.append(overlay);
    f.scheduler.start(); await flush();
    assert.equal(f.requests.filter(request => request.operation === 'show').length, 1);
    f.respond('shown');
    f.dom.window.history.pushState({}, '', '/transcription/test');
    f.scheduler.refresh(); await flush();
    overlay.hidden = false;
    overlay.style.display = 'block';
    f.dom.window.history.pushState({}, '', '/projects');
    f.scheduler.refresh(); await flush();
    assert.equal(f.requests.filter(request => request.operation === 'show').length, 1, 'visible Gold dialog still blocks a new popup');
  });
}

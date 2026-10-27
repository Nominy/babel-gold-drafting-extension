import test from 'node:test';
import assert from 'node:assert/strict';
import {
  type Announcement, UPDATE_ANNOUNCEMENT_SCHEMA, MAX_TIMEOUT_DELAY,
  UPDATE_ANNOUNCEMENT_REQUEST_EVENT, UPDATE_ANNOUNCEMENT_RESPONSE_EVENT,
  normalizeYouTubeVideoId, parseAnnouncementTimestamp, parseAnnouncement,
  parseAnnouncementConfig, isProjectsRoute, pickActiveAnnouncement, getAnnouncementDelay,
  parseAnnouncementRequest, parseAnnouncementResponse
} from '../src/core/update-announcement';

const videoId = 'aB0_-123456';
const start = '2026-11-01T12:00:00Z';
const end = '2026-11-02T12:00:00Z';
const startMs = Date.parse(start);
const endMs = Date.parse(end);
const announcement: Announcement = {
  id: 'release-a', title: 'Release explanation', description: 'What changed',
  youtubeVideoId: videoId, startsAt: start, endsAt: end
};
const config = (announcements: unknown[]) => ({ schema: UPDATE_ANNOUNCEMENT_SCHEMA, announcements });
const noDismissals = new Set<string>();


test('supported YouTube URLs normalize to an ID, never an arbitrary embed URL', () => {
  for (const input of [videoId, `https://youtube.com/watch?v=${videoId}`,
    `https://www.youtube.com/watch?t=12&v=${videoId}`, `https://youtu.be/${videoId}?t=4`,
    `https://youtube.com/embed/${videoId}`, `https://www.youtube.com/shorts/${videoId}/`,
    `https://youtube-nocookie.com/embed/${videoId}`, `https://www.youtube-nocookie.com/embed/${videoId}`]) {
    assert.equal(normalizeYouTubeVideoId(input), videoId, input);
  }
});

test('YouTube normalization rejects hostile origins, ambiguous paths, credentials and invalid IDs', () => {
  for (const input of [null, 42, '', 'too-short', `${videoId}x`,
    `http://youtube.com/watch?v=${videoId}`, `https://youtube.com.evil.test/watch?v=${videoId}`,
    `https://evil.test/youtube.com/watch?v=${videoId}`, `https://user@youtube.com/watch?v=${videoId}`,
    `https://youtube.com:443/watch?v=${videoId}`, `https://youtube.com:444/watch?v=${videoId}`,
    `https://youtube.com/watch?v=${videoId}&v=${videoId}`, `https://youtube.com/watch?v=short`,
    `https://youtube.com/watch/extra?v=${videoId}`, `https://youtu.be/${videoId}/extra`,
    `https://youtube-nocookie.com/watch?v=${videoId}`, `https://youtube.com/other/../watch?v=${videoId}`,
    `https://youtube.com/%65mbed/${videoId}`, `https://you%74ube.com/watch?v=${videoId}`,
    ` https://youtu.be/${videoId}`, `https://youtu.be/${videoId}\n`,
    `https://youtu.be/${videoId}?t=%0a`, `https://youtu.be/${videoId}#%7f`,
    `https://youtube.com\\@evil.test/watch?v=${videoId}`, `javascript:alert('${videoId}')`]) {
    assert.equal(normalizeYouTubeVideoId(input), null, String(input));
  }
});

test('timestamps require explicit timezone and strict calendar/time components', () => {
  assert.equal(parseAnnouncementTimestamp('2024-02-29T12:00:00Z'), Date.parse('2024-02-29T12:00:00Z'));
  assert.equal(parseAnnouncementTimestamp('2026-11-01T15:00:00+03:00'), startMs);
  assert.equal(parseAnnouncementTimestamp('2026-11-01T07:00:00-05:00'), startMs);
  assert.equal(parseAnnouncementTimestamp('2026-11-01T12:00:00.125Z'), startMs + 125);
  assert.equal(parseAnnouncementTimestamp('2026-11-01t12:00:00z'), startMs);
  for (const value of ['2026-11-01T12:00:00', '2026-11-01', '2026-02-29T12:00:00Z',
    '1900-02-29T12:00:00Z', '2026-04-31T12:00:00Z', '2026-00-01T12:00:00Z',
    '2026-13-01T12:00:00Z', '2026-11-00T12:00:00Z', '2026-11-01T24:00:00Z',
    '2026-11-01T12:60:00Z', '2026-11-01T12:00:60Z', '2026-11-01T12:00:00+24:00',
    '2026-11-01T12:00:00+03:60', '2026-11-01T12:00:00Zjunk']) {
    assert.equal(parseAnnouncementTimestamp(value), null, value);
  }
});

test('config rejects every malformed entry, invalid schema and duplicate ID without partial acceptance', () => {
  assert.deepEqual(parseAnnouncementConfig(JSON.stringify(config([announcement]))), config([announcement]));
  assert.equal(parseAnnouncement({ ...announcement, youtubeVideoId: `https://youtu.be/${videoId}` })?.youtubeVideoId, videoId);
  for (const input of [null, [], {}, '{', { ...config([]), schema: 'other' },
    { ...config([]), announcements: {} }, { ...config([]), extra: true },
    config([announcement, { ...announcement, id: 'second', endsAt: start }]),
    config([announcement, { ...announcement, id: 'second', endsAt: '2026-10-31T12:00:00Z' }]),
    config([announcement, { ...announcement, id: 'second', startsAt: '2026-02-30T12:00:00Z' }]),
    config([announcement, { ...announcement, id: 'second', endsAt: undefined }]),
    config([announcement, { ...announcement, id: 'second', title: 3 }]),
    config([announcement, { ...announcement, id: 'second', description: null }]),
    config([{ ...announcement, id: ' ' }]), config([{ ...announcement, id: ' leading' }]),
    config([{ ...announcement, html: '<script />' }]), config([announcement, announcement])]) {
    assert.throws(() => parseAnnouncementConfig(input), Error);
  }
  assert.throws(() => parseAnnouncementConfig(config([announcement, announcement])), /Duplicate announcement id/);
  assert.throws(() => parseAnnouncementConfig(config([announcement, null])), /index 1/);
  assert.equal(parseAnnouncement({ ...announcement, endsAt: null })?.endsAt, null);
  // A null video is a text-only instruction; an omitted key or an unsupported URL is still malformed.
  assert.equal(parseAnnouncement({ ...announcement, youtubeVideoId: null })?.youtubeVideoId, null);
  assert.equal(parseAnnouncement({ ...announcement, youtubeVideoId: undefined }), null);
  assert.equal(parseAnnouncement({ ...announcement, youtubeVideoId: '' }), null);
});

test('active interval includes start but excludes end and dismissed IDs', () => {
  assert.equal(pickActiveAnnouncement([announcement], startMs - 1, noDismissals, '/projects'), null);
  assert.equal(pickActiveAnnouncement([announcement], startMs, noDismissals, '/projects'), announcement);
  assert.equal(pickActiveAnnouncement([announcement], endMs - 1, noDismissals, '/projects'), announcement);
  assert.equal(pickActiveAnnouncement([announcement], endMs, noDismissals, '/projects'), null);
  assert.equal(pickActiveAnnouncement([announcement], startMs, new Set([announcement.id]), '/projects'), null);
  assert.equal(pickActiveAnnouncement([announcement], NaN, noDismissals, '/projects'), null);
  const unbounded = { ...announcement, endsAt: null };
  assert.equal(pickActiveAnnouncement([unbounded], endMs + 1, noDismissals, '/projects'), unbounded);
});

test('active picker is deterministic across ordering and timestamp offsets', () => {
  const older = { ...announcement, id: 'older', startsAt: '2026-10-31T12:00:00Z' };
  const b = { ...announcement, id: 'b' };
  const a = { ...announcement, id: 'a', startsAt: '2026-11-01T15:00:00+03:00' };
  for (const entries of [[older, b, a], [a, b, older], [b, older, a]]) {
    assert.equal(pickActiveAnnouncement(entries, startMs, noDismissals, '/projects'), a);
    assert.equal(pickActiveAnnouncement(entries, startMs, new Set(['a']), '/projects'), b);
  }
});

test('only exact Projects route is eligible; editors and lookalike routes never show', () => {
  assert.equal(isProjectsRoute('/projects'), true);
  for (const pathname of ['/', '/projects/', '/projects/123', '/projects/editor', '/editor',
    '/Projects', '/projects-old', '/projects?tab=all', 'https://example.test/projects']) {
    assert.equal(isProjectsRoute(pathname), false, pathname);
    assert.equal(pickActiveAnnouncement([announcement], startMs, noDismissals, pathname), null, pathname);
  }
});

test('next wakeup uses future boundaries and clamps long delays without zero-delay loops', () => {
  assert.equal(getAnnouncementDelay([announcement], startMs - 1, noDismissals), 1);
  assert.equal(getAnnouncementDelay([announcement], startMs, noDismissals), endMs - startMs);
  assert.equal(getAnnouncementDelay([announcement], endMs, noDismissals), null);
  assert.equal(getAnnouncementDelay([announcement], startMs - MAX_TIMEOUT_DELAY - 100, noDismissals), MAX_TIMEOUT_DELAY);
  assert.equal(getAnnouncementDelay([announcement], startMs - 0.25, noDismissals), 1);
  assert.equal(getAnnouncementDelay([announcement], startMs - 1, new Set([announcement.id])), null);
  assert.equal(getAnnouncementDelay([{ ...announcement, endsAt: null }], startMs, noDismissals), null);
  assert.equal(getAnnouncementDelay([], startMs, noDismissals), null);
  assert.equal(getAnnouncementDelay([announcement], Infinity, noDismissals), null);
});

test('bridge accepts only versioned JSON strings with validated payloads', () => {
  const request = { version: 1, requestId: 'preview-1', operation: 'show', announcement };
  assert.deepEqual(parseAnnouncementRequest(JSON.stringify(request)), request);
  const close = { version: 1, requestId: 'close-1', operation: 'close' };
  assert.deepEqual(parseAnnouncementRequest(JSON.stringify(close)), close);
  for (const value of [request, null, '', '{', JSON.stringify([]),
    JSON.stringify({ ...request, version: 2 }), JSON.stringify({ ...request, requestId: '' }),
    JSON.stringify({ ...request, operation: 'execute' }), JSON.stringify({ ...close, announcement }),
    JSON.stringify({ ...request, announcement: { ...announcement, youtubeVideoId: 'https://evil.test/video' } }),
    JSON.stringify({ ...request, script: 'alert(1)' })]) {
    assert.equal(parseAnnouncementRequest(value), null);
  }
  for (const status of ['shown', 'dismissed', 'unavailable', 'closed']) {
    const response = { version: 1, requestId: 'preview-1', status, reason: 'native dialog state' };
    assert.deepEqual(parseAnnouncementResponse(JSON.stringify(response)), response);
  }
  for (const value of [{ version: 1, requestId: 'x', status: 'unknown' },
    { version: 2, requestId: 'x', status: 'shown' }, { version: 1, requestId: '', status: 'shown' },
    { version: 1, requestId: 'x', status: 'shown', reason: {} },
    { version: 1, requestId: 'x', status: 'shown', execute: 'anything' }]) {
    assert.equal(parseAnnouncementResponse(JSON.stringify(value)), null);
  }
  assert.equal(parseAnnouncementResponse({ version: 1, requestId: 'x', status: 'shown' }), null);
  assert.equal(UPDATE_ANNOUNCEMENT_REQUEST_EVENT, 'babel-gold:update-announcement-request');
  assert.equal(UPDATE_ANNOUNCEMENT_RESPONSE_EVENT, 'babel-gold:update-announcement-response');
});

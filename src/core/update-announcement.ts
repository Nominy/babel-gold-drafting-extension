export const UPDATE_ANNOUNCEMENT_SCHEMA = 'babel-gold-update-announcements-v1' as const;
export const UPDATE_ANNOUNCEMENT_REQUEST_EVENT = 'babel-gold:update-announcement-request';
export const UPDATE_ANNOUNCEMENT_RESPONSE_EVENT = 'babel-gold:update-announcement-response';
export const MAX_TIMEOUT_DELAY = 2 ** 31 - 1;

export interface Announcement {
  id: string;
  title: string;
  description: string;
  /** null: a text-only instruction dialog. */
  youtubeVideoId: string | null;
  startsAt: string;
  endsAt: string | null;
}

export interface AnnouncementConfig {
  schema: typeof UPDATE_ANNOUNCEMENT_SCHEMA;
  announcements: Announcement[];
}

export type AnnouncementRequest =
  | { version: 1; requestId: string; operation: 'show'; announcement: Announcement }
  | { version: 1; requestId: string; operation: 'close' };

export interface AnnouncementResponse {
  version: 1;
  requestId: string;
  status: 'shown' | 'dismissed' | 'unavailable' | 'closed';
  reason?: string;
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

function hasOnlyKeys(value: object, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key));
}

function isText(value: unknown, maxLength: number, allowEmpty = false): value is string {
  return typeof value === 'string' && value.length <= maxLength
    && (allowEmpty || value.trim().length > 0) && !CONTROL_CHARACTERS.test(value);
}

/** Accept only a video ID or an HTTPS URL on the explicitly supported YouTube hosts. */
export function normalizeYouTubeVideoId(value: unknown): string | null {
  if (typeof value !== 'string' || /\s|\\/.test(value) || CONTROL_CHARACTERS.test(value)
    || /%(?:0[0-9a-f]|1[0-9a-f]|7f|8[0-9a-f]|9[0-9a-f])/i.test(value)) return null;
  if (VIDEO_ID.test(value)) return value;
  const match = /^https:\/\/([^/?#]+)(\/[^?#]*)?(?:\?[^#]*)?(?:#.*)?$/i.exec(value);
  if (!match) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.username || url.password || url.port || url.protocol !== 'https:') return null;
  // Compare the raw authority/path as well: URL parsing must not turn dot segments,
  // encoded hosts, userinfo or default ports into an otherwise accepted URL.
  if (match[1].toLowerCase() !== url.hostname || (match[2] || '/') !== url.pathname) return null;
  const host = url.hostname;
  let id: string | null = null;
  if (host === 'youtu.be') {
    const path = /^\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname);
    id = path?.[1] ?? null;
  } else if (host === 'youtube.com' || host === 'www.youtube.com') {
    if (url.pathname === '/watch') {
      const ids = url.searchParams.getAll('v');
      id = ids.length === 1 ? ids[0] : null;
    } else {
      id = /^\/(?:embed|shorts)\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname)?.[1] ?? null;
    }
  } else if (host === 'youtube-nocookie.com' || host === 'www.youtube-nocookie.com') {
    id = /^\/embed\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname)?.[1] ?? null;
  }
  return id !== null && VIDEO_ID.test(id) ? id : null;
}

/** RFC3339 with a real calendar date and an explicit timezone; leap seconds are unsupported. */
export function parseAnnouncementTimestamp(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/.exec(value);
  if (!match) return null;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, , offsetHour, offsetMinute] = match;
  const year = Number(yearText), month = Number(monthText), day = Number(dayText);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1]
    || Number(hourText) > 23 || Number(minuteText) > 59 || Number(secondText) > 59
    || (offsetHour !== undefined && (Number(offsetHour) > 23 || Number(offsetMinute) > 59))) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

export function parseAnnouncement(value: unknown): Announcement | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || !('id' in value) || !('title' in value) || !('description' in value)
    || !('youtubeVideoId' in value) || !('startsAt' in value) || !('endsAt' in value)
    || !hasOnlyKeys(value, ['id', 'title', 'description', 'youtubeVideoId', 'startsAt', 'endsAt'])) return null;
  if (!isText(value.id, 128) || value.id !== value.id.trim() || !isText(value.title, 200)
    || !isText(value.description, 4000, true)) return null;
  const youtubeVideoId = value.youtubeVideoId === null ? null : normalizeYouTubeVideoId(value.youtubeVideoId);
  const start = parseAnnouncementTimestamp(value.startsAt);
  const end = value.endsAt === null ? null : parseAnnouncementTimestamp(value.endsAt);
  if ((value.youtubeVideoId !== null && youtubeVideoId === null) || start === null
    || (value.endsAt !== null && (end === null || end <= start))) return null;
  return {
    id: value.id, title: value.title, description: value.description, youtubeVideoId,
    startsAt: value.startsAt as string, endsAt: value.endsAt as string | null
  };
}

/** Fail the entire release configuration rather than quietly accepting a partial schedule. */
export function parseAnnouncementConfig(input: unknown): AnnouncementConfig {
  let value = input;
  if (typeof input === 'string') {
    try { value = JSON.parse(input); } catch { throw new Error('Announcement configuration is not valid JSON.'); }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || !hasOnlyKeys(value, ['schema', 'announcements']) || !('schema' in value) || !('announcements' in value)
    || value.schema !== UPDATE_ANNOUNCEMENT_SCHEMA || !Array.isArray(value.announcements)) {
    throw new Error(`Announcement configuration requires schema "${UPDATE_ANNOUNCEMENT_SCHEMA}" and an announcements array.`);
  }
  const announcements: Announcement[] = [];
  const ids = new Set<string>();
  for (let index = 0; index < value.announcements.length; index++) {
    const announcement = parseAnnouncement(value.announcements[index]);
    if (!announcement) throw new Error(`Invalid announcement at index ${index}: expected text fields, a supported YouTube video, explicit-timezone calendar dates, and endsAt later than startsAt (or null).`);
    if (ids.has(announcement.id)) throw new Error(`Duplicate announcement id "${announcement.id}" at index ${index}.`);
    ids.add(announcement.id);
    announcements.push(announcement);
  }
  return { schema: UPDATE_ANNOUNCEMENT_SCHEMA, announcements };
}

export function isProjectsRoute(pathname: string): boolean {
  return pathname === '/projects';
}

/** The most recently started active announcement wins; equal starts use ascending ID. */
export function pickActiveAnnouncement(
  entries: readonly Announcement[], now: number, dismissedIds: ReadonlySet<string>, pathname: string
): Announcement | null {
  if (!isProjectsRoute(pathname) || !Number.isFinite(now)) return null;
  let selected: Announcement | null = null;
  let selectedStart = -Infinity;
  for (const entry of entries) {
    if (dismissedIds.has(entry.id)) continue;
    const start = parseAnnouncementTimestamp(entry.startsAt);
    const end = entry.endsAt === null ? null : parseAnnouncementTimestamp(entry.endsAt);
    if (start === null || now < start || (entry.endsAt !== null && (end === null || now >= end))) continue;
    if (start > selectedStart || (start === selectedStart && selected !== null && entry.id < selected.id)) {
      selected = entry;
      selectedStart = start;
    }
  }
  return selected;
}

/** Re-evaluate after this bounded delay; distant boundaries never overflow setTimeout. */
export function getAnnouncementDelay(
  entries: readonly Announcement[], now: number, dismissedIds: ReadonlySet<string>
): number | null {
  if (!Number.isFinite(now)) return null;
  let next = Infinity;
  for (const entry of entries) {
    if (dismissedIds.has(entry.id)) continue;
    for (const boundary of [entry.startsAt, entry.endsAt]) {
      const time = parseAnnouncementTimestamp(boundary);
      if (time !== null && time > now && time < next) next = time;
    }
  }
  return next === Infinity ? null : Math.min(MAX_TIMEOUT_DELAY, Math.max(1, Math.ceil(next - now)));
}

function parseEventDetail(detail: unknown): Record<string, unknown> | null {
  if (typeof detail !== 'string') return null;
  try {
    const value: unknown = JSON.parse(detail);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown> : null;
  } catch { return null; }
}

export function parseAnnouncementRequest(detail: unknown): AnnouncementRequest | null {
  const value = parseEventDetail(detail);
  if (!value || value.version !== 1 || !isText(value.requestId, 128)) return null;
  if (value.operation === 'close' && hasOnlyKeys(value, ['version', 'requestId', 'operation'])) {
    return { version: 1, requestId: value.requestId, operation: 'close' };
  }
  if (value.operation !== 'show' || !hasOnlyKeys(value, ['version', 'requestId', 'operation', 'announcement'])) return null;
  const announcement = parseAnnouncement(value.announcement);
  return announcement ? { version: 1, requestId: value.requestId, operation: 'show', announcement } : null;
}

export function parseAnnouncementResponse(detail: unknown): AnnouncementResponse | null {
  const value = parseEventDetail(detail);
  if (!value || value.version !== 1 || !isText(value.requestId, 128)
    || !hasOnlyKeys(value, ['version', 'requestId', 'status', 'reason'])
    || !['shown', 'dismissed', 'unavailable', 'closed'].includes(value.status as string)
    || (value.reason !== undefined && !isText(value.reason, 1000))) return null;
  return {
    version: 1, requestId: value.requestId, status: value.status as AnnouncementResponse['status'],
    ...(value.reason === undefined ? {} : { reason: value.reason as string })
  };
}

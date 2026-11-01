import { readBabelEditorState } from '@nominy/babel-babel-runtime';
import { registerTranscriptBridge } from './transcript-bridge';
import { registerErrorTaskNativeBridge } from './error-task-native';
import {
  AUDIO_ENABLE_CAPTURE_MESSAGE_TYPE,
  AUDIO_FLUSH_COMPLETE_MESSAGE_TYPE,
  AUDIO_FLUSH_REQUEST_MESSAGE_TYPE,
  AUDIO_RESPONSE_MESSAGE_TYPE,
  AUDIO_SOURCE_MESSAGE_TYPE,
  MAX_AUDIO_CAPTURE_BYTES,
  PAGE_TASK_ID_ATTRIBUTE,
  PAGE_RECORDING_LANES_ATTRIBUTE,
  PAGE_TASK_ID_REQUEST_MESSAGE_TYPE,
  PAGE_TASK_ID_RESPONSE_MESSAGE_TYPE,
  type AudioSourceMessage,
  type AudioResponseMessage,
  type PageTaskIdResponseMessage
} from '../core/audio-intercept-protocol';
import { isLikelyAudioSource } from '../core/audio-url';

registerTranscriptBridge();
registerErrorTaskNativeBridge();

declare global {
  interface Window {
    __babelGoldDraftingAudioInterceptorInstalled?: boolean;
  }
}

const MAX_STORED_RESPONSES = 8;

type StoredAudioResponse = Omit<AudioResponseMessage, 'type'>;
type TrackMapping = Pick<AudioResponseMessage, 'trackId' | 'speakerKey' | 'trackLabel'>;

// Each capture keeps the editor task it was fetched under: a flush replays it
// only to that task, or when the current editor maps its URL to a lane.
const storedResponses: Array<{ record: StoredAudioResponse; reviewActionId: string }> = [];
// Response bodies still being read; a flush completes only after they post.
const pendingCaptures = new Set<Promise<void>>();

function toAbsoluteUrl(url: string): string {
  try {
    return new URL(url, window.location.href).toString();
  } catch {
    return url;
  }
}

function getRequestUrl(input: RequestInfo | URL): string {
  if (input instanceof Request) {
    return input.url;
  }
  return toAbsoluteUrl(String(input));
}

function publishCurrentPageIdentity(): string {
  const state = readBabelEditorState();
  const reviewActionId = state?.reviewActionId || '';
  const root = document.documentElement;
  if (reviewActionId) {
    root.setAttribute(PAGE_TASK_ID_ATTRIBUTE, reviewActionId);
    root.setAttribute(PAGE_RECORDING_LANES_ATTRIBUTE, JSON.stringify({
      reviewActionId,
      tracks: state!.tracks.map(({ id, label }) => ({ id, label }))
    }));
  } else {
    root.removeAttribute(PAGE_TASK_ID_ATTRIBUTE);
    root.removeAttribute(PAGE_RECORDING_LANES_ATTRIBUTE);
  }
  return reviewActionId;
}

function collectEditorAudioMappings(): Map<string, TrackMapping> {
  const mappings = new Map<string, TrackMapping>();
  for (const track of readBabelEditorState()?.tracks || []) {
    if (!track.audioUrl) continue;
    mappings.set(toAbsoluteUrl(track.audioUrl), { trackId: track.id, speakerKey: track.id, trackLabel: track.label });
  }
  return mappings;
}

function postAudioSources(mappings = collectEditorAudioMappings()): void {
  for (const [url, mapping] of mappings.entries()) {
    window.postMessage(
      {
        type: AUDIO_SOURCE_MESSAGE_TYPE,
        url,
        ...mapping,
        mimeType: 'application/octet-stream',
        discoveredAt: Date.now()
      } satisfies AudioSourceMessage,
      '*'
    );
  }
}

// Called once when the bytes are captured and again on every flush, because a
// lane can be registered after its audio was fetched. Presigned URLs rotate on
// live, so a URL miss says nothing about the lane: keep the mapping that
// was recorded at capture time.
function enrichAudioRecord(record: StoredAudioResponse, mappings = collectEditorAudioMappings()): StoredAudioResponse {
  const mapping = mappings.get(toAbsoluteUrl(record.url));
  return mapping ? { ...record, ...mapping } : record;
}

function postAudioResponse(record: StoredAudioResponse): void {
  window.postMessage({ type: AUDIO_RESPONSE_MESSAGE_TYPE, ...record } satisfies AudioResponseMessage, '*');
}

// Stored buffers are owned by this script and never mutated. postMessage's
// structured clone already isolates every receiver, so no pre-copy is needed.
function captureArrayBuffer(args: {
  url: string;
  mimeType: string;
  bytes: ArrayBuffer;
  /** The page owns and may mutate or transfer this buffer, so keep a private copy. */
  pageOwned?: boolean;
}): void {
  if (!args.bytes.byteLength || args.bytes.byteLength > MAX_AUDIO_CAPTURE_BYTES) {
    return;
  }

  const record = enrichAudioRecord({
    url: args.url,
    mimeType: args.mimeType || 'application/octet-stream',
    capturedAt: Date.now(),
    bytes: args.pageOwned ? args.bytes.slice(0) : args.bytes
  });
  storedResponses.push({ record, reviewActionId: readBabelEditorState()?.reviewActionId || '' });
  while (storedResponses.length > MAX_STORED_RESPONSES) {
    storedResponses.shift();
  }
  postAudioResponse(record);
}

function trackCapture(read: Promise<void>): void {
  const pending = read.catch(() => undefined).finally(() => pendingCaptures.delete(pending));
  pendingCaptures.add(pending);
}

/**
 * A 206 body is a whole lane recording only when its Content-Range spans the
 * entire resource; a fragment would otherwise displace the lane's full source.
 * A CORS-hidden Content-Range cannot be judged, so such a response is kept.
 */
function isPartialContent(status: number, contentRange: string | null, byteLength?: number): boolean {
  if (status !== 206 || contentRange === null) return false;
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(contentRange.trim());
  if (!match) return true;
  const [start, end, total] = match.slice(1).map(Number);
  return start !== 0 || end !== total - 1 || (byteLength !== undefined && byteLength < total);
}

function captureFetchResponse(response: Response, requestUrl: string): void {
  const url = response.url || requestUrl;
  const mimeType = response.headers.get('content-type') || '';
  const contentRange = response.headers.get('content-range');
  if (!response.ok || !isLikelyAudioSource(url, mimeType) || isPartialContent(response.status, contentRange)) {
    return;
  }

  const contentLength = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_AUDIO_CAPTURE_BYTES) {
    return;
  }

  trackCapture(response
    .clone()
    .arrayBuffer()
    .then((bytes) => {
      if (!isPartialContent(response.status, contentRange, bytes.byteLength)) captureArrayBuffer({ url, mimeType, bytes });
    }));
}

function installFetchInterceptor(): void {
  const originalFetch = window.fetch;
  if (typeof originalFetch !== 'function') {
    return;
  }

  window.fetch = function interceptedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const requestUrl = getRequestUrl(input);
    return originalFetch.call(this, input, init).then((response) => {
      captureFetchResponse(response, requestUrl);
      return response;
    });
  };
}

function installXhrInterceptor(): void {
  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  const requestUrls = new WeakMap<XMLHttpRequest, string>();
  // One persistent listener per XHR: a reused object's aborted or failed sends never fire
  // `load`, so a listener per send would accumulate and repeat the next capture.
  const observed = new WeakSet<XMLHttpRequest>();

  XMLHttpRequest.prototype.open = function interceptedOpen(
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null
  ): void {
    requestUrls.set(this, toAbsoluteUrl(String(url)));
    return originalOpen.call(this, method, url, async ?? true, username ?? undefined, password ?? undefined);
  };

  XMLHttpRequest.prototype.send = function interceptedSend(body?: Document | XMLHttpRequestBodyInit | null): void {
    if (!observed.has(this)) {
      observed.add(this);
      this.addEventListener('load', () => {
        const url = this.responseURL || requestUrls.get(this) || '';
        const mimeType = this.getResponseHeader('content-type') || '';
        const contentRange = this.getResponseHeader('content-range');
        if (this.status < 200 || this.status >= 300 || !isLikelyAudioSource(url, mimeType) ||
            isPartialContent(this.status, contentRange)) {
          return;
        }

        if (this.response instanceof Blob) {
          const status = this.status;
          trackCapture(this.response
            .arrayBuffer()
            .then((bytes) => {
              if (!isPartialContent(status, contentRange, bytes.byteLength)) captureArrayBuffer({ url, mimeType, bytes });
            }));
        } else if (this.response instanceof ArrayBuffer) {
          if (isPartialContent(this.status, contentRange, this.response.byteLength)) return;
          captureArrayBuffer({ url, mimeType, bytes: this.response, pageOwned: true });
        }
      });
    }
    return originalSend.call(this, body);
  };
}

function installFlushHandler(): void {
  window.addEventListener('message', (event) => {
    if (event.source !== window) {
      return;
    }
    if (event.data?.type === PAGE_TASK_ID_REQUEST_MESSAGE_TYPE && typeof event.data.requestId === 'string') {
      const reviewActionId = publishCurrentPageIdentity();
      window.postMessage({
        type: PAGE_TASK_ID_RESPONSE_MESSAGE_TYPE,
        requestId: event.data.requestId,
        reviewActionId
      } satisfies PageTaskIdResponseMessage, '*');
      return;
    }
    if (event.data?.type !== AUDIO_FLUSH_REQUEST_MESSAGE_TYPE) {
      return;
    }
    const mappings = collectEditorAudioMappings();
    postAudioSources(mappings);
    const reviewActionId = readBabelEditorState()?.reviewActionId || '';
    for (const stored of storedResponses) {
      stored.record = enrichAudioRecord(stored.record, mappings);
      // A previous task's audio must not stand in for a task whose lanes are not loaded yet.
      if (stored.reviewActionId && stored.reviewActionId !== reviewActionId &&
          !mappings.has(toAbsoluteUrl(stored.record.url))) continue;
      postAudioResponse(stored.record);
    }
    const requestId = event.data.requestId;
    if (typeof requestId !== 'string') return;
    const complete = () => window.postMessage({ type: AUDIO_FLUSH_COMPLETE_MESSAGE_TYPE, requestId }, '*');
    if (pendingCaptures.size) void Promise.allSettled(pendingCaptures).then(complete);
    else complete();
  });
}

function installAudioInterceptor(): void {
  if (window.__babelGoldDraftingAudioInterceptorInstalled) {
    postAudioSources();
    return;
  }

  window.__babelGoldDraftingAudioInterceptorInstalled = true;
  installFetchInterceptor();
  installXhrInterceptor();
  installFlushHandler();
}

window.addEventListener('message', (event) => {
  if (event.source === window && event.data?.type === AUDIO_ENABLE_CAPTURE_MESSAGE_TYPE) {
    installAudioInterceptor();
  }
});

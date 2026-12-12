// Edit analytics (development builds only), MAIN world: answers the content script's request for the playback
// position from Babel's own waveform (the page has no <audio> element to read it from). Read-only.
import { readBabelPlaybackBindings } from '@nominy/babel-babel-runtime';
import { EDIT_ANALYTICS_PLAYBACK_REQUEST_EVENT, EDIT_ANALYTICS_PLAYBACK_RESPONSE_EVENT } from '../core/edit-analytics-protocol';

declare const __BABEL_PRIVATE_VALIDATION_BUILD__: boolean | undefined;
// The build flag is read directly: this MAIN-world script must not load the extension's settings module.
const IS_PRIVATE_VALIDATION_BUILD = typeof __BABEL_PRIVATE_VALIDATION_BUILD__ === 'boolean' && __BABEL_PRIVATE_VALIDATION_BUILD__;

export function registerEditAnalyticsNativeBridge(documentRef: Document = document): void {
  if (!IS_PRIVATE_VALIDATION_BUILD) return;
  documentRef.addEventListener(EDIT_ANALYTICS_PLAYBACK_REQUEST_EVENT, (request: Event) => {
    const requestId = (request as CustomEvent<unknown>).detail;
    if (typeof requestId !== 'string') return;
    let playback: { seconds: number | null; playing: boolean | null; rate: number | null } = { seconds: null, playing: null, rate: null };
    try {
      // As Helper reads it (native-playback-events.ts): the first waveform's clock; playing when any lane plays.
      const waves = readBabelPlaybackBindings(documentRef)?.waves ?? [], wave = waves[0];
      if (wave) {
        const seconds = wave.getCurrentTime(), rate = wave.getPlaybackRate();
        playback = { seconds: Number.isFinite(seconds) ? Math.round(seconds * 1000) / 1000 : null,
          playing: waves.some(item => item.isPlaying()), rate: Number.isFinite(rate) && rate > 0 ? rate : null };
      }
    } catch (_error) {
      // The editor is between tasks; the position is unknown for this event.
    }
    const response = documentRef.createEvent('CustomEvent');
    // A string crosses the isolated/MAIN world boundary (see transcript-protocol.ts).
    response.initCustomEvent(EDIT_ANALYTICS_PLAYBACK_RESPONSE_EVENT, false, false, JSON.stringify({ requestId, ...playback }));
    documentRef.dispatchEvent(response);
  });
}

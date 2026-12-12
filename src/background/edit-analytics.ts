// Edit analytics (development builds only): posts the content script's events to the collector on this machine.
// The content side registers only in private validation builds, so store builds never send this message.
import { EDIT_ANALYTICS_URL, isEditAnalyticsMessage } from '../core/edit-analytics-protocol';
import { IS_PRIVATE_VALIDATION_BUILD } from '../core/settings';

const runtime = globalThis.chrome?.runtime;
if (IS_PRIVATE_VALIDATION_BUILD && runtime?.onMessage?.addListener) {
  runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
    if (!isEditAnalyticsMessage(message)) return false;
    fetch(EDIT_ANALYTICS_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ events: message.events }) })
      .then(response => sendResponse({ ok: response.ok }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  });
}

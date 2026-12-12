import { DraftingOverlayController } from './overlay';
import { publishGoldDraftingExtensionId, registerAiBrokerContentHandler } from './ai-broker-content';
import { GOLD_DRAFTING_VERSION_ATTRIBUTE, registerDomLifecycle } from '@nominy/babel-babel-runtime';
import { enableL0TimingAudioCapture, registerL0TimingService } from './l0-timing-service';
import { refreshPageTaskIdentity } from './page-task-identity';
import { ensureLocalModelSuggestionMounted, maybeShowLocalModelSuggestion } from './local-model-suggestion';
import { registerErrorTaskContent } from './error-task-content';
import { registerUpdateAnnouncements } from './update-announcements';
import { registerEditAnalytics } from './edit-analytics';

declare global {
  interface Window {
    __babelGoldDraftingInstalled?: boolean;
  }
}

function boot(): void {
  if (window.__babelGoldDraftingInstalled) {
    return;
  }

  window.__babelGoldDraftingInstalled = true;
  document.documentElement.setAttribute(GOLD_DRAFTING_VERSION_ATTRIBUTE, chrome.runtime.getManifest().version);
  publishGoldDraftingExtensionId();
  registerAiBrokerContentHandler();
  registerErrorTaskContent();
  registerEditAnalytics();
  const announcements = registerUpdateAnnouncements();
  const timingService = registerL0TimingService();
  const controller = new DraftingOverlayController();
  controller.mount();
  void maybeShowLocalModelSuggestion();
  registerDomLifecycle(() => {
    announcements.refresh();
    controller.ensureMagicButton();
    void ensureLocalModelSuggestionMounted();
    void refreshPageTaskIdentity().then(() => timingService.onLifecycleOpportunity());
  });
}


enableL0TimingAudioCapture();

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}

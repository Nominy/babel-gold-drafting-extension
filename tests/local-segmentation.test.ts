import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldRunGoldLlmAfterL0 } from '../src/content/overlay';
import { DEFAULT_SETTINGS } from '../src/core/settings';


test('LLM refinement requires its explicit opt-in independently of execution location and saved key', () => {
  for (const executionLocation of ['local', 'remote'] as const) {
    for (const openRouterApiKey of ['', 'key']) {
      assert.equal(shouldRunGoldLlmAfterL0({ ...DEFAULT_SETTINGS, executionLocation, openRouterApiKey }), false);
      assert.equal(shouldRunGoldLlmAfterL0({
        ...DEFAULT_SETTINGS, executionLocation, openRouterApiKey, llmRefinementEnabled: true
      }), true);
    }
  }
});


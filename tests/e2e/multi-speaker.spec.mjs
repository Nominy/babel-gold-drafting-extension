import { test, expect } from '@nominy/babel-extension-e2e/test';
import { TEXT as ROW, readTexts as values } from '@nominy/babel-extension-e2e/native-helpers';

const WAND = '#babel-gold-drafting-magic-button';
const STATUS = '#babel-gold-drafting-overlay .bgd-status';
test.use({ extensions: ['helper', 'gold'] });

// Speaker 3 talks across the task but has no transcript rows yet.
async function threeSpeakerTask(babel, page, audio = {}) {
  await babel.setExtensionSettings('gold', {
    executionLocation: 'remote', backendBaseUrl: babel.apiURL, l0CustomBaseUrl: babel.apiURL,
    openRouterApiKey: 'e2e-non-secret-admission-key', audioInputEnabled: false, llmRefinementEnabled: false,
  });
  const full = await babel.reset('baseline', { speakerCount: 3 });
  const state = await babel.reset('baseline', { speakerCount: 3,
    action: { annotations: full.action.annotations.filter((row) => row.processedRecordingId !== 'speaker-3') },
    audio: { voicedWindows: { 'speaker-3': [[0.3, 2.9], [4.2, 6.8], [7.4, 9.6], [10.2, 11.8]] }, ...audio } });
  await expect(page.locator(ROW)).toHaveCount(state.action.annotations.length);
}

test('a speaker with no rows yet is timed and drafted with the other two', async ({ page, babel }) => {
  await threeSpeakerTask(babel, page);
  await page.locator(WAND).click();
  await expect(page.locator(STATUS)).toContainText('3+ speakers: each speaker is timed on their own. Draft ready', { timeout: 60_000 });
  const upload = (await babel.state()).calls.find((call) => call.path === '/v1/e2e/transcribe' && call.outcome === 'success');
  expect(upload.body.tracks.map((track) => track.lane)).toEqual(['speaker-1', 'speaker-2', 'speaker-3']);
  expect(upload.body.multiPeer).toBe('silent');
  await expect.poll(async () => (await babel.state()).action.annotations.filter((row) => row.processedRecordingId === 'speaker-3').length)
    .toBeGreaterThan(0);
});

test('a speaker whose audio was not captured is named instead of silently skipped', async ({ page, babel }) => {
  await threeSpeakerTask(babel, page, { laneCount: 2 });
  await page.locator(WAND).click();
  await expect(page.locator(STATUS)).toContainText('Not drafted (no audio captured): Speaker 3', { timeout: 60_000 });
  expect((await values(page)).length).toBeGreaterThan(0);
});

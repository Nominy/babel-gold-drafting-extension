import { test, expect } from '@nominy/babel-extension-e2e/test'
import { TEXT as ROW, editText, readTexts as texts, saved } from '@nominy/babel-extension-e2e/native-helpers';
import { expectNativeTexts } from './native-transcript.mjs';

const WAND = '#babel-gold-drafting-magic-button';
const STATUS = '#babel-gold-drafting-overlay .bgd-status';
const PANEL = '.bgd-timing-hover-panel';
const TIMING = '/v1/e2e/transcribe';
const REMOTE_DRAFT = '/v1/e2e/draft';
const LOOKUP = '/v1/e2e/timing/lookup';
const QUEUE = '/v1/e2e/queue/';
const remoteDrafts = (state) => state.calls.filter((call) => call.path === REMOTE_DRAFT);
const remoteDraft = (state) => remoteDrafts(state).findLast((call) => call.outcome === 'success');
const nativeAnnotations = (page) => page.evaluate(() => window.__BABEL_E2E__.snapshot().annotations);
const byAnnotationTime = (left, right) => left.startTimeInSeconds - right.startTimeInSeconds
  || left.endTimeInSeconds - right.endTimeInSeconds || left.id.localeCompare(right.id);
const annotationData = (rows) => rows.slice().sort(byAnnotationTime).map(({
  id, content, processedRecordingId, startTimeInSeconds, endTimeInSeconds
}) => ({ id, content, processedRecordingId, startTimeInSeconds, endTimeInSeconds }));
function speechAudio(babel) {
  if (babel.ai === 'placeholder') return {};
  expect(babel.hasSpeechFixtures, 'Real L0 success requires --speech-fixtures=DIR; synthetic tones are not speech.').toBe(true);
  return { audio: { fixture: 'speech' } };
}

async function configure(page, babel, settings = {}, overrides = {}) {
  await babel.setExtensionSettings('gold', {
    executionLocation: 'remote',
    backendBaseUrl: babel.apiURL, l0CustomBaseUrl: babel.apiURL,
    openRouterApiKey: 'e2e-non-secret-admission-key',
    llmRefinementEnabled: false, ...settings,
  });
  const state = await babel.reset('baseline', overrides);
  await expect(page.locator(ROW)).toHaveCount(state.action.annotations.length);
  await expect(page.locator(WAND)).toBeVisible();
  return state;
}

// Gold drafts only through Babel Helper's native replacement consumer: without Helper it says so and uploads nothing.
test.describe('Gold without Babel Helper', () => {
  test.use({ extensions: ['gold'] });

  test('drafting reports that Gold needs Babel Helper and preserves every native row without drafting', async ({ page, context, babel }) => {
    let draftRequests = 0;
    context.on('request', (request) => {
      if (request.url().includes(REMOTE_DRAFT)) draftRequests += 1;
    });
    await configure(page, babel);
    const original = annotationData(await nativeAnnotations(page));
    await page.locator(WAND).click();
    await expect(page.locator(`${STATUS}[data-error="true"]`))
      .toContainText('Gold Drafting needs Babel Helper. Install or enable it, then reload this task.');
    await expect(page.locator(WAND)).toBeEnabled();
    expect(draftRequests).toBe(0);
    expect(annotationData(await nativeAnnotations(page))).toEqual(original);
    await expect(page.getByRole('button', { name: 'Apply draft', exact: true })).toBeDisabled();
    const state = await babel.state();
    expect(remoteDrafts(state)).toEqual([]);
    expect(state.calls.filter((call) => call.path.startsWith('/api/draft/'))).toEqual([]);
  });
});

test.describe('Gold and Helper Remote GPU integration', () => {
  test.use({ extensions: ['helper', 'gold'] });

  test('Remote GPU drafting creates and saves native segments from shared timing with an empty transcript @local-engine', async ({ page, babel }) => {
    if (babel.ai !== 'placeholder') test.setTimeout(180_000);
    await configure(page, babel, {}, { ...speechAudio(babel), action: { annotations: [] } });
    await expect(page.locator(ROW)).toHaveCount(0);
    await page.locator(WAND).click();
    await expect(page.locator(STATUS)).toContainText('Draft ready:', {
      timeout: babel.ai === 'placeholder' ? 60_000 : 150_000,
    });
    const state = await babel.state();
    const generated = remoteDraft(state).response.rows;
    expect(generated.length).toBeGreaterThan(0);
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    const annotations = await nativeAnnotations(page);
    expect(annotations).toHaveLength(generated.length);
    expect(annotations.map(row => row.content).sort()).toEqual(generated.map(row => row.text).sort());
    expect(annotations.every(row => row.startTimeInSeconds < row.endTimeInSeconds)).toBe(true);
    expect(state.calls.filter(call => call.path.startsWith('/api/draft/'))).toEqual([]);
    await saved(page, babel);
    await expect.poll(async () => annotationData((await babel.state()).action.annotations)).toEqual(annotationData(annotations));
    await page.reload();
    await expectNativeTexts(page, generated.map(row => row.text), { sorted: true });
  });

  test('Remote GPU LLM rows replace native rows and timings after one Original audio re-send, without refinement @local-engine', async ({ page, babel }) => {
    if (babel.ai !== 'placeholder') test.setTimeout(180_000);
    await page.addInitScript(() => {
      window.__goldL0Replacements = [];
      window.addEventListener('message', (event) => {
        if (event.source === window && event.data?.type === 'babel-gold-drafting:l0-replace-response'
          && event.data.version === 1 && event.data.ok === true) {
          window.__goldL0Replacements.push(event.data);
        }
      });
    });
    await configure(page, babel, {}, speechAudio(babel));
    const original = await texts(page);
    const originalIds = (await nativeAnnotations(page)).map((row) => row.id);
    await page.locator(WAND).click();
    await expect(page.locator(STATUS)).toContainText('Draft ready:', { timeout: babel.ai === 'placeholder' ? 60_000 : 150_000 });
    await expect(page.locator(STATUS)).not.toContainText('Refining');
    const state = await babel.state();
    // Drafting is LLM row text only: the server asks once for the task's Original audio, which Gold re-sends.
    const [requested, replacement, ...rest] = remoteDrafts(state);
    expect(rest).toEqual([]);
    expect(requested.body).toEqual({ taskId: replacement.body.taskId, text: 'llm' });
    expect(requested.files).toEqual([]);
    expect(requested.error).toMatchObject({ status: 428, code: 'original-audio-required' });
    expect(replacement.outcome).toBe('success');
    expect(replacement.body.text).toBe('llm');
    expect(replacement.body.tracks.map((track) => track.lane).sort()).toEqual(['speaker-1', 'speaker-2']);
    expect(replacement.files).toHaveLength(2);
    const timing = state.calls.find((call) => call.path === TIMING && call.outcome === 'success');
    expect(replacement.files.map((file) => file.size).sort()).toEqual(timing.files.map((file) => file.size).sort());
    expect(replacement.response.models.e2e).toMatchObject({ audio: 'original', llm: true });
    expect(replacement.response.models.execution).toMatchObject({ provider: 'webgpu', observedNeuralCpuFallback: false });
    expect(timing.response.models.e2e).toMatchObject({ audio: 'original', llm: false });
    expect(state.calls.filter((call) => call.path.startsWith('/api/draft/'))).toEqual([]);
    if (babel.ai === 'placeholder') await expect.poll(() => texts(page)).not.toEqual(original);
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    const annotations = await nativeAnnotations(page);
    expect(annotations.every((row) => !originalIds.includes(row.id))).toBe(true);
    const replaced = await page.evaluate(() => window.__goldL0Replacements.at(-1));
    expect(replaced).toBeDefined();
    expect(annotations).toHaveLength(replacement.response.rows.length);
    for (const generated of replacement.response.rows) {
      const mapping = replaced.created.find((row) => row.id === generated.id);
      expect(mapping).toBeDefined();
      const created = annotations.find((row) => row.id === mapping.annotationId);
      expect(created).toBeDefined();
      expect(created.content).toBe(generated.text);
      expect(created.startTimeInSeconds).toBeCloseTo(generated.startSeconds, 2);
      expect(created.endTimeInSeconds).toBeCloseTo(generated.endSeconds, 2);
    }
    await saved(page, babel);
    // Native Save and autosave must both persist the replacement state.
    await expect.poll(async () => annotationData((await babel.state()).action.annotations))
      .toEqual(annotationData(annotations));
    expect(annotations.every((row) => Number.isFinite(row.startTimeInSeconds) && row.startTimeInSeconds < row.endTimeInSeconds)).toBe(true);
    expect(new Set(annotations.map((row) => row.id)).size).toBe(annotations.length);
    expect(new Set(annotations.map((row) => row.processedRecordingId))).toEqual(new Set(['speaker-1', 'speaker-2']));
    await page.reload();
    await expect.poll(() => page.evaluate(() => window.__BABEL_E2E__?.snapshot().ready === true)).toBe(true);
    await expect.poll(async () => annotationData(await nativeAnnotations(page))).toEqual(annotationData(annotations));
    await expectNativeTexts(page, annotations.map((row) => row.content), { sorted: true });
  });

  // Babel delivers a digit-only segment text as a JSON number (content 11): it reads as "11",
  // so Gold's expected snapshot matches Helper's and the replacement deletes it like any other row.
  test('Remote GPU draft replaces a transcript whose segment content Babel delivers as a JSON number @local-engine', async ({ page, babel }) => {
    if (babel.ai !== 'placeholder') test.setTimeout(180_000);
    const { action } = await babel.state();
    const annotations = action.annotations.map((row, index) => index === 1 ? { ...row, content: 11 } : row);
    await configure(page, babel, {}, { ...speechAudio(babel), action: { annotations } });
    const before = await nativeAnnotations(page);
    expect(before.find((row) => row.id === annotations[1].id).content).toBe(11);
    await page.locator(WAND).click();
    await expect(page.locator(STATUS)).toContainText('Draft ready:', { timeout: babel.ai === 'placeholder' ? 60_000 : 150_000 });
    await expect(page.locator(STATUS)).not.toContainText(/no editable transcript text|transcript changed|Couldn’t insert/);
    const generated = remoteDraft(await babel.state()).response.rows;
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    const after = await nativeAnnotations(page);
    expect(after.every((row) => !before.some((original) => original.id === row.id))).toBe(true);
    expect(after.map((row) => row.content).sort()).toEqual(generated.map((row) => row.text).sort());
    await saved(page, babel);
    await expect.poll(async () => annotationData((await babel.state()).action.annotations)).toEqual(annotationData(after));
  });

  test('Remote GPU replacement can recapture its created rows before Gold stream apply', async ({ page, babel }) => {
    if (babel.ai !== 'placeholder') test.setTimeout(180_000);
    await configure(page, babel, { llmRefinementEnabled: true, audioInputEnabled: false },
      speechAudio(babel));
    await page.locator(WAND).click();
    await expect(page.locator(STATUS)).toContainText('Draft ready.', { timeout: babel.ai === 'placeholder' ? 60_000 : 150_000 });
    const state = await babel.state();
    const request = state.calls.find((call) => call.path === '/api/draft/generate/stream');
    expect(request).toBeDefined();
    const annotations = await nativeAnnotations(page);
    const nativeIds = annotations.map((row) => row.id).sort();
    // Content-world capture can use its supported DOM locator IDs instead of
    // inaccessible page-world React IDs; verify the newly created native data.
    const byTime = (left, right) => left.startSeconds - right.startSeconds || left.endSeconds - right.endSeconds || left.text.localeCompare(right.text);
    expect(request.body.rows.map(({ text, startSeconds, endSeconds }) => ({ text, startSeconds, endSeconds })).sort(byTime))
      .toEqual(annotations.map((row) => ({
        text: row.content, startSeconds: row.startTimeInSeconds, endSeconds: row.endTimeInSeconds,
      })).sort(byTime));
    await page.getByRole('button', { name: 'Apply draft', exact: true }).click();
    const draft = state.draftSessions[request.body.draftSessionId].result;
    const draftById = new Map(draft.draftRows.map((row) => [row.rowId, row.rewrittenText]));
    const expectedTexts = request.body.rows.map((row) => draftById.get(row.rowId) ?? row.text);
    await expectNativeTexts(page, expectedTexts);
    if (babel.ai === 'placeholder') expect(expectedTexts).not.toEqual(request.body.rows.map((row) => row.text));
    await page.locator(ROW).first().click();
    expect(await page.locator(ROW).count()).toBe(nativeIds.length);
    await expect.poll(async () => (await nativeAnnotations(page)).map((row) => row.content).sort())
      .toEqual([...expectedTexts].sort());
    const applied = await nativeAnnotations(page);
    expect(applied.map((row) => row.id).sort()).toEqual(nativeIds);
    await saved(page, babel);
    await expect.poll(async () => annotationData((await babel.state()).action.annotations))
      .toEqual(annotationData(applied));
    const transcriptionsBeforeReload = state.calls.filter((call) => call.path === TIMING).length;
    const lookupsBeforeReload = state.calls.filter((call) => call.path === LOOKUP).length;
    expect(transcriptionsBeforeReload).toBe(1);
    await page.reload();
    await expect.poll(() => page.evaluate(() => window.__BABEL_E2E__?.snapshot().ready === true)).toBe(true);
    await expect.poll(async () => annotationData(await nativeAnnotations(page))).toEqual(annotationData(applied));
    await expectNativeTexts(page, applied.map((row) => row.content), { sorted: true });
    await expect.poll(async () => (await babel.state()).calls.filter((call) => call.path === LOOKUP).length)
      .toBeGreaterThan(lookupsBeforeReload);
    expect((await babel.state()).calls.filter((call) => call.path === TIMING)).toHaveLength(transcriptionsBeforeReload);
  });

  test('queue progression publishes current per-lane timestamps only after real timing completion @local-engine', async ({ page, babel }) => {
    if (babel.ai !== 'placeholder') test.setTimeout(180_000);
    await page.addInitScript(() => {
      window.__goldTimingObservations = [];
      window.addEventListener('message', (event) => {
        if (event.source === window && event.data?.type === 'babel-gold-drafting:l0-timing-update') {
          window.__goldTimingObservations.push(event.data);
        }
      });
    });
    const state = await configure(page, babel, {}, {
      ...speechAudio(babel),
      controls: { routes: { [TIMING]: { queuedMs: 1800, runningMs: 1800 } } }
    });
    await page.locator(WAND).hover();
    if (babel.ai === 'placeholder') {
      await expect(page.locator(PANEL)).toHaveAttribute('data-status', 'queued', { timeout: 15_000 });
      expect(await page.evaluate(() => window.__goldTimingObservations)).toEqual([]);
      await expect(page.locator(PANEL)).toHaveAttribute('data-status', 'running', { timeout: 15_000 });
      await expect(page.locator(PANEL).locator('.bgd-timing-activity')).toBeVisible();
      await expect(page.locator('#babel-gold-l0-timing-status')).toHaveCount(0);
    }
    await expect(page.locator(PANEL)).toHaveAttribute('data-status', 'available', { timeout: babel.ai === 'placeholder' ? 30_000 : 150_000 });
    const updates = await page.evaluate(() => window.__goldTimingObservations);
    expect(updates).toHaveLength(1);
    expect(updates[0].taskId).toBe(await page.locator(PANEL).getAttribute('data-task-id'));
    expect(updates[0].tracks).toHaveLength(2);
    const completed = await babel.state();
    const timing = completed.calls.find((call) => call.path === TIMING && call.outcome === 'success');
    expect(timing).toBeDefined();
    expect(timing.response.taskId).toBe(timing.body.taskId);
    expect(JSON.parse(timing.response.taskId).baseTaskId).toBe(state.action.reviewActionId);
    // The page protocol publishes lane/token timing, not the private acoustic
    // cache metadata used by the inference and segmentation endpoints.
    expect(updates[0]).toEqual({
      type: 'babel-gold-drafting:l0-timing-update',
      version: 1,
      taskId: timing.response.taskId,
      tracks: timing.response.tracks.map(({ lane, tokens }) => ({ lane, tokens })),
    });
    expect(updates[0].tracks.map(({ lane }) => lane)).toEqual(timing.body.tracks.map(({ lane }) => lane));
    for (const track of timing.response.tracks) {
      expect(track.pcmSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(Number.isSafeInteger(track.sampleRate) && track.sampleRate > 0).toBe(true);
      expect(Array.isArray(track.segments)).toBe(true);
      if (babel.ai === 'placeholder') expect(track.segments.length).toBeGreaterThan(0);
      for (const segment of track.segments) {
        expect(segment.id.trim()).not.toBe('');
        expect(Number.isSafeInteger(segment.startSample) && segment.startSample >= 0).toBe(true);
        expect(Number.isSafeInteger(segment.endSample) && segment.endSample > segment.startSample).toBe(true);
        expect(segment.sampleRate).toBe(track.sampleRate);
        expect(segment.startSeconds).toBeGreaterThanOrEqual(0);
        expect(segment.endSeconds).toBeGreaterThan(segment.startSeconds);
        expect(segment.endSeconds).toBeLessThanOrEqual(state.audio.duration);
        expect(Math.abs(segment.startSeconds - segment.startSample / segment.sampleRate)).toBeLessThanOrEqual(1e-5);
        expect(Math.abs(segment.endSeconds - segment.endSample / segment.sampleRate)).toBeLessThanOrEqual(1e-5);
      }
    }
    const polls = completed.calls.filter((call) => call.path.startsWith(QUEUE) && call.outcome === 'success');
    if (babel.ai === 'placeholder') expect(polls.map((call) => call.response.status)).toContain('running');
    for (const call of polls) {
      const queued = call.response;
      expect(queued.requestId).toBe(decodeURIComponent(call.path.split('/').at(-1)));
      expect(['queued', 'running', 'completed']).toContain(queued.status);
      expect(Number.isInteger(queued.queuedCount) && queued.queuedCount >= 0).toBe(true);
      if (queued.status === 'queued') expect(Number.isInteger(queued.position) && queued.position > 0).toBe(true);
      else expect(queued.position).toBe(0);
    }
    for (const track of updates[0].tracks) {
      if (babel.ai === 'placeholder') expect(track.tokens.length).toBeGreaterThan(1);
      for (let index = 0; index < track.tokens.length; index += 1) {
        const token = track.tokens[index];
        expect(token).toEqual({
          id: expect.any(String), text: expect.any(String),
          startSeconds: expect.any(Number), endSeconds: expect.any(Number),
        });
        expect(token.id.trim()).not.toBe('');
        expect(token.text.trim()).not.toBe('');
        expect(token.startSeconds).toBeGreaterThanOrEqual(0);
        expect(token.endSeconds).toBeGreaterThan(token.startSeconds);
        expect(token.endSeconds).toBeLessThanOrEqual(state.audio.duration);
        if (index > 0) expect(token.startSeconds).toBeGreaterThanOrEqual(track.tokens[index - 1].startSeconds);
      }
    }
  });

  test('failed automatic timing remains editable and manual regeneration recovers after retries exhaust @local-engine', async ({ page, babel }) => {
    test.setTimeout(babel.ai === 'placeholder' ? 90_000 : 210_000);
    await configure(page, babel, {}, {
      ...speechAudio(babel),
      controls: { routes: { [TIMING]: { error: { status: 503, message: 'E2E timing unavailable' } } } }
    });
    await page.locator(WAND).hover();
    await expect(page.locator(PANEL)).toHaveAttribute('data-status', 'retrying', { timeout: 15_000 });
    await editText(page, 0, 'Редактор работает при ошибке таймингов.');
    await expect(page.locator(PANEL)).toHaveAttribute('data-status', 'unavailable', { timeout: 50_000 });
    await babel.control({ routes: {} });
    await page.locator(WAND).hover();
    await page.getByRole('button', { name: 'Regenerate timestamps', exact: true }).click();
    await expect(page.locator(PANEL)).toHaveAttribute('data-status', 'available', { timeout: babel.ai === 'placeholder' ? 30_000 : 150_000 });
    await expect(page.locator(ROW).first()).toHaveText('Редактор работает при ошибке таймингов.');
    await page.locator(WAND).hover();
    await expect(page.getByRole('button', { name: 'Regenerate timestamps', exact: true })).toBeHidden();
  });

  test('navigation while timing is preparing releases the wand for the next task @local-engine', async ({ page, babel, request }) => {
    if (babel.ai !== 'placeholder') test.setTimeout(180_000);
    const initial = await configure(page, babel, {}, { audio: { laneCount: 0 } });
    // Enter through the real project link so Back leaves the task without
    // submitting through the native listening gate or replacing the document.
    await page.goto(`${babel.baseURL}/projects`);
    const documentToken = await page.evaluate(() => window.__goldNavigationDocumentToken = crypto.randomUUID());
    await page.getByRole('link', { name: /RU-tx-gold/ }).click();
    await expect(page.locator('html')).toHaveAttribute('data-babel-review-action-id', initial.action.reviewActionId);
    await expect(page.locator(ROW)).toHaveCount(initial.action.annotations.length);
    expect(await page.evaluate(() => window.__goldNavigationDocumentToken)).toBe(documentToken);
    await page.locator(WAND).click();
    await expect(page.locator('#babel-gold-drafting-overlay .bgd-activity')).toBeVisible();
    await expect(page.locator(STATUS)).toHaveAttribute('data-error', 'false');
    await expect(page.getByRole('button', { name: 'Apply draft', exact: true })).toBeDisabled();
    await expect(page.locator(WAND)).toBeDisabled();
    expect((await babel.state()).calls.filter((call) => call.path === TIMING || call.path === REMOTE_DRAFT)).toEqual([]);

    expect(annotationData(await nativeAnnotations(page))).toEqual(annotationData(initial.action.annotations));
    await page.goBack();
    await expect(page).toHaveURL(/\/projects$/);
    expect(await page.evaluate(() => window.__goldNavigationDocumentToken)).toBe(documentToken);
    await expect(page.locator('#babel-gold-drafting-overlay')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Apply draft', exact: true, includeHidden: true })).toBeDisabled();
    const cancelled = await babel.state();
    expect(cancelled.calls.filter((call) => call.path === TIMING || call.path === REMOTE_DRAFT)).toEqual([]);
    expect(annotationData(cancelled.action.annotations)).toEqual(annotationData(initial.action.annotations));

    const nextId = '66666666-6666-4666-8666-666666666666';
    const nextRows = initial.action.annotations.map((row, index) => ({
      ...row, id: `preparing-next-${index}`, reviewActionId: nextId, content: `Следующая задача ${index + 1}.`
    }));
    const reset = await request.post(`${babel.apiURL}/__e2e__/reset`, {
      data: { scenario: 'baseline', overrides: {
        ...speechAudio(babel), action: { actionId: nextId, reviewActionId: nextId, annotations: nextRows }
      } },
    });
    expect(reset.ok()).toBeTruthy();
    await page.getByRole('link', { name: /RU-tx-gold/ }).click();
    await expect(page.locator('html')).toHaveAttribute('data-babel-review-action-id', nextId);
    expect(await page.evaluate(() => window.__goldNavigationDocumentToken)).toBe(documentToken);
    await expect(page.locator(WAND)).toBeEnabled();
    await expect.poll(async () => (await texts(page)).sort()).toEqual(nextRows.map((row) => row.content).sort());
    expect(annotationData(await nativeAnnotations(page))).toEqual(annotationData(nextRows));
    await page.locator(WAND).click();
    await expect(page.locator(STATUS)).toContainText('Draft ready:', {
      timeout: babel.ai === 'placeholder' ? 60_000 : 150_000
    });
    await expect(page.locator(WAND)).toBeEnabled();
    const replacement = remoteDraft(await babel.state());
    expect(JSON.parse(replacement.body.taskId).baseTaskId).toBe(nextId);
  });

  test('pending Remote GPU work cannot populate a newly navigated task @local-engine', async ({ page, babel, request }) => {
    if (babel.ai !== 'placeholder') test.setTimeout(180_000);
    const hold = 'stale-remote-draft';
    const audio = speechAudio(babel);
    // The first draft request answers 428 (Original audio required); the hold applies to the re-sent request.
    const initial = await configure(page, babel, {}, {
      ...audio,
      controls: { routes: { [REMOTE_DRAFT]: { holdResponse: hold, times: 2 } } }
    });
    await page.goto(`${babel.baseURL}/projects`);
    const documentToken = await page.evaluate(() => window.__goldNavigationDocumentToken = crypto.randomUUID());
    await page.getByRole('link', { name: /RU-tx-gold/ }).click();
    await expect(page.locator('html')).toHaveAttribute('data-babel-review-action-id', initial.action.reviewActionId);
    await expect(page.locator(ROW)).toHaveCount(initial.action.annotations.length);
    expect(await page.evaluate(() => window.__goldNavigationDocumentToken)).toBe(documentToken);
    await page.locator(WAND).click();
    await expect.poll(async () => (await babel.state()).events.some((event) => event.type === 'response-held' && event.hold === hold), {
      timeout: babel.ai === 'placeholder' ? 15_000 : 150_000
    }).toBe(true);
    await expect(page.locator(WAND)).toBeDisabled();
    const nextId = '55555555-5555-4555-8555-555555555555';
    const state = await babel.state();
    const heldResponse = state.calls.find((call) => call.path === REMOTE_DRAFT && call.outcome === 'held')?.response;
    expect(heldResponse).toBeDefined();
    const nextRows = state.action.annotations.map((row, index) => ({
      ...row, id: `next-row-${index}`, reviewActionId: nextId, content: `Новая задача ${index + 1}.`
    }));
    // Traverse the history established by the real project link, keeping the
    // pending response in this document while native task navigation cancels it.
    await page.goBack();
    await expect(page).toHaveURL(/\/projects$/);
    expect(await page.evaluate(() => window.__goldNavigationDocumentToken)).toBe(documentToken);
    await expect(page.locator('#babel-gold-drafting-overlay')).toBeHidden();
    const reset = await request.post(`${babel.apiURL}/__e2e__/reset`, {
      data: { scenario: 'baseline', overrides: { ...audio, action: { actionId: nextId, reviewActionId: nextId, annotations: nextRows } } },
    });
    expect(reset.ok()).toBeTruthy();
    await page.getByRole('link', { name: /RU-tx-gold/ }).click();
    await expect(page.locator('html')).toHaveAttribute('data-babel-review-action-id', nextId);
    expect(await page.evaluate(() => window.__goldNavigationDocumentToken)).toBe(documentToken);
    await expect.poll(() => page.evaluate(() => window.__BABEL_E2E__.snapshot().reviewActionId)).toBe(nextId);
    await expect(page.locator('#babel-gold-drafting-overlay')).toBeHidden();
    await expect(page.locator(WAND)).toBeEnabled();
    const [staleResponse] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === REMOTE_DRAFT),
      babel.control({ release: { [hold]: true } })
    ]);
    await staleResponse.finished();
    expect(staleResponse.status()).toBe(200);
    expect(await staleResponse.json()).toEqual(heldResponse);
    await expect(page.locator('#babel-gold-drafting-overlay')).toBeHidden();
    await expect(page.locator(WAND)).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Apply draft', exact: true, includeHidden: true })).toBeDisabled();
    await expect.poll(async () => annotationData(await nativeAnnotations(page))).toEqual(annotationData(nextRows));
    await expect.poll(async () => (await texts(page)).sort()).toEqual(nextRows.map((row) => row.content).sort());
    await expect(page.locator(WAND)).toHaveCount(1);
    const nextState = await babel.state();
    expect(nextState.action.annotations.map((row) => row.content)).toEqual(nextRows.map((row) => row.content));
    await editText(page, 0, 'Новая задача остаётся редактируемой.');
    await expect(page.locator(ROW).first()).toHaveText('Новая задача остаётся редактируемой.');
  });
});

// Remote GPU discovery decides drafting before any audio leaves the browser: LLM drafting needs LLM capacity, and a
// server serving another model release (or none ready) is refused.
test.describe('Gold Remote GPU readiness', () => {
  test.use({ extensions: ['helper', 'gold'] });

  test('without LLM drafting capacity timing still completes, drafting sends no audio, and recovers once capacity returns', async ({ page, babel }) => {
    test.skip(babel.ai !== 'placeholder', 'Remote GPU capacity is switched on the placeholder coordinator only.');
    await configure(page, babel, {}, { remoteGpu: { drafting: false } });
    const original = annotationData(await nativeAnnotations(page));
    await page.locator(WAND).click();
    await expect(page.locator(`${STATUS}[data-error="true"]`))
      .toContainText(/Remote drafting needs a volunteer or server with the LLM text model.*No audio was sent\./, { timeout: 60_000 });
    await expect(page.locator(WAND)).toBeEnabled();
    const refused = await babel.state();
    expect(refused.calls.filter((call) => call.path === TIMING && call.outcome === 'success')).toHaveLength(1);
    expect(remoteDrafts(refused)).toEqual([]);
    expect(annotationData(await nativeAnnotations(page))).toEqual(original);
    await expect(page.getByRole('button', { name: 'Apply draft', exact: true })).toBeDisabled();

    await babel.control({ remoteGpu: { drafting: true } });
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.locator(WAND).click();
    await expect(page.locator(STATUS)).toContainText('Draft ready:', { timeout: 60_000 });
    const drafted = await babel.state();
    expect(drafted.calls.filter((call) => call.path === TIMING)).toHaveLength(1);
    await expect.poll(async () => (await texts(page)).sort()).toEqual(remoteDraft(drafted).response.rows.map((row) => row.text).sort());
  });

  for (const [name, remoteGpu, message, status] of [
    ['a server of another model release', { release: 'e2e-older-release-r0' }, /doesn.t serve this Gold version.s model .*No audio was sent/, 426],
    ['a server with no ready worker', { ready: false }, /Remote GPU server isn.t responding properly\. No audio was sent\..*HTTP 503/, 503],
  ]) {
    test(`${name} is refused before any audio upload and every native row is kept`, async ({ page, babel }) => {
      test.skip(babel.ai !== 'placeholder', 'Remote GPU readiness is switched on the placeholder coordinator only.');
      await configure(page, babel, {}, { remoteGpu });
      const original = annotationData(await nativeAnnotations(page));
      await page.locator(WAND).click();
      await expect(page.locator(`${STATUS}[data-error="true"]`)).toContainText(message, { timeout: 60_000 });
      await expect(page.locator(WAND)).toBeEnabled();
      const state = await babel.state();
      expect(state.calls.filter((call) => [TIMING, REMOTE_DRAFT, LOOKUP].includes(call.path))).toEqual([]);
      const discovery = state.calls.filter((call) => call.path === '/v1/e2e/capabilities');
      expect(discovery.length).toBeGreaterThan(0);
      expect(discovery.every((call) => call.error?.status === status)).toBe(true);
      expect(annotationData(await nativeAnnotations(page))).toEqual(original);
      await expect(page.getByRole('button', { name: 'Apply draft', exact: true })).toBeDisabled();
    });
  }
});


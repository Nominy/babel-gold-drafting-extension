import { test, expect } from '@nominy/babel-extension-e2e/test'
import { TEXT as ROW, editText, readTexts as texts, saved } from '@nominy/babel-extension-e2e/native-helpers';
import { expectNativeTexts } from './native-transcript.mjs';

const WAND = '#babel-gold-drafting-magic-button';
const STATUS = '#babel-gold-drafting-overlay .bgd-status';
const PANEL = '.bgd-timing-hover-panel';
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
  // The fixture's task page runs under the harness's default (remote L0) settings; unload it
  // first so its automatic timing lookup cannot land in the reconfigured scenario's call log.
  await page.goto('about:blank');
  await babel.setExtensionSettings('gold', {
    mode: 'advanced',
    backendBaseUrl: babel.apiURL, l0CustomBaseUrl: babel.apiURL,
    openRouterApiKey: 'e2e-non-secret-admission-key', localModelsEnabled: false,
    l0ReplacementPreviewEnabled: true, l0DontRunLlm: true, ...settings,
  });
  const state = await babel.reset('baseline', overrides);
  await expect(page.locator(ROW)).toHaveCount(state.action.annotations.length);
  await expect(page.locator(WAND)).toBeVisible();
  return state;
}


// An unanswered ready ping permits older Helpers to handle the direct request.
// With no Helper installed, that request must eventually fail without mutation.
test.describe('Gold without a replacement consumer', () => {
  test.use({ extensions: ['gold'] });

  test('Simple requires its native replacement consumer before uploading paid audio', async ({ page, context, babel }) => {
    let transcriptionRequests = 0;
    context.on('request', (request) => {
      if (request.url().includes('openrouter.ai/api/v1/audio/transcriptions')) transcriptionRequests += 1;
    });
    await configure(page, babel, { mode: 'simple' });
    const original = annotationData(await nativeAnnotations(page));
    await page.locator(WAND).click();
    await expect(page.locator(STATUS)).toHaveAttribute('data-error', 'true');
    await expect(page.locator(WAND)).toBeEnabled();
    expect(transcriptionRequests).toBe(0);
    expect(annotationData(await nativeAnnotations(page))).toEqual(original);
    await expect(page.getByRole('button', { name: 'Apply Draft', exact: true })).toBeDisabled();
  });
  test('unanswered L0 replacement reports Helper timeout and preserves every native row @local-engine', async ({ page, babel }) => {
    if (babel.ai !== 'placeholder') test.setTimeout(180_000);
    await configure(page, babel, {}, speechAudio(babel));
    const original = await texts(page);
    const originalAnnotations = annotationData(await nativeAnnotations(page));
    await page.locator(WAND).click();
    await expect(page.locator(STATUS)).toContainText('Replacing current transcript', {
      timeout: babel.ai === 'placeholder' ? 30_000 : 150_000,
    });
    await expect(page.locator(WAND)).toBeDisabled();
    expect(annotationData(await nativeAnnotations(page))).toEqual(originalAnnotations);

    // Chromium virtual time reaches the real replacement deadline, including
    // extension isolated-world timers, without a five-minute wall-clock wait.
    const clock = await page.context().newCDPSession(page);
    try {
      await clock.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 300_001 });
      await expect(page.locator(`${STATUS}[data-error="true"]`)).toContainText(/Timed out.*Babel Helper/i);
    } finally {
      await clock.detach();
    }
    await expect(page.locator(WAND)).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Apply Draft', exact: true })).toBeDisabled();
    expect(await texts(page)).toEqual(original);
    expect(annotationData(await nativeAnnotations(page))).toEqual(originalAnnotations);
    const state = await babel.state();
    expect(state.calls.filter((call) => call.path.startsWith('/api/draft/'))).toEqual([]);
    expect(state.calls.filter((call) => call.path === '/v1/draft')).toHaveLength(1);
  });
});

test.describe('Gold and Helper L0 integration', () => {
  test.use({ extensions: ['helper', 'gold'] });

  test('L0 creates and saves native segments from shared timing with an empty transcript @local-engine', async ({ page, babel }) => {
    if (babel.ai !== 'placeholder') test.setTimeout(180_000);
    await configure(page, babel, {}, { ...speechAudio(babel), action: { annotations: [] } });
    await expect(page.locator(ROW)).toHaveCount(0);
    await page.locator(WAND).click();
    await expect(page.locator(STATUS)).toContainText('L0 replacement complete', {
      timeout: babel.ai === 'placeholder' ? 60_000 : 150_000,
    });
    const state = await babel.state();
    const generated = state.calls.find(call => call.path === '/v1/draft').response.rows;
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

  test('ordinary drafting still rejects an empty transcript without sending generation requests', async ({ page, babel }) => {
    await configure(page, babel, { l0ReplacementPreviewEnabled: false }, { action: { annotations: [] } });
    await page.locator(WAND).click();
    await expect(page.locator(`${STATUS}[data-error="true"]`)).toContainText('No transcript rows');
    await expect(page.locator(WAND)).toBeEnabled();
    expect((await babel.state()).calls.filter(call => call.path.startsWith('/api/draft/') || call.path === '/v1/draft')).toEqual([]);
    await expect(page.locator(ROW)).toHaveCount(0);
  });

  test('L0 replaces native rows and timings without running an optional LLM @local-engine', async ({ page, babel }) => {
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
    await expect(page.locator(STATUS)).toContainText('L0 replacement complete', { timeout: babel.ai === 'placeholder' ? 60_000 : 150_000 });
    await expect(page.locator(STATUS)).toContainText('LLM drafting was skipped');
    const state = await babel.state();
    const replacement = state.calls.find((call) => call.path === '/v1/draft');
    expect(replacement).toBeDefined();
    expect(replacement.files).toHaveLength(0);
    expect(replacement.body.taskId).toBeTruthy();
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

  test('L0 replacement can recapture its created rows before Gold stream apply', async ({ page, babel }) => {
    if (babel.ai !== 'placeholder') test.setTimeout(180_000);
    await configure(page, babel, { l0DontRunLlm: false, audioInputEnabled: false },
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
    await page.getByRole('button', { name: 'Apply Draft', exact: true }).click();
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
    const transcriptionsBeforeReload = state.calls.filter((call) => call.path === '/v1/transcribe').length;
    const lookupsBeforeReload = state.calls.filter((call) => call.path === '/v1/timing/lookup').length;
    expect(transcriptionsBeforeReload).toBe(1);
    await page.reload();
    await expect.poll(() => page.evaluate(() => window.__BABEL_E2E__?.snapshot().ready === true)).toBe(true);
    await expect.poll(async () => annotationData(await nativeAnnotations(page))).toEqual(annotationData(applied));
    await expectNativeTexts(page, applied.map((row) => row.content), { sorted: true });
    await expect.poll(async () => (await babel.state()).calls.filter((call) => call.path === '/v1/timing/lookup').length)
      .toBeGreaterThan(lookupsBeforeReload);
    expect((await babel.state()).calls.filter((call) => call.path === '/v1/transcribe')).toHaveLength(transcriptionsBeforeReload);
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
      controls: { routes: { '/v1/transcribe': { queuedMs: 1800, runningMs: 1800 } } }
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
    const timing = completed.calls.find((call) => call.path === '/v1/transcribe' && call.outcome === 'success');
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
    for (const call of completed.calls.filter((call) => call.path.startsWith('/v1/queue/') && call.outcome === 'success')) {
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
      controls: { routes: { '/v1/transcribe': { error: { status: 503, message: 'E2E timing unavailable' } } } }
    });
    await page.locator(WAND).hover();
    await expect(page.locator(PANEL)).toHaveAttribute('data-status', 'retrying', { timeout: 15_000 });
    await editText(page, 0, 'Редактор работает при ошибке таймингов.');
    await expect(page.locator(PANEL)).toHaveAttribute('data-status', 'unavailable', { timeout: 50_000 });
    await babel.control({ routes: {} });
    await page.locator(WAND).hover();
    await page.getByRole('button', { name: 'Regenerate timestamp data', exact: true }).click();
    await expect(page.locator(PANEL)).toHaveAttribute('data-status', 'available', { timeout: babel.ai === 'placeholder' ? 30_000 : 150_000 });
    await expect(page.locator(ROW).first()).toHaveText('Редактор работает при ошибке таймингов.');
    await page.locator(WAND).hover();
    await expect(page.getByRole('button', { name: 'Regenerate timestamp data', exact: true })).toBeHidden();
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
    await expect(page.getByRole('button', { name: 'Apply Draft', exact: true })).toBeDisabled();
    await expect(page.locator(WAND)).toBeDisabled();
    expect((await babel.state()).calls.filter((call) => call.path === '/v1/transcribe' || call.path === '/v1/draft')).toEqual([]);

    expect(annotationData(await nativeAnnotations(page))).toEqual(annotationData(initial.action.annotations));
    await page.goBack();
    await expect(page).toHaveURL(/\/projects$/);
    expect(await page.evaluate(() => window.__goldNavigationDocumentToken)).toBe(documentToken);
    await expect(page.locator('#babel-gold-drafting-overlay')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Apply Draft', exact: true, includeHidden: true })).toBeDisabled();
    const cancelled = await babel.state();
    expect(cancelled.calls.filter((call) => call.path === '/v1/transcribe' || call.path === '/v1/draft')).toEqual([]);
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
    await expect(page.locator(STATUS)).toContainText('L0 replacement complete', {
      timeout: babel.ai === 'placeholder' ? 60_000 : 150_000
    });
    await expect(page.locator(WAND)).toBeEnabled();
    const replacement = (await babel.state()).calls.find((call) => call.path === '/v1/draft');
    expect(JSON.parse(replacement.body.taskId).baseTaskId).toBe(nextId);
  });

  test('pending L0 work cannot populate a newly navigated task @local-engine', async ({ page, babel, request }) => {
    if (babel.ai !== 'placeholder') test.setTimeout(180_000);
    const hold = 'stale-l0-draft';
    const audio = speechAudio(babel);
    const initial = await configure(page, babel, {}, {
      ...audio,
      controls: { routes: { '/v1/draft': { holdResponse: hold, times: 1 } } }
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
    const heldResponse = state.calls.find((call) => call.path === '/v1/draft' && call.outcome === 'held')?.response;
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
      page.waitForResponse((response) => new URL(response.url()).pathname === '/v1/draft'),
      babel.control({ release: { [hold]: true } })
    ]);
    await staleResponse.finished();
    expect(staleResponse.status()).toBe(200);
    expect(await staleResponse.json()).toEqual(heldResponse);
    await expect(page.locator('#babel-gold-drafting-overlay')).toBeHidden();
    await expect(page.locator(WAND)).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Apply Draft', exact: true, includeHidden: true })).toBeDisabled();
    await expect.poll(async () => annotationData(await nativeAnnotations(page))).toEqual(annotationData(nextRows));
    await expect.poll(async () => (await texts(page)).sort()).toEqual(nextRows.map((row) => row.content).sort());
    await expect(page.locator(WAND)).toHaveCount(1);
    const nextState = await babel.state();
    expect(nextState.action.annotations.map((row) => row.content)).toEqual(nextRows.map((row) => row.content));
    await editText(page, 0, 'Новая задача остаётся редактируемой.');
    await expect(page.locator(ROW).first()).toHaveText('Новая задача остаётся редактируемой.');
  });
});

test.describe('Simple native transcription in the existing editor', () => {
  test.use({ extensions: ['helper', 'gold'] });

  test('page load is free; wand replaces native rows and publishes timing without an implicit Gold pass', async ({ page, context, babel }) => {
    const requests = [];
    const nativeText = 'Ну, я… да!';
    // Gold drops a word-final ellipsis from every draft row (df437c3 removeWordFinalEllipsis); the rest stays native.
    const rowText = 'Ну, я да!';
    await context.route('https://openrouter.ai/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      requests.push(path);
      if (!path.endsWith('/audio/transcriptions')) {
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Unexpected implicit text-model request' }) });
        return;
      }
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ text: nativeText, words: [
          { word: 'Ну', start: 0.5, end: 0.7 },
          { word: 'я', start: 0.8, end: 1.0 },
          { word: 'да', start: 1.1, end: 1.4 },
        ] }),
      });
    });
    await page.addInitScript(() => {
      window.__simpleTiming = [];
      window.addEventListener('message', (event) => {
        if (event.source === window && event.data?.type === 'babel-gold-drafting:l0-timing-update') {
          window.__simpleTiming.push(event.data);
        }
      });
    });
    await configure(page, babel, {
      mode: 'simple', backendBaseUrl: 'https://not-configured.invalid',
      l0CustomBaseUrl: 'https://not-configured.invalid', localModelsEnabled: true,
      l0ReplacementPreviewEnabled: false, l0DontRunLlm: false,
    });
    await expect.poll(() => page.evaluate(() => window.__BABEL_E2E__.snapshot().audio.ready)).toBe(true);
    await page.locator(WAND).hover();
    await expect(page.locator(PANEL)).toHaveAttribute('data-status', 'unavailable');
    expect(requests).toEqual([]);
    await page.locator(WAND).click();
    await expect(page.getByRole('button', { name: 'Apply Draft', exact: true })).toBeEnabled({ timeout: 30_000 });
    await expect(page.locator(STATUS)).toHaveAttribute('data-error', 'false');
    expect(requests).toEqual(['/api/v1/audio/transcriptions', '/api/v1/audio/transcriptions']);
    const annotations = await nativeAnnotations(page);
    expect(annotations.map((row) => row.content)).toEqual([rowText, rowText]);
    expect(new Set(annotations.map((row) => row.processedRecordingId))).toEqual(new Set(['speaker-1', 'speaker-2']));
    for (const row of annotations) {
      expect(row.startTimeInSeconds).toBeCloseTo(0.5, 2);
      expect(row.endTimeInSeconds).toBeCloseTo(1.4, 2);
    }
    const timing = await page.evaluate(() => window.__simpleTiming.at(-1));
    expect(timing.tracks.map((track) => track.tokens.map((token) => token.text))).toEqual([['Ну', 'я', 'да'], ['Ну', 'я', 'да']]);
    await page.getByRole('button', { name: 'Apply Draft', exact: true }).click();
    expect((await nativeAnnotations(page)).map((row) => row.content)).toEqual([rowText, rowText]);
    await saved(page, babel);
    await expect.poll(async () => annotationData((await babel.state()).action.annotations)).toEqual(annotationData(await nativeAnnotations(page)));
    await page.reload();
    await expect(page.locator(WAND)).toBeVisible();
    await page.locator(WAND).hover();
    await expect(page.locator(PANEL)).toHaveAttribute('data-status', 'available');
    expect(requests).toHaveLength(2);
    await page.locator(WAND).click();
    await expect(page.getByRole('button', { name: 'Apply Draft', exact: true })).toBeEnabled();
    await expect(page.locator(STATUS)).toHaveAttribute('data-error', 'false');
    expect(requests).toHaveLength(2);
    expect((await babel.state()).calls.filter((call) => call.path.startsWith('/api/draft/') || call.path.startsWith('/v1/'))).toEqual([]);
  });

  test('Simple missing-key wand and timestamp action show an actionable error without mutating native rows', async ({ page, context, babel }) => {
    const cloud = [];
    await context.route('https://openrouter.ai/**', async (route) => {
      cloud.push(route.request().url());
      await route.abort();
    });
    await configure(page, babel, { mode: 'simple', openRouterApiKey: '', localModelsEnabled: true });
    const original = annotationData(await nativeAnnotations(page));
    await page.locator(WAND).click();
    await expect(page.locator(`${STATUS}[data-error="true"]`)).toContainText(/OpenRouter API key.*extension options/i);
    expect(annotationData(await nativeAnnotations(page))).toEqual(original);
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.locator(WAND).hover();
    await page.getByRole('button', { name: 'Regenerate timestamp data', exact: true }).click();
    await expect(page.locator(`${STATUS}[data-error="true"]`)).toContainText(/OpenRouter API key.*extension options/i);
    expect(cloud).toEqual([]);
    expect(annotationData(await nativeAnnotations(page))).toEqual(original);
  });
});

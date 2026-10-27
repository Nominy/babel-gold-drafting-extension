import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateL0Timing, getL0QueueEndpoint, getL0TimingEndpoint, lookupL0Timing, parseL0TimingResponse, prepareL0TimingTracks } from '../src/core/l0-timing-client';
import { DEFAULT_SETTINGS } from '../src/core/settings';
import type { CapturedAudioTrack, TranscriptJob } from '../src/core/types';
import type { L0TimingTokenRequest } from '../src/core/l0-timing-token-protocol';
import { capability, capabilityResponse, remoteModels, remoteSettings } from './remote-inference-fixtures';

let previousChrome: typeof chrome;
beforeEach(() => {
  previousChrome = globalThis.chrome;
  Object.assign(globalThis, { chrome: {
    runtime: {
      sendMessage: async (request: L0TimingTokenRequest) => ({ ...request, ok: true, token: 'a'.repeat(43) })
    }
  } });
});
afterEach(() => { Object.assign(globalThis, { chrome: previousChrome }); });

const job: TranscriptJob = {
  jobId: 'task-42',
  rows: [
    { rowId: 'row-1', speakerKey: 'speaker-1', processedRecordingId: 'speaker-1', startSeconds: 0, endSeconds: 1, text: 'one', index: 0 },
    { rowId: 'row-2', speakerKey: 'speaker-2', processedRecordingId: 'speaker-2', startSeconds: 1, endSeconds: 2, text: 'two', index: 1 }
  ]
};
const singleLaneJob: TranscriptJob = {
  ...job,
  rows: [job.rows[0]]
};
const canonicalTaskId = '{"version":1,"baseTaskId":"task-42","stableLaneIds":["speaker-1"]}';

function wavBlob(): Blob {
  return new Blob([new Uint8Array([82, 73, 70, 70, 4, 0, 0, 0, 87, 65, 86, 69])], { type: 'audio/wav' });
}

const audioTracks: CapturedAudioTrack[] = [
  { trackId: 'first', speakerKey: 'speaker-1', source: 'first.wav', blob: wavBlob(), mimeType: 'audio/wav' },
  { trackId: 'second', speakerKey: 'speaker-2', source: 'second.wav', blob: wavBlob(), mimeType: 'audio/wav' }
];

const timingResponse = {
  taskId: canonicalTaskId,
  tracks: [
    {
      lane: 'speaker-1',
      pcmSha256: 'a'.repeat(64),
      sampleRate: 16000,
      tokens: [{ id: 'word-1', text: 'One', startSeconds: 0, endSeconds: 0.4 }],
      segments: [{ id: 'segment-1', startSeconds: 0, endSeconds: 0.5, startSample: 0, endSample: 8000, sampleRate: 16000 }]
    },
    { lane: 'speaker-2', tokens: [], segments: [], pcmSha256: 'b'.repeat(64), sampleRate: 16000 }
  ],
  summary: { tokenCount: 1 },
  models: remoteModels
};

test('L0 timing routing uses the configured L0 base and transcribe path', () => {
  assert.equal(
    getL0TimingEndpoint({ ...DEFAULT_SETTINGS, l0CustomBaseUrl: 'https://engine.example.test/root///' }),
    'https://engine.example.test/root/v1/e2e/transcribe'
  );
});

test('queue routing encodes request identities', () => {
  assert.equal(
    getL0QueueEndpoint(
      { ...DEFAULT_SETTINGS, l0CustomBaseUrl: 'https://engine.test/root/' },
      'request/id with spaces'
    ),
    'https://engine.test/root/v1/e2e/queue/request%2Fid%20with%20spaces'
  );
});

test('both execution locations may explicitly admit a full lane with a missing peer', () => {
  assert.equal(prepareL0TimingTracks(job, audioTracks.slice(0, 1), { allowMissingPeer: true })[0].audio, audioTracks[0]);
  assert.throws(() => prepareL0TimingTracks(job, audioTracks.slice(0, 1)), /exactly two/);
  assert.throws(() => prepareL0TimingTracks(job, [], { allowMissingPeer: true }), /found 0/);
});

test('generateL0Timing derives exactly two WAV lanes when the transcript currently contains only one lane', async () => {
  let requestUrl = '';
  let requestInit: RequestInit | undefined;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith('/capabilities')) return capabilityResponse();
    if (init?.method === 'POST') {
      requestUrl = String(url);
      requestInit = init;
      return new Response(JSON.stringify({
        ...timingResponse,
        accessToken: new Headers(init.headers).get('Authorization')?.slice(7)
      }), { status: 200 });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  try {
    assert.deepEqual(
      await generateL0Timing(
        { ...DEFAULT_SETTINGS, l0CustomBaseUrl: 'https://engine.test/' },
        singleLaneJob,
        audioTracks
      ),
      timingResponse
    );
    assert.equal(requestUrl, 'https://engine.test/v1/e2e/transcribe');
    assert.match(String(new Headers(requestInit?.headers).get('X-Babel-Request-Id')), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.ok(requestInit?.body instanceof FormData);
    const form = requestInit.body;
    assert.deepEqual(Array.from(form.keys()).sort(), ['audio:1', 'audio:2', 'payload']);
    assert.deepEqual(JSON.parse(String(form.get('payload'))), {
      taskId: canonicalTaskId,
      tracks: [
        { lane: 'speaker-1', fieldName: 'audio:1' },
        { lane: 'speaker-2', fieldName: 'audio:2' }
      ]
    });
    assert.ok(form.get('audio:1') instanceof File);
    assert.ok(form.get('audio:2') instanceof File);
    assert.match(String(new Headers(requestInit.headers).get('Authorization')), /^Bearer [A-Za-z0-9_-]{43}$/);
    assert.equal(new Headers(requestInit.headers).get('X-Babel-E2E-Release'), remoteModels.release);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('timing keeps its negotiated server release for POST and queue polls and stops polling after POST settles', async () => {
  const statuses: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  const postGate = Promise.withResolvers<Response>();
  const queuedGate = Promise.withResolvers<void>();
  const runningGate = Promise.withResolvers<void>();
  const pollWaiters: Array<() => void> = [];
  const operationHeaders: Headers[] = [];
  let requestId = '';
  let postHeaders: HeadersInit | undefined;
  let pollCount = 0;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith('/capabilities')) {
      assert.equal(new Headers(init?.headers).get('X-Babel-E2E-Release'), null);
      return capabilityResponse();
    }
    operationHeaders.push(new Headers(init?.headers));
    if (init?.method === 'POST') {
      requestId = String(new Headers(init.headers).get('X-Babel-Request-Id'));
      postHeaders = init.headers;
      return await postGate.promise;
    }
    pollCount += 1;
    const status = pollCount === 1 ? 'queued' : 'running';
    return new Response(
      JSON.stringify({
        requestId,
        status,
        position: status === 'queued' ? 3 : 0,
        queuedCount: status === 'queued' ? 3 : 2
      }),
      { status: 200 }
    );
  }) as typeof fetch;

  try {
    const pending = generateL0Timing(
      { ...DEFAULT_SETTINGS, l0CustomBaseUrl: 'https://engine.test' },
      singleLaneJob,
      audioTracks,
      {
        onQueueStatus: (status) => {
          statuses.push(status);
          if (status.status === 'queued') queuedGate.resolve();
          if (status.status === 'running') runningGate.resolve();
        },
        waitForPoll: (signal) => {
          const gate = Promise.withResolvers<void>();
          const resolve = () => gate.resolve();
          pollWaiters.push(resolve);
          signal.addEventListener('abort', resolve, { once: true });
          return gate.promise;
        }
      }
    );
    await queuedGate.promise;
    assert.equal(pollWaiters.length, 1);
    pollWaiters.shift()?.();
    await runningGate.promise;
    assert.deepEqual(
      statuses.map(({ status, position }) => ({ status, position })),
      [
        { status: 'queued', position: 3 },
        { status: 'running', position: 0 }
      ]
    );
    postGate.resolve(new Response(JSON.stringify({
      ...timingResponse,
      accessToken: new Headers(postHeaders).get('Authorization')?.slice(7)
    }), { status: 200 }));
    await pending;
    assert.equal(operationHeaders.length, 3, 'one POST and both queue polls use the admitted server');
    for (const headers of operationHeaders) {
      assert.equal(headers.get('X-Babel-E2E-Release'), capability.release);
      assert.equal(headers.get('Authorization'), `Bearer ${'a'.repeat(43)}`);
    }
    const settledPollCount = pollCount;
    await Promise.resolve();
    assert.equal(pollCount, settledPollCount);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('timing lookup reuses the task token and returns cached segmentation', async () => {
  const originalFetch = globalThis.fetch;
  const taskId = canonicalTaskId;
  let uploadToken = '';
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith('/capabilities')) return capabilityResponse();
    if (String(url).endsWith('/v1/e2e/transcribe')) {
      uploadToken = String(new Headers(init?.headers).get('Authorization'));
      return new Response(JSON.stringify({ ...timingResponse, accessToken: uploadToken.slice(7) }));
    }
    if (String(url).includes('/v1/e2e/queue/')) return new Response(null, { status: 404 });
    assert.match(String(url), /\/v1\/e2e\/timing\/lookup$/);
    assert.deepEqual(JSON.parse(String(init?.body)), { taskId });
    assert.equal(new Headers(init?.headers).get('Authorization'), uploadToken);
    assert.equal(new Headers(init?.headers).get('X-Babel-E2E-Release'), capability.release);
    return new Response(JSON.stringify(timingResponse), { status: 200 });
  }) as typeof fetch;
  try {
    await generateL0Timing(remoteSettings, singleLaneJob, audioTracks);
    assert.deepEqual(await lookupL0Timing(remoteSettings, taskId), timingResponse);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('timing response parsing accepts silent lanes and rejects invalid or mismatched absolute timestamps', () => {
  assert.deepEqual(parseL0TimingResponse(timingResponse, canonicalTaskId), timingResponse);
  assert.deepEqual(
    parseL0TimingResponse(
      {
        ...timingResponse,
        tracks: timingResponse.tracks.map((track) => ({ ...track, tokens: [] }))
      },
      canonicalTaskId
    ).tracks.map((track) => track.tokens),
    [[], []]
  );
  assert.throws(
    () =>
      parseL0TimingResponse(
        {
          ...timingResponse,
          tracks: [
            {
              lane: 'speaker-1',
              tokens: [{ id: 'bad', text: 'bad', startSeconds: -0.1, endSeconds: 0.2 }],
              segments: timingResponse.tracks[0].segments
            },
            timingResponse.tracks[1]
          ]
        },
        'task-42'
      ),
    /invalid timing response/
  );
  assert.throws(() => parseL0TimingResponse(timingResponse, 'new-task'), /invalid timing response/);
});

test('timing requests reject mismatched background credentials before sending audio', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    if (String(url).endsWith('/capabilities')) return capabilityResponse();
    assert.fail('No audio or cache request may use an unvalidated credential');
  });
  for (const override of [{ taskId: 'another-task' }, { token: 'invalid' }, { version: 2 }]) {
    Object.assign(chrome.runtime, {
      sendMessage: async (request: L0TimingTokenRequest) => ({
        ...request, ok: true, token: 'a'.repeat(43), ...override
      })
    });
    await assert.rejects(generateL0Timing(remoteSettings, singleLaneJob, audioTracks),
      /invalid timing credential response/);
    await assert.rejects(lookupL0Timing(remoteSettings, canonicalTaskId),
      /invalid timing credential response/);
  }
});

test('remote timing rejects old servers before any Original WAV upload', async (t) => {
  let posts = 0;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    if (init?.method === 'POST') posts++;
    return Response.json({ ok: true, service: 'legacy-ensemble' });
  });
  await assert.rejects(generateL0Timing(remoteSettings, singleLaneJob, audioTracks), /incompatible|legacy ensemble/);
  assert.equal(posts, 0);
});

test('remote timing uploads retained Original rather than enhanced playback and accepts a missing peer', async (t) => {
  const original = wavBlob(), enhanced = new Blob(['not Original'], { type: 'audio/wav' });
  let uploaded: Blob | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith('/capabilities')) return capabilityResponse();
    if (init?.method !== 'POST') return new Response(null, { status: 404 });
    const form = init.body as FormData;
    uploaded = form.get('audio:1') as Blob;
    assert.equal(form.get('audio:2'), null);
    assert.equal(new Headers(init.headers).get('X-Babel-Remote-Key'), 'host-secret');
    return Response.json({ ...timingResponse, tracks: timingResponse.tracks.slice(0, 1), accessToken: 'a'.repeat(43) });
  });
  const result = await generateL0Timing(remoteSettings, singleLaneJob,
    [{ ...audioTracks[0], blob: enhanced, originalBlob: original }]);
  assert.equal(result.tracks.length, 1);
  assert.deepEqual(await uploaded!.arrayBuffer(), await original.arrayBuffer());
});

test('timing and lookup reject a result changed from the operation capability', async (t) => {
  const models = { ...remoteModels, execution: {
    ...remoteModels.execution, model: { ...remoteModels.execution.model, checkpointSha256: '0'.repeat(64) }
  } };
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    if (String(url).endsWith('/capabilities')) return capabilityResponse();
    if (String(url).includes('/queue/')) return new Response(null, { status: 404 });
    return Response.json({ ...timingResponse, models, accessToken: 'a'.repeat(43) });
  });
  await assert.rejects(generateL0Timing(remoteSettings, singleLaneJob, audioTracks), /incompatible pipeline/);
  await assert.rejects(lookupL0Timing(remoteSettings, canonicalTaskId), /incompatible pipeline/);
});

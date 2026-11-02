export type ProjectPresetId = 'ru-gold-2sp-v1';
export type OpenRouterServiceTier = 'default' | 'flex' | 'priority';
export type OpenRouterReasoningEffort = 'default' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
export type AiBrokerProvider = 'auto' | 'remote-openrouter' | 'local-gemini-nano';

export interface ExtensionSettings {
  executionLocation: 'local' | 'remote';
  backendBaseUrl: string;
  projectPreset: ProjectPresetId;
  openRouterApiKey: string;
  model: string;
  serviceTier: OpenRouterServiceTier;
  reasoningEffort: OpenRouterReasoningEffort;
  aiBrokerProvider: AiBrokerProvider;
  l0CustomBaseUrl: string;
  remoteInferenceApiKey: string;
  llmRefinementEnabled: boolean;
  audioInputEnabled: boolean;
  audioEnhancementBackend: 'auto' | 'swarm';
  audioEnhancementBaseUrl: string;
  volunteerInferenceEnabled: boolean;
  /** Local row text: the installed bundle's declared decoder, or a forced one ('ctc' = e2e-tag CTC + word LM, 'llm' = LFM3). */
  localTextDecoder: 'bundle' | 'ctc' | 'llm';
  /** Local, LLM text model: prepare Draft text in the background once timestamps are published. Off by default: the
   * pass keeps the GPU busy while the user works; Draft prepares the text on demand. For L1 drafting only. */
  backgroundDraftText: boolean;
}

export interface LocalModelVerification {
  profile: 'strict-tensor-parity-v1' | 'fp16-semantic-preflight-v1';
  strictNumericPass: boolean;
  validationOnly: boolean;
  productionApproved: boolean;
  evaluatedClips: number;
  strictComparisonPassedClips: number;
  privateVerificationSha256: string;
  applicationDecisionSha256?: string;
  privatePreflightSha256?: string;
  lmBackendPassedClips?: number;
  lmBackendTestedClips?: number;
  lmBackendSemanticExact?: boolean;
  qualityApprovalSha256?: string;
  inferenceClosureSha256?: string;
  approvalMethod?: 'explicit-actual-data-and-native-approval' | 'explicit-owner-test-drive-approval' | 'explicit-owner-reviewed-metrics-approval';
}

export interface LocalInferenceProgress {
  phase: string;
  completed: number;
  total: number;
  lane?: string;
  model?: string;
  unit?: string;
  window?: number;
  batch?: number;
  clip?: number;
  frame?: number;
  /** Actual admitted deployment tier and numerical profile; hardware testing never changes these. */
  validationOnly?: boolean;
  strictNumericPass?: boolean;
  /** Monotonic performance.now() bounds for this phase, through the current observation. */
  phaseStartedAtMs?: number;
  phaseEndedAtMs?: number;
  phaseCompleted?: boolean;
}

export interface CapturedAudioTrack {
  trackId: string;
  speakerKey?: string;
  trackLabel?: string;
  source: string;
  blob: Blob;
  mimeType: string;
  /** Original (unenhanced) lane audio: the only audio Local e2e timing decodes. */
  originalBlob?: Blob;
  originalSource?: string;
}

export interface TranscriptRow {
  rowId: string;
  speakerKey: string;
  processedRecordingId?: string;
  startSeconds: number | null;
  endSeconds: number | null;
  text: string;
  index: number;
}

export interface TranscriptJob {
  jobId: string;
  taskScoped?: boolean;
  audioVariantKey?: string;
  /** False only when the operation consumes transcript text, not selected audio. */
  audioDependent?: boolean;
  readOnly?: boolean;
  rows: TranscriptRow[];
}


export interface L0DraftRow {
  id: string;
  lane: string;
  startSeconds: number;
  endSeconds: number;
  text: string;
}

export interface L0DraftResponse {
  rows: L0DraftRow[];
  summary: Record<string, unknown>;
  models: Record<string, unknown>;
}

export interface L0TimingToken {
  id: string;
  text: string;
  startSeconds: number;
  endSeconds: number;
}

export interface L0TimingSegment {
  id: string;
  startSeconds: number;
  endSeconds: number;
  startSample: number;
  endSample: number;
  sampleRate: number;
}

/** One decoded e2e-tag unit: SKAZ-rendered surface text, chunk-relative CTC frames [startFrame, endFrame) and its
 * per-angle-class mean frame probabilities (float32, 4 decimals). Enough to re-render any span of units. */
export interface L0E2EUnit {
  text: string;
  startFrame: number;
  endFrame: number;
  angleProbs: number[];
}

/** One complete learned-row text decode of cached shared-encoder frames; no acoustic graph replay. */
export interface L0E2EChunk {
  startSample: number;
  endSample: number;
  /** Absolute 640-sample lattice origin; learned edges need not lie on this lattice. */
  frameOriginSample: number;
  frames: number;
  units: L0E2EUnit[];
}

/** Input decoding provenance; only native WAV preserves the exact source sample rate. */
export interface L0AudioInputProvenance {
  decoder: 'native-wav' | 'browser-decoded';
  /** Rate of decoded PCM before our explicit resamplePoly; browser codecs may already have resampled. */
  decodedSampleRate: number;
  exactNativeRate: boolean;
}

/** One unit of an LLM row: its verbatim surface in the row text and its CTC-aligned frames [startFrame, endFrame). */
export interface L0LlmUnit {
  text: string;
  startFrame: number;
  endFrame: number;
}

/** One learned row transcribed by the LLM text decoder, force-aligned on the row's cached CTC frames. */
export interface L0LlmChunk {
  startSample: number;
  endSample: number;
  /** Absolute 640-sample lattice origin of the alignment window. */
  frameOriginSample: number;
  frames: number;
  /** Exact decoder output (pieces joined by one space); units are re-derived from it by the literal parser. */
  text: string;
  units: L0LlmUnit[];
  /** 'ctc': Viterbi forced alignment of the row's CTC targets; 'uniform': no finite alignment existed, units split the
   * row's own frames evenly. */
  alignment: 'ctc' | 'uniform';
  /** Units aligned on a substitute target (characters outside the CTC alphabet removed, or one blank frame). */
  approximateUnits: number[];
  /** Decoder runs: rows over 20 s are split at low-energy points into pieces of at most 18 s. */
  pieces: Array<{ startSample: number; endSample: number; generatedTokens: number; stoppedBy: 'stop' | 'length' }>;
}

interface L0E2ERecordBase {
  releaseId: string;
  bundleIdentity: string;
  /** Executing guarded ORT backend identity, independent of unchanged model bytes. */
  runtimeBuildSha256?: string;
  applicationSourceSha256?: string;
  graphSha256: string;
  /** SHA-256 of the text decoder configuration: e2e/decoder.json (CTC: sidecar, word LM, search parameters) or
   * e2e/text-decoder.json (LLM: decoder graph, text assets, CTC-target encoder). */
  decodeConfigSha256: string;
  segmentationSha256: string;
  frontendSha256: string;
  inputAudio: L0AudioInputProvenance;
  frameStrideSamples: number;
}

/** Persisted e2e decode of a lane; rows and tokens are derived from it. */
export type L0E2ERecord = L0E2ERecordBase & ({
  /** Reject pre-shared-encoder records even when persisted outside the current bundle. */
  pipeline: 'shared-encoder-learned-rows-v1';
  /** Parallel to learned rows: one complete decode, or no chunk when the row owns no CTC frames. Empty text is retained. */
  segments: Array<{ chunks: L0E2EChunk[] }>;
} | {
  /** LLM row text (kept verbatim), CTC forced alignment for unit timing. */
  pipeline: 'shared-encoder-learned-rows-llm-v1';
  segments: Array<{ chunks: L0LlmChunk[] }>;
});

export interface L0TimingTrack {
  lane: string;
  tokens: L0TimingToken[];
  segments: L0TimingSegment[];
  pcmSha256: string;
  sampleRate: number;
  /** Completed local e2e decode; survives content/offscreen worker restarts with this timing response. */
  e2e?: L0E2ERecord;
}

export interface L0TimingResponse {
  taskId: string;
  tracks: L0TimingTrack[];
  summary: Record<string, unknown>;
  models: Record<string, unknown>;
}

export type DraftRowStatus = 'rewritten' | 'unchanged' | 'failed';

export interface DraftRowResult {
  rowId: string;
  rewrittenText: string;
  status: DraftRowStatus;
  warnings: string[];
}

export interface DraftSummary {
  totalRows: number;
  rewrittenRows: number;
  unchangedRows: number;
  failedRows: number;
  anomalyCounts: Record<string, number>;
}

export interface DraftGenerationMeta {
  model: string;
  rulePackVersion: string;
  generatedAt: string;
}

export interface GenerateDraftRequest {
  projectPreset: ProjectPresetId;
  jobId: string;
  draftSessionId?: string;
  rows: TranscriptRow[];
  openRouterApiKey: string;
  model?: string;
  serviceTier?: OpenRouterServiceTier;
  reasoningEffort?: OpenRouterReasoningEffort;
}

export interface GenerateDraftResponse {
  draftRows: DraftRowResult[];
  summary: DraftSummary;
  generationMeta: DraftGenerationMeta;
}

export interface BrokerTranscriptSegment {
  rowId: string;
  speakerKey: string;
  startSeconds: number;
  endSeconds: number;
}

export interface BrokerRedistributionSegment {
  id: string;
  index: number;
  speakerKey: string;
  startSeconds: number | null;
  endSeconds: number | null;
  text: string;
}

export interface BrokerRedistributionAllocation {
  segmentId: string;
  text: string;
}

export interface BrokerRedistributionGroup {
  groupId: string;
  speakerKey: string;
  fullText: string;
  segments: BrokerRedistributionSegment[];
  draftAllocations: BrokerRedistributionAllocation[];
}

export interface BrokerRedistributionMove {
  fromIndex: number;
  toIndex: number;
  sentenceCount: number;
}

export interface BrokerRedistributionReview {
  acceptDraft: boolean;
  moves: BrokerRedistributionMove[];
  notes?: string;
}

export interface BrokerRedistributeTextRequest {
  openRouterApiKey: string;
  model?: string;
  serviceTier?: OpenRouterServiceTier;
  reasoningEffort?: OpenRouterReasoningEffort;
  groups: BrokerRedistributionGroup[];
}

export type BrokerRedistributeTextResult =
  | {
      groupId: string;
      ok: true;
      review: BrokerRedistributionReview;
      model: string;
    }
  | {
      groupId: string;
      ok: false;
      error: string;
    };

export interface BrokerRedistributeTextResponse {
  model: string;
  results: BrokerRedistributeTextResult[];
}

export interface GenerateDraftStartedEvent {
  jobId: string;
  totalRows: number;
}

export interface GenerateDraftRowEvent {
  row: DraftRowResult;
  completedRows: number;
  totalRows: number;
  summary: DraftSummary;
}

export interface GenerateDraftErrorEvent {
  error: string;
}

export interface DiffPreviewItem {
  rowId: string;
  index: number;
  before: string;
  after: string;
  status: DraftRowStatus;
  warnings: string[];
}

export interface ApplyDraftResult {
  appliedCount: number;
  missingRowIds: string[];
}

export interface DraftSessionState {
  capturedJob: TranscriptJob | null;
  draftResponse: GenerateDraftResponse | null;
}

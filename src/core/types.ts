export type ProjectPresetId = 'ru-gold-2sp-v1';
export type OpenRouterServiceTier = 'default' | 'flex' | 'priority';
export type OpenRouterReasoningEffort = 'default' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
export type AiBrokerProvider = 'auto' | 'remote-openrouter' | 'local-gemini-nano';

export interface ExtensionSettings {
  mode: 'local' | 'simple' | 'advanced';
  backendBaseUrl: string;
  projectPreset: ProjectPresetId;
  openRouterApiKey: string;
  model: string;
  serviceTier: OpenRouterServiceTier;
  reasoningEffort: OpenRouterReasoningEffort;
  aiBrokerProvider: AiBrokerProvider;
  l0ReplacementPreviewEnabled: boolean;
  l0CustomBaseUrl: string;
  l0DontRunLlm: boolean;
  audioInputEnabled: boolean;
  audioEnhancementBackend: 'auto' | 'swarm';
  localModelsEnabled: boolean;
  volunteerInferenceEnabled: boolean;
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
  /** Original lane PCM for acoustic event decisions when blob is the selected enhanced/mixed source. */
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

/** JSON-safe sparse model answers; null means unavailable/truncated, never a manufactured prediction. */
export interface L0EnsembleAnswers {
  punct: number[][];
  number: Array<number | null>;
  aux: Array<{ case: number[]; yo: number[]; qopen: number[]; qclose: number[]; cont: number[] } | null>;
}

export interface L0TimingTrack {
  punctuationLabels?: number[];
  lane: string;
  tokens: L0TimingToken[];
  segments: L0TimingSegment[];
  pcmSha256: string;
  sampleRate: number;
  /** Completed local ensemble rows survive content/offscreen worker restarts with this timing response. */
  ensemble?: {
    releaseId: string;
    bundleIdentity: string;
    /** Executing guarded ORT backend identity, independent of unchanged model bytes. */
    runtimeBuildSha256: string;
    /** Present only for the independently identified latent-stitch Local release. */
    stitch?: { architecture: 'n24-raw-shared-source-prefix12'; sourceCalls: number; coreCalls?: number; originalEventPrefixCalls: number };
    originalSha256: string;
    originalSampleRate: number;
    originalSampleCount: number;
    sourceRows: L0DraftRow[];
    answers: L0EnsembleAnswers;
    eventTexts: string[];
    rows: L0DraftRow[];
  };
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

export interface BrokerTranscribeSegmentRequest {
  openRouterApiKey: string;
  model?: string;
  serviceTier?: OpenRouterServiceTier;
  reasoningEffort?: OpenRouterReasoningEffort;
  segment: BrokerTranscriptSegment;
}

export interface BrokerTranscribeSegmentResponse {
  text: string;
  model: string;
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

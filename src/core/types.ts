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
  /** Optional, independent proofreading of generated rows before the first editor write. */
  draftProofreading?: 'local' | 'hydrogen' | 'isolated' | 'panel' | 'qa';
  audioInputEnabled: boolean;
  audioEnhancementBackend: 'auto' | 'swarm';
  audioEnhancementBaseUrl: string;
  volunteerInferenceEnabled: boolean;
  /** Local row text: the installed bundle's declared decoder, or a forced one ('ctc' = e2e-tag CTC + word LM, 'llm' = LFM3). */
  localTextDecoder: 'bundle' | 'ctc' | 'llm';
  /** Local, LLM text model: prepare Draft text in the background once timestamps are published. Off by default: the
   * pass keeps the GPU busy while the user works; Draft prepares the text on demand. For L1 drafting only. */
  backgroundDraftText: boolean;
  /** Tasks with three or more speakers (the timing model reads one peer lane): 'silent' times each speaker with no peer,
   * 'loudest' (experimental) with the per-moment loudest other speaker, 'off' refuses them. Local and Remote GPU. */
  multiSpeakerDrafts: 'silent' | 'loudest' | 'off';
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
  /** Native recording lane ids (processedRecordingId) of the task, including lanes with no rows yet. */
  speakerLanes?: string[];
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

export interface BrokerPunctuateTextRequest {
  openRouterApiKey: string;
  text: string;
}

export interface BrokerPunctuateTextResponse {
  text: string;
  added: number;
  removed: number;
  model: string;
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

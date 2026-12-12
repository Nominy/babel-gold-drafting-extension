import { createSettingsStore } from '@nominy/babel-extension-frontend';
import { INFERENCE_RELEASE } from './inference-release';
import type { MultiPeerMode } from '@nominy/babel-inference-core/contracts';
import type { ExtensionSettings } from './types';

export const SETTINGS_STORAGE_KEY = 'babel_gold_drafting_settings';
export const PUBLIC_L0_BASE_URL =
  'https://reviewgen.ovh/a3f73d6cf25fa138be653daaf2d7cd0702c0b2d69c40fb9eaee4e07d4b067dd5';
const PUBLIC_L0_URL = new URL(PUBLIC_L0_BASE_URL);
declare const __BABEL_DEV_LOCAL_MODEL_URL__: string | undefined;
declare const __BABEL_PRIVATE_VALIDATION_BUILD__: boolean | undefined;
export const IS_PRIVATE_VALIDATION_BUILD = typeof __BABEL_PRIVATE_VALIDATION_BUILD__ === 'boolean' && __BABEL_PRIVATE_VALIDATION_BUILD__;
export const PRIVATE_LOCAL_VALIDATION_NOTICE = 'Test build. Not approved for everyday use.';
const DEV_LOCAL_MODEL_URL =
  typeof __BABEL_DEV_LOCAL_MODEL_URL__ === 'string' ? __BABEL_DEV_LOCAL_MODEL_URL__ : '';
export const IS_DEV_LOCAL_MODEL = IS_PRIVATE_VALIDATION_BUILD || Boolean(DEV_LOCAL_MODEL_URL);
export const LOCAL_MODEL_BASE_URL = DEV_LOCAL_MODEL_URL || INFERENCE_RELEASE.modelBaseUrl;
export const LOCAL_MODEL_SAMPLE_URL = `${LOCAL_MODEL_BASE_URL}/sample-russian-15s.wav`;

/** URL overrides and a cached hardware-test marker cannot grant private validation admission. */
export function permitsPrivateLocalValidation(baseUrl: string): boolean {
  if (!IS_PRIVATE_VALIDATION_BUILD) return false;
  try {
    const actual = new URL(baseUrl), pinned = new URL(INFERENCE_RELEASE.modelBaseUrl);
    const valid = (url: URL) => ['http:', 'https:'].includes(url.protocol) &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
      !url.username && !url.password && !url.search && !url.hash &&
      url.pathname.replace(/\/+$/, '') === '/local-model';
    return valid(actual) && valid(pinned) && actual.toString().replace(/\/+$/, '') === pinned.toString().replace(/\/+$/, '');
  } catch { return false; }
}


export const DEFAULT_SETTINGS: ExtensionSettings = {
  executionLocation: 'local',
  backendBaseUrl: 'https://reviewgen.ovh',
  projectPreset: 'ru-gold-2sp-v1',
  openRouterApiKey: '',
  model: 'google/gemini-3-flash-preview',
  serviceTier: 'flex',
  reasoningEffort: 'low',
  aiBrokerProvider: 'auto',
  l0CustomBaseUrl: PUBLIC_L0_BASE_URL,
  remoteInferenceApiKey: '',
  llmRefinementEnabled: false,
  audioInputEnabled: true,
  audioEnhancementBackend: 'auto',
  audioEnhancementBaseUrl: PUBLIC_L0_BASE_URL,
  volunteerInferenceEnabled: false,
  localTextDecoder: 'bundle',
  backgroundDraftText: false,
  multiSpeakerDrafts: 'silent'
};

/** The multi-peer mode 3+ speaker tasks run with, or undefined when "3+ speaker drafts" is off. */
export function multiPeerMode(settings: Pick<ExtensionSettings, 'multiSpeakerDrafts'>): MultiPeerMode | undefined {
  return settings.multiSpeakerDrafts === 'off' ? undefined : settings.multiSpeakerDrafts;
}

export function isBrowserLocalMode(settings: ExtensionSettings): boolean {
  return settings.executionLocation === 'local';
}

export function normalizeL0CustomBaseUrl(input: unknown): string {
  if (typeof input !== 'string' || !input.trim()) {
    return '';
  }

  const candidate = input.trim();
  try {
    const url = new URL(candidate);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return '';
    }
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    if (url.protocol === 'http:' && url.hostname === PUBLIC_L0_URL.hostname && !url.port &&
        url.pathname === PUBLIC_L0_URL.pathname) url.protocol = 'https:';
    return url.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}



export function normalizeSettings(input: unknown): ExtensionSettings {
  const raw = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  // Legacy modes, enable flags and stored keys never opt into remote ASR or LLM refinement.
  const executionLocation = raw.executionLocation === 'remote' ? 'remote' : 'local';
  const llmRefinementEnabled = raw.llmRefinementEnabled === true;
  const backendBaseUrl =
    typeof raw.backendBaseUrl === 'string' && raw.backendBaseUrl.trim()
      ? raw.backendBaseUrl.trim().replace(/\/+$/, '')
      : DEFAULT_SETTINGS.backendBaseUrl;
  const projectPreset = raw.projectPreset === 'ru-gold-2sp-v1' ? raw.projectPreset : DEFAULT_SETTINGS.projectPreset;
  const openRouterApiKey = typeof raw.openRouterApiKey === 'string' ? raw.openRouterApiKey.trim() : DEFAULT_SETTINGS.openRouterApiKey;
  const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : DEFAULT_SETTINGS.model;
  const serviceTier =
    raw.serviceTier === 'default' || raw.serviceTier === 'priority' || raw.serviceTier === 'flex'
      ? raw.serviceTier
      : DEFAULT_SETTINGS.serviceTier;
  const reasoningEffort =
    raw.reasoningEffort === 'default' ||
    raw.reasoningEffort === 'none' ||
    raw.reasoningEffort === 'minimal' ||
    raw.reasoningEffort === 'low' ||
    raw.reasoningEffort === 'medium' ||
    raw.reasoningEffort === 'high' ||
    raw.reasoningEffort === 'xhigh'
      ? raw.reasoningEffort
      : DEFAULT_SETTINGS.reasoningEffort;
  const aiBrokerProvider =
    raw.aiBrokerProvider === 'auto' ||
    raw.aiBrokerProvider === 'remote-openrouter' ||
    raw.aiBrokerProvider === 'local-gemini-nano'
      ? raw.aiBrokerProvider
      : DEFAULT_SETTINGS.aiBrokerProvider;
  const remoteAddress = raw.l0CustomBaseUrl;
  const l0CustomBaseUrl = remoteAddress == null || (typeof remoteAddress === 'string' && !remoteAddress.trim())
    ? PUBLIC_L0_BASE_URL : normalizeL0CustomBaseUrl(remoteAddress);
  const remoteInferenceApiKey = typeof raw.remoteInferenceApiKey === 'string' ? raw.remoteInferenceApiKey.trim() : '';
  const audioInputEnabled =
    typeof raw.audioInputEnabled === 'boolean'
      ? raw.audioInputEnabled
      : DEFAULT_SETTINGS.audioInputEnabled;
  const audioEnhancementBackend = raw.audioEnhancementBackend === 'swarm' ? 'swarm' : 'auto';
  const audioEnhancementBaseUrl = normalizeL0CustomBaseUrl(
    raw.audioEnhancementBaseUrl ?? (raw.executionLocation === undefined ? raw.l0CustomBaseUrl : undefined)
  ) || PUBLIC_L0_BASE_URL;
  const volunteerInferenceEnabled =
    typeof raw.volunteerInferenceEnabled === 'boolean'
      ? raw.volunteerInferenceEnabled
      : DEFAULT_SETTINGS.volunteerInferenceEnabled;
  const localTextDecoder = raw.localTextDecoder === 'ctc' || raw.localTextDecoder === 'llm' ? raw.localTextDecoder : 'bundle';
  const backgroundDraftText = raw.backgroundDraftText === true;
  const multiSpeakerDrafts = raw.multiSpeakerDrafts === 'loudest' || raw.multiSpeakerDrafts === 'off'
    ? raw.multiSpeakerDrafts : DEFAULT_SETTINGS.multiSpeakerDrafts;

  return {
    executionLocation,
    backendBaseUrl,
    projectPreset,
    openRouterApiKey,
    model,
    serviceTier,
    reasoningEffort,
    aiBrokerProvider,
    l0CustomBaseUrl,
    remoteInferenceApiKey,
    llmRefinementEnabled,
    ...(!llmRefinementEnabled && (raw.draftProofreading === 'local' || raw.draftProofreading === 'hydrogen' ||
      raw.draftProofreading === 'isolated' || raw.draftProofreading === 'panel' || raw.draftProofreading === 'qa')
      ? { draftProofreading: raw.draftProofreading } : {}),
    audioInputEnabled,
    audioEnhancementBackend,
    audioEnhancementBaseUrl,
    volunteerInferenceEnabled,
    localTextDecoder,
    backgroundDraftText,
    multiSpeakerDrafts
  };
}

const settingsStore = createSettingsStore<ExtensionSettings>({
  storageKey: SETTINGS_STORAGE_KEY,
  defaults: DEFAULT_SETTINGS,
  normalize: normalizeSettings
});

export async function loadSettings(): Promise<ExtensionSettings> {
  return settingsStore.loadSettings();
}

export async function saveSettings(settings: unknown): Promise<ExtensionSettings> {
  return settingsStore.saveSettings(normalizeSettings(settings));
}

import { createSettingsStore } from '@nominy/babel-extension-frontend';
import { INFERENCE_RELEASE } from './inference-release';
import type { ExtensionSettings } from './types';

export const SETTINGS_STORAGE_KEY = 'babel_gold_drafting_settings';
export const PUBLIC_L0_BASE_URL =
  'https://reviewgen.ovh/a3f73d6cf25fa138be653daaf2d7cd0702c0b2d69c40fb9eaee4e07d4b067dd5';
declare const __BABEL_DEV_C_DENOISE_MODEL_URL__: string | undefined;
const DEV_C_DENOISE_MODEL_URL =
  typeof __BABEL_DEV_C_DENOISE_MODEL_URL__ === 'string' ? __BABEL_DEV_C_DENOISE_MODEL_URL__ : '';
export const IS_DEV_C_DENOISE = Boolean(DEV_C_DENOISE_MODEL_URL);
export const LOCAL_MODEL_BASE_URL = DEV_C_DENOISE_MODEL_URL || INFERENCE_RELEASE.modelBaseUrl;
export const LOCAL_MODEL_SAMPLE_URL = `${LOCAL_MODEL_BASE_URL}/sample-russian-15s.wav`;


export const DEFAULT_SETTINGS: ExtensionSettings = {
  mode: 'local',
  backendBaseUrl: 'https://reviewgen.ovh',
  projectPreset: 'ru-gold-2sp-v1',
  openRouterApiKey: '',
  model: 'google/gemini-3-flash-preview',
  serviceTier: 'flex',
  reasoningEffort: 'low',
  aiBrokerProvider: 'auto',
  l0ReplacementPreviewEnabled: true,
  l0CustomBaseUrl: PUBLIC_L0_BASE_URL,
  // Advanced-only preference. Local always finishes with the offline ensemble,
  // including when an existing profile retains a key and this preference is false.
  l0DontRunLlm: false,
  audioInputEnabled: true,
  audioEnhancementBackend: 'auto',
  localModelsEnabled: false,
  volunteerInferenceEnabled: false,
};

export function isBrowserLocalMode(settings: ExtensionSettings): boolean {
  return settings.mode === 'local' || (settings.mode === 'advanced' && settings.localModelsEnabled);
}

export function normalizeL0CustomBaseUrl(input: unknown): string {
  if (typeof input !== 'string' || !input.trim()) {
    return PUBLIC_L0_BASE_URL;
  }

  const candidate = input.trim();
  try {
    const url = new URL(candidate);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return PUBLIC_L0_BASE_URL;
    }
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    return url.toString().replace(/\/+$/, '');
  } catch {
    return PUBLIC_L0_BASE_URL;
  }
}



export function normalizeSettings(input: unknown): ExtensionSettings {
  const raw = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const mode =
    raw.mode === 'local' || raw.mode === 'simple' || raw.mode === 'advanced'
      ? raw.mode
      : Object.keys(raw).length > 0
        ? 'advanced'
        : DEFAULT_SETTINGS.mode;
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
  const l0ReplacementPreviewEnabled =
    typeof raw.l0ReplacementPreviewEnabled === 'boolean'
      ? raw.l0ReplacementPreviewEnabled
      : DEFAULT_SETTINGS.l0ReplacementPreviewEnabled;
  const l0CustomBaseUrl = normalizeL0CustomBaseUrl(raw.l0CustomBaseUrl);
  // Preserve the saved Advanced preference across mode switches; Local must never
  // use this flag or a stored API key to opt into remote rewriting.
  const l0DontRunLlm = raw.l0DontRunLlm === true;
  const audioInputEnabled =
    typeof raw.audioInputEnabled === 'boolean'
      ? raw.audioInputEnabled
      : DEFAULT_SETTINGS.audioInputEnabled;
  const audioEnhancementBackend = raw.audioEnhancementBackend === 'swarm' ? 'swarm' : 'auto';
  const localModelsEnabled = raw.localModelsEnabled === true;
  const volunteerInferenceEnabled =
    typeof raw.volunteerInferenceEnabled === 'boolean'
      ? raw.volunteerInferenceEnabled
      : DEFAULT_SETTINGS.volunteerInferenceEnabled;

  return {
    mode,
    backendBaseUrl,
    projectPreset,
    openRouterApiKey,
    model,
    serviceTier,
    reasoningEffort,
    aiBrokerProvider,
    l0ReplacementPreviewEnabled,
    l0CustomBaseUrl,
    l0DontRunLlm,
    audioInputEnabled,
    audioEnhancementBackend,
    localModelsEnabled,
    volunteerInferenceEnabled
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

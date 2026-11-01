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

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? value as T : fallback;
}

function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function normalizeSettings(input: unknown): ExtensionSettings {
  const raw = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const backendBaseUrl = trimmedString(raw.backendBaseUrl);
  return {
    mode: oneOf(raw.mode, ['local', 'simple', 'advanced'], Object.keys(raw).length > 0 ? 'advanced' : DEFAULT_SETTINGS.mode),
    backendBaseUrl: backendBaseUrl ? backendBaseUrl.replace(/\/+$/, '') : DEFAULT_SETTINGS.backendBaseUrl,
    projectPreset: oneOf(raw.projectPreset, ['ru-gold-2sp-v1'], DEFAULT_SETTINGS.projectPreset),
    openRouterApiKey: trimmedString(raw.openRouterApiKey),
    model: trimmedString(raw.model) || DEFAULT_SETTINGS.model,
    serviceTier: oneOf(raw.serviceTier, ['default', 'flex', 'priority'], DEFAULT_SETTINGS.serviceTier),
    reasoningEffort: oneOf(
      raw.reasoningEffort,
      ['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
      DEFAULT_SETTINGS.reasoningEffort
    ),
    aiBrokerProvider: oneOf(raw.aiBrokerProvider, ['auto', 'remote-openrouter', 'local-gemini-nano'], DEFAULT_SETTINGS.aiBrokerProvider),
    l0ReplacementPreviewEnabled: booleanOr(raw.l0ReplacementPreviewEnabled, DEFAULT_SETTINGS.l0ReplacementPreviewEnabled),
    l0CustomBaseUrl: normalizeL0CustomBaseUrl(raw.l0CustomBaseUrl),
    // Preserve the saved Advanced preference across mode switches; Local must never
    // use this flag or a stored API key to opt into remote rewriting.
    l0DontRunLlm: raw.l0DontRunLlm === true,
    audioInputEnabled: booleanOr(raw.audioInputEnabled, DEFAULT_SETTINGS.audioInputEnabled),
    audioEnhancementBackend: raw.audioEnhancementBackend === 'swarm' ? 'swarm' : 'auto',
    localModelsEnabled: raw.localModelsEnabled === true,
    volunteerInferenceEnabled: booleanOr(raw.volunteerInferenceEnabled, DEFAULT_SETTINGS.volunteerInferenceEnabled)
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

/** The store persists only `normalizeSettings(settings)`. */
export async function saveSettings(settings: unknown): Promise<ExtensionSettings> {
  return settingsStore.saveSettings(settings as ExtensionSettings);
}

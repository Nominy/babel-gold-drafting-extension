import type { SettingsField, SettingsGroup, SettingsSchema } from './community-protocol';
import { DEFAULT_SETTINGS, PUBLIC_L0_BASE_URL, normalizeSettings } from './settings';
import type { ExtensionSettings } from './types';

/** Facts the schema needs beyond stored settings. */
export interface GoldSchemaContext {
  version: string;
  /** Private validation builds never volunteer, whatever is saved. */
  volunteeringAvailable: boolean;
}

type Option = { value: string; label: string };
type EditableField =
  | { key: keyof ExtensionSettings; type: 'boolean' }
  | { key: keyof ExtensionSettings; type: 'select'; options: Option[] }
  | { key: keyof ExtensionSettings; type: 'text'; maxLength: number };

const PLACE_OPTIONS: Option[] = [
  { value: 'local', label: 'Этот компьютер' },
  { value: 'remote', label: 'Удалённый GPU (аудио отправляется на сервер)' }
];
const TEXT_MODEL_OPTIONS: Option[] = [
  { value: 'bundle', label: 'Как задано в моделях' },
  { value: 'llm', label: 'LLM (LFM3)' },
  { value: 'ctc', label: 'CTC (e2e-tag)' }
];
const DENOISE_OPTIONS: Option[] = [
  { value: 'auto', label: 'Этот компьютер' },
  { value: 'swarm', label: 'Удалённый GPU (аудио отправляется на сервер)' }
];
const SPEED_OPTIONS: Option[] = [
  { value: 'flex', label: 'Flex (дешевле, медленнее)' },
  { value: 'default', label: 'Обычная' },
  { value: 'priority', label: 'Priority (быстрее, дороже)' }
];
const REASONING_OPTIONS: Option[] = [
  { value: 'low', label: 'Низкая' },
  { value: 'default', label: 'Как у провайдера' },
  { value: 'none', label: 'Без рассуждений' },
  { value: 'minimal', label: 'Минимальная' },
  { value: 'medium', label: 'Средняя' },
  { value: 'high', label: 'Высокая' },
  { value: 'xhigh', label: 'Очень высокая' }
];
const HELPER_AI_OPTIONS: Option[] = [
  { value: 'auto', label: 'Автоматически' },
  { value: 'remote-openrouter', label: 'Только OpenRouter' },
  { value: 'local-gemini-nano', label: 'Только Gemini Nano (на этом компьютере)' }
];
const MODEL_MAX_LENGTH = 200;

/** Every setting the Community Center may change, with the same choices as the options page. */
const EDITABLE_FIELDS: readonly EditableField[] = [
  { key: 'executionLocation', type: 'select', options: PLACE_OPTIONS },
  { key: 'localTextDecoder', type: 'select', options: TEXT_MODEL_OPTIONS },
  { key: 'backgroundDraftText', type: 'boolean' },
  { key: 'audioEnhancementBackend', type: 'select', options: DENOISE_OPTIONS },
  { key: 'llmRefinementEnabled', type: 'boolean' },
  { key: 'model', type: 'text', maxLength: MODEL_MAX_LENGTH },
  { key: 'serviceTier', type: 'select', options: SPEED_OPTIONS },
  { key: 'reasoningEffort', type: 'select', options: REASONING_OPTIONS },
  { key: 'audioInputEnabled', type: 'boolean' },
  { key: 'aiBrokerProvider', type: 'select', options: HELPER_AI_OPTIONS },
  { key: 'volunteerInferenceEnabled', type: 'boolean' }
];

const SECRET_KEYS: Record<string, true> = { openRouterApiKey: true, remoteInferenceApiKey: true };
const FULL_SETTINGS_ONLY_KEYS: Record<string, true> = { l0CustomBaseUrl: true, audioEnhancementBaseUrl: true, backendBaseUrl: true };

function serverLabel(url: string, defaultUrl: string, defaultLabel: string): string {
  return url === defaultUrl ? defaultLabel : url || 'Не указан';
}

function field(settings: ExtensionSettings, key: keyof ExtensionSettings, label: string,
  extra: { help?: string; disabled?: boolean; placeholder?: string } = {}): SettingsField {
  const definition = EDITABLE_FIELDS.find((item) => item.key === key);
  if (!definition) throw new Error(`No editable field ${key}`);
  const common = { key, label, ...(extra.help ? { help: extra.help } : {}), ...(extra.disabled ? { disabled: true } : {}) };
  const value = settings[key];
  if (definition.type === 'boolean') return { ...common, type: 'boolean', value: value === true };
  if (definition.type === 'select') return { ...common, type: 'select', value: String(value), options: definition.options.map((option) => ({ ...option })) };
  return { ...common, type: 'text', value: String(value), maxLength: definition.maxLength,
    ...(extra.placeholder ? { placeholder: extra.placeholder } : {}) };
}

/** Gold's user-facing settings in the shared Community Center shape. Secrets appear only as `status` lines. */
export function buildGoldSettingsSchema(settings: ExtensionSettings, context: GoldSchemaContext): SettingsSchema {
  const remote = settings.executionLocation === 'remote';
  const polishOff = !settings.llmRefinementEnabled;
  const groups: SettingsGroup[] = [
    {
      id: 'drafting',
      title: 'Черновики',
      description: 'Черновики и таймкоды слов для ваших задач. После изменения обновите вкладку Babel.',
      fields: [
        field(settings, 'executionLocation', 'Где создаются черновики и таймкоды', {
          help: '«Этот компьютер» — аудио остаётся у вас, нужны загруженные модели. «Удалённый GPU» — аудио задачи отправляется на сервер.'
        }),
        field(settings, 'localTextDecoder', 'Модель текста', {
          help: 'Какая модель пишет текст строк на этом компьютере. «Как задано в моделях» — выбор загруженных моделей.',
          disabled: remote
        }),
        field(settings, 'backgroundDraftText', 'Готовить текст черновика в фоне', {
          help: 'После таймкодов модель текста заранее пишет текст для Draft. Занимает видеокарту, пока вы работаете; только для черновиков L1. Выключено: текст подготовится при нажатии Draft.',
          disabled: remote
        })
      ]
    },
    {
      id: 'denoise',
      title: 'Шумоподавление',
      fields: [
        field(settings, 'audioEnhancementBackend', 'Где работает шумоподавление', {
          help: '«Удалённый GPU» отправляет аудио задачи на сервер шумоподавления.'
        })
      ]
    },
    {
      id: 'ai-polish',
      title: 'Улучшение с ИИ',
      description: 'Необязательно. Черновики отправляются в OpenRouter и оплачиваются вашим API-ключом.',
      fields: [
        field(settings, 'llmRefinementEnabled', 'Улучшать черновики с помощью ИИ'),
        { key: 'openRouterApiKey', label: 'API-ключ OpenRouter', type: 'status', value: settings.openRouterApiKey ? 'Сохранён' : 'Не добавлен. Добавьте его в полных настройках.' },
        field(settings, 'model', 'Модель ИИ', { placeholder: DEFAULT_SETTINGS.model, disabled: polishOff }),
        field(settings, 'serviceTier', 'Скорость', {
          help: 'Flex дешевле, но медленнее. Priority быстрее, но дороже.',
          disabled: polishOff
        }),
        field(settings, 'reasoningEffort', 'Глубина рассуждений', { disabled: polishOff }),
        field(settings, 'audioInputEnabled', 'Отправлять аудио', { help: 'Аудио задачи тоже отправляется.', disabled: polishOff })
      ]
    },
    {
      id: 'helper-ai',
      title: 'ИИ для Babel Helper',
      fields: [
        field(settings, 'aiBrokerProvider', 'ИИ для Babel Helper', {
          help: 'Используется, когда вы просите Babel Helper о помощи ИИ. «Автоматически» — OpenRouter, если он настроен, иначе Gemini Nano.'
        })
      ]
    },
    {
      id: 'volunteer',
      title: 'Помощь другим пользователям',
      fields: [
        field(settings, 'volunteerInferenceEnabled', 'Отдавать мой GPU другим пользователям', context.volunteeringAvailable
          ? { help: 'Обрабатывает аудио других пользователей на этом компьютере. Использует ваш GPU и интернет. По умолчанию выключено.' }
          : { help: 'Недоступно в этой тестовой сборке.', disabled: true })
      ]
    },
    {
      id: 'servers',
      title: 'Серверы',
      description: 'Изменяются в полных настройках.',
      fields: [
        { key: 'l0CustomBaseUrl', label: 'Сервер удалённого GPU', type: 'status', value: serverLabel(settings.l0CustomBaseUrl, PUBLIC_L0_BASE_URL, 'Бесплатный общий сервер') },
        { key: 'remoteInferenceApiKey', label: 'Ключ доступа к удалённому GPU', type: 'status', value: settings.remoteInferenceApiKey ? 'Сохранён' : 'Не добавлен (нужен только для частных серверов)' },
        { key: 'audioEnhancementBaseUrl', label: 'Сервер шумоподавления', type: 'status', value: serverLabel(settings.audioEnhancementBaseUrl, PUBLIC_L0_BASE_URL, 'Бесплатный общий сервер') },
        { key: 'backendBaseUrl', label: 'Сервер улучшения с ИИ', type: 'status', value: serverLabel(settings.backendBaseUrl, DEFAULT_SETTINGS.backendBaseUrl, 'Сервер Gold (reviewgen.ovh)') }
      ]
    }
  ];
  return { extension: 'gold', version: context.version, groups };
}

export interface GoldSettingsUpdateContext {
  volunteeringAvailable: boolean;
  /** Whether Chrome already lets Gold reach this server; the background cannot ask for permission. */
  hasHostPermission: (url: string) => Promise<boolean>;
}

export type GoldSettingsUpdateResult =
  | { ok: true; settings: ExtensionSettings }
  | { ok: false; error: string };

/** Validates one Community Center change and returns the normalized settings to save. */
export async function applyGoldSettingsUpdate(
  current: ExtensionSettings,
  key: string,
  value: unknown,
  context: GoldSettingsUpdateContext
): Promise<GoldSettingsUpdateResult> {
  if (Object.hasOwn(SECRET_KEYS, key)) return { ok: false, error: 'Ключи можно изменить только в полных настройках Gold.' };
  if (Object.hasOwn(FULL_SETTINGS_ONLY_KEYS, key)) return { ok: false, error: 'Адреса серверов можно изменить только в полных настройках Gold.' };
  const definition = EDITABLE_FIELDS.find((item) => item.key === key);
  if (!definition) return { ok: false, error: 'В Gold нет такой настройки.' };
  if (definition.type === 'boolean' && typeof value !== 'boolean') return { ok: false, error: 'Выберите «вкл.» или «выкл.».' };
  if (definition.type === 'select' && (typeof value !== 'string' || !definition.options.some((option) => option.value === value))) {
    return { ok: false, error: 'Выберите один из предложенных вариантов.' };
  }
  if (definition.type === 'text' && (typeof value !== 'string' || value.length > definition.maxLength)) {
    return { ok: false, error: `Текст должен быть не длиннее ${definition.maxLength} символов.` };
  }
  if (key === 'volunteerInferenceEnabled' && value === true && !context.volunteeringAvailable) {
    return { ok: false, error: 'Помощь волонтёром недоступна в этой тестовой сборке.' };
  }
  const next = normalizeSettings({ ...current, [key]: value });
  if (key === 'executionLocation' && next.executionLocation === 'remote') {
    if (!next.l0CustomBaseUrl) return { ok: false, error: 'Сначала укажите адрес сервера удалённого GPU в полных настройках Gold.' };
    if (!(await context.hasHostPermission(next.l0CustomBaseUrl))) {
      return { ok: false, error: 'Chrome нужно ваше разрешение для связи с сервером удалённого GPU. Выберите Remote GPU в полных настройках Gold и нажмите Save.' };
    }
  }
  if (key === 'audioEnhancementBackend' && next.audioEnhancementBackend === 'swarm' &&
      !(await context.hasHostPermission(next.audioEnhancementBaseUrl))) {
    return { ok: false, error: 'Chrome нужно ваше разрешение для связи с сервером шумоподавления. Выберите Remote GPU в полных настройках Gold и нажмите Save.' };
  }
  return { ok: true, settings: next };
}

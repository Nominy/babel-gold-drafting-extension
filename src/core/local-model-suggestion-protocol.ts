export const OPEN_LOCAL_MODEL_OPTIONS_MESSAGE_TYPE =
  'babel-gold-drafting:open-local-model-options';

export function isOpenLocalModelOptionsMessage(
  value: unknown
): value is { type: typeof OPEN_LOCAL_MODEL_OPTIONS_MESSAGE_TYPE } {
  return typeof value === 'object' && value !== null && 'type' in value &&
    value.type === OPEN_LOCAL_MODEL_OPTIONS_MESSAGE_TYPE;
}

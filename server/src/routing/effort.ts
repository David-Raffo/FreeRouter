import { getSetting } from '../db.js';
import type { Provider } from '../providers/types.js';
import { markReasoningMode, type ReasoningMode, type StoredModel } from '../store.js';

const CLIENT_FIELDS = ['reasoning_effort', 'reasoning', 'thinking', 'chat_template_kwargs', 'enable_thinking'];
const ORDER: ReasoningMode[] = ['none', 'low', 'off'];

export function reduceReasoningEnabled(): boolean {
  return getSetting('reduce_reasoning') !== 'false';
}

export function clientControlsReasoning(body: Record<string, unknown>): boolean {
  return CLIENT_FIELDS.some((field) => body[field] !== undefined);
}

export function reasoningModeFor(model: StoredModel): ReasoningMode {
  return model.reasoningMode ?? ORDER[0]!;
}

export function applyReasoningEffort(
  body: Record<string, unknown>,
  model: StoredModel,
  provider: Provider,
  mode: ReasoningMode | null,
): Record<string, unknown> {
  if (mode === null || mode === 'off' || clientControlsReasoning(body)) return body;
  if (provider.reasoningStyle === 'object') return { ...body, reasoning: { effort: mode } };
  return { ...body, reasoning_effort: mode };
}

export function initialReasoningMode(body: Record<string, unknown>, model: StoredModel): ReasoningMode | null {
  if (!reduceReasoningEnabled() || clientControlsReasoning(body)) return null;
  const mode = reasoningModeFor(model);
  return mode === 'off' ? null : mode;
}

export function rejectsReasoning(message: string): boolean {
  return /reason|effort|think/i.test(message);
}

export function rejectsUnknownField(message: string): boolean {
  if (/stream/i.test(message)) return false;
  return /unrecogni|unknown|unexpected|not permitted|extra (field|input|param)|additional propert|unsupported (param|argument|field)/i.test(message);
}

export function disableReasoning(model: StoredModel): null {
  markReasoningMode(model.providerId, model.id, 'off');
  model.reasoningMode = 'off';
  return null;
}

export function downgradeReasoning(model: StoredModel, mode: ReasoningMode): ReasoningMode | null {
  const next = ORDER[ORDER.indexOf(mode) + 1] ?? 'off';
  markReasoningMode(model.providerId, model.id, next);
  model.reasoningMode = next;
  return next === 'off' ? null : next;
}

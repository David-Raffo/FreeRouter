import { getProvider } from '../providers/registry.js';
import type { ProviderId } from '../providers/types.js';
import { bumpAutoUsage, getAutoUsage, listModels } from '../store.js';
import { effectiveLimits } from './quota.js';

export const AUTO_BUDGET_SHARE = 0.15;
export const AUTO_BUDGET_MIN = 2;
export const AUTO_BUDGET_UNLIMITED = 150;

export function automaticBudget(providerId: ProviderId): number {
  const provider = getProvider(providerId);
  if (!provider) return 0;
  if (provider.autoBudget !== null) return provider.autoBudget;

  const anyModel = listModels(false).find((model) => model.providerId === providerId);
  const { rpd } = effectiveLimits(providerId, anyModel?.id ?? '');
  if (rpd === null) return AUTO_BUDGET_UNLIMITED;
  return Math.max(AUTO_BUDGET_MIN, Math.floor(rpd * AUTO_BUDGET_SHARE));
}

export function automaticRemaining(providerId: ProviderId): number {
  return Math.max(0, automaticBudget(providerId) - getAutoUsage(providerId));
}

export function canSpendAutomatic(providerId: ProviderId): boolean {
  return automaticRemaining(providerId) > 0;
}

export function spendAutomatic(providerId: ProviderId): void {
  bumpAutoUsage(providerId);
}

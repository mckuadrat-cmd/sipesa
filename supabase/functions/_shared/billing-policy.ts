export const DEFAULT_MINIMUM_TOPUP_TOKENS = 1;
export const MAXIMUM_MINIMUM_TOPUP_TOKENS = 1_000_000;

export function validMinimumTopupTokens(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) &&
    value >= DEFAULT_MINIMUM_TOPUP_TOKENS && value <= MAXIMUM_MINIMUM_TOPUP_TOKENS;
}

export function minimumTopupTokens(value: unknown): number {
  return validMinimumTopupTokens(value) ? value : DEFAULT_MINIMUM_TOPUP_TOKENS;
}

export function quickTopupAmounts(minimum: number): number[] {
  const base = [100, 250, 500, 1000].filter((amount) => amount >= minimum);
  return minimum > DEFAULT_MINIMUM_TOPUP_TOKENS && !base.includes(minimum) ? [minimum, ...base] : base.length ? base : [minimum];
}

import { GwmError } from './errors.js';

/** Positive integer durations, exact units, bounded by safe millisecond arithmetic. */
export function parseDuration(value: unknown): number {
  const match = typeof value === 'string' ? /^([1-9]\d*)(ms|s|m|h|d)$/.exec(value) : null;
  const units: Record<string, number> = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };
  const result = match ? Number(match[1]) * units[match[2]!]! : NaN;
  if (!Number.isSafeInteger(result) || result <= 0)
    throw new GwmError('CONFIG_INVALID', '时长必须为正整数并带 ms/s/m/h/d 单位', { value });
  return result;
}

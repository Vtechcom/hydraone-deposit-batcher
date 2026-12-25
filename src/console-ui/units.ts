// Amounts and durations between what a person types and what the API takes, and the merge of a
// refreshed list. Free of the DOM, so that the tests can read it.

export type Unit = 's' | 'min' | 'h';
export const UNIT_SECONDS: Record<Unit, number> = { s: 1, min: 60, h: 3600 };

export type Parsed = { ok: true; value: string } | { ok: false; problem: 'number' | 'ambiguous' | 'decimals' };

/** A plain decimal, with a comma or a point. Thousands separators are refused, not guessed. */
function decimal(text: string): { whole: string; fraction: string } | 'number' | 'ambiguous' {
  const match = /^(\d+)(?:[.,](\d*))?$/.exec(text.trim());
  if (!match) return 'number';
  const [, whole = '', fraction = ''] = match;
  // "1.500" is one thousand five hundred to some and one and a half to others.
  if (/^[1-9]\d{0,2}$/.test(whole) && /^\d{3}$/.test(fraction)) return 'ambiguous';
  return { whole, fraction };
}

export function parseAda(text: string): Parsed {
  const number = decimal(text);
  if (typeof number === 'string') return { ok: false, problem: number };
  const fraction = number.fraction.replace(/0+$/, '');
  if (fraction.length > 6) return { ok: false, problem: 'decimals' };
  return { ok: true, value: String(BigInt(number.whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'))) };
}

/** Whole seconds, from a number of the given unit. */
export function parseDuration(text: string, unit: Unit): Parsed {
  const number = decimal(text);
  if (typeof number === 'string') return { ok: false, problem: number };
  const seconds = Number(`${number.whole}.${number.fraction || '0'}`) * UNIT_SECONDS[unit];
  // A third of a minute is typed as 0.333333 and still means 20 seconds.
  if (Math.abs(seconds - Math.round(seconds)) > 0.01) return { ok: false, problem: 'decimals' };
  return { ok: true, value: String(Math.round(seconds)) };
}

/** Lovelace as ADA, with the given separators. */
export function adaText(lovelace: string | bigint, point = '.', group = ''): string {
  const value = BigInt(lovelace);
  const sign = value < 0n ? '-' : '';
  const positive = value < 0n ? -value : value;
  const whole = String(positive / 1_000_000n).replace(/\B(?=(\d{3})+(?!\d))/g, group);
  const fraction = String(positive % 1_000_000n)
    .padStart(6, '0')
    .replace(/0+$/, '');
  return `${sign}${whole}${fraction && point}${fraction}`;
}

/** The largest unit that says these seconds exactly, with at most one decimal for hours. */
export function bestUnit(seconds: number): Unit {
  if (seconds >= 3600 && seconds % 360 === 0) return 'h';
  if (seconds >= 60 && seconds % 6 === 0) return 'min';
  return 's';
}

/**
 * A refreshed first page over a list that may have older pages loaded. The fresh rows replace
 * everything as new as their oldest one, so that a row that grew or moved is not shown twice;
 * when the two no longer meet, the older rows are let go rather than shown with a hole.
 */
export function mergeNewest<T extends { id: number }>(
  held: { items: T[]; next: number | null } | null,
  fresh: { items: T[]; next: number | null },
): { items: T[]; next: number | null } {
  const oldest = fresh.items.at(-1)?.id;
  const newestHeld = held?.items[0]?.id;
  if (!held || fresh.next === null || oldest === undefined || newestHeld === undefined || newestHeld < oldest) {
    return fresh;
  }
  const older = held.items.filter((item) => item.id < oldest);
  return older.length ? { items: [...fresh.items, ...older], next: held.next } : fresh;
}

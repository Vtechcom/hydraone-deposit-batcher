import { describe, expect, it } from 'vitest';
import { adaText, mergeNewest, parseAda, parseDuration } from '../src/console-ui/units.ts';

describe('amounts and durations typed into the console', () => {
  it('turns ADA into lovelace without rounding, and back', () => {
    expect(parseAda('1,5')).toEqual({ ok: true, value: '1500000' });
    expect(parseAda('123456789012.000001')).toEqual({ ok: true, value: '123456789012000001' });
    expect(adaText('123456789012000001')).toBe('123456789012.000001');
  });

  it('refuses what could be read as two different amounts', () => {
    expect(parseAda('1.500')).toEqual({ ok: false, problem: 'ambiguous' });
    expect(parseAda('1,500')).toEqual({ ok: false, problem: 'ambiguous' });
    expect(parseAda('0.125')).toEqual({ ok: true, value: '125000' });
    expect(parseAda('0.0000001')).toEqual({ ok: false, problem: 'decimals' });
  });

  it('turns a part of a unit into whole seconds only', () => {
    expect(parseDuration('1.5', 'h')).toEqual({ ok: true, value: '5400' });
    expect(parseDuration('0.333333', 'min')).toEqual({ ok: true, value: '20' });
    expect(parseDuration('1.5', 's')).toEqual({ ok: false, problem: 'decimals' });
  });
});

describe('a refreshed list', () => {
  const page = (ids: number[], next: number | null) => ({ items: ids.map((id) => ({ id })), next });

  it('keeps the older rows that were loaded, and nothing twice', () => {
    expect(mergeNewest(page([9, 8, 7, 6], 6), page([10, 9, 8], 8))).toEqual(page([10, 9, 8, 7, 6], 6));
  });

  it('lets the older rows go rather than leave a hole in them', () => {
    expect(mergeNewest(page([9, 8, 7], 7), page([30, 29, 28], 28))).toEqual(page([30, 29, 28], 28));
  });
});

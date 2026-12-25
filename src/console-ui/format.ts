// How amounts, times and durations read, in the language of the page.

import { lang, t } from './i18n.ts';
import { adaText, UNIT_SECONDS, type Unit } from './units.ts';

const separators = () => (lang === 'vi' ? { point: ',', group: '.' } : { point: '.', group: ',' });

export const ada = (lovelace: string | null | undefined): string => {
  if (lovelace === null || lovelace === undefined) return t('ui.unknown');
  const { point, group } = separators();
  return `${adaText(lovelace, point, group)} ADA`;
};

/** As it is typed into a field: no thousands separator. */
export const adaField = (lovelace: string): string => adaText(lovelace, separators().point);

export const numberText = (value: number, digits = 1): string =>
  new Intl.NumberFormat(lang === 'vi' ? 'vi-VN' : 'en-US', { maximumFractionDigits: digits }).format(value);

/** As it is typed into a field of a duration. */
export const durationField = (seconds: number, unit: Unit): string =>
  String(Math.round((seconds / UNIT_SECONDS[unit]) * 1e6) / 1e6).replace('.', separators().point);

export function duration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '…';
  const [sec, min, hour, day] = lang === 'vi' ? ['giây', 'phút', 'giờ', 'ngày'] : ['s', 'min', 'h', 'd'];
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 10_000) return `${numberText(ms / 1000)} ${sec}`;
  const seconds = Math.round(ms / 1000);
  const join = (a: number, au: string, b: number, bu: string) => (b ? `${a} ${au} ${b} ${bu}` : `${a} ${au}`);
  if (seconds < 60) return `${seconds} ${sec}`;
  if (seconds < 3600) return join(Math.floor(seconds / 60), min, seconds % 60, sec);
  if (seconds < 86_400) return join(Math.floor(seconds / 3600), hour, Math.floor((seconds % 3600) / 60), min);
  return join(Math.floor(seconds / 86_400), day, Math.floor((seconds % 86_400) / 3600), hour);
}

const two = (n: number) => String(n).padStart(2, '0');

/** The time of day, with the date when it is not today. */
export function time(ms: number): string {
  const date = new Date(ms);
  const clock = `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
  if (date.toDateString() === new Date().toDateString()) return clock;
  const day = lang === 'vi' ? `${two(date.getDate())}/${two(date.getMonth() + 1)}` : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return `${day} ${clock}`;
}

export const short = (hex: string, head = 8, tail = 6): string =>
  hex.length > head + tail + 1 ? `${hex.slice(0, head)}…${hex.slice(-tail)}` : hex;

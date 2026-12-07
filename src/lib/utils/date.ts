import type { Locale } from './number_parse';
import * as m from '$lib/paraglide/messages';

/**
 * Formats an ISO date string for display.
 * vi-VN: dd/mm/yyyy
 * en-US: mm/dd/yyyy
 */
export function formatDate(isoDate: string, locale: Locale): string {
	const localeTag = locale === 'vi' ? 'vi-VN' : 'en-US';
	const [year, month, day] = isoDate.slice(0, 10).split('-').map(Number);
	return new Intl.DateTimeFormat(localeTag, {
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		timeZone: 'UTC'
	}).format(new Date(Date.UTC(year, month - 1, day)));
}

/**
 * Formats a `YYYY-MM` month key for display as "August 2026" / "tháng 8 2026".
 * Month keys come from budgets and dashboard state; never render them raw.
 */
export function formatMonth(ym: string, locale: Locale): string {
	const localeTag = locale === 'vi' ? 'vi-VN' : 'en-US';
	const [year, month] = ym.split('-').map(Number);
	return new Intl.DateTimeFormat(localeTag, {
		month: 'long',
		year: 'numeric',
		timeZone: 'UTC'
	}).format(new Date(Date.UTC(year, month - 1, 1)));
}

/**
 * Compact variant for chart axes and dense meters ("Aug 2026" / "thg 8 2026").
 */
export function formatMonthShort(ym: string, locale: Locale): string {
	const localeTag = locale === 'vi' ? 'vi-VN' : 'en-US';
	const [year, month] = ym.split('-').map(Number);
	return new Intl.DateTimeFormat(localeTag, {
		month: 'short',
		year: 'numeric',
		timeZone: 'UTC'
	}).format(new Date(Date.UTC(year, month - 1, 1)));
}

/** Today as a local `YYYY-MM-DD` key. Takes its instant as an argument so
 *  callers (and tests) own the clock; the posting engine never reads it itself. */
export function todayIso(at: Date = new Date()): string {
	return localDateKey(at);
}

/**
 * Returns the local calendar date as a `YYYY-MM-DD` string. Date-only values
 * must be compared by local calendar day (not UTC) so a user viewing a
 * transaction "today" sees "Today" regardless of timezone.
 */
function localDateKey(d: Date): string {
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${y}-${m}-${day}`;
}

/** The local calendar month of `at` as a `YYYY-MM` key (budgets, forecasts). */
export function localMonthKey(at: Date = new Date()): string {
	return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}`;
}

/**
 * Formats a date relative to today (Today, Yesterday, or full date).
 *
 * `isoDate` is a date-only `YYYY-MM-DD` string (no time component), as stored
 * throughout the app. Comparison is by local calendar day so the result is
 * stable across timezones and not affected by the UTC offset near midnight.
 */
export function formatDateRelative(isoDate: string, locale: Locale): string {
	const todayKey = localDateKey(new Date());

	const yesterday = new Date();
	yesterday.setDate(yesterday.getDate() - 1);
	const yesterdayKey = localDateKey(yesterday);

	// `isoDate` is already a `YYYY-MM-DD` key; slice in case a caller passes
	// a fuller ISO timestamp.
	const targetKey = isoDate.slice(0, 10);

	if (targetKey === todayKey) return m.common_today();
	if (targetKey === yesterdayKey) return m.common_yesterday();
	return formatDate(isoDate, locale);
}

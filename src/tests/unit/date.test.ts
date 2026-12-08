import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { formatDate, formatDateRelative, formatDateTime, formatMonth, formatMonthShort } from '$lib/utils/date';
import { setLanguageTag } from '$lib/paraglide/runtime';

afterEach(() => setLanguageTag('en'));

/** Local calendar date as `YYYY-MM-DD` — matches formatDateRelative's convention. */
function localKey(d: Date): string {
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${y}-${m}-${day}`;
}

describe('formatDate', () => {
	it('formats vi locale as dd/mm/yyyy', () => {
		const result = formatDate('2026-01-15', 'vi');
		// vi-VN uses dd/mm/yyyy
		expect(result).toBe('15/01/2026');
	});

	it('formats en locale as mm/dd/yyyy', () => {
		const result = formatDate('2026-01-15', 'en');
		// en-US uses mm/dd/yyyy
		expect(result).toBe('01/15/2026');
	});

	it('handles end-of-year dates', () => {
		const result = formatDate('2026-12-31', 'vi');
		expect(result).toBe('31/12/2026');
	});
});

describe('formatDateTime', () => {
	it('shows a stored UTC instant as local date and 24-hour time', () => {
		expect(formatDateTime('2026-12-08T03:07:13Z', 'vi', 'Asia/Ho_Chi_Minh')).toBe('08/12/2026 10:07');
		expect(formatDateTime('2026-12-08T03:07:13.456Z', 'en', 'Asia/Ho_Chi_Minh')).toBe('12/08/2026 10:07');
	});

	it('moves to the local calendar day when the offset crosses midnight', () => {
		expect(formatDateTime('2026-12-07T20:30:00Z', 'vi', 'Asia/Ho_Chi_Minh')).toBe('08/12/2026 03:30');
	});

	it('returns an unparseable value unchanged instead of "Invalid Date"', () => {
		expect(formatDateTime('not a time', 'en')).toBe('not a time');
	});
});

describe('formatDateRelative', () => {
	it('returns "Today" for today in en locale', () => {
		setLanguageTag('en');
		const today = localKey(new Date());
		expect(formatDateRelative(today, 'en')).toBe('Today');
	});

	it('returns "Hôm nay" for today in vi locale', () => {
		setLanguageTag('vi');
		const today = localKey(new Date());
		expect(formatDateRelative(today, 'vi')).toBe('Hôm nay');
	});

	it('returns "Yesterday" for yesterday in en locale', () => {
		setLanguageTag('en');
		const d = new Date();
		d.setDate(d.getDate() - 1);
		const yesterday = localKey(d);
		expect(formatDateRelative(yesterday, 'en')).toBe('Yesterday');
	});

	it('returns "Hôm qua" for yesterday in vi locale', () => {
		setLanguageTag('vi');
		const d = new Date();
		d.setDate(d.getDate() - 1);
		const yesterday = localKey(d);
		expect(formatDateRelative(yesterday, 'vi')).toBe('Hôm qua');
	});

	it('falls back to formatDate for dates older than yesterday', () => {
		setLanguageTag('vi');
		const d = new Date();
		d.setDate(d.getDate() - 7);
		const oldDate = localKey(d);
		const result = formatDateRelative(oldDate, 'vi');
		expect(result).toBe(formatDate(oldDate, 'vi'));
	});
});

describe('formatMonth', () => {
	it('localizes a YYYY-MM key to a long month + year in en', () => {
		expect(formatMonth('2026-08', 'en')).toBe('August 2026');
	});

	it('localizes a YYYY-MM key to a long month + year in vi', () => {
		expect(formatMonth('2026-08', 'vi')).toBe('tháng 8 năm 2026');
	});
});

describe('date-only display in a negative-offset zone', () => {
	const previousTz = process.env.TZ;
	beforeAll(() => {
		process.env.TZ = 'America/Los_Angeles';
	});
	afterAll(() => {
		if (previousTz === undefined) delete process.env.TZ;
		else process.env.TZ = previousTz;
	});

	it('formatDate keeps the civil date', () => {
		expect(formatDate('2026-01-01', 'vi')).toBe('01/01/2026');
	});

	it('formatMonth keeps the civil month', () => {
		expect(formatMonth('2026-01', 'en')).toBe('January 2026');
	});

	it('formatMonthShort keeps the civil month', () => {
		expect(formatMonthShort('2026-01', 'en')).toBe('Jan 2026');
	});
});

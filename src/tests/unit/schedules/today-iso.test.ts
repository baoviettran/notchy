import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { todayIso, localMonthKey } from '$lib/utils/date';

// "Today" is the user's local civil date. Pin a +07:00 zone so the UTC/local
// distinction is observable regardless of the machine running the suite.
const previousTz = process.env.TZ;

beforeAll(() => {
	process.env.TZ = 'Asia/Ho_Chi_Minh';
});

afterAll(() => {
	if (previousTz === undefined) delete process.env.TZ;
	else process.env.TZ = previousTz;
});

describe('todayIso', () => {
	it('returns the local calendar date, not the UTC one', () => {
		expect(todayIso(new Date('2026-12-06T17:30:00Z'))).toBe('2026-12-07'); // 00:30 local
		expect(todayIso(new Date('2026-12-07T16:59:00Z'))).toBe('2026-12-07'); // 23:59 local
	});

	it('formats the given instant as a local ISO calendar date', () => {
		expect(todayIso(new Date('2026-10-03T23:30:00Z'))).toBe('2026-10-04'); // 06:30 local
	});

	it('pads single-digit months and days', () => {
		expect(todayIso(new Date('2026-01-04T12:00:00Z'))).toBe('2026-01-04');
	});

	it('is a pure function of its argument', () => {
		const at = new Date('2026-06-15T00:00:00Z');
		expect(todayIso(at)).toBe(todayIso(at));
	});
});

describe('localMonthKey', () => {
	it('returns the local month across the UTC month boundary', () => {
		expect(localMonthKey(new Date('2026-11-30T17:00:00Z'))).toBe('2026-12'); // 00:00 local
	});

	it('pads a single-digit month', () => {
		expect(localMonthKey(new Date('2026-01-15T12:00:00Z'))).toBe('2026-01');
	});
});

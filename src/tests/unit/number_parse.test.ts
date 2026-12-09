import { describe, it, expect } from 'vitest';
import { amountToInput, amountToLocaleInput, parseAmount } from '$lib/utils/number_parse';

describe('parseAmount', () => {
	describe('basic numbers', () => {
		it('parses a plain integer', () => {
			expect(parseAmount('50000', 'vi')).toBe(50000);
		});

		it('parses a number with commas', () => {
			expect(parseAmount('50,000', 'vi')).toBe(50000);
		});

		it('parses a number with spaces', () => {
			expect(parseAmount('50 000', 'vi')).toBe(50000);
		});
	});

	describe('Vietnamese shortcuts', () => {
		it('expands "tr" to million', () => {
			expect(parseAmount('5tr', 'vi')).toBe(5_000_000);
		});

		it('expands "k" to thousand', () => {
			expect(parseAmount('50k', 'vi')).toBe(50_000);
		});

		it('expands "m" to million in vi locale', () => {
			expect(parseAmount('5m', 'vi')).toBe(5_000_000);
		});
	});

	describe('English shortcuts', () => {
		it('expands "m" to million in en locale', () => {
			expect(parseAmount('5m', 'en')).toBe(5_000_000);
		});

		it('expands "k" to thousand', () => {
			expect(parseAmount('5k', 'en')).toBe(5_000);
		});
	});

	describe('arithmetic', () => {
		it('evaluates addition', () => {
			expect(parseAmount('100+50', 'vi')).toBe(150);
		});

		it('evaluates division', () => {
			expect(parseAmount('1000/4', 'vi')).toBe(250);
		});

		it('evaluates multiplication', () => {
			expect(parseAmount('100*3', 'vi')).toBe(300);
		});

		it('evaluates subtraction', () => {
			expect(parseAmount('100-30', 'vi')).toBe(70);
		});

		it('respects operator precedence and parentheses', () => {
			expect(parseAmount('5*(3+2)', 'vi')).toBe(25);
		});

		it('handles leading unary minus', () => {
			// -5+10 = 5, still > 0 so valid
			expect(parseAmount('-5+10', 'vi')).toBe(5);
		});
	});

	describe('rounding', () => {
		it('rounds decimal results', () => {
			expect(parseAmount('100.7', 'vi')).toBe(101);
		});
	});

	describe('currency scaling', () => {
		// Amounts are stored in the smallest currency unit. VND has 0 fraction
		// digits (1₫ = 1 unit), so the raw number is stored as-is. USD has 2
		// fraction digits, so "50" means 50 dollars = 5000 cents.
		it('stores VND as-is (0 fraction digits)', () => {
			expect(parseAmount('50000', 'vi', 'VND')).toBe(50000);
		});

		it('scales USD by 100 (2 fraction digits) — "50" → 5000 cents', () => {
			expect(parseAmount('50', 'en', 'USD')).toBe(5000);
		});

		it('scales USD decimals — "12.34" → 1234 cents', () => {
			expect(parseAmount('12.34', 'en', 'USD')).toBe(1234);
		});

		it('scales USD with shortcuts — "5k" → 500000 cents ($5000)', () => {
			expect(parseAmount('5k', 'en', 'USD')).toBe(500000);
		});

		it('rounds fractional cents — "12.349" → 1235 cents (rounds up)', () => {
			expect(parseAmount('12.349', 'en', 'USD')).toBe(1235);
		});

		it('defaults to VND when currency omitted (back-compat)', () => {
			expect(parseAmount('50', 'vi')).toBe(50);
		});
	});

	describe('errors', () => {
		it('throws on empty string', () => {
			expect(() => parseAmount('', 'vi')).toThrow(expect.objectContaining({ code: 'invalid_amount' }));
		});

		it('throws on negative result', () => {
			expect(() => parseAmount('5-10', 'vi')).toThrow(expect.objectContaining({ code: 'invalid_amount' }));
		});

		it('throws on zero result', () => {
			expect(() => parseAmount('0', 'vi')).toThrow(expect.objectContaining({ code: 'invalid_amount' }));
		});

		it('throws on invalid characters', () => {
			expect(() => parseAmount('abc', 'vi')).toThrow(expect.objectContaining({ code: 'invalid_amount' }));
		});
	});
});

describe('vi separator conventions', () => {
	it('reads decimal comma under a shortcut — "1,5tr" → 1.5 triệu (not 15)', () => {
		expect(parseAmount('1,5tr', 'vi')).toBe(1_500_000);
	});

	it('round-trips displayed grouping — "1.500.000" parses back', () => {
		expect(parseAmount('1.500.000', 'vi')).toBe(1_500_000);
	});

	it('strips dotted grouping with a decimal comma — "1.234,56"', () => {
		expect(parseAmount('1.234,56', 'vi', 'USD')).toBe(123_456);
	});

	it("keeps comma-grouped input working — \"50,000\"", () => {
		expect(parseAmount('50,000', 'vi')).toBe(50_000);
	});

	it('keeps short dot-decimals — "100.7" rounds to 101', () => {
		expect(parseAmount('100.7', 'vi')).toBe(101);
	});
});

describe('amountToInput', () => {
	it('returns editable text that parseAmount reads back to the same stored amount', () => {
		for (const [amount, currency] of [[300_050, 'USD'], [5_000, 'USD'], [7, 'USD'], [9_000_000, 'VND']] as const) {
			for (const locale of ['en', 'vi'] as const) {
				expect(parseAmount(amountToInput(amount, currency), locale, currency)).toBe(amount);
			}
		}
	});

	it('drops a zero fraction', () => {
		expect(amountToInput(5_000, 'USD')).toBe('50');
		expect(amountToInput(300_050, 'USD')).toBe('3000.50');
		expect(amountToInput(0, 'USD')).toBe('0');
	});
});

describe('amountToLocaleInput', () => {
	it('writes the decimal mark of the entry locale', () => {
		expect(amountToLocaleInput(1234, 'USD', 'en')).toBe('12.34');
		expect(amountToLocaleInput(1234, 'USD', 'vi')).toBe('12,34');
		expect(amountToLocaleInput(9_000_000, 'VND', 'vi')).toBe('9000000');
	});

	it('reads back to the same stored amount in its own locale', () => {
		for (const [amount, currency] of [[300_050, 'USD'], [7, 'USD'], [9_000_000, 'VND']] as const) {
			for (const locale of ['en', 'vi'] as const) {
				expect(parseAmount(amountToLocaleInput(amount, currency, locale), locale, currency)).toBe(amount);
			}
		}
	});
});

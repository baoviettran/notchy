import { AppError } from '$lib/errors';
import { CURRENCY_CONFIG } from './currency-config';

export type Locale = 'en' | 'vi';

/** Fraction digits per currency (smallest-unit storage). Derived from shared config. */
export const FRACTION_DIGITS: Record<string, number> = Object.fromEntries(
	Object.entries(CURRENCY_CONFIG).map(([k, v]) => [k, v.fractionDigits])
);

/**
 * Parses a user-entered amount string into an integer (smallest currency unit).
 * Supports:
 * - Vietnamese shortcuts: tr (triệu = million), k (nghìn = thousand)
 * - English shortcuts: m (million), k (thousand)
 * - Arithmetic: +, -, *, /
 * - Parentheses for grouping
 *
 * `currency` scales the result to the smallest unit: VND (0 digits) stores the
 * number as-is; USD (2 digits) multiplies by 100 so "50" → 5000 cents. Defaults
 * to VND to preserve existing callers.
 */
export function parseAmount(input: string, locale: Locale, currency: string = 'VND'): number {
	const cleaned = normalizeSeparators(input, locale);
	if (cleaned === '') throw new AppError('invalid_amount');

	// Expand locale-aware shortcuts
	const expanded = cleaned.replace(/(\d+(?:\.\d+)?)(tr|k|m)/gi, (_, num, unit) => {
		const u = unit.toLowerCase();
		if (u === 'tr' || (u === 'm' && locale === 'en')) return String(Number(num) * 1_000_000);
		if (u === 'k') return String(Number(num) * 1_000);
		if (u === 'm' && locale === 'vi') return String(Number(num) * 1_000_000);
		return num;
	});

	// Strict character whitelist — only digits, operators, parens, dots
	if (!/^[\d+\-*/.()\s]+$/m.test(expanded)) throw new AppError('invalid_amount');

	// Safe evaluation via a hand-written recursive-descent parser (NOT Function/
	// eval), so the production CSP can ship without 'unsafe-eval'. Grammar:
	//   expr   := term (('+'|'-') term)*
	//   term   := factor (('*'|'/') factor)*
	//   factor := ('-'|'+')? ('(' expr ')' | number)
	const result = evalExpr(expanded);
	if (typeof result !== 'number' || !isFinite(result) || result <= 0) {
		throw new AppError('invalid_amount');
	}

	// Scale to smallest currency unit (VND: ×1, USD: ×100) and round to integer.
	const fractionDigits = FRACTION_DIGITS[currency] ?? 0;
	return Math.round(result * Math.pow(10, fractionDigits));
}

/**
 * Inverse of `parseAmount` for prefilling an edit field: a stored smallest-unit
 * integer as plain major-unit text, without grouping, so both locales read it back unchanged.
 */
export function amountToInput(amount: number, currency: string = 'VND'): string {
	const fractionDigits = FRACTION_DIGITS[currency] ?? 0;
	const scale = 10 ** fractionDigits;
	if (amount % scale === 0) return String(amount / scale);
	return (amount / scale).toFixed(fractionDigits);
}

/** Editable text for a stored amount, written with the entry locale's decimal mark. */
export function amountToLocaleInput(amount: number, currency: string, locale: string): string {
	const text = amountToInput(amount, currency);
	return locale === 'vi' ? text.replace('.', ',') : text;
}

/**
 * Locale-aware separator normalization.
 *
 * en: ',' is thousands grouping, '.' is the decimal mark — strip commas.
 *
 * vi (vi-VN display format): '.' groups thousands and ',' is the decimal
 * mark, so displayed figures ("1.500.000") must round-trip as input and a
 * decimal comma ("1,5tr" = 1,5 triệu) must not become 15 triệu. A separator
 * followed by exactly three digits reads as grouping; anything else as a
 * decimal — which keeps legacy comma-grouped input ("50,000") working.
 */
function normalizeSeparators(input: string, locale: Locale): string {
	if (locale !== 'vi') return input.replace(/[\s,]/g, '');
	return input
		.replace(/,(\d{3})(?=\D|$)/g, '$1') // thousands comma
		.replace(/,/g, '.') // remaining commas are decimal marks
		.replace(/\.(\d{3})(?=\D|$)/g, '$1') // thousands dots
		.replace(/\s/g, '');
}

function evalExpr(input: string): number {
	let pos = 0;

	function skipWs() {
		while (pos < input.length && /\s/.test(input[pos])) pos++;
	}

	function parseExpr(): number {
		let value = parseTerm();
		skipWs();
		while (pos < input.length && (input[pos] === '+' || input[pos] === '-')) {
			const op = input[pos++];
			const rhs = parseTerm();
			value = op === '+' ? value + rhs : value - rhs;
			skipWs();
		}
		return value;
	}

	function parseTerm(): number {
		let value = parseFactor();
		skipWs();
		while (pos < input.length && (input[pos] === '*' || input[pos] === '/')) {
			const op = input[pos++];
			const rhs = parseFactor();
			value = op === '*' ? value * rhs : value / rhs;
			skipWs();
		}
		return value;
	}

	function parseFactor(): number {
		skipWs();
		// Unary plus/minus
		if (input[pos] === '+' || input[pos] === '-') {
			const op = input[pos++];
			const v = parseFactor();
			return op === '-' ? -v : v;
		}
		// Parenthesized sub-expression
		if (input[pos] === '(') {
			pos++; // consume '('
			const v = parseExpr();
			skipWs();
			if (input[pos] === ')') pos++; // consume ')'
			return v;
		}
		// Number (digits + optional decimal point)
		let num = '';
		while (pos < input.length && /[\d.]/.test(input[pos])) {
			num += input[pos++];
		}
		if (num === '') throw new AppError('invalid_amount');
		return Number(num);
	}

	try {
		const v = parseExpr();
		skipWs();
		if (pos !== input.length) throw new AppError('invalid_amount'); // trailing chars
		return v;
	} catch {
		throw new AppError('invalid_amount');
	}
}

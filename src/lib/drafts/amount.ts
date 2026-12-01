// Draft-only canonical parser. Checked operations mirror native i128 rationals.
const MAX = (1n << 127n) - 1n;
const MIN = -(1n << 127n);
function checked(n: bigint): bigint { if (n < MIN || n > MAX) throw new Error('overflow'); return n; }
type Rational = { n: bigint; d: bigint };
function rational(n: bigint, d: bigint): Rational {
	if (d === 0n || n === MIN || d === MIN) throw new Error('invalid rational');
	let a = n < 0n ? -n : n, b = d < 0n ? -d : d;
	while (b) [a, b] = [b, a % b];
	const divisor = a || 1n, sign = d < 0n ? -1n : 1n;
	return { n: checked(n / divisor * sign), d: checked(d / divisor * sign) };
}
function apply(a: Rational, op: string, b: Rational): Rational {
	if (op === '+' || op === '-') {
		const lhs = checked(a.n * b.d), rhs = checked(b.n * a.d);
		return rational(checked(op === '+' ? lhs + rhs : lhs - rhs), checked(a.d * b.d));
	}
	return op === '*' ? rational(checked(a.n * b.n), checked(a.d * b.d)) : rational(checked(a.n * b.d), checked(a.d * b.n));
}
/** Return integer minor units or null while preserving the original editor input. */
export function parseDraftAmount(raw: string, locale: string, currency: string): number | null {
	if (new TextEncoder().encode(raw).length > 512 || !['en', 'vi'].includes(locale)) return null;
	const scale = ['VND', 'JPY'].includes(currency) ? 1n : ['USD', 'EUR', 'THB'].includes(currency) ? 100n : null;
	if (scale === null) return null;
	const strip = (s: string, sep: string) => s.replace(new RegExp('\\' + sep + '(?=[0-9]{3}(?:[^0-9]|$))', 'g'), '');
	const normalized = locale === 'vi' ? strip(strip(raw, ',').replace(/,/g, '.'), '.') : raw.replace(/,/g, '');
	const text = normalized.replace(/[\s\u0085]/gu, '').replace(/[A-Z]/g, c => c.toLowerCase());
	let pos = 0;
	function factor(depth: number): Rational {
		if (depth >= 32) throw new Error('depth');
		const ch = text[pos];
		if (ch === '+' || ch === '-') { pos++; const v = factor(depth + 1); return rational(ch === '-' ? checked(-v.n) : v.n, v.d); }
		if (ch === '(') { pos++; const v = expression(depth + 1); if (text[pos++] !== ')') throw new Error('parenthesis'); return v; }
		let n = 0n, d = 1n, decimal = false, digits = 0;
		while (pos < text.length) {
			const c = text[pos];
			if (c === '.' && !decimal) { decimal = true; pos++; }
			else if (c >= '0' && c <= '9') { n = checked(checked(n * 10n) + BigInt(c)); if (decimal) d = checked(d * 10n); digits++; pos++; }
			else break;
		}
		if (!digits) throw new Error('number');
		let multiplier = 1n;
		if (text[pos] === 'k') { multiplier = 1000n; pos++; }
		else if (text[pos] === 'm') { multiplier = 1000000n; pos++; }
		else if (text.slice(pos, pos + 2) === 'tr') { multiplier = 1000000n; pos += 2; }
		return rational(checked(n * multiplier), d);
	}
	function term(depth: number): Rational { let v = factor(depth); while (text[pos] === '*' || text[pos] === '/') { const op = text[pos++]; v = apply(v, op, factor(depth)); } return v; }
	function expression(depth: number): Rational { let v = term(depth); while (text[pos] === '+' || text[pos] === '-') { const op = text[pos++]; v = apply(v, op, term(depth)); } return v; }
	try {
		const value = expression(0);
		if (pos !== text.length || value.n <= 0n) return null;
		const numerator = checked(value.n * scale);
		const rounded = checked(numerator / value.d + (numerator % value.d >= value.d / 2n + value.d % 2n ? 1n : 0n));
		return rounded > 0n && rounded <= 999999999999n ? Number(rounded) : null;
	} catch { return null; }
}

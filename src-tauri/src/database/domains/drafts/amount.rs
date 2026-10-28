//! Canonical draft interpretation uses checked rational arithmetic. Rounding is
//! positive half-up once, at the minor-unit boundary; no floating money values.
//! Keep browser draft parsing aligned with the integration fixture cases.
#[derive(Clone, Copy)]
struct Rational { numerator: i128, denominator: i128 }
impl Rational {
    fn new(numerator: i128, denominator: i128) -> Option<Self> {
        if denominator == 0 { return None; }
        let sign = if denominator < 0 { -1 } else { 1 };
        let mut a = numerator.checked_abs()?;
        let mut b = denominator.checked_abs()?;
        while b != 0 { (a, b) = (b, a % b); }
        let divisor = a.max(1);
        Some(Self { numerator: numerator.checked_div(divisor)?.checked_mul(sign)?, denominator: denominator.checked_div(divisor)?.checked_mul(sign)? })
    }
    fn apply(self, operator: u8, rhs: Self) -> Option<Self> {
        match operator {
            b'+' | b'-' => {
                let lhs = self.numerator.checked_mul(rhs.denominator)?;
                let rhs_n = rhs.numerator.checked_mul(self.denominator)?;
                Self::new(if operator == b'+' { lhs.checked_add(rhs_n)? } else { lhs.checked_sub(rhs_n)? }, self.denominator.checked_mul(rhs.denominator)?)
            }
            b'*' => Self::new(self.numerator.checked_mul(rhs.numerator)?, self.denominator.checked_mul(rhs.denominator)?),
            b'/' => Self::new(self.numerator.checked_mul(rhs.denominator)?, self.denominator.checked_mul(rhs.numerator)?),
            _ => None,
        }
    }
}

// Match the existing vi separator passes: strip a separator before exactly
// three digits followed by a non-digit/end; commas left over become decimals.
fn strip_grouping(input: &str, separator: char) -> String {
    let chars: Vec<char> = input.chars().collect();
    chars.iter().enumerate().filter_map(|(index, &ch)| {
        let grouping = ch == separator && (1..=3).all(|offset| chars.get(index + offset).is_some_and(char::is_ascii_digit))
            && chars.get(index + 4).map_or(true, |ch| !ch.is_ascii_digit());
        (!grouping).then_some(ch)
    }).collect()
}
struct Parser<'a> { bytes: &'a [u8], position: usize }
impl Parser<'_> {
    fn peek(&self) -> Option<u8> { self.bytes.get(self.position).copied() }
    fn expression(&mut self, depth: usize) -> Option<Rational> {
        let mut value = self.term(depth)?;
        while let Some(operator @ (b'+' | b'-')) = self.peek() {
            self.position += 1;
            value = value.apply(operator, self.term(depth)?)?;
        }
        Some(value)
    }
    fn term(&mut self, depth: usize) -> Option<Rational> {
        let mut value = self.factor(depth)?;
        while let Some(operator @ (b'*' | b'/')) = self.peek() {
            self.position += 1;
            value = value.apply(operator, self.factor(depth)?)?;
        }
        Some(value)
    }
    fn factor(&mut self, depth: usize) -> Option<Rational> {
        if depth >= 32 { return None; }
        if let Some(operator @ (b'+' | b'-')) = self.peek() {
            self.position += 1;
            let value = self.factor(depth + 1)?;
            return Rational::new(if operator == b'-' { value.numerator.checked_neg()? } else { value.numerator }, value.denominator);
        }
        if self.peek() == Some(b'(') {
            self.position += 1;
            let value = self.expression(depth + 1)?;
            if self.peek() != Some(b')') { return None; }
            self.position += 1;
            return Some(value);
        }
        let mut numerator = 0_i128;
        let mut denominator = 1_i128;
        let mut decimal = false;
        let mut digits = 0;
        while let Some(ch) = self.peek() {
            if ch == b'.' && !decimal { decimal = true; self.position += 1; }
            else if ch.is_ascii_digit() {
                numerator = numerator.checked_mul(10)?.checked_add((ch - b'0') as i128)?;
                if decimal { denominator = denominator.checked_mul(10)?; }
                digits += 1; self.position += 1;
            } else { break; }
        }
        if digits == 0 { return None; }
        let multiplier = match self.peek() {
            Some(b'k') => { self.position += 1; 1_000 },
            Some(b'm') => { self.position += 1; 1_000_000 },
            Some(b't') if self.bytes.get(self.position + 1) == Some(&b'r') => { self.position += 2; 1_000_000 },
            _ => 1,
        };
        Rational::new(numerator.checked_mul(multiplier)?, denominator)
    }
}
pub(super) fn parse(input: &str, locale: &str, currency: &str) -> Option<i64> {
    if input.len() > 512 { return None; }
    let normalized = if locale == "vi" {
        strip_grouping(&strip_grouping(input, ',').replace(',', "."), '.')
    } else if locale == "en" { input.replace(',', "") } else { return None; };
    let normalized: String = normalized.chars().filter(|ch| !ch.is_whitespace() && *ch != '\u{feff}').collect::<String>().to_ascii_lowercase();
    let mut parser = Parser { bytes: normalized.as_bytes(), position: 0 };
    let value = parser.expression(0)?;
    if parser.position != parser.bytes.len() || value.numerator <= 0 { return None; }
    let scale = match currency { "VND" | "JPY" => 1, "USD" | "EUR" | "THB" => 100, _ => return None };
    let numerator = value.numerator.checked_mul(scale)?;
    let rounded = numerator.checked_div(value.denominator)?.checked_add(if numerator % value.denominator >= (value.denominator / 2 + value.denominator % 2) { 1 } else { 0 })?;
    i64::try_from(rounded).ok().filter(|amount| *amount > 0)
}

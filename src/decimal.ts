/**
 * Exact base 10 values taken from the text of a JSON number.
 *
 * A tool argument arrives as characters. The moment those characters become a
 * float64, the question "is this value in range" is being asked about a
 * different value than the one the caller wrote. So every comparison in this
 * module is defined on the lexeme. The one place a double appears is
 * `classifyFidelity`, where the double itself is the thing under inspection.
 */

export interface Decimal {
  readonly sign: 1 | -1;
  /** Never negative. Trailing zeros are folded into the exponent. */
  readonly coefficient: bigint;
  /** The value is exactly `sign * coefficient * 10 ** exponent`. */
  readonly exponent: number;
}

/**
 * How faithfully `JSON.parse` would have carried this literal.
 *
 * `exact`      the double is the literal value, bit for bit.
 * `inexact`    the double is not the literal value (0.1 never is), but the
 *              literal is the shortest decimal that maps to it, so the text
 *              survives a parse and re-serialize cycle unchanged.
 * `rounded`    the double denotes some other decimal entirely. This is the
 *              case that silently mutates identifiers.
 * `overflow`   the magnitude exceeds float64 range and becomes Infinity, which
 *              `JSON.stringify` then writes as `null`.
 * `underflow`  a non zero literal collapses to zero.
 */
export type Fidelity = 'exact' | 'inexact' | 'rounded' | 'overflow' | 'underflow';

/**
 * JSON puts no bound on digit count or exponent, so `1e999999999` is a legal
 * document that would otherwise ask us to build a bigint with a billion digits
 * while range checking a price. Literals past this span are refused by name
 * rather than hanging the process.
 */
export const MAX_DECIMAL_SPAN = 20_000;

/** The JSON number grammar. A leading plus, a bare `.5`, `5.`, `NaN`, `Infinity` and `0x10` are all outside it. */
const LEXEME = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/;

export function isNumberLexeme(text: string): boolean {
  return LEXEME.test(text);
}

export function decimalFromLexeme(lexeme: string): Decimal {
  const match = LEXEME.exec(lexeme);
  if (match === null) {
    throw new RangeError(
      `"${lexeme}" is not a JSON number literal, so it has no exact value to compare against. ` +
        `Write it in JSON number form, for example 0.5 rather than .5 and 12 rather than +12.`,
    );
  }
  const sign: 1 | -1 = match[1] === '-' ? -1 : 1;
  const integerPart = match[2] ?? '0';
  const fraction = match[3] ?? '';
  const writtenExponent = match[4] === undefined ? 0 : Number(match[4]);
  // Shifting the fraction into the exponent is what makes this exact: the
  // digits stay digits and the decimal point becomes an integer offset.
  const digits = integerPart + fraction;
  const exponent = writtenExponent - fraction.length;
  if (digits.length + Math.abs(exponent) > MAX_DECIMAL_SPAN) {
    throw new RangeError(
      `The literal "${lexeme}" spans more than ${MAX_DECIMAL_SPAN} decimal places, which is far past anything float64 or a database column can hold. ` +
        `It is refused rather than expanded, because expanding it would allocate an integer with that many digits. Send a value inside float64 range.`,
    );
  }
  return normalize(sign, BigInt(digits), exponent);
}

function normalize(sign: 1 | -1, coefficient: bigint, exponent: number): Decimal {
  // 1, 1.0, 1.00 and 1e0 are one value. Folding trailing zeros here means every
  // later comparison can assume a single representation instead of normalizing
  // at each call site.
  if (coefficient === 0n) return { sign, coefficient: 0n, exponent: 0 };
  let c = coefficient;
  let e = exponent;
  while (c % 10n === 0n) {
    c /= 10n;
    e += 1;
  }
  return { sign, coefficient: c, exponent: e };
}

export function isZero(value: Decimal): boolean {
  return value.coefficient === 0n;
}

export function isNegativeZero(value: Decimal): boolean {
  return value.coefficient === 0n && value.sign === -1;
}

/** True when the value has no fractional part. `1.0`, `100` and `1e2` all qualify. */
export function isInteger(value: Decimal): boolean {
  return value.coefficient === 0n || value.exponent >= 0;
}

export function toBigInt(value: Decimal): bigint {
  if (!isInteger(value)) {
    throw new RangeError(
      `The value ${format(value)} has a fractional part, so it has no exact integer form. ` +
        `Check isInteger() first, or read the literal text instead.`,
    );
  }
  const magnitude = value.coefficient * 10n ** BigInt(value.exponent);
  return value.sign === -1 ? -magnitude : magnitude;
}

export function compare(a: Decimal, b: Decimal): -1 | 0 | 1 {
  // Negative zero and zero are the same number, even though they are different
  // literals and different doubles. Sign is only meaningful on a non zero
  // coefficient, so it is compared after this guard, never before.
  if (a.coefficient === 0n && b.coefficient === 0n) return 0;
  if (a.coefficient === 0n) return b.sign === 1 ? -1 : 1;
  if (b.coefficient === 0n) return a.sign === 1 ? 1 : -1;
  if (a.sign !== b.sign) return a.sign === 1 ? 1 : -1;
  const magnitude = compareMagnitude(a, b);
  return a.sign === 1 ? magnitude : (-magnitude as -1 | 0 | 1);
}

function compareMagnitude(a: Decimal, b: Decimal): -1 | 0 | 1 {
  // Scaling both sides to a common exponent is correct but can materialize a
  // 20000 digit integer just to answer "is 1e-999 below 1e999". The adjusted
  // exponent (the power of ten of the leading digit) settles every pair whose
  // magnitudes differ, and when it does not, the two exponents are within a
  // digit count of each other, so the scaling below stays small.
  const adjustedA = a.exponent + digitCount(a.coefficient) - 1;
  const adjustedB = b.exponent + digitCount(b.coefficient) - 1;
  if (adjustedA !== adjustedB) return adjustedA > adjustedB ? 1 : -1;
  const floor = Math.min(a.exponent, b.exponent);
  const scaledA = a.coefficient * 10n ** BigInt(a.exponent - floor);
  const scaledB = b.coefficient * 10n ** BigInt(b.exponent - floor);
  if (scaledA === scaledB) return 0;
  return scaledA > scaledB ? 1 : -1;
}

function digitCount(coefficient: bigint): number {
  return coefficient.toString().length;
}

/**
 * Exact `multipleOf`. The float version divides and then looks at the
 * remainder, which is why 4.35 / 0.01 comes back as 434.99999999999994 and a
 * conforming price gets rejected.
 */
export function isMultipleOf(value: Decimal, divisor: Decimal): boolean {
  if (divisor.coefficient === 0n) {
    throw new RangeError('multipleOf must be greater than zero, because every value is trivially a multiple of zero.');
  }
  if (value.coefficient === 0n) return true;
  const floor = Math.min(value.exponent, divisor.exponent);
  const scaledValue = value.coefficient * 10n ** BigInt(value.exponent - floor);
  const scaledDivisor = divisor.coefficient * 10n ** BigInt(divisor.exponent - floor);
  return scaledValue % scaledDivisor === 0n;
}

/**
 * The exact decimal a float64 denotes. Every finite double is an integer times
 * a power of two, and a negative power of two is a finite decimal, so this
 * conversion loses nothing. `toFixed` and `toPrecision` would round, which is
 * the opposite of what is needed here.
 */
export function decimalFromDouble(value: number): Decimal {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${String(value)} is not a finite number and has no decimal expansion.`);
  }
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const high = view.getUint32(0);
  const low = view.getUint32(4);
  const sign: 1 | -1 = high >>> 31 ? -1 : 1;
  const biasedExponent = (high >>> 20) & 0x7ff;
  let mantissa = (BigInt(high & 0xfffff) << 32n) | BigInt(low);
  let binaryExponent: number;
  if (biasedExponent === 0) {
    binaryExponent = -1074; // subnormal: no implicit leading bit
  } else {
    mantissa |= 1n << 52n;
    binaryExponent = biasedExponent - 1075;
  }
  if (binaryExponent >= 0) {
    return normalize(sign, mantissa << BigInt(binaryExponent), 0);
  }
  // m * 2**-k is exactly (m * 5**k) * 10**-k.
  return normalize(sign, mantissa * 5n ** BigInt(-binaryExponent), binaryExponent);
}

export function classifyFidelity(lexeme: string, value: Decimal): Fidelity {
  const parsed = Number(lexeme);
  if (!Number.isFinite(parsed)) return 'overflow';
  if (parsed === 0 && value.coefficient !== 0n) return 'underflow';
  if (compare(decimalFromDouble(parsed), value) === 0) return 'exact';
  // The double is not the literal value, which is true of most decimals. The
  // question that actually matters is whether the literal comes back out: if
  // the shortest text for this double is the same number the caller wrote,
  // nothing was lost in the text. If it is a different number, a digit is gone.
  if (compare(decimalFromLexeme(String(parsed)), value) === 0) return 'inexact';
  return 'rounded';
}

/** Plain decimal text for messages. Never the `1e+21` form, which is what JSON.stringify would produce. */
export function format(value: Decimal): string {
  if (value.coefficient === 0n) return value.sign === -1 ? '-0' : '0';
  const digits = value.coefficient.toString();
  const prefix = value.sign === -1 ? '-' : '';
  if (value.exponent >= 0) {
    if (value.exponent > 64) return `${prefix}${digits}e${value.exponent}`;
    return prefix + digits + '0'.repeat(value.exponent);
  }
  const pointFromRight = -value.exponent;
  if (pointFromRight >= digits.length + 64) return `${prefix}${digits}e${value.exponent}`;
  if (pointFromRight >= digits.length) {
    return `${prefix}0.${'0'.repeat(pointFromRight - digits.length)}${digits}`;
  }
  const split = digits.length - pointFromRight;
  return `${prefix}${digits.slice(0, split)}.${digits.slice(split)}`;
}

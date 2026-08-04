import { describe, expect, test } from 'vitest';
import {
  MAX_DECIMAL_SPAN,
  classifyFidelity,
  compare,
  decimalFromDouble,
  decimalFromLexeme,
  format,
  isInteger,
  isMultipleOf,
  isNegativeZero,
  toBigInt,
} from '../src/decimal.js';

const d = decimalFromLexeme;

describe('canonical form', () => {
  test('1, 1.0, 1.00 and 1e0 are one value', () => {
    for (const lexeme of ['1.0', '1.00', '1e0', '10e-1', '0.1e1']) {
      expect(compare(d('1'), d(lexeme))).toBe(0);
    }
  });

  test('trailing zeros move into the exponent instead of the coefficient', () => {
    expect(d('100')).toEqual({ sign: 1, coefficient: 1n, exponent: 2 });
    expect(d('1.500')).toEqual({ sign: 1, coefficient: 15n, exponent: -1 });
  });

  test('zero canonicalizes but keeps its sign', () => {
    expect(d('-0.000')).toEqual({ sign: -1, coefficient: 0n, exponent: 0 });
    expect(isNegativeZero(d('-0'))).toBe(true);
    expect(isNegativeZero(d('0'))).toBe(false);
  });

  test('negative zero and zero are the same number', () => {
    expect(compare(d('-0'), d('0'))).toBe(0);
    expect(compare(d('-0'), d('-0.0'))).toBe(0);
  });
});

describe('comparison', () => {
  test('separates integers that float64 collapses together', () => {
    // Both of these parse to the same double. Only the text distinguishes them.
    expect(Number('9007199254740993')).toBe(Number('9007199254740992'));
    expect(compare(d('9007199254740993'), d('9007199254740992'))).toBe(1);
  });

  test('orders across wildly different magnitudes', () => {
    expect(compare(d('1e-999'), d('1e999'))).toBe(-1);
    expect(compare(d('-1e999'), d('1e-999'))).toBe(-1);
    expect(compare(d('9.9e2'), d('1e3'))).toBe(-1);
  });

  test('orders within the same decade', () => {
    expect(compare(d('1.0000000000000000000001'), d('1'))).toBe(1);
    expect(compare(d('-1.0000000000000000000001'), d('-1'))).toBe(-1);
  });

  test('sign dominates magnitude', () => {
    expect(compare(d('-1e300'), d('1e-300'))).toBe(-1);
    expect(compare(d('-5'), d('0'))).toBe(-1);
    expect(compare(d('5'), d('-0'))).toBe(1);
  });
});

describe('integer form', () => {
  test('a zero fraction is still an integer', () => {
    expect(isInteger(d('1.0'))).toBe(true);
    expect(isInteger(d('1e2'))).toBe(true);
    expect(isInteger(d('100'))).toBe(true);
    expect(isInteger(d('0'))).toBe(true);
  });

  test('a real fraction is not', () => {
    expect(isInteger(d('1.5'))).toBe(false);
    expect(isInteger(d('1e-1'))).toBe(false);
  });

  test('toBigInt is exact past the safe integer range', () => {
    expect(toBigInt(d('9007199254740993'))).toBe(9007199254740993n);
    expect(toBigInt(d('-170141183460469231731687303715884105728'))).toBe(-170141183460469231731687303715884105728n);
    expect(toBigInt(d('1e21'))).toBe(1000000000000000000000n);
  });

  test('toBigInt refuses a fractional value instead of truncating it', () => {
    expect(() => toBigInt(d('1.5'))).toThrow(/fractional part/);
  });
});

describe('multipleOf', () => {
  test('accepts the prices that float modulo rejects', () => {
    expect(4.35 % 0.01).not.toBe(0);
    expect(isMultipleOf(d('4.35'), d('0.01'))).toBe(true);
    expect(0.3 % 0.1).not.toBe(0);
    expect(isMultipleOf(d('0.3'), d('0.1'))).toBe(true);
    expect(6.6 % 1.1).not.toBe(0);
    expect(isMultipleOf(d('6.6'), d('1.1'))).toBe(true);
  });

  test('rejects the value one float step away, which a tolerance based check admits', () => {
    const value = 4.3500000000000005;
    const tolerant = Math.abs(value / 0.01 - Math.round(value / 0.01)) < 1e-9;
    expect(tolerant).toBe(true);
    expect(isMultipleOf(d('4.3500000000000005'), d('0.01'))).toBe(false);
  });

  test('works across exponent forms and negatives', () => {
    expect(isMultipleOf(d('1e21'), d('1e3'))).toBe(true);
    expect(isMultipleOf(d('-9.99'), d('0.01'))).toBe(true);
    expect(isMultipleOf(d('0'), d('0.07'))).toBe(true);
    expect(isMultipleOf(d('10'), d('3'))).toBe(false);
  });

  test('a zero divisor is refused rather than accepting everything', () => {
    expect(() => isMultipleOf(d('5'), d('0'))).toThrow(/greater than zero/);
  });
});

describe('exact value of a double', () => {
  test('0.1 is not one tenth', () => {
    expect(format(decimalFromDouble(0.1))).toBe('0.1000000000000000055511151231257827021181583404541015625');
    expect(compare(decimalFromDouble(0.1), d('0.1'))).toBe(1);
  });

  test('powers of two and small integers are exact', () => {
    expect(compare(decimalFromDouble(0.5), d('0.5'))).toBe(0);
    expect(compare(decimalFromDouble(1024), d('1024'))).toBe(0);
    expect(compare(decimalFromDouble(-0), d('-0'))).toBe(0);
    expect(decimalFromDouble(-0).sign).toBe(-1);
  });

  test('subnormals survive the conversion', () => {
    // The smallest subnormal prints as 5e-324 but is really 4.94...e-324.
    expect(compare(decimalFromDouble(5e-324), d('5e-324'))).toBe(-1);
    expect(compare(decimalFromDouble(5e-324), d('4.9406564584124654e-324'))).toBe(1);
    expect(Number(format(decimalFromDouble(5e-324)))).toBe(5e-324);
  });

  test('every converted double reads back as itself', () => {
    for (const value of [1, -1, 0.1, 1 / 3, 1e21, 1.7976931348623157e308, 123.456, -98765.4321]) {
      expect(Number(format(decimalFromDouble(value)))).toBe(value);
    }
  });

  test('a non finite double has no decimal expansion', () => {
    expect(() => decimalFromDouble(Infinity)).toThrow(/finite/);
    expect(() => decimalFromDouble(NaN)).toThrow(/finite/);
  });
});

describe('fidelity classification', () => {
  const cases: Array<[string, string]> = [
    ['0', 'exact'],
    ['-0', 'exact'],
    ['1024', 'exact'],
    ['0.5', 'exact'],
    ['1e21', 'exact'],
    ['9007199254740992', 'exact'],
    ['0.1', 'inexact'],
    ['4.35', 'inexact'],
    ['5e-324', 'inexact'],
    ['9007199254740993', 'rounded'],
    ['12345678901234567890', 'rounded'],
    ['1e999', 'overflow'],
    ['-1e999', 'overflow'],
    ['1e-999', 'underflow'],
    ['-1e-999', 'underflow'],
  ];
  for (const [lexeme, expected] of cases) {
    test(`${lexeme} is ${expected}`, () => {
      expect(classifyFidelity(lexeme, d(lexeme))).toBe(expected);
    });
  }
});

describe('refusals', () => {
  test('non JSON number forms have no exact value', () => {
    for (const lexeme of ['.5', '5.', '+1', '01', 'NaN', 'Infinity', '0x10', '1_000', '']) {
      expect(() => d(lexeme)).toThrow(/not a JSON number literal/);
    }
  });

  test('an absurd exponent is refused instead of allocating for it', () => {
    expect(() => d('1e999999999')).toThrow(new RegExp(String(MAX_DECIMAL_SPAN)));
    expect(() => d('1e-999999999')).toThrow(/refused rather than expanded/);
  });
});

describe('format', () => {
  test('never switches to the exponent form that JSON.stringify produces', () => {
    expect(JSON.stringify(1e21)).toBe('1e+21');
    expect(format(d('1e21'))).toBe('1000000000000000000000');
    expect(format(d('1e-7'))).toBe('0.0000001');
    expect(format(d('-0'))).toBe('-0');
  });
});

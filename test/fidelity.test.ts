import { describe, expect, test } from 'vitest';
import { ExactNumber, inspectLexeme, parseNumberLexeme, parseToolArgs } from '../src/index.js';
import { expectOk, expectRefused, keywordsOf } from './helpers.js';

/**
 * The implementation these tests exist to rule out: parse, then check the
 * parsed value. Every assertion below that calls `naive` is showing it passing
 * something it should not, or failing something it should not.
 */
function naive(raw: string, bounds: { minimum?: number; maximum?: number; multipleOf?: number } = {}): boolean {
  const parsed = JSON.parse(raw) as Record<string, number>;
  const value = parsed['value'] as number;
  if (!Number.isInteger(value) && bounds.multipleOf === undefined) return false;
  if (bounds.minimum !== undefined && value < bounds.minimum) return false;
  if (bounds.maximum !== undefined && value > bounds.maximum) return false;
  if (bounds.multipleOf !== undefined && value % bounds.multipleOf !== 0) return false;
  return true;
}

describe('an id that never existed', () => {
  const payload = '{"value":9007199254740993}';

  test('the naive check passes it, and the value it passed is a different record', () => {
    expect(naive(payload, { minimum: 1, maximum: 9007199254740993 })).toBe(true);
    expect((JSON.parse(payload) as { value: number }).value).toBe(9007199254740992);
  });

  test('this module refuses it and names the value it would have become', () => {
    const issues = expectRefused(parseToolArgs(payload, { '/value': { type: 'integer', minimum: 1 } }));
    expect(keywordsOf(issues)).toEqual(['precision']);
    expect(issues[0]?.fidelity).toBe('rounded');
    expect(issues[0]?.message).toContain('9007199254740992');
    expect(issues[0]?.message).toContain('Send this argument as a string');
  });

  test('the neighbouring value that is representable is accepted, and is exact', () => {
    const result = expectOk(parseToolArgs('{"value":9007199254740992}', { '/value': { type: 'integer' } }));
    expect(result.values.get('/value')?.fidelity).toBe('exact');
    expect(result.values.get('/value')?.toBigInt()).toBe(9007199254740992n);
  });

  test('opting in keeps the exact value available, not the rounded one', () => {
    const result = expectOk(parseToolArgs(payload, { '/value': { type: 'integer', allow: ['rounded'] } }));
    const value = result.values.get('/value');
    expect(value?.toBigInt()).toBe(9007199254740993n);
    expect(value?.lexeme).toBe('9007199254740993');
    expect(() => value?.toNumber()).toThrow(/would return a different value than the caller sent/);
  });

  test('the whole family of unrepresentable integers is caught', () => {
    for (const lexeme of ['9007199254740993', '9007199254740995', '18014398509481985', '123456789012345678901234567890']) {
      expect(inspectLexeme(lexeme)).toBe('rounded');
      expect(keywordsOf(expectRefused(parseToolArgs(`{"value":${lexeme}}`, {})))).toEqual(['precision']);
    }
  });

  test('a fidelity check runs on numbers the schema never mentioned', () => {
    expect(keywordsOf(expectRefused(parseToolArgs('{"unlisted":9007199254740993}', {})))).toEqual(['precision']);
    expect(expectRefused(parseToolArgs('{"a":{"b":[1,1e999]}}', {}))[0]?.pointer).toBe('/a/b/1');
  });
});

describe('an audit record that does not match what ran', () => {
  test('re-serializing the parsed args rewrites three literals; the audit rewrites none', () => {
    const payload = '{"limit":1e21,"delta":-0,"count":1.0}';
    expect(JSON.stringify(JSON.parse(payload))).toBe('{"limit":1e+21,"delta":0,"count":1}');
    const result = expectOk(parseToolArgs(payload, {}));
    expect(result.audit).toBe(payload);
  });

  test('negative zero survives, and is visible as itself', () => {
    const result = expectOk(parseToolArgs('{"delta":-0}', { '/delta': { type: 'number' } }));
    const delta = result.values.get('/delta');
    expect(delta?.isNegativeZero()).toBe(true);
    expect(Object.is(delta?.toNumber(), -0)).toBe(true);
    expect(result.audit).toContain('-0');
  });

  test('a value that JSON.stringify would record as null is refused before it can be recorded', () => {
    expect(JSON.stringify({ distance: 1e999 })).toBe('{"distance":null}');
    const issues = expectRefused(parseToolArgs('{"distance":1e999}', { '/distance': { type: 'number' } }));
    expect(issues[0]?.fidelity).toBe('overflow');
    expect(issues[0]?.message).toContain('neither checked nor recorded');
  });

  test('a tolerance that would silently become zero is refused', () => {
    expect(Number('1e-999')).toBe(0);
    const issues = expectRefused(parseToolArgs('{"tolerance":1e-999}', { '/tolerance': { type: 'number' } }));
    expect(issues[0]?.fidelity).toBe('underflow');
  });

  test('the audit is byte identical to the payload when the payload has no whitespace', () => {
    const payload = '{"a":[1,2.50,-0,1e21],"b":{"c":0.1},"d":"x","e":true,"f":null}';
    expect(expectOk(parseToolArgs(payload, {})).audit).toBe(payload);
  });

  test('re-parsing the audit gives back the same exact values', () => {
    const first = expectOk(parseToolArgs('{ "price" : 4.35 , "id" : 12 }', {}));
    const second = expectOk(parseToolArgs(first.audit, {}));
    expect(second.audit).toBe(first.audit);
    expect(second.values.get('/price')?.lexeme).toBe('4.35');
  });
});

describe('a constraint that is not the constraint the model was shown', () => {
  const prices = { '/value': { type: 'number' as const, multipleOf: '0.01' } };

  test('float modulo rejects a price this accepts', () => {
    expect(naive('{"value":4.35}', { multipleOf: 0.01 })).toBe(false);
    expect(expectOk(parseToolArgs('{"value":4.35}', prices)).ok).toBe(true);
  });

  test('a tolerance based check accepts a price this rejects', () => {
    const value = 4.3500000000000005;
    expect(Math.abs(value / 0.01 - Math.round(value / 0.01)) < 1e-9).toBe(true);
    expect(keywordsOf(expectRefused(parseToolArgs('{"value":4.3500000000000005}', prices)))).toEqual(['multipleOf']);
  });

  test('the two prices are genuinely different numbers, one cent apart in the last bit', () => {
    expect(parseNumberLexeme('4.35').compare('4.3500000000000005')).toBe(-1);
    expect(parseNumberLexeme('4.35').isMultipleOf('0.01')).toBe(true);
    expect(parseNumberLexeme('4.3500000000000005').isMultipleOf('0.01')).toBe(false);
  });

  test('the same failure over a batch of line items', () => {
    const schema = { '/items/*/price': { type: 'number' as const, multipleOf: '0.01', minimum: '0' } };
    expect(expectOk(parseToolArgs('{"items":[{"price":0.07},{"price":19.99},{"price":4.35}]}', schema)).values.size).toBe(3);
    const issues = expectRefused(parseToolArgs('{"items":[{"price":0.07},{"price":0.005}]}', schema));
    expect(issues.map((issue) => issue.pointer)).toEqual(['/items/1/price']);
  });
});

describe('the parsed argument tree', () => {
  test('numbers arrive as ExactNumber, never as a double', () => {
    const result = expectOk(parseToolArgs('{"a":1,"b":[2.5]}', {}));
    const data = result.data as { a: unknown; b: unknown[] };
    expect(data.a).toBeInstanceOf(ExactNumber);
    expect(data.b[0]).toBeInstanceOf(ExactNumber);
    expect(String(data.a)).toBe('1');
  });

  test('strings, booleans and nulls are ordinary values', () => {
    const data = expectOk(parseToolArgs('{"s":"x","t":true,"n":null}', {})).data as Record<string, unknown>;
    expect(data['s']).toBe('x');
    expect(data['t']).toBe(true);
    expect(data['n']).toBe(null);
  });

  test('an argument named __proto__ stays an argument', () => {
    const result = expectOk(parseToolArgs('{"__proto__":{"polluted":1}}', {}));
    const data = result.data as Record<string, unknown>;
    expect(Object.keys(data)).toEqual(['__proto__']);
    expect(({} as Record<string, unknown>)['polluted']).toBe(undefined);
    expect(result.audit).toBe('{"__proto__":{"polluted":1}}');
  });

  test('values are keyed by pointer for every number in the payload', () => {
    const result = expectOk(parseToolArgs('{"a":1,"b":{"c":2},"d":[3,4]}', {}));
    expect([...result.values.keys()]).toEqual(['/a', '/b/c', '/d/0', '/d/1']);
  });
});

describe('ExactNumber', () => {
  test('reads a bare literal and reports what float64 would do to it', () => {
    expect(parseNumberLexeme('0.1').fidelity).toBe('inexact');
    expect(parseNumberLexeme('0.1').toNumber()).toBe(0.1);
    expect(parseNumberLexeme('1e21').toDecimalString()).toBe('1000000000000000000000');
  });

  test('refuses text that is not a JSON number literal', () => {
    for (const text of ['0.1.2', '1,5', ' 1', '1 ', 'null', '+1']) {
      expect(() => parseNumberLexeme(text)).toThrow(/not a JSON number literal/);
    }
  });

  test('compares and divides against a literal without going through a double', () => {
    const value = parseNumberLexeme('9007199254740993');
    expect(value.compare('9007199254740992')).toBe(1);
    expect(value.compare(parseNumberLexeme('9007199254740993'))).toBe(0);
    expect(value.isMultipleOf('1')).toBe(true);
    expect(value.isInteger()).toBe(true);
    expect(value.sign).toBe(1);
  });

  test('toNumber is allowed exactly when it does not lie', () => {
    expect(parseNumberLexeme('4.35').toNumber()).toBe(4.35);
    expect(() => parseNumberLexeme('1e999').toNumber()).toThrow(/overflow/);
    expect(() => parseNumberLexeme('1e-999').toNumber()).toThrow(/underflow/);
    expect(() => parseNumberLexeme('9007199254740993').toNumber()).toThrow(/rounded/);
  });

  test('zero and negative zero are distinguishable, which JSON.stringify makes them not', () => {
    expect(parseNumberLexeme('-0').isZero()).toBe(true);
    expect(parseNumberLexeme('-0').isNegativeZero()).toBe(true);
    expect(parseNumberLexeme('0').isNegativeZero()).toBe(false);
    expect(parseNumberLexeme('-0').compare('0')).toBe(0);
  });
});

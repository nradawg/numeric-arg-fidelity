import { describe, expect, test } from 'vitest';
import { SchemaError, parseToolArgs } from '../src/index.js';
import { expectOk, expectRefused, keywordsOf } from './helpers.js';

describe('presence and type', () => {
  test('a required argument that is absent is not defaulted to zero', () => {
    const issues = expectRefused(parseToolArgs('{"other":1}', { '/id': { type: 'integer' } }));
    expect(keywordsOf(issues)).toEqual(['required']);
    expect(issues[0]?.message).toContain('not the same as zero');
  });

  test('an optional argument may be absent', () => {
    expect(expectOk(parseToolArgs('{}', { '/limit': { type: 'integer', required: false } })).values.size).toBe(0);
  });

  test('a numeric string is refused rather than coerced', () => {
    const issues = expectRefused(parseToolArgs('{"count":"5"}', { '/count': { type: 'integer' } }));
    expect(keywordsOf(issues)).toEqual(['type']);
    expect(issues[0]?.message).toContain('thousands separator');
  });

  test('null, booleans and containers at a numeric pointer are refused', () => {
    for (const payload of ['{"n":null}', '{"n":true}', '{"n":[1]}', '{"n":{"a":1}}']) {
      const issues = expectRefused(parseToolArgs(payload, { '/n': { type: 'number' } }));
      expect(keywordsOf(issues)).toContain('type');
    }
  });

  test('integer rejects a fraction but accepts a written zero fraction', () => {
    expect(keywordsOf(expectRefused(parseToolArgs('{"qty":2.5}', { '/qty': { type: 'integer' } })))).toEqual(['type']);
    expect(expectOk(parseToolArgs('{"qty":2.0}', { '/qty': { type: 'integer' } })).values.get('/qty')?.toBigInt()).toBe(2n);
    expect(expectOk(parseToolArgs('{"qty":2e3}', { '/qty': { type: 'integer' } })).values.get('/qty')?.toBigInt()).toBe(2000n);
  });

  test('a syntax failure comes back as an issue, not as a thrown error', () => {
    const issues = expectRefused(parseToolArgs('{"id":1,', { '/id': { type: 'integer' } }));
    expect(keywordsOf(issues)).toEqual(['syntax']);
  });
});

describe('bounds', () => {
  const schema = { '/n': { type: 'number' as const, minimum: 0, maximum: '10' } };

  test('inside the range is accepted at both edges', () => {
    for (const lexeme of ['0', '10', '5.5', '0.0', '1e1']) {
      expect(expectOk(parseToolArgs(`{"n":${lexeme}}`, schema)).ok).toBe(true);
    }
  });

  test('outside the range is refused and never clamped', () => {
    expect(keywordsOf(expectRefused(parseToolArgs('{"n":-0.0001}', schema)))).toEqual(['minimum']);
    expect(keywordsOf(expectRefused(parseToolArgs('{"n":10.0000000000001}', schema)))).toEqual(['maximum']);
    expect(expectRefused(parseToolArgs('{"n":11}', schema))[0]?.message).toContain('not clamped into range');
  });

  test('exclusive bounds exclude the endpoint', () => {
    const ratio = { '/r': { type: 'number' as const, exclusiveMinimum: '0', exclusiveMaximum: 1 } };
    expect(keywordsOf(expectRefused(parseToolArgs('{"r":0}', ratio)))).toEqual(['exclusiveMinimum']);
    expect(keywordsOf(expectRefused(parseToolArgs('{"r":1.0}', ratio)))).toEqual(['exclusiveMaximum']);
    expect(expectOk(parseToolArgs('{"r":0.0000001}', ratio)).ok).toBe(true);
  });

  test('bounds hold past the safe integer range, where a double comparison cannot', () => {
    const schemaBig = { '/id': { type: 'integer' as const, maximum: '9007199254740992', allow: ['rounded' as const, 'exact' as const] } };
    // A validator working on the parsed values sees both sides as the same number and lets the larger one through.
    expect(Number('9007199254740993') <= Number('9007199254740992')).toBe(true);
    expect(keywordsOf(expectRefused(parseToolArgs('{"id":9007199254740993}', schemaBig)))).toEqual(['maximum']);
    expect(expectOk(parseToolArgs('{"id":9007199254740992}', schemaBig)).ok).toBe(true);
  });

  test('negative zero satisfies a minimum of zero', () => {
    expect(expectOk(parseToolArgs('{"n":-0}', { '/n': { type: 'number', minimum: 0 } })).ok).toBe(true);
  });
});

describe('multipleOf', () => {
  const prices = { '/price': { type: 'number' as const, multipleOf: '0.01', minimum: '0' } };

  test('accepts the prices a float modulo check rejects', () => {
    for (const lexeme of ['4.35', '0.07', '19.99', '1000000.01', '0']) {
      expect(expectOk(parseToolArgs(`{"price":${lexeme}}`, prices)).ok).toBe(true);
    }
  });

  test('rejects a price that is one float step off, which the tolerant check waves through', () => {
    const issues = expectRefused(parseToolArgs('{"price":4.3500000000000005}', prices));
    expect(keywordsOf(issues)).toEqual(['multipleOf']);
    expect(issues[0]?.message).toContain('exact decimal');
  });

  test('rejects a third cent', () => {
    expect(keywordsOf(expectRefused(parseToolArgs('{"price":0.005}', prices)))).toEqual(['multipleOf']);
  });

  test('a multipleOf written as a JS number is read as the decimal that was typed', () => {
    expect(expectOk(parseToolArgs('{"price":0.3}', { '/price': { multipleOf: 0.1 } })).ok).toBe(true);
  });
});

describe('pointers', () => {
  test('nested arguments are addressed by pointer', () => {
    const result = expectOk(parseToolArgs('{"order":{"total":12.5}}', { '/order/total': { type: 'number', minimum: 0 } }));
    expect(result.values.get('/order/total')?.toNumber()).toBe(12.5);
  });

  test('a star segment covers every element of an array', () => {
    const schema = { '/items/*/qty': { type: 'integer' as const, minimum: 1 } };
    expect(expectOk(parseToolArgs('{"items":[{"qty":1},{"qty":2}]}', schema)).values.size).toBe(2);
    const issues = expectRefused(parseToolArgs('{"items":[{"qty":1},{"qty":0}]}', schema));
    expect(issues.map((issue) => issue.pointer)).toEqual(['/items/1/qty']);
  });

  test('a star segment covers every value of a map', () => {
    const schema = { '/limits/*': { type: 'integer' as const, maximum: 100 } };
    expect(keywordsOf(expectRefused(parseToolArgs('{"limits":{"a":10,"b":1000}}', schema)))).toEqual(['maximum']);
  });

  test('a key containing a slash cannot forge a deeper pointer', () => {
    const result = expectOk(parseToolArgs('{"a/b":1}', { '/a~1b': { type: 'integer' } }));
    expect([...result.values.keys()]).toEqual(['/a~1b']);
    expect(keywordsOf(expectRefused(parseToolArgs('{"a/b":1}', { '/a/b': { type: 'integer' } })))).toEqual(['required']);
  });

  test('a key containing a tilde is escaped too', () => {
    expect(expectOk(parseToolArgs('{"a~b":1}', { '/a~0b': { type: 'integer' } })).ok).toBe(true);
  });

  test('the empty pointer addresses the whole payload', () => {
    expect(expectOk(parseToolArgs('42', { '': { type: 'integer', minimum: 40 } })).values.get('')?.toBigInt()).toBe(42n);
  });

  test('a pattern that matches nothing reports the pattern, not a value', () => {
    const issues = expectRefused(parseToolArgs('{"items":[]}', { '/items/*/qty': { type: 'integer' } }));
    expect(issues[0]?.pointer).toBe('/items/*/qty');
  });
});

describe('schema defects are reported at compile time', () => {
  test('a bound outside the safe integer range has to be a string', () => {
    expect(() => parseToolArgs('{}', { '/id': { maximum: 9007199254740993 } })).toThrow(SchemaError);
    expect(() => parseToolArgs('{}', { '/id': { maximum: 9007199254740993 } })).toThrow(/Pass it as a string/);
    expect(() => parseToolArgs('{"id":1}', { '/id': { maximum: '9007199254740993' } })).not.toThrow();
  });

  test('contradictory bounds are refused once instead of on every call', () => {
    expect(() => parseToolArgs('{}', { '/n': { minimum: 10, maximum: 1 } })).toThrow(/no value can satisfy them/);
    expect(() => parseToolArgs('{}', { '/n': { exclusiveMinimum: 1, exclusiveMaximum: 1 } })).toThrow(/no value can satisfy them/);
  });

  test('multipleOf zero would accept everything, so it is refused', () => {
    expect(() => parseToolArgs('{}', { '/n': { multipleOf: 0 } })).toThrow(/greater than zero/);
    expect(() => parseToolArgs('{}', { '/n': { multipleOf: '-0.5' } })).toThrow(/greater than zero/);
  });

  test('a non finite bound is refused', () => {
    expect(() => parseToolArgs('{}', { '/n': { minimum: Number.NaN } })).toThrow(/compares false against every value/);
    expect(() => parseToolArgs('{}', { '/n': { maximum: Number.POSITIVE_INFINITY } })).toThrow(SchemaError);
  });

  test('a bound string that is not a JSON number is refused', () => {
    expect(() => parseToolArgs('{}', { '/n': { minimum: '1,000' } })).toThrow(/not a JSON number literal/);
    expect(() => parseToolArgs('{}', { '/n': { minimum: '.5' } })).toThrow(SchemaError);
  });

  test('a schema key that is not a pointer is refused', () => {
    expect(() => parseToolArgs('{}', { price: { type: 'number' } })).toThrow(/not a JSON pointer/);
  });

  test('a bigint bound is exact', () => {
    const schema = { '/id': { type: 'integer' as const, minimum: 9007199254740993n, allow: ['rounded' as const, 'exact' as const] } };
    expect(expectOk(parseToolArgs('{"id":9007199254740993}', schema)).ok).toBe(true);
    expect(keywordsOf(expectRefused(parseToolArgs('{"id":9007199254740992}', schema)))).toEqual(['minimum']);
  });
});

describe('issue reporting', () => {
  test('every failing constraint is reported, not only the first', () => {
    const issues = expectRefused(parseToolArgs('{"price":-4.355}', { '/price': { type: 'number', minimum: '0', multipleOf: '0.01' } }));
    expect(keywordsOf(issues).sort()).toEqual(['minimum', 'multipleOf']);
  });

  test('issues from several arguments are all present', () => {
    const issues = expectRefused(
      parseToolArgs('{"a":1.5,"b":100}', { '/a': { type: 'integer' }, '/b': { type: 'integer', maximum: 10 } }),
    );
    expect(issues.map((issue) => issue.pointer).sort()).toEqual(['/a', '/b']);
  });

  test('every message says what to do about it', () => {
    const issues = expectRefused(
      parseToolArgs('{"a":1.5,"b":1e999,"c":"7"}', { '/a': { type: 'integer' }, '/b': { type: 'number' }, '/c': { type: 'number' }, '/d': { type: 'number' } }),
    );
    expect(issues.length).toBe(4);
    for (const issue of issues) {
      expect(issue.message.split('. ').length).toBeGreaterThanOrEqual(3);
      expect(issue.message).toMatch(/Send |Include |Round |Add /);
    }
  });
});

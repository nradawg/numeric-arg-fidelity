import { describe, expect, test } from 'vitest';
import { JsonSyntaxError, assertSerializationIsFaithful, scanJson, serialize } from '../src/scan.js';
import { canonicalizeJson } from '../src/index.js';

function refuse(payload: string): JsonSyntaxError {
  try {
    scanJson(payload);
  } catch (error) {
    if (error instanceof JsonSyntaxError) return error;
    throw error;
  }
  throw new Error(`expected ${payload} to be refused, but it was read`);
}

describe('ambiguity is refused rather than resolved', () => {
  test('a duplicate key is a hard error, where JSON.parse silently keeps the last one', () => {
    expect(JSON.parse('{"id":1,"id":2}')).toEqual({ id: 2 });
    const error = refuse('{"id":1,"id":2}');
    expect(error.message).toContain('"id"');
    expect(error.message).toContain('depends on ordering rather than on intent');
  });

  test('a duplicate key nested inside an array element is caught too', () => {
    const error = refuse('{"items":[{"qty":1,"qty":2}]}');
    expect(error.message).toContain('"qty"');
  });

  test('duplicate keys that differ only by escaping are still duplicates', () => {
    expect(refuse('{"a\\u0062":1,"ab":2}').message).toContain('"ab"');
  });

  test('two concatenated payloads are refused instead of reading the first', () => {
    expect(refuse('{"a":1}{"a":2}').message).toContain('exactly one JSON value');
  });

  test('an empty payload is not an empty object', () => {
    expect(refuse('').message).toContain('Send {} if the tool takes no arguments');
    expect(refuse('   ').message).toContain('empty');
  });

  test('a byte order mark is named rather than skipped', () => {
    expect(refuse('﻿{"a":1}').message).toContain('byte order mark');
  });
});

describe('number lexeme refusals name the repair', () => {
  const cases: Array<[string, RegExp]> = [
    ['{"a":+1}', /plus sign/],
    ['{"a":.5}', /Write 0\.5 rather than \.5/],
    ['{"a":5.}', /Write 5\.0 rather than 5\./],
    ['{"a":007}', /leading zero/],
    ['{"a":0x10}', /Hexadecimal/],
    ['{"a":NaN}', /NaN and Infinity are not JSON values/],
    ['{"a":Infinity}', /NaN and Infinity are not JSON values/],
    ['{"a":-Infinity}', /NaN and Infinity are not JSON values/],
    ['{"a":1e}', /exponent .* has no digits/],
    ['{"a":1e999999999}', /decimal places/],
  ];
  for (const [payload, pattern] of cases) {
    test(payload, () => {
      expect(refuse(payload).message).toMatch(pattern);
    });
  }
});

describe('structural refusals', () => {
  test('a trailing comma is reported at the offending position', () => {
    const error = refuse('{"a":1,}');
    expect(error.message).toContain('quoted member name');
    expect(error.column).toBe(8);
  });

  test('single quoted keys are not object keys', () => {
    expect(refuse("{'a':1}").message).toContain('always double quoted');
  });

  test('an unterminated string names the opening quote', () => {
    expect(refuse('{"a":"oops}').message).toContain('never closed');
  });

  test('an invalid escape lists the valid ones', () => {
    expect(refuse('{"a":"\\x41"}').message).toContain('is not a JSON escape sequence');
  });

  test('a short unicode escape is refused', () => {
    expect(refuse('{"a":"\\u12"}').message).toContain('four hex digits');
  });

  test('a raw control character inside a string is refused with its escape', () => {
    expect(refuse('{"a":"line\nbreak"}').message).toContain('\\u000a');
  });

  test('runaway nesting is refused before the stack runs out', () => {
    const deep = `${'['.repeat(500)}1${']'.repeat(500)}`;
    expect(refuse(deep).message).toContain('nested more than');
    expect(() => scanJson(deep, { maxDepth: 600 })).not.toThrow();
  });

  test('errors carry a line and a column', () => {
    const error = refuse('{\n  "a": 1,\n  "a": 2\n}');
    expect(error.line).toBe(3);
    expect(error.column).toBe(3);
  });
});

describe('the audit record keeps the numbers that arrived', () => {
  test('JSON.stringify of a parse rewrites three different literals', () => {
    const payload = '{"big":1e21,"neg":-0,"whole":1.0,"huge":1e999}';
    expect(JSON.stringify(JSON.parse(payload))).toBe('{"big":1e+21,"neg":0,"whole":1,"huge":null}');
    expect(canonicalizeJson(payload)).toBe(payload);
  });

  test('member order is preserved, because a reordered record is harder to diff', () => {
    expect(canonicalizeJson('{"z":1,"a":2,"m":3}')).toBe('{"z":1,"a":2,"m":3}');
  });

  test('whitespace is dropped but nothing else is', () => {
    expect(canonicalizeJson('{ "a" : [ 1 , 2.50 ] }')).toBe('{"a":[1,2.50]}');
  });

  test('every numeric lexeme survives a canonicalize cycle unchanged', () => {
    const lexemes = ['0', '-0', '1.0', '1.00', '1e0', '1E+2', '1e-7', '9007199254740993', '1e21', '1e999', '1e-999', '-1.7976931348623157e308'];
    const payload = `[${lexemes.join(',')}]`;
    expect(canonicalizeJson(payload)).toBe(payload);
    expect(canonicalizeJson(canonicalizeJson(payload))).toBe(payload);
  });

  test('strings, booleans and nulls round trip', () => {
    const payload = '{"s":"a\\"b\\\\c\\u00e9","t":true,"f":false,"n":null,"e":{},"a":[]}';
    const reread = scanJson(canonicalizeJson(payload));
    expect(() => assertSerializationIsFaithful(reread, serialize(reread))).not.toThrow();
    expect(JSON.parse(canonicalizeJson(payload))).toEqual(JSON.parse(payload));
  });

  test('the self check catches a record that says something different', () => {
    const original = scanJson('{"id":9007199254740993}');
    expect(() => assertSerializationIsFaithful(original, '{"id":9007199254740992}')).toThrow(/does not match the payload it validated/);
    expect(() => assertSerializationIsFaithful(original, '{"id":9007199254740993}')).not.toThrow();
  });

  test('the self check catches a dropped or renamed member', () => {
    const original = scanJson('{"a":1,"b":2}');
    expect(() => assertSerializationIsFaithful(original, '{"a":1}')).toThrow(/2 members became 1/);
    expect(() => assertSerializationIsFaithful(original, '{"a":1,"c":2}')).toThrow(/but the record has "c"/);
  });
});

/**
 * numeric-arg-fidelity
 *
 * Parse and validate the numeric arguments of a tool call without losing the
 * precision the schema promised to keep, and produce an audit record whose
 * numbers are the numbers that were actually sent.
 */

import {
  type Decimal,
  type Fidelity,
  classifyFidelity,
  compare,
  decimalFromDouble,
  decimalFromLexeme,
  format,
  isInteger,
  isMultipleOf,
  isNegativeZero,
  isNumberLexeme,
  isZero,
  toBigInt,
} from './decimal.js';
import { type JsonNode, JsonSyntaxError, assertSerializationIsFaithful, scanJson, serialize } from './scan.js';
import { DEFAULT_ALLOWED_FIDELITY, type Issue, type ToolArgSchema, compileSchema, validateTree } from './validate.js';

export type { Decimal, Fidelity } from './decimal.js';
export type { Issue, IssueKeyword, NumericField, ToolArgSchema, BoundInput } from './validate.js';
export { SchemaError } from './validate.js';
export { JsonSyntaxError } from './scan.js';
export { MAX_DECIMAL_SPAN } from './decimal.js';

/**
 * One numeric argument, held as the text that arrived and the exact value that
 * text denotes. There is no `number` inside it, which is the point: the double
 * is produced on request, and only when producing it is not a lie.
 */
export class ExactNumber {
  /** The characters exactly as they appeared in the payload. */
  readonly lexeme: string;
  readonly fidelity: Fidelity;
  private readonly value: Decimal;

  constructor(lexeme: string, decimal?: Decimal, fidelity?: Fidelity) {
    this.lexeme = lexeme;
    this.value = decimal ?? decimalFromLexeme(lexeme);
    this.fidelity = fidelity ?? classifyFidelity(lexeme, this.value);
  }

  /** The exact value as sign, coefficient and base 10 exponent. */
  get decimal(): Decimal {
    return this.value;
  }

  get sign(): 1 | -1 {
    return this.value.sign;
  }

  isInteger(): boolean {
    return isInteger(this.value);
  }

  isZero(): boolean {
    return isZero(this.value);
  }

  /** True for the literal `-0`, which JSON.stringify would have flattened to `0`. */
  isNegativeZero(): boolean {
    return isNegativeZero(this.value);
  }

  /** Exact, at any size. This is what to use for an id that does not fit in a double. */
  toBigInt(): bigint {
    return toBigInt(this.value);
  }

  /**
   * The float64. Refused when the double is a different number than the
   * literal, because handing that back is the silent corruption this library
   * exists to stop. Use `toBigInt` or `lexeme` for those values.
   */
  toNumber(): number {
    if (this.fidelity !== 'exact' && this.fidelity !== 'inexact') {
      throw new RangeError(
        `${this.lexeme} cannot be represented as a float64 (${this.fidelity}), so toNumber() would return a different value than the caller sent. ` +
          `Read .lexeme to keep the text, or .toBigInt() if it is an integer.`,
      );
    }
    return Number(this.lexeme);
  }

  compare(other: ExactNumber | string): -1 | 0 | 1 {
    return compare(this.value, other instanceof ExactNumber ? other.value : decimalFromLexeme(other));
  }

  isMultipleOf(divisor: ExactNumber | string): boolean {
    return isMultipleOf(this.value, divisor instanceof ExactNumber ? divisor.value : decimalFromLexeme(divisor));
  }

  /** Plain decimal text of the exact value. Unlike String(Number(lexeme)) this never switches to the `1e+21` form. */
  toDecimalString(): string {
    return format(this.value);
  }

  toString(): string {
    return this.lexeme;
  }
}

/** The argument tree, with every number replaced by an ExactNumber rather than by a double. */
export type ArgValue = null | boolean | string | ExactNumber | ArgValue[] | { [key: string]: ArgValue };

export interface ParseOptions {
  /**
   * Fidelity classes accepted when a field does not override it.
   * Defaults to `['exact', 'inexact']`, which is every literal that survives a
   * parse and re-serialize cycle unchanged.
   */
  allow?: readonly Fidelity[];
  /** Nesting past this is refused rather than risking a stack overflow. Defaults to 128. */
  maxDepth?: number;
}

export interface ParseSuccess {
  readonly ok: true;
  /** Every number in the payload, keyed by JSON pointer, whether or not the schema mentioned it. */
  readonly values: Map<string, ExactNumber>;
  readonly data: ArgValue;
  /**
   * The payload written back out. Every numeric lexeme is byte identical to the
   * one that arrived, so this is safe to store as the record of what ran.
   */
  readonly audit: string;
}

export interface ParseFailure {
  readonly ok: false;
  readonly issues: readonly Issue[];
}

export type ParseResult = ParseSuccess | ParseFailure;

/**
 * Read a tool call argument payload and check its numbers against a schema.
 *
 * Never throws for bad input: a malformed payload comes back as `ok: false`
 * with issues. It does throw `SchemaError` for a schema that no input could
 * satisfy, because that is a defect in the tool definition rather than in the
 * call.
 */
export function parseToolArgs(raw: string, schema: ToolArgSchema = {}, options: ParseOptions = {}): ParseResult {
  const fields = compileSchema(schema);
  let root: JsonNode;
  try {
    root = scanJson(raw, { maxDepth: options.maxDepth });
  } catch (error) {
    if (error instanceof JsonSyntaxError) {
      return { ok: false, issues: [{ pointer: '', keyword: 'syntax', message: error.message }] };
    }
    throw error;
  }

  const { issues, numbers } = validateTree(root, fields, options.allow ?? DEFAULT_ALLOWED_FIDELITY);
  if (issues.length > 0) return { ok: false, issues };

  const values = new Map<string, ExactNumber>();
  for (const [pointer, node] of numbers) {
    values.set(pointer, new ExactNumber(node.lexeme, node.decimal, node.fidelity));
  }

  const audit = serialize(root);
  // The record is checked against the payload on every call. Any divergence is
  // a bug here, and a bug here is a record that cannot be reconciled with what
  // the tool did, which is worse than an exception.
  assertSerializationIsFaithful(root, audit);

  return { ok: true, values, data: materialize(root, '', values), audit };
}

function materialize(node: JsonNode, pointer: string, values: Map<string, ExactNumber>): ArgValue {
  switch (node.kind) {
    case 'object': {
      // A null prototype, so an argument named __proto__ stays an argument
      // instead of reaching Object.prototype.
      const result: { [key: string]: ArgValue } = Object.create(null) as { [key: string]: ArgValue };
      for (const member of node.members) {
        result[member.key] = materialize(member.value, `${pointer}/${escapePointer(member.key)}`, values);
      }
      return result;
    }
    case 'array':
      return node.items.map((item, index) => materialize(item, `${pointer}/${index}`, values));
    case 'number': {
      const existing = values.get(pointer);
      return existing ?? new ExactNumber(node.lexeme, node.decimal, node.fidelity);
    }
    case 'string':
      return node.value;
    case 'boolean':
      return node.value;
    case 'null':
      return null;
  }
}

function escapePointer(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

/**
 * Re-emit a JSON document with every number left as written.
 *
 * `JSON.stringify(JSON.parse(x))` rewrites 1e21 as 1e+21, -0 as 0 and 1e999 as
 * null. This does none of that, and it refuses documents that JSON.parse would
 * quietly reinterpret, such as one with a duplicate key.
 */
export function canonicalizeJson(raw: string, options: ParseOptions = {}): string {
  const root = scanJson(raw, { maxDepth: options.maxDepth });
  const audit = serialize(root);
  assertSerializationIsFaithful(root, audit);
  return audit;
}

/** Read a single JSON number literal into an ExactNumber. Throws if the text is not one. */
export function parseNumberLexeme(lexeme: string): ExactNumber {
  if (!isNumberLexeme(lexeme)) {
    throw new RangeError(
      `${JSON.stringify(lexeme)} is not a JSON number literal, so there is no exact value to read from it. ` +
        `JSON numbers have no leading plus, no leading zeros, no bare decimal point and no hex form.`,
    );
  }
  const decimal = decimalFromLexeme(lexeme);
  return new ExactNumber(lexeme, decimal);
}

/**
 * What `JSON.parse` would do to this literal, without parsing the document.
 * Exported because it answers the question on its own: "will this id come back
 * out as the id that went in".
 */
export function inspectLexeme(lexeme: string): Fidelity {
  return parseNumberLexeme(lexeme).fidelity;
}

/** The exact decimal a float64 denotes, for comparing a value you already have against a literal. */
export function exactValueOfDouble(value: number): Decimal {
  return decimalFromDouble(value);
}

export { DEFAULT_ALLOWED_FIDELITY } from './validate.js';

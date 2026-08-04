/**
 * Numeric keywords applied to the exact value of a literal.
 *
 * Everything here compares decimals built from text. No check in this file ever
 * touches the float64, because the float64 is the thing that already lost the
 * information the check is supposed to protect.
 */

import { type Decimal, type Fidelity, compare, decimalFromLexeme, isInteger, isMultipleOf, isNumberLexeme } from './decimal.js';
import { type JsonNode, type NumberNode, decodePointerSegment, encodePointerSegment } from './scan.js';

/** A bound written as text is unambiguous. A bound written as a JS number is the number the engine kept, which is not always the number that was typed. */
export type BoundInput = string | number | bigint;

export interface NumericField {
  /** `integer` rejects a fractional part. `1.0` and `1e2` are integers, `1.5` is not. */
  type?: 'number' | 'integer';
  minimum?: BoundInput;
  maximum?: BoundInput;
  exclusiveMinimum?: BoundInput;
  exclusiveMaximum?: BoundInput;
  multipleOf?: BoundInput;
  /** Defaults to true. On a pattern containing `*`, it means at least one match must exist. */
  required?: boolean;
  /** Overrides the fidelity policy for this field only. */
  allow?: readonly Fidelity[];
}

/**
 * Keys are JSON pointers into the argument object. A star segment matches any
 * single key or array index, so /items/`*`/qty covers every element of items.
 */
export type ToolArgSchema = Record<string, NumericField>;

export type IssueKeyword =
  | 'syntax'
  | 'precision'
  | 'type'
  | 'required'
  | 'minimum'
  | 'maximum'
  | 'exclusiveMinimum'
  | 'exclusiveMaximum'
  | 'multipleOf';

export interface Issue {
  /** JSON pointer to the offending value, or to the pattern that matched nothing. */
  readonly pointer: string;
  readonly keyword: IssueKeyword;
  /** The literal text, when the issue is about a number that was present. */
  readonly lexeme?: string;
  readonly fidelity?: Fidelity;
  /** A full explanation: what is wrong, why it matters, and what to send instead. */
  readonly message: string;
}

/** Thrown for a schema that cannot be satisfied by any input. That is a defect in the tool definition, not in the call. */
export class SchemaError extends Error {
  readonly pointer: string;
  constructor(message: string, pointer: string) {
    super(message);
    this.name = 'SchemaError';
    this.pointer = pointer;
  }
}

export const DEFAULT_ALLOWED_FIDELITY: readonly Fidelity[] = ['exact', 'inexact'];

interface Bound {
  readonly decimal: Decimal;
  readonly text: string;
}

export interface CompiledField {
  readonly pattern: string;
  readonly segments: readonly string[];
  readonly field: NumericField;
  readonly minimum?: Bound;
  readonly maximum?: Bound;
  readonly exclusiveMinimum?: Bound;
  readonly exclusiveMaximum?: Bound;
  readonly multipleOf?: Bound;
}

export function compileSchema(schema: ToolArgSchema): CompiledField[] {
  return Object.entries(schema).map(([pattern, field]) => {
    if (pattern !== '' && !pattern.startsWith('/')) {
      throw new SchemaError(
        `The schema key ${JSON.stringify(pattern)} is not a JSON pointer. Pointers start with a slash, so an argument named price is addressed as "/price" and a nested one as "/order/price".`,
        pattern,
      );
    }
    const compiled: CompiledField = {
      pattern,
      segments: pattern === '' ? [] : pattern.slice(1).split('/').map(decodePointerSegment),
      field,
      minimum: toBound(field.minimum, 'minimum', pattern),
      maximum: toBound(field.maximum, 'maximum', pattern),
      exclusiveMinimum: toBound(field.exclusiveMinimum, 'exclusiveMinimum', pattern),
      exclusiveMaximum: toBound(field.exclusiveMaximum, 'exclusiveMaximum', pattern),
      multipleOf: toBound(field.multipleOf, 'multipleOf', pattern),
    };
    if (compiled.multipleOf !== undefined && compare(compiled.multipleOf.decimal, decimalFromLexeme('0')) <= 0) {
      throw new SchemaError(
        `multipleOf on ${pattern} is ${compiled.multipleOf.text}, but it has to be greater than zero. Every value is a multiple of zero, so the keyword would accept everything while looking like a constraint.`,
        pattern,
      );
    }
    if (compiled.minimum !== undefined && compiled.maximum !== undefined && compare(compiled.minimum.decimal, compiled.maximum.decimal) > 0) {
      throw new SchemaError(
        `The bounds on ${pattern} are contradictory: minimum ${compiled.minimum.text} is above maximum ${compiled.maximum.text}, so no value can satisfy them. Reporting this once at compile time is more useful than rejecting every call at run time.`,
        pattern,
      );
    }
    if (
      compiled.exclusiveMinimum !== undefined &&
      compiled.exclusiveMaximum !== undefined &&
      compare(compiled.exclusiveMinimum.decimal, compiled.exclusiveMaximum.decimal) >= 0
    ) {
      throw new SchemaError(
        `The bounds on ${pattern} are contradictory: exclusiveMinimum ${compiled.exclusiveMinimum.text} is not below exclusiveMaximum ${compiled.exclusiveMaximum.text}, so no value can satisfy them.`,
        pattern,
      );
    }
    return compiled;
  });
}

function toBound(input: BoundInput | undefined, keyword: string, pointer: string): Bound | undefined {
  if (input === undefined) return undefined;
  if (typeof input === 'bigint') {
    return { decimal: decimalFromLexeme(input.toString()), text: input.toString() };
  }
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) {
      throw new SchemaError(`${keyword} on ${pointer} is ${String(input)}, which cannot bound anything because it compares false against every value. Use a finite number or a decimal string.`, pointer);
    }
    if (Number.isInteger(input) && !Number.isSafeInteger(input)) {
      // The author wrote digits, but the engine already replaced some of them.
      // Guessing which integer was meant is exactly the failure this library
      // exists to prevent, so the schema is refused instead.
      throw new SchemaError(
        `${keyword} on ${pointer} is the number ${String(input)}, which is outside the safe integer range, so the value in the schema is not necessarily the value that was written in the source. ` +
          `Pass it as a string, for example ${keyword}: "9007199254740993", so the bound is exact.`,
        pointer,
      );
    }
    // String(n) is the shortest decimal that maps back to this double, which is
    // what the author typed in every practical case: 0.01 gives "0.01".
    const text = String(input);
    return { decimal: decimalFromLexeme(text), text };
  }
  if (!isNumberLexeme(input)) {
    throw new SchemaError(
      `${keyword} on ${pointer} is ${JSON.stringify(input)}, which is not a JSON number literal. Write it in the same form the argument would arrive in, for example "0.01" or "-1e6".`,
      pointer,
    );
  }
  return { decimal: decimalFromLexeme(input), text: input };
}

interface Located {
  readonly pointer: string;
  readonly segments: readonly string[];
  readonly node: JsonNode;
}

export interface ValidationOutcome {
  readonly issues: Issue[];
  readonly numbers: Map<string, NumberNode>;
}

export function validateTree(root: JsonNode, fields: readonly CompiledField[], allowed: readonly Fidelity[]): ValidationOutcome {
  const located: Located[] = [];
  collect(root, '', [], located);

  const numbers = new Map<string, NumberNode>();
  const issues: Issue[] = [];

  // Fidelity is checked on every number in the payload, whether or not the
  // schema mentions it. A field the schema forgot is still a field the tool
  // will read, and it is still going into the audit record.
  for (const entry of located) {
    if (entry.node.kind !== 'number') continue;
    numbers.set(entry.pointer, entry.node);
    const field = fields.find((candidate) => matches(candidate.segments, entry.segments));
    const permitted = field?.field.allow ?? allowed;
    if (!permitted.includes(entry.node.fidelity)) {
      issues.push(precisionIssue(entry.pointer, entry.node, entry.node.fidelity));
    }
  }

  for (const field of fields) {
    const matched = located.filter((entry) => matches(field.segments, entry.segments));
    if (matched.length === 0) {
      if (field.field.required !== false) {
        issues.push({
          pointer: field.pattern,
          keyword: 'required',
          message:
            `No argument matched ${field.pattern || 'the root'}, and the tool schema requires it. A missing numeric argument is not the same as zero or as the bottom of its range, ` +
            `so nothing is substituted for it. Include ${field.pattern || 'the root value'} in the arguments, or mark the field as not required.`,
        });
      }
      continue;
    }
    for (const entry of matched) {
      if (entry.node.kind !== 'number') {
        issues.push(typeIssue(entry.pointer, entry.node));
        continue;
      }
      checkConstraints(entry.pointer, entry.node, field, issues);
    }
  }

  return { issues, numbers };
}

function collect(node: JsonNode, pointer: string, segments: readonly string[], out: Located[]): void {
  out.push({ pointer, segments, node });
  if (node.kind === 'object') {
    for (const member of node.members) {
      collect(member.value, `${pointer}/${encodePointerSegment(member.key)}`, [...segments, member.key], out);
    }
    return;
  }
  if (node.kind === 'array') {
    node.items.forEach((item, index) => {
      collect(item, `${pointer}/${index}`, [...segments, String(index)], out);
    });
  }
}

function matches(pattern: readonly string[], actual: readonly string[]): boolean {
  if (pattern.length !== actual.length) return false;
  for (let i = 0; i < pattern.length; i += 1) {
    const segment = pattern[i];
    if (segment === '*') continue;
    if (segment !== actual[i]) return false;
  }
  return true;
}

function checkConstraints(pointer: string, node: NumberNode, field: CompiledField, issues: Issue[]): void {
  const value = node.decimal;
  if (field.field.type === 'integer' && !isInteger(value)) {
    issues.push({
      pointer,
      keyword: 'type',
      lexeme: node.lexeme,
      message:
        `The argument at ${pointer} is ${node.lexeme}, but this argument is declared as an integer. It is not rounded, because rounding here would run the tool on a quantity nobody chose. ` +
        `Send a whole number.`,
    });
  }
  if (field.minimum !== undefined && compare(value, field.minimum.decimal) < 0) {
    issues.push(boundIssue(pointer, node, 'minimum', field.minimum, `at or above ${field.minimum.text}`));
  }
  if (field.maximum !== undefined && compare(value, field.maximum.decimal) > 0) {
    issues.push(boundIssue(pointer, node, 'maximum', field.maximum, `at or below ${field.maximum.text}`));
  }
  if (field.exclusiveMinimum !== undefined && compare(value, field.exclusiveMinimum.decimal) <= 0) {
    issues.push(boundIssue(pointer, node, 'exclusiveMinimum', field.exclusiveMinimum, `strictly above ${field.exclusiveMinimum.text}`));
  }
  if (field.exclusiveMaximum !== undefined && compare(value, field.exclusiveMaximum.decimal) >= 0) {
    issues.push(boundIssue(pointer, node, 'exclusiveMaximum', field.exclusiveMaximum, `strictly below ${field.exclusiveMaximum.text}`));
  }
  if (field.multipleOf !== undefined && !isMultipleOf(value, field.multipleOf.decimal)) {
    issues.push({
      pointer,
      keyword: 'multipleOf',
      lexeme: node.lexeme,
      message:
        `The argument at ${pointer} is ${node.lexeme}, which is not a multiple of ${field.multipleOf.text}. The check runs on the exact decimal rather than on a float division, so it accepts a legal value ` +
        `and rejects the one a float step above it, instead of the other way round. Round it to the nearest multiple of ${field.multipleOf.text} before sending it.`,
    });
  }
}

function boundIssue(pointer: string, node: NumberNode, keyword: IssueKeyword, bound: Bound, requirement: string): Issue {
  return {
    pointer,
    keyword,
    lexeme: node.lexeme,
    message:
      `The argument at ${pointer} is ${node.lexeme}, and the ${keyword} for this argument is ${bound.text}. It is not clamped into range, because a clamped argument is one the caller never sent ` +
      `and the tool would report success on work it did not do. Send a value ${requirement}.`,
  };
}

function typeIssue(pointer: string, node: JsonNode): Issue {
  if (node.kind === 'string') {
    return {
      pointer,
      keyword: 'type',
      message:
        `The argument at ${pointer} is the string ${JSON.stringify(node.value)}, and this argument is numeric. It is not coerced, because ${JSON.stringify(node.value)} may carry padding, a thousands separator ` +
        `or trailing text that different runtimes turn into different values or into NaN, and the tool cannot tell which happened. Send it as a JSON number, without quotes.`,
    };
  }
  const found = node.kind === 'null' ? 'null' : node.kind === 'boolean' ? `the boolean ${String(node.value)}` : `a JSON ${node.kind}`;
  return {
    pointer,
    keyword: 'type',
    message:
      `The argument at ${pointer} is ${found}, and this argument is numeric. There is no defensible number to read out of it, and inventing one would put a value into the tool call that ` +
      `nobody supplied. Send a JSON number, or omit the argument if it is optional.`,
  };
}

function precisionIssue(pointer: string, node: NumberNode, fidelity: Fidelity): Issue {
  const base = { pointer, keyword: 'precision' as const, lexeme: node.lexeme, fidelity };
  if (fidelity === 'rounded') {
    return {
      ...base,
      message:
        `The argument at ${pointer} is ${node.lexeme}, but JSON.parse turns that into ${String(Number(node.lexeme))}. Type, minimum, maximum and multipleOf would all still pass, because they would be ` +
        `checked against a value that is already a different value, and the tool would act on it as though nothing happened. Send this argument as a string, or keep integers within plus or minus 9007199254740991.`,
    };
  }
  if (fidelity === 'overflow') {
    return {
      ...base,
      message:
        `The argument at ${pointer} is ${node.lexeme}, which is past the range of a float64 and parses to ${Number(node.lexeme) > 0 ? 'Infinity' : '-Infinity'}. Infinity compares false against every bound, ` +
        `and JSON.stringify writes it as null, so the value would be neither checked nor recorded. Send a magnitude below 1.8e308, or send the number as a string.`,
    };
  }
  if (fidelity === 'underflow') {
    return {
      ...base,
      message:
        `The argument at ${pointer} is ${node.lexeme}, which is smaller than the smallest float64 and parses to 0. A nonzero threshold that arrives as zero changes what the tool does without ` +
        `any error being raised. Send a magnitude at or above 5e-324, or send the number as a string.`,
    };
  }
  return {
    ...base,
    message:
      `The argument at ${pointer} is ${node.lexeme}, whose fidelity class is ${fidelity}, and this call does not allow that class. Add ${JSON.stringify(fidelity)} to the allow list if the ` +
      `approximation is acceptable for this field, or send a value that survives float64 exactly.`,
  };
}

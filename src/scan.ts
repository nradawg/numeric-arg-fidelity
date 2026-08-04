/**
 * A JSON reader that keeps the text of every number, and its inverse.
 *
 * `JSON.parse` throws the lexeme away, so by the time a validator sees the
 * object there is nothing left to compare a rounded value against. This reader
 * keeps `lexeme` on every number node, which is the only reason the checks in
 * validate.ts can be exact and the only reason `serialize` can write the
 * payload back out with its numbers unchanged.
 */

import { type Decimal, type Fidelity, classifyFidelity, decimalFromLexeme } from './decimal.js';

export interface NumberNode {
  readonly kind: 'number';
  /** Exactly the characters that appeared in the payload. */
  readonly lexeme: string;
  readonly decimal: Decimal;
  /** What JSON.parse would have done to this literal, decided while the text still exists. */
  readonly fidelity: Fidelity;
  readonly offset: number;
}
export interface StringNode { readonly kind: 'string'; readonly value: string; readonly offset: number }
export interface BooleanNode { readonly kind: 'boolean'; readonly value: boolean; readonly offset: number }
export interface NullNode { readonly kind: 'null'; readonly offset: number }
export interface Member { readonly key: string; readonly keyOffset: number; readonly value: JsonNode }
export interface ObjectNode { readonly kind: 'object'; readonly members: readonly Member[]; readonly offset: number }
export interface ArrayNode { readonly kind: 'array'; readonly items: readonly JsonNode[]; readonly offset: number }
export type JsonNode = ObjectNode | ArrayNode | StringNode | NumberNode | BooleanNode | NullNode;

export class JsonSyntaxError extends Error {
  constructor(message: string, readonly offset: number, readonly line: number, readonly column: number) {
    super(message);
    this.name = 'JsonSyntaxError';
  }
}

/** Nesting past this is refused rather than risking a stack overflow, which would surface as a crash instead of a validation failure. */
const DEFAULT_MAX_DEPTH = 128;

export function scanJson(text: string, options: { maxDepth?: number } = {}): JsonNode {
  return new Scanner(text, options.maxDepth ?? DEFAULT_MAX_DEPTH).parseDocument();
}

class Scanner {
  private index = 0;

  constructor(private readonly text: string, private readonly maxDepth: number) {}

  parseDocument(): JsonNode {
    if (this.text.charCodeAt(0) === 0xfeff) {
      throw this.fail(0, 'The payload starts with a byte order mark, which is not part of the JSON grammar and would make the first key unreadable. Strip the mark before decoding.');
    }
    this.skipWhitespace();
    if (this.index >= this.text.length) {
      throw this.fail(0, 'The argument payload is empty. An empty string is not the same as an empty argument object, so it is not read as {}. Send {} if the tool takes no arguments.');
    }
    const node = this.parseValue(0);
    this.skipWhitespace();
    if (this.index < this.text.length) {
      throw this.fail(
        this.index,
        `There is more text after the end of the JSON value (${describe(this.text.charAt(this.index))}). Two concatenated payloads would leave the second one silently unvalidated, so the whole thing is refused. Send exactly one JSON value.`,
      );
    }
    return node;
  }

  private parseValue(depth: number): JsonNode {
    if (depth > this.maxDepth) {
      throw this.fail(
        this.index,
        `Arguments are nested more than ${this.maxDepth} levels deep. Reading further risks exhausting the stack, which would surface as a crash rather than a validation failure. Flatten the arguments.`,
      );
    }
    const char = this.text.charAt(this.index);
    if (char === '{') return this.parseObject(depth);
    if (char === '[') return this.parseArray(depth);
    if (char === '"') return this.parseString();
    if (char === 't' || char === 'f') return this.parseBoolean();
    if (char === 'n' && this.text.startsWith('null', this.index)) return this.parseNull();
    return this.parseNumber();
  }

  private parseObject(depth: number): ObjectNode {
    const offset = this.index++;
    const members: Member[] = [];
    const seen = new Map<string, number>();
    this.skipWhitespace();
    if (this.text.charAt(this.index) === '}') {
      this.index += 1;
      return { kind: 'object', members, offset };
    }
    for (;;) {
      this.skipWhitespace();
      if (this.text.charAt(this.index) !== '"') {
        throw this.fail(this.index, `Expected a quoted member name but found ${describe(this.text.charAt(this.index))}. Object keys in JSON are always double quoted.`);
      }
      const keyOffset = this.index;
      const key = this.parseString().value;
      const previous = seen.get(key);
      if (previous !== undefined) {
        // JSON.parse keeps the last duplicate without a word. That turns a
        // malformed call into a quietly reinterpreted one, and the argument
        // that gets validated is not necessarily the argument that was meant.
        throw this.fail(
          keyOffset,
          `The object has two members named ${JSON.stringify(key)}, at offset ${previous} and offset ${keyOffset}. JSON.parse would keep the second and discard the first without reporting it, so which value the tool receives depends on ordering rather than on intent. Send the key once.`,
        );
      }
      seen.set(key, keyOffset);
      this.skipWhitespace();
      if (this.text.charAt(this.index) !== ':') {
        throw this.fail(this.index, `Expected a colon after the member name ${JSON.stringify(key)} but found ${describe(this.text.charAt(this.index))}.`);
      }
      this.index += 1;
      this.skipWhitespace();
      members.push({ key, keyOffset, value: this.parseValue(depth + 1) });
      this.skipWhitespace();
      const next = this.text.charAt(this.index);
      if (next === ',') {
        this.index += 1;
        continue;
      }
      if (next === '}') {
        this.index += 1;
        return { kind: 'object', members, offset };
      }
      throw this.fail(this.index, `Expected a comma or a closing brace after the value for ${JSON.stringify(key)} but found ${describe(next)}.`);
    }
  }

  private parseArray(depth: number): ArrayNode {
    const offset = this.index++;
    const items: JsonNode[] = [];
    this.skipWhitespace();
    if (this.text.charAt(this.index) === ']') {
      this.index += 1;
      return { kind: 'array', items, offset };
    }
    for (;;) {
      this.skipWhitespace();
      items.push(this.parseValue(depth + 1));
      this.skipWhitespace();
      const next = this.text.charAt(this.index);
      if (next === ',') {
        this.index += 1;
        continue;
      }
      if (next === ']') {
        this.index += 1;
        return { kind: 'array', items, offset };
      }
      throw this.fail(this.index, `Expected a comma or a closing bracket after item ${items.length - 1} of the array but found ${describe(next)}.`);
    }
  }

  private parseString(): StringNode {
    const offset = this.index++;
    let value = '';
    for (;;) {
      if (this.index >= this.text.length) {
        throw this.fail(offset, 'A string value is never closed before the end of the payload. Add the closing quote, and escape any quote that is meant to be part of the text.');
      }
      const char = this.text.charAt(this.index);
      if (char === '"') {
        this.index += 1;
        return { kind: 'string', value, offset };
      }
      if (char === '\\') {
        value += this.parseEscape();
        continue;
      }
      const code = this.text.charCodeAt(this.index);
      if (code < 0x20) {
        throw this.fail(
          this.index,
          `A raw control character (code ${code}) appears inside a string. JSON requires it to be escaped, and accepting it would leave the audit record and the payload disagreeing about the value. Write it as \\u${code.toString(16).padStart(4, '0')}.`,
        );
      }
      value += char;
      this.index += 1;
    }
  }

  private parseEscape(): string {
    const start = this.index;
    this.index += 1;
    const char = this.text.charAt(this.index);
    this.index += 1;
    const simple: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
    const mapped = simple[char];
    if (mapped !== undefined) return mapped;
    if (char === 'u') {
      const hex = this.text.slice(this.index, this.index + 4);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
        throw this.fail(start, `A \\u escape must be followed by exactly four hex digits, but "${hex}" is not. Pad the code point, for example \\u000a.`);
      }
      this.index += 4;
      return String.fromCharCode(parseInt(hex, 16));
    }
    throw this.fail(start, `\\${char} is not a JSON escape sequence. The valid ones are \\" \\\\ \\/ \\b \\f \\n \\r \\t and \\uXXXX. A lone backslash has to be written as \\\\.`);
  }

  private parseBoolean(): BooleanNode {
    const offset = this.index;
    if (this.text.startsWith('true', offset)) {
      this.index += 4;
      return { kind: 'boolean', value: true, offset };
    }
    if (this.text.startsWith('false', offset)) {
      this.index += 5;
      return { kind: 'boolean', value: false, offset };
    }
    throw this.fail(offset, `Expected true or false but found ${describe(this.text.slice(offset, offset + 5))}. JSON keywords are lowercase.`);
  }

  private parseNull(): NullNode {
    const offset = this.index;
    this.index += 4;
    return { kind: 'null', offset };
  }

  private parseNumber(): NumberNode {
    const offset = this.index;
    const char = this.text.charAt(this.index);
    // These are the shapes a model actually emits, and each one has a different
    // repair, so each one says which repair.
    if (char === '+') throw this.fail(offset, 'A number cannot begin with a plus sign in JSON. Write 12 rather than +12.');
    if (char === '.') throw this.fail(offset, 'A number cannot begin with a decimal point in JSON. Write 0.5 rather than .5, so the value is unambiguous.');
    if (this.text.startsWith('NaN', offset) || this.text.startsWith('Infinity', offset) || this.text.startsWith('-Infinity', offset)) {
      throw this.fail(
        offset,
        'NaN and Infinity are not JSON values. They also compare false against every bound, so a range check on them would neither pass nor fail in a useful way. Send a finite number, or omit the argument.',
      );
    }
    if (char === '-') this.index += 1;
    const start = this.index;
    if (!isDigit(this.text.charAt(this.index))) throw this.fail(offset, `Expected a value but found ${describe(this.text.charAt(offset))}.`);
    if (this.text.charAt(start) === '0' && isDigit(this.text.charAt(start + 1))) {
      throw this.fail(
        offset,
        'A number cannot have a leading zero in JSON, so 007 is refused. It reads as either a decimal value or a zero padded identifier, and the two want different handling. Send 7, or send "007" as a string if the padding is meaningful.',
      );
    }
    if (this.text.charAt(start) === '0' && (this.text.charAt(start + 1) === 'x' || this.text.charAt(start + 1) === 'X')) {
      throw this.fail(offset, 'Hexadecimal literals are not valid JSON. Send the value in decimal, or send the hex form as a string.');
    }
    while (isDigit(this.text.charAt(this.index))) this.index += 1;
    if (this.text.charAt(this.index) === '.') {
      this.index += 1;
      if (!isDigit(this.text.charAt(this.index))) {
        throw this.fail(offset, `The number "${this.text.slice(offset, this.index)}" ends with a decimal point and no digits after it. Write 5.0 rather than 5. so the fraction is explicit.`);
      }
      while (isDigit(this.text.charAt(this.index))) this.index += 1;
    }
    const exponentChar = this.text.charAt(this.index);
    if (exponentChar === 'e' || exponentChar === 'E') {
      this.index += 1;
      const signChar = this.text.charAt(this.index);
      if (signChar === '+' || signChar === '-') this.index += 1;
      if (!isDigit(this.text.charAt(this.index))) {
        throw this.fail(offset, `The exponent of "${this.text.slice(offset, this.index)}" has no digits. Write 1e6 rather than 1e.`);
      }
      while (isDigit(this.text.charAt(this.index))) this.index += 1;
    }
    const lexeme = this.text.slice(offset, this.index);
    try {
      const decimal = decimalFromLexeme(lexeme);
      return { kind: 'number', lexeme, decimal, fidelity: classifyFidelity(lexeme, decimal), offset };
    } catch (error) {
      throw this.fail(offset, error instanceof Error ? error.message : String(error));
    }
  }

  private skipWhitespace(): void {
    for (;;) {
      const char = this.text.charAt(this.index);
      if (char !== ' ' && char !== '\t' && char !== '\n' && char !== '\r') return;
      this.index += 1;
    }
  }

  private fail(offset: number, message: string): JsonSyntaxError {
    let line = 1;
    let column = 1;
    for (let i = 0; i < offset && i < this.text.length; i += 1) {
      if (this.text.charAt(i) === '\n') {
        line += 1;
        column = 1;
      } else {
        column += 1;
      }
    }
    return new JsonSyntaxError(`${message} (line ${line}, column ${column})`, offset, line, column);
  }
}

function isDigit(char: string): boolean {
  return char >= '0' && char <= '9';
}

function describe(text: string): string {
  return text === '' ? 'the end of the payload' : JSON.stringify(text);
}

/**
 * Write the tree back out with every number as the text that arrived.
 *
 * `JSON.stringify(JSON.parse(x))` is not an identity on numbers: 1e21 comes
 * back as 1e+21, -0 comes back as 0, and 1e999 comes back as null. An audit
 * record built that way describes a call that did not happen. Emitting the
 * stored lexeme makes the numeric text of the record identical to the numeric
 * text of the request.
 */
export function serialize(node: JsonNode): string {
  switch (node.kind) {
    case 'object':
      return `{${node.members.map((m) => `${JSON.stringify(m.key)}:${serialize(m.value)}`).join(',')}}`;
    case 'array':
      return `[${node.items.map(serialize).join(',')}]`;
    case 'string':
      return JSON.stringify(node.value);
    case 'number':
      return node.lexeme;
    case 'boolean':
      return node.value ? 'true' : 'false';
    case 'null':
      return 'null';
  }
}

/**
 * Re-read the audit string and confirm it says what the payload said.
 *
 * Every path through `serialize` is meant to preserve values exactly, so a
 * mismatch is a defect in this module. Finding it here, on every call, is much
 * better than finding it later in a record nobody can reconcile.
 */
export function assertSerializationIsFaithful(original: JsonNode, audit: string): void {
  const divergence = firstDivergence(original, scanJson(audit), '');
  if (divergence !== null) {
    throw new Error(
      `numeric-arg-fidelity produced an audit record that does not match the payload it validated, at ${divergence.pointer || 'the root'}: ${divergence.detail}. ` +
        `This is a bug in numeric-arg-fidelity, and the result has been withheld rather than recorded. Please report the payload that triggered it.`,
    );
  }
}

interface Divergence { pointer: string; detail: string }

function firstDivergence(a: JsonNode, b: JsonNode, pointer: string): Divergence | null {
  if (a.kind !== b.kind) return { pointer, detail: `the payload has a ${a.kind} and the record has a ${b.kind}` };
  if (a.kind === 'object' && b.kind === 'object') {
    if (a.members.length !== b.members.length) return { pointer, detail: `${a.members.length} members became ${b.members.length}` };
    for (let i = 0; i < a.members.length; i += 1) {
      const left = a.members[i];
      const right = b.members[i];
      if (left === undefined || right === undefined) return { pointer, detail: 'a member went missing' };
      if (left.key !== right.key) return { pointer, detail: `member ${i} is ${JSON.stringify(left.key)} but the record has ${JSON.stringify(right.key)}` };
      const nested = firstDivergence(left.value, right.value, `${pointer}/${encodePointerSegment(left.key)}`);
      if (nested !== null) return nested;
    }
    return null;
  }
  if (a.kind === 'array' && b.kind === 'array') {
    if (a.items.length !== b.items.length) return { pointer, detail: `${a.items.length} items became ${b.items.length}` };
    for (let i = 0; i < a.items.length; i += 1) {
      const left = a.items[i];
      const right = b.items[i];
      if (left === undefined || right === undefined) return { pointer, detail: 'an item went missing' };
      const nested = firstDivergence(left, right, `${pointer}/${i}`);
      if (nested !== null) return nested;
    }
    return null;
  }
  if (a.kind === 'number' && b.kind === 'number') return a.lexeme === b.lexeme ? null : { pointer, detail: `the literal ${a.lexeme} was written as ${b.lexeme}` };
  if (a.kind === 'string' && b.kind === 'string') return a.value === b.value ? null : { pointer, detail: 'a string value changed' };
  if (a.kind === 'boolean' && b.kind === 'boolean') return a.value === b.value ? null : { pointer, detail: 'a boolean value changed' };
  return null;
}

/** RFC 6901 escaping, so a key containing a slash cannot forge a deeper pointer. */
export function encodePointerSegment(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

export function decodePointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

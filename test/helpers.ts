import type { Issue } from '../src/validate.js';
import type { ParseResult, ParseSuccess } from '../src/index.js';

export function expectOk(result: ParseResult): ParseSuccess {
  if (!result.ok) {
    throw new Error(`expected the call to be accepted, but it was refused: ${result.issues.map((issue) => `${issue.keyword} at ${issue.pointer}`).join('; ')}`);
  }
  return result;
}

export function expectRefused(result: ParseResult): readonly Issue[] {
  if (result.ok) throw new Error('expected the call to be refused, but it was accepted');
  return result.issues;
}

export function keywordsOf(issues: readonly Issue[]): string[] {
  return issues.map((issue) => issue.keyword);
}

import { expect, test } from 'vitest';
import { parseToolArgs } from '../src/index.js';

test('the README sample behaves as printed', () => {
  const args = '{"id":42,"items":[{"price":4.35},{"price":0.07}]}';
  const result = parseToolArgs(args, {
    '/id': { type: 'integer', minimum: 1 },
    '/items/*/price': { type: 'number', multipleOf: '0.01', minimum: '0' },
  });
  if (!result.ok) throw new Error(result.issues.map((issue) => issue.message).join('\n'));
  expect(result.values.get('/id')!.toBigInt()).toBe(42n);
  expect(result.audit).toBe(args);
});

# numeric-arg-fidelity

Validate the numeric arguments of a tool call against the text that arrived, not against the float64 it parses to.

```ts
import { parseToolArgs } from 'numeric-arg-fidelity';

const result = parseToolArgs(call.arguments, {
  '/id':             { type: 'integer', minimum: 1 },
  '/items/*/price':  { type: 'number', multipleOf: '0.01', minimum: '0' },
});

if (!result.ok) {
  return { error: result.issues.map((issue) => issue.message).join('\n') };
}

result.values.get('/id')!.toBigInt();   // exact, at any size
result.audit;                           // the record of what ran, numbers unchanged
```

Zero runtime dependencies. Node builtins only.

## The naive version, and what it does

```js
const args = JSON.parse('{"id": 9007199254740993}');

Number.isInteger(args.id);   // true
args.id >= 1;                // true
args.id <= 9007199254740993; // true
args.id;                     // 9007199254740992
```

Four checks pass and the fifth line is a different record. `JSON.parse` rounded the literal to the nearest double before any validator ran, so `type`, `minimum`, `maximum` and `multipleOf` were all asked about a value that had already changed. There is no version of a value based validator that catches this, because by the time the object exists the digit that was dropped is not in memory to compare against. The only place the information still exists is the source text.

The tool then writes to record 9007199254740992, which belongs to someone else, and reports success.

### The audit record disagrees with the call

Recording the accepted arguments by re-serializing them does not give back what arrived:

```js
JSON.stringify(JSON.parse('{"limit":1e21,"delta":-0,"count":1.0,"d":1e999}'));
// '{"limit":1e+21,"delta":0,"count":1,"d":null}'
```

Four literals, four rewrites. `1e21` gained a plus sign, `-0` lost its sign, `1.0` lost the fraction that said it was a decimal quantity, and `1e999` became `null` because `JSON.stringify` has no way to write Infinity. If that string is the audit trail, the audit trail is describing a call nobody made.

### The constraint enforced is not the constraint shown

`multipleOf: 0.01` is presented to the model as "prices in cents". Implemented with float modulo, it is something else:

```js
4.35 % 0.01;   // 0.009999999999999554, so a legal price is rejected
0.3  % 0.1;    // 0.09999999999999998
6.6  % 1.1;    // 1.0999999999999992
```

The usual repair is a tolerance, and the tolerance admits values that are not prices:

```js
const value = 4.3500000000000005;
Math.abs(value / 0.01 - Math.round(value / 0.01)) < 1e-9;   // true
```

So the check rejects 4.35 and accepts a value that is not a whole number of cents. Both directions are wrong, and both are invisible to the model, which was shown a rule about decimals.

## How this avoids it

**Nothing is decided on a double.** The reader in `src/scan.ts` is a JSON parser that keeps `lexeme` on every number node. Each literal becomes a sign, a `bigint` coefficient and a base 10 exponent, so its value is exactly `coefficient * 10 ** exponent` with no rounding step anywhere. `9007199254740993` stays `9007199254740993n * 10n ** 0n`, and a bound check is an integer comparison.

Trailing zeros are folded into the exponent, so `1`, `1.0`, `1.00` and `1e0` become one representation and compare equal without normalizing at each call site. Comparison first checks the adjusted exponent, which is the power of ten of the leading digit, so ordering `1e-999` against `1e999` never materializes a thousand digit integer.

`multipleOf` aligns both exponents and takes a `bigint` remainder. `4.35` against `0.01` becomes `435n % 1n`, which is exact, and `4.3500000000000005` becomes `43500000000000005n % 100000000000000n`, which leaves a remainder of 5. The rule the model was shown is the rule that runs.

**Every literal is classified by what `JSON.parse` would do to it**, before any constraint is applied:

| class | meaning | example |
| --- | --- | --- |
| `exact` | the double is the literal value, bit for bit | `1024`, `0.5`, `1e21` |
| `inexact` | the double is not the value, but the literal is the shortest decimal that maps to it, so the text survives a parse and re-serialize cycle | `0.1`, `4.35` |
| `rounded` | the double denotes a different number | `9007199254740993` |
| `overflow` | past float64 range, parses to Infinity, serializes to `null` | `1e999` |
| `underflow` | a nonzero literal that collapses to zero | `1e-999` |

The classification is decided by comparing the literal against the exact decimal expansion of the double it parses to, which is obtained from the mantissa and exponent bits rather than from `toFixed` or `toPrecision`, both of which round. `exact` and `inexact` are accepted by default and the last three are refused, per field or per call. The distinction matters: `0.1` is not one tenth in binary and never will be, but it round trips, so refusing it would refuse most of the decimals anyone sends.

**The audit string re-emits the stored lexemes**, so every number in the record is byte identical to the number in the request. It is then re-read and compared against the payload node by node on every call. Every path through the serializer is meant to preserve values exactly, so a divergence is a defect in this module, and it throws rather than handing back a record that cannot be reconciled with what the tool did.

**Ambiguity is refused rather than resolved.** A duplicate key is a hard error, since `JSON.parse` keeps the last one silently and which value the tool receives ends up depending on ordering rather than on intent. A numeric argument sent as `"5"` is not coerced. `007` names both readings and asks for one. `NaN`, `Infinity`, `.5`, `5.`, `+1` and `0x10` each get their own message with their own repair. Two concatenated payloads are refused instead of validating the first and ignoring the second.

**A schema that no input can satisfy is a compile time error.** `minimum` above `maximum`, `multipleOf: 0` and, notably, a bound written as a JS number outside the safe integer range: `maximum: 9007199254740993` is already `9007199254740992` by the time the object exists, so it has to be written as a string. Reporting that once beats rejecting every call.

`toNumber()` refuses to produce a double for a `rounded`, `overflow` or `underflow` value, because producing it is exactly the silent corruption the library exists to stop. `toBigInt()` and `lexeme` are always available.

## Known limitations

**An `inexact` value is still inexact once you use it.** This library hands back the exact decimal, and what happens next is yours. `0.1 + 0.2` is `0.30000000000000004` in any language with binary floats, and nothing here changes that. Keep money in `bigint` minor units, or keep the `ExactNumber` and compare with `compare()`.

**The audit string is canonical, not byte identical to the request.** Insignificant whitespace is dropped and strings are re-escaped in the shortest form. Numeric lexemes and member order are preserved exactly. If you need the original bytes, store them, and use `audit` as the normalized form to compare against.

**`JSON.stringify(result.data)` does not reproduce the payload.** The tree holds `ExactNumber` objects rather than numbers, so stringifying it serializes those objects. Use `result.audit`.

**Only numeric keywords are implemented.** There is no `pattern`, `enum`, `required` over objects, `additionalProperties` or string validation, and unrecognized arguments are not reported. Fidelity is checked on every number in the payload, but constraints only apply where a pointer matches. Run a regular JSON Schema validator alongside this one for the rest.

**`required` on a pattern containing a star means at least one match must exist.** An empty array under `/items/*/qty` reports the pattern as missing. Set `required: false` if that is the intended shape.

**Literals spanning more than 20000 decimal places are refused rather than expanded**, since expanding them would allocate an integer with that many digits during validation of a price field.

## Test

```bash
npm install
npm test   # 128 tests: precision loss, audit fidelity, exact multipleOf, malformed payloads
```

## License

MIT

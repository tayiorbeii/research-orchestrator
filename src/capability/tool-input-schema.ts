// Vendored from joelhooks/rat-stack@0cde58b98005e67637f2c1c0d303ea5094d14458 (MIT).
import { Effect, Schema } from "effect";

import type { AnyContract } from "./contract.js";

const decodeEmptyObject = Schema.decodeUnknownEffect(
  Schema.Record(Schema.String, Schema.Never)
);

export const decodeToolInput = (contract: AnyContract) => {
  const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(contract.input), {
    onExcessProperty: contract.strictInput ? "error" : "ignore",
  });
  // Effect treats Struct({}) as any non-null value, even in strict mode.
  return contract.strictInput && Object.keys(contract.input.fields).length === 0
    ? (value: unknown) => Effect.andThen(decodeEmptyObject(value), () => decode(value))
    : decode;
};

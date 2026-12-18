// Vendored from joelhooks/rat-stack@0cde58b98005e67637f2c1c0d303ea5094d14458 (MIT).
// @effect-diagnostics anyUnknownInErrorContext:off unsafeEffectTypeAssertion:off missingEffectContext:off -- A projection over a heterogeneous list of capabilities erases each one's error and requirement types at the boundary and recovers them for callers through `ToolsOf` / `RequirementsOf`. The three diagnostics above cannot distinguish that boundary from a leak, so they are off for this file only.
import type { Layer } from "effect";
import { Effect, Schema } from "effect";
import { AiError, Tool, Toolkit } from "effect/ai";

import { CurrentSurface } from "./authorize.js";
import { failureSchemaOf } from "./contract.js";
import type {
  AnyCapability,
  FailureOf,
  InputOf,
  InputSchema,
  NameOf,
  OutputOf,
  PlainSchema,
  RequirementsOf as CapabilityRequirementsOf,
} from "./contract.js";
import { inputJsonSchemaOf } from "./input-json-schema.js";
import { decodeToolInput } from "./tool-input-schema.js";
import { omitCause, wireFailureSchema } from "./wire-failure.js";

const toolFor = <
  Name extends string,
  Input extends InputSchema,
  Output extends PlainSchema,
  Failure extends PlainSchema,
>(
  name: Name,
  description: string,
  input: Input,
  output: Output,
  failure: Failure,
  needsApproval: boolean,
  strictInput: boolean
) =>
  Tool.dynamic(name, {
    description,
    failure: wireFailureSchema(failure),
    needsApproval,
    parameters: inputJsonSchemaOf(input, strictInput),
    success: output,
  });

export type ToolOf<C> = ReturnType<
  typeof toolFor<NameOf<C>, InputOf<C>, OutputOf<C>, FailureOf<C>>
>;

export type ToolsOf<Caps extends readonly AnyCapability[]> = {
  readonly [C in Caps[number] as NameOf<C>]: ToolOf<C>;
};

export type RequirementsOf<Caps extends readonly AnyCapability[]> =
  CapabilityRequirementsOf<Caps[number]>;

export interface ToolkitProjection<Caps extends readonly AnyCapability[]> {
  readonly toolkit: Toolkit.Toolkit<ToolsOf<Caps>>;
  readonly layer: Layer.Layer<
    Tool.HandlersFor<ToolsOf<Caps>>,
    never,
    RequirementsOf<Caps>
  >;
}

const toTool = ({ contract }: AnyCapability) => {
  const tool = toolFor(
    contract.name,
    contract.description,
    contract.input,
    contract.output,
    failureSchemaOf(contract),
    contract.needsApproval,
    contract.strictInput
  );

  return tool
    .annotate(Tool.Readonly, contract.annotations.readOnly)
    .annotate(Tool.Destructive, contract.annotations.destructive)
    .annotate(Tool.Idempotent, contract.annotations.idempotent)
    .annotate(Tool.OpenWorld, contract.annotations.openWorld);
};

export const toToolkit = <const Caps extends readonly AnyCapability[]>(
  capabilities: Caps
): ToolkitProjection<Caps> => {
  const made: unknown = Toolkit.make(...capabilities.map(toTool));
  // SAFETY: `Toolkit.make` is variadic over a tuple of tools; the tuple type is recovered by `ToolsOf<Caps>`, which `map` over the runtime array cannot carry. One cast at this boundary keeps every caller fully typed.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- projection boundary recovers the tool tuple type that map cannot carry.
  const toolkit = made as Toolkit.Toolkit<ToolsOf<Caps>>;

  const layer = toolkit.toLayer(
    Effect.gen(function* buildHandlers() {
      const context = yield* Effect.context<RequirementsOf<Caps>>();

      const handlers: Record<
        string,
        // Dynamic tools forward raw JSON so the contract decoder can enforce strictness.
        (parameters: unknown) => Effect.Effect<unknown, unknown>
      > = {};

      for (const capability of capabilities) {
        // SAFETY: `Any` erased this capability's requirements to `unknown`; they are a subset of `RequirementsOf<Caps>`, which `context` carries.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- projection boundary erases the handler type; RequirementsOf<Caps> restores it.
        const run = capability.handler as (
          input: unknown
        ) => Effect.Effect<unknown, unknown, RequirementsOf<Caps>>;

        const decode = decodeToolInput(capability.contract);
        const encodeFailure = Schema.encodeUnknownEffect(
          wireFailureSchema(failureSchemaOf(capability.contract))
        );
        const sanitizeFailure = (failure: unknown) =>
          encodeFailure(failure).pipe(
            Effect.map((encoded) => omitCause(encoded)),
            Effect.orElseSucceed(() => omitCause(failure))
          );
        const name = capability.contract.name;
        handlers[name] = (parameters) =>
          decode(parameters).pipe(
            Effect.mapError((error) => new AiError.ToolParameterValidationError({
              toolName: name,
              description: error.message,
            })),
            Effect.flatMap((input) =>
              run(input).pipe(
                Effect.catch((failure) =>
                  sanitizeFailure(failure).pipe(Effect.flatMap(Effect.fail))
                )
              )
            ),
            Effect.provideService(CurrentSurface, "mcp"),
            Effect.provideContext(context)
          );
      }

      // SAFETY: same boundary as the toolkit cast: the record is keyed by the capabilities' names, which is exactly `HandlersFrom<ToolsOf<Caps>>`.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion, anti-slop/no-chained-type-assertions -- projection boundary: the record keyed by capability names is HandlersFrom<ToolsOf<Caps>>.
      return handlers as unknown as Toolkit.HandlersFrom<ToolsOf<Caps>>;
    })
  );

  return { layer, toolkit };
};

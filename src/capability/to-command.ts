// Vendored from joelhooks/rat-stack@0cde58b98005e67637f2c1c0d303ea5094d14458 (MIT).
import {
  Console,
  Effect,
  Layer,
  Option,
  Predicate,
  Schema,
  SchemaAST,
} from "effect";
import { Argument, Command, Flag, Prompt } from "effect/cli";

import { Approval, ApprovalDenied } from "./approval.js";
import { CurrentSurface } from "./authorize.js";
import { strictToolInputSchema } from "./tool-input-schema.js";
import type {
  AnyCapability,
  FailureOf,
  InputOf,
  OutputOf,
  PlainSchema,
  RequirementsOf as CapabilityRequirementsOf,
} from "./contract.js";

export interface ToCommandOptions<Output> {
  readonly name?: string | undefined;
  readonly promptForApproval?: boolean | undefined;
  readonly flagName?: ((field: string) => string) | undefined;
  readonly positional?: readonly string[] | undefined;
  readonly render?: ((output: Output) => string) | undefined;
}

interface FieldSpec {
  readonly description: string | undefined;
  readonly kind: "string" | "number" | "boolean" | "literals" | "json";
  readonly literals: readonly string[];
  readonly optional: boolean;
}

const literalOf = (ast: SchemaAST.AST): string | undefined =>
  SchemaAST.isLiteral(ast) && Predicate.isString(ast.literal)
    ? ast.literal
    : undefined;

const primitiveKinds: Partial<
  Record<SchemaAST.AST["_tag"], FieldSpec["kind"]>
> = {
  Boolean: "boolean",
  Number: "number",
  String: "string",
};

const primitiveKind = (ast: SchemaAST.AST): FieldSpec["kind"] =>
  primitiveKinds[ast._tag] ?? "json";

const describe = (field: PlainSchema): FieldSpec => {
  let ast: SchemaAST.AST = field.ast;

  let optional =
    ast.context?.isOptional === true ||
    SchemaAST.toEncoded(ast).context?.isOptional === true;

  const description = SchemaAST.resolveDescription(ast);

  if (SchemaAST.isUnion(ast)) {
    const members = ast.types.filter(
      (member) => !SchemaAST.isUndefined(member)
    );

    if (members.length < ast.types.length) {
      optional = true;
    }

    const [only] = members;

    if (members.length === 1 && only !== undefined) {
      ast = only;
    } else {
      const literals = members.map(literalOf);

      if (literals.every((literal) => literal !== undefined)) {
        return { description, kind: "literals", literals, optional };
      }

      return { description, kind: "json", literals: [], optional };
    }
  }

  const literal = literalOf(ast);

  if (literal !== undefined) {
    return { description, kind: "literals", literals: [literal], optional };
  }

  const kind = primitiveKind(ast);

  return { description, kind, literals: [], optional };
};

// Decode the JSON syntax here and validate its shape with the contract.
const jsonValue = Schema.fromJsonString(Schema.Unknown);

const jsonFlag = (name: string) =>
  Flag.String(name).pipe(
    Flag.withSchema(jsonValue),
    Flag.withMetavar("JSON")
  );

const flagBuilders = {
  boolean: (name) => Flag.Boolean(name).pipe(Flag.withDefault(false)),
  json: jsonFlag,
  literals: (name, _field, spec) => Flag.Literals(name, spec.literals),
  number: (name) => Flag.Finite(name),
  string: (name) => Flag.String(name),
} satisfies Record<
  FieldSpec["kind"],
  (name: string, field: PlainSchema, spec: FieldSpec) => Flag.Flag<unknown>
>;

const flagFor = (name: string, field: PlainSchema): Flag.Flag<unknown> => {
  const spec = describe(field);
  const base = flagBuilders[spec.kind](name, field, spec);

  const described =
    spec.description === undefined
      ? base
      : base.pipe(Flag.withDescription(spec.description));

  return spec.optional && spec.kind !== "boolean"
    ? described.pipe(Flag.optional, Flag.map(Option.getOrUndefined))
    : described;
};

const schemaArgument = (name: string, metavar: string) =>
  Argument.String(name).pipe(
    Argument.withSchema(jsonValue),
    Argument.withMetavar(metavar)
  );

const argumentBuilders = {
  boolean: (name) => schemaArgument(name, "BOOLEAN"),
  json: (name) => schemaArgument(name, "JSON"),
  literals: (name, _field, spec) => Argument.Literals(name, spec.literals),
  number: (name) => Argument.Finite(name),
  string: (name) => Argument.String(name),
} satisfies Record<
  FieldSpec["kind"],
  (
    name: string,
    field: PlainSchema,
    spec: FieldSpec
  ) => Argument.Argument<unknown>
>;

const argumentFor = (
  name: string,
  field: PlainSchema
): Argument.Argument<unknown> => {
  const spec = describe(field);
  const base = argumentBuilders[spec.kind](name, field, spec);

  const described =
    spec.description === undefined
      ? base
      : base.pipe(Argument.withDescription(spec.description));

  return spec.optional
    ? described.pipe(Argument.optional, Argument.map(Option.getOrUndefined))
    : described;
};

const JSON_FLAG = "json";

const APPROVAL_FLAG = "yes";

const promptApproval = (description: string) =>
  Layer.effect(
    Approval,
    Effect.gen(function* captureApprovalPrompt() {
      const environment =
        // @effect-diagnostics-next-line unstableApiUsage:off -- The CLI projection uses the workspace-pinned experimental prompt environment.
        yield* Effect.context<Prompt.Environment>();

      return Approval.of({
        approve: Effect.fn("Cli.approve")(function* approve(
          capabilityName: string
        ) {
          // @effect-diagnostics-next-line unstableApiUsage:off -- Interactive CLI approval uses the workspace-pinned confirmation widget.
          const prompt = Prompt.Confirm({
            initial: false,
            message: `Approve ${capabilityName} ${description}?`,
          });

          // @effect-diagnostics-next-line unstableApiUsage:off -- Interactive CLI approval uses the workspace-pinned prompt runner.
          const approved = yield* Prompt.run(prompt).pipe(
            Effect.mapError(
              () =>
                // oxlint-disable-next-line anti-slop-effect/require-cause-when-narrowing -- Prompt.run maps input failures to an empty QuitError; approval failures keep fixed recovery text, not prompt details.
                new ApprovalDenied({
                  capabilityName,
                  reason:
                    "Interactive approval is unavailable. Use --yes for explicit approval.",
                })
            )
          );

          if (!approved) {
            return yield* new ApprovalDenied({
              capabilityName,
              reason: "Approval refused.",
            });
          }

          return yield* Effect.void;
        }, Effect.provideContext(environment)),
      });
    })
  );

export const toCommand = <C extends AnyCapability>(
  capability: C,
  options?: ToCommandOptions<OutputOf<C>["Type"]>
) => {
  const { contract } = capability;
  const positional = new Set(options?.positional);
  const render = options?.render;

  if (render !== undefined && Object.hasOwn(contract.input.fields, JSON_FLAG)) {
    throw new Error(
      "Input field `json` conflicts with the reserved `--json` flag"
    );
  }

  if (
    contract.needsApproval &&
    Object.hasOwn(contract.input.fields, APPROVAL_FLAG)
  ) {
    throw new Error(
      "Input field `yes` conflicts with the reserved `--yes` flag"
    );
  }

  const config: Record<
    string,
    Flag.Flag<unknown> | Argument.Argument<unknown>
  > = {};

  for (const [name, field] of Object.entries(contract.input.fields)) {
    config[name] = positional.has(name)
      ? argumentFor(name, field)
      : flagFor(options?.flagName?.(name) ?? name, field);
  }

  if (render !== undefined) {
    config[JSON_FLAG] = Flag.Boolean(JSON_FLAG).pipe(
      Flag.withDefault(false),
      Flag.withDescription("Print machine-readable JSON")
    );
  }

  if (contract.needsApproval) {
    config[APPROVAL_FLAG] = Flag.Boolean(APPROVAL_FLAG).pipe(
      Flag.withDefault(false),
      Flag.withDescription("Approve this capability for this invocation")
    );
  }

  const decodeInput = Schema.decodeUnknownEffect(
    strictToolInputSchema(contract.input, contract.strictInput),
    {
      onExcessProperty: contract.strictInput ? "error" : "ignore",
    }
  );
  const encodeOutput = Schema.encodeEffect(contract.output);

  // SAFETY: `C extends Any` widens the handler's channels to `unknown`; the extractors recover the concrete ones from `C`.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- projection boundary erases the handler channels; the C extractors restore them.
  const run = capability.handler as (
    input: InputOf<C>["Type"]
  ) => Effect.Effect<
    OutputOf<C>["Type"],
    FailureOf<C>["Type"],
    CapabilityRequirementsOf<C>
  >;

  return Command.make(
    options?.name ?? contract.name,
    config,
    Effect.fn(`Capability.${contract.name}`)(function* runCommand(parsed) {
      const yes = contract.needsApproval && parsed[APPROVAL_FLAG] === true;
      const json = render !== undefined && parsed[JSON_FLAG] === true;

      const provided = Object.fromEntries(
        Object.entries(parsed).filter(([key, value]) =>
          value !== undefined &&
          !(key === APPROVAL_FLAG && contract.needsApproval) &&
          !(key === JSON_FLAG && render !== undefined)
        )
      );

      const input = yield* decodeInput(provided);

      const approval =
        options?.promptForApproval === true
          ? promptApproval(JSON.stringify(input))
          : Approval.denyAll;

      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Decoded through `contract.input`, whose Type `C` makes precise.
      const output = yield* run(input).pipe(
        Effect.provideService(CurrentSurface, "cli"),
        Effect.provide(yes ? Approval.allowAll : approval)
      );

      const text =
        render !== undefined && !json
          ? render(output)
          : JSON.stringify(yield* encodeOutput(output), null, 2);

      yield* Console.log(text);
    })
  ).pipe(Command.withDescription(contract.description));
};

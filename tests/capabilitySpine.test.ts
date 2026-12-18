import { NodeServices } from "@effect/platform-node";
import { Console, Effect, Schema, Stream } from "effect";
import { Tool } from "effect/ai";
import { Command } from "effect/cli";
import { describe, expect, it, vi } from "vitest";
import {
  CurrentSurface,
  defineContract,
  discoverCatalog,
  implement,
  toCatalog,
  toCommand,
  toToolkit,
  wireFailureSchema,
} from "../src/capability/index.js";

const contract = defineContract("inspect", {
  description: "Inspect a repository.",
  input: Schema.Struct({
    target: Schema.Struct({ repo: Schema.String }).annotate({ identifier: "Target" }),
  }),
  output: Schema.String,
  failure: Schema.Never,
  annotations: { readOnly: true },
});

const capability = implement(contract, ({ target }) =>
  Effect.map(CurrentSurface, (surface) => `${surface}: ${target.repo}`)
);

describe("capability projections", () => {
  it("runs a projected CLI command and keeps nested inputs strict", async () => {
    const log = vi.fn();
    const command = toCommand(capability, { render: (text) => text });
    const run = (target: object) => Effect.runPromise(
      Command.runWith(command, { version: "1.0.0", renderErrors: false })([
        "--target", JSON.stringify(target),
      ]).pipe(
        Effect.provide(NodeServices.layer),
        Effect.provideService(Console.Console, { ...console, log }),
      )
    );

    await run({ repo: "owner/repo" });
    expect(log).toHaveBeenCalledExactlyOnceWith("cli: owner/repo");
    await expect(run({ repo: "owner/repo", extra: true })).rejects.toThrow(/extra/);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("advertises and enforces closed toolkit inputs with shared schema definitions", async () => {
    const { toolkit, layer } = toToolkit([capability]);
    const schema = Tool.getJsonSchema(toolkit.tools.inspect);
    expect(schema).toMatchObject({
      additionalProperties: false,
      properties: { target: { $ref: "#/$defs/Target" } },
      $defs: { Target: { additionalProperties: false } },
    });
    const run = (target: Schema.Json, extra?: boolean) => Effect.runPromise(
      Effect.gen(function* () {
        const handlers = yield* toolkit;
        const result = yield* handlers.handle("inspect", {
          target,
          ...(extra ? { extra } : {}),
        });
        return yield* Stream.runCollect(result);
      }).pipe(Effect.provide(layer))
    );

    await expect(run({ repo: "owner/repo" })).resolves.toMatchObject([
      { encodedResult: "mcp: owner/repo" },
    ]);
    await expect(run({ repo: "owner/repo" }, true)).rejects.toThrow(/extra/);
    await expect(run({ repo: "owner/repo", extra: true })).rejects.toThrow(/extra/);

    const catalog = toCatalog([capability]);
    expect(catalog.capabilities[0]?.input).toEqual(schema);
    const discovery = discoverCatalog(catalog);
    expect(discovery.complete).toBe(true);
    expect(discovery.declarations).toContain("type Target");
    expect(discovery.declarations).toContain("Inspect a repository.");
  });

  it("handles an empty strict contract and an explicit permissive contract", async () => {
    const empty = implement(defineContract("empty", {
      description: "Return a constant.",
      input: Schema.Struct({}),
      output: Schema.String,
      failure: Schema.Never,
    }), () => Effect.succeed("ready"));
    const permissive = implement(defineContract("permissive", {
      description: "Ignore excess fields.",
      input: Schema.Struct({ name: Schema.String }),
      strictInput: false,
      output: Schema.String,
      failure: Schema.Never,
    }), ({ name }) => Effect.succeed(name));
    const { toolkit, layer } = toToolkit([empty, permissive]);
    expect(Tool.getJsonSchema(toolkit.tools.empty)).toEqual({
      type: "object",
      properties: {},
      additionalProperties: false,
    });
    expect(Tool.getJsonSchema(toolkit.tools.permissive).additionalProperties).toBe(true);
    const run = (name: "empty" | "permissive", args: Schema.Json) => Effect.runPromise(
      Effect.gen(function* () {
        const handlers = yield* toolkit;
        return yield* Stream.runCollect(yield* handlers.handle(name, args));
      }).pipe(Effect.provide(layer))
    );

    await expect(run("empty", {})).resolves.toMatchObject([{ result: "ready" }]);
    await expect(run("empty", { extra: true })).rejects.toThrow(/extra/);
    await expect(run("empty", [])).rejects.toThrow();
    await expect(run("permissive", { name: "ready", extra: true })).resolves.toMatchObject([{ result: "ready" }]);
  });

  it("strips internal causes from failures on the wire and across toolkit calls", async () => {
    const FailureSchema = Schema.Struct({
      message: Schema.String,
      cause: Schema.Unknown,
      detail: Schema.Unknown,
      failures: Schema.Array(Schema.Struct({
        code: Schema.String,
        cause: Schema.optionalKey(Schema.Unknown),
      })),
    });
    const wire = wireFailureSchema(FailureSchema);
    const encoded = Schema.encodeSync(wire)({
      message: "Public failure",
      cause: new Error("internal secret"),
      detail: { cause: "nested unknown secret", ok: true },
      failures: [{ code: "unavailable", cause: "nested secret" }],
    });
    expect(encoded).toEqual({
      message: "Public failure",
      detail: { ok: true },
      failures: [{ code: "unavailable" }],
    });
    expect(Schema.decodeUnknownSync(wire)(encoded)).toMatchObject({ cause: null });

    const failing = implement(defineContract("failing", {
      description: "Fail with internal cause details.",
      input: Schema.Struct({}),
      output: Schema.String,
      failure: FailureSchema,
    }), () => Effect.fail({
      message: "Public failure",
      cause: new Error("TOP_SECRET_CAUSE"),
      detail: { nested: { cause: "NESTED_SECRET_CAUSE", visible: 1 } },
      failures: [{ code: "unavailable", cause: "NESTED_ARRAY_SECRET" }],
    }));

    const { toolkit, layer } = toToolkit([failing]);
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const handlers = yield* toolkit;
        return yield* Stream.runCollect(yield* handlers.handle("failing", {}));
      }).pipe(Effect.provide(layer))
    );
    expect(exit._tag).toBe("Failure");
    const serialized = JSON.stringify(exit);
    expect(serialized).toContain("Public failure");
    expect(serialized).not.toContain("TOP_SECRET_CAUSE");
    expect(serialized).not.toContain("NESTED_SECRET_CAUSE");
    expect(serialized).not.toContain("NESTED_ARRAY_SECRET");
  });

  it("rejects arbitrary values inside nested empty structs on CLI and toolkit", async () => {
    const nestedEmpty = implement(defineContract("nestedEmpty", {
      description: "Accept only an empty nested object.",
      input: Schema.Struct({
        nested: Schema.Struct({}),
      }),
      output: Schema.String,
      failure: Schema.Never,
    }), () => Effect.succeed("ok"));

    const { toolkit, layer } = toToolkit([nestedEmpty]);
    const jsonSchema = Tool.getJsonSchema(toolkit.tools.nestedEmpty);
    expect(jsonSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: {
        nested: { type: "object", properties: {}, additionalProperties: false },
      },
    });

    const runToolkit = (args: Schema.Json) => Effect.runPromise(
      Effect.gen(function* () {
        const handlers = yield* toolkit;
        return yield* Stream.runCollect(yield* handlers.handle("nestedEmpty", args));
      }).pipe(Effect.provide(layer))
    );
    await expect(runToolkit({ nested: {} })).resolves.toMatchObject([{ result: "ok" }]);
    await expect(runToolkit({ nested: { extra: true } })).rejects.toThrow();
    await expect(runToolkit({ nested: 42 })).rejects.toThrow();
    await expect(runToolkit({ nested: [] })).rejects.toThrow();

    const log = vi.fn();
    const runCli = (nestedArg: unknown) => Effect.runPromise(
      Command.runWith(toCommand(nestedEmpty), { version: "1.0.0", renderErrors: false })([
        "--nested", JSON.stringify(nestedArg),
      ]).pipe(
        Effect.provide(NodeServices.layer),
        Effect.provideService(Console.Console, { ...console, log }),
      )
    );
    await runCli({});
    expect(log).toHaveBeenCalledTimes(1);
    await expect(runCli({ extra: true })).rejects.toThrow();
    await expect(runCli(42)).rejects.toThrow();
    await expect(runCli([])).rejects.toThrow();
  });
});

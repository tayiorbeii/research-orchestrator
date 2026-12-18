import { Effect, Option, Schema, SchemaAST, SchemaGetter, SchemaIssue, SchemaParser, SchemaTransformation, Struct } from "effect";

const parseOptions = { errors: "all", reportInput: false } as const;
const strictParseOptions = { ...parseOptions, onExcessProperty: "error" } as const;

export const mutableStruct = <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.Struct(fields).mapFields(Struct.map(Schema.mutableKey));

// Keep accepting whole numbers from historical records beyond the safe-integer range.
const integerCheck = Schema.makeFilter(Number.isInteger, {
  expected: "an integer",
  toJsonSchema: () => ({ type: "integer" }),
});
export const Integer = Schema.Finite.check(integerCheck);

export const mutableArray = <S extends Schema.Constraint>(item: S) => Schema.mutable(Schema.Array(item));

function jsOnly<T>(guard: (value: unknown) => value is T, expected: string) {
  return Schema.declare(guard, {
    expected,
    toCodec: () => new SchemaAST.Link(Schema.Never.ast, SchemaTransformation.passthrough()),
  });
}

// Preserve JavaScript-only input values without adding them to the JSON contract.
const jsUndefined = jsOnly((value): value is undefined => value === undefined, "undefined");
const jsInfinity = jsOnly((value): value is number => value === Infinity || value === -Infinity, "infinity");
export const JsNumber = Schema.Union([Schema.Finite, jsInfinity]);
export const optional = <S extends Schema.Constraint>(schema: S) =>
  Schema.optionalKey(Schema.Union([schema, jsUndefined]));

export const decodeSync = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, value: unknown): S["Type"] =>
  Schema.decodeUnknownSync(schema, parseOptions)(value);

export const decodeStrictSync = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, value: unknown): S["Type"] =>
  Schema.decodeUnknownSync(schema, strictParseOptions)(value);

export const safeDecode = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, value: unknown) =>
  Schema.decodeUnknownResult(schema, parseOptions)(value);

export const safeDecodeStrict = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, value: unknown) =>
  Schema.decodeUnknownResult(schema, strictParseOptions)(value);

// A brief remains strict inside a legacy run envelope that accepts unknown keys.
export function strictNested<S extends Schema.ConstraintDecoder<unknown>>(schema: S) {
  const decode = SchemaParser.decodeUnknownEffect(schema, strictParseOptions);
  return Schema.declareConstructor<S["Type"], S["Encoded"]>()(
    [],
    () => (input) => decode(input),
    { toCodec: () => new SchemaAST.Link(schema.ast, SchemaTransformation.passthrough()) },
  );
}

export function toStrictJsonSchema(schema: Schema.Constraint) {
  const { schema: root, definitions } = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" });
  return Object.keys(definitions).length === 0 ? root : { ...root, $defs: definitions };
}

export function withDefault<S extends Schema.Top>(schema: S, value: S["Type"] & S["Encoded"]) {
  const defaulted = schema.pipe(Schema.withDecodingDefaultKey<S>(Effect.succeed(value)));
  return optional(Schema.toEncoded(schema)).pipe(
    Schema.decodeTo(defaulted, {
      decode: SchemaGetter.transformOptional((input) =>
        Option.flatMap(input, (value) => value === undefined ? Option.none() : Option.some(value)),
      ),
      encode: SchemaGetter.passthrough(),
    }),
    Schema.annotate({ default: value }),
    Schema.annotateEncoded({ default: value }),
  );
}

export const isRuntimeSchema = Schema.isSchema;
export const literalOptions = <const L extends ReadonlyArray<SchemaAST.LiteralValue>>(schema: Schema.Literals<L>): L =>
  schema.literals;

export interface SchemaIssueDetail {
  code: string;
  path: (string | number)[];
  message: string;
}

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1();

export function extractSchemaIssues(error: Schema.SchemaError): SchemaIssueDetail[] {
  function collect(
    issue: SchemaIssue.Issue,
    path: (string | number)[],
    code?: string,
    message?: string,
  ): SchemaIssueDetail[] {
    switch (issue._tag) {
      case "Pointer":
        if (issue.issue._tag === "UnexpectedKey") {
          return [{ code: "unrecognized_keys", path, message: unrecognizedKeysMessage(issue.path) }];
        }
        return collect(issue.issue, [...path, ...issue.path.map(pathKey)], code, message);
      case "Composite": {
        const keys: PropertyKey[] = [];
        const details = issue.issues.flatMap((child) => {
          if (child._tag !== "Pointer" || child.issue._tag !== "UnexpectedKey") return collect(child, path, code, message);
          keys.push(...child.path);
          return [];
        });
        if (keys.length > 0) details.push({ code: "unrecognized_keys", path, message: unrecognizedKeysMessage(keys) });
        return details;
      }
      case "AnyOf": {
        const [first] = issue.issues;
        if (first && issue.ast.types.some((member) => member === jsUndefined.ast || member === jsInfinity.ast)) {
          return collect(first, path, code, message);
        }
        if (issue.ast.types.every(SchemaAST.isLiteral)) {
          return [{ code: "invalid_enum_value", path, message: formatIssue(issue).issues[0]!.message }];
        }
        if (first) return issue.issues.flatMap((child) => collect(child, path, code, message));
        const [firstMember] = issue.ast.types;
        const tag = firstMember && literalFields(firstMember).find((key) =>
          issue.ast.types.every((member) => literalFields(member).includes(key)),
        );
        return [{
          code: tag !== undefined ? "invalid_union_discriminator" : "invalid_union",
          path: tag !== undefined ? [...path, pathKey(tag)] : path,
          message: formatIssue(issue).issues[0]!.message,
        }];
      }
      case "Encoding":
        return collect(issue.issue, path, code, message);
      case "Filter": {
        const expected = issue.filter.annotations?.expected;
        const filterMessage = SchemaIssue.defaultCheckHook(issue) ?? message;
        return collect(issue.issue, path, code ?? filterCode(issue.filter), filterMessage ?? (expected && `Expected ${expected}`));
      }
      case "UnexpectedKey":
        return [{ code: "unrecognized_keys", path, message: SchemaIssue.defaultLeafHook(issue) }];
      case "InvalidType":
        return [{
          code: issue.ast._tag === "Literal" ? "invalid_literal" : "invalid_type",
          path,
          message: SchemaIssue.defaultLeafHook(issue),
        }];
      case "MissingKey":
        return [{ code: "invalid_type", path, message: SchemaIssue.defaultLeafHook(issue) }];
      default:
        return [{ code: code ?? "invalid_type", path, message: message ?? SchemaIssue.defaultLeafHook(issue) }];
    }
  }

  return collect(error.issue, []);
}

function literalFields(ast: SchemaAST.AST): PropertyKey[] {
  return SchemaAST.isObjects(ast)
    ? ast.propertySignatures.filter(({ type }) => SchemaAST.isLiteral(type)).map(({ name }) => name)
    : [];
}

function pathKey(key: PropertyKey): string | number {
  return typeof key === "symbol" ? String(key) : key;
}

function unrecognizedKeysMessage(keys: readonly PropertyKey[]): string {
  return `Unrecognized key(s) in object: ${keys.map((key) => `'${String(key)}'`).join(", ")}`;
}

function filterCode(filter: SchemaAST.Filter<unknown>): string {
  if (filter === integerCheck) return "invalid_type";
  const id = filter.annotations?.representation?.id;
  switch (id) {
    case "effect/schema/isMinLength":
    case "effect/schema/isGreaterThan":
    case "effect/schema/isGreaterThanOrEqualTo":
      return "too_small";
    case "effect/schema/isInt":
    case "effect/schema/isFinite":
      return "invalid_type";
    default:
      return "custom";
  }
}

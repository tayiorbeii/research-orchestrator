// Vendored from joelhooks/rat-stack@0cde58b98005e67637f2c1c0d303ea5094d14458 (MIT).
import { Schema, SchemaAST } from "effect";

import type { AnyContract } from "./contract.js";

const strictEmptyAst = Schema.Record(Schema.String, Schema.Never).ast as SchemaAST.Objects;

function mapStrictEmptyObjectsAst(
  ast: SchemaAST.AST,
  seen = new WeakMap<SchemaAST.AST, SchemaAST.AST>()
): SchemaAST.AST {
  const cached = seen.get(ast);
  if (cached !== undefined) {
    return cached;
  }

  if (SchemaAST.isSuspend(ast)) {
    const mapped = new SchemaAST.Suspend(
      () => mapStrictEmptyObjectsAst(ast.thunk(), seen),
      ast.annotations,
      ast.checks,
      ast.encoding,
      ast.context
    );
    seen.set(ast, mapped);
    return mapped;
  }

  if (SchemaAST.isObjects(ast)) {
    // Effect treats Struct({}) as any non-null value even in strict mode.
    if (ast.propertySignatures.length === 0 && ast.indexSignatures.length === 0) {
      return new SchemaAST.Objects(
        [],
        strictEmptyAst.indexSignatures,
        ast.annotations,
        ast.checks,
        ast.encoding,
        ast.context
      );
    }

    return new SchemaAST.Objects(
      ast.propertySignatures.map(
        (field) =>
          new SchemaAST.PropertySignature(
            field.name,
            mapStrictEmptyObjectsAst(field.type, seen)
          )
      ),
      ast.indexSignatures.map(
        (index) =>
          new SchemaAST.IndexSignature(
            index.parameter,
            mapStrictEmptyObjectsAst(index.type, seen)
          )
      ),
      ast.annotations,
      ast.checks,
      ast.encoding,
      ast.context
    );
  }

  if (SchemaAST.isArrays(ast)) {
    return new SchemaAST.Arrays(
      ast.isMutable,
      ast.elements.map((element) => mapStrictEmptyObjectsAst(element, seen)),
      ast.rest.map((rest) => mapStrictEmptyObjectsAst(rest, seen)),
      ast.annotations,
      ast.checks,
      ast.encoding,
      ast.context
    );
  }

  if (SchemaAST.isUnion(ast)) {
    return new SchemaAST.Union(
      ast.types.map((member) => mapStrictEmptyObjectsAst(member, seen)),
      ast.options,
      ast.annotations,
      ast.checks,
      ast.encoding,
      ast.context
    );
  }

  return ast;
}

export const strictToolInputSchema = <S extends Schema.Top>(schema: S, strict: boolean): S =>
  strict
    ? (Schema.make(mapStrictEmptyObjectsAst(schema.ast)) as unknown as S)
    : schema;

export const decodeToolInput = (contract: AnyContract) => {
  const input = strictToolInputSchema(Schema.toCodecJson(contract.input), contract.strictInput);
  return Schema.decodeUnknownEffect(input, {
    onExcessProperty: contract.strictInput ? "error" : "ignore",
  });
};

// Vendored from joelhooks/rat-stack@0cde58b98005e67637f2c1c0d303ea5094d14458 (MIT).
import { Schema } from "effect";

export class ApprovalDenied extends Schema.TaggedError<
  ApprovalDenied,
  { readonly brand: unique symbol }
>()(
  "ApprovalDenied",
  {
    capabilityName: Schema.String,
    reason: Schema.String,
  },
  {
    description: "ApprovalDenied",
    httpApiStatus: 403,
  }
) {
  override get message(): string {
    return `${this.reason}: ${this.capabilityName}`;
  }
}

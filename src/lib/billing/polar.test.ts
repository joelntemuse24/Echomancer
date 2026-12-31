import { errors } from "@polar-sh/sdk/2026-10";
import { describe, expect, it } from "vitest";
import { missingPolarCustomer } from "./polar";

// The installed SDK throws this class for a 422: `statusCode` plus the parsed
// body as `error`, whose `detail` list matches Polar's server shape.
function validationError(detail: { loc: (string | number)[]; msg: string; type: string; input?: unknown }[]) {
  return new errors.HTTPValidationError(422, { detail });
}

describe("missingPolarCustomer", () => {
  it("keeps recognizing a 404", () => {
    expect(missingPolarCustomer({ statusCode: 404 })).toBe(true);
    expect(missingPolarCustomer({ statusCode: 404, error: "Customer not found" })).toBe(true);
  });

  it("recognizes Polar's 422 for an external customer id", () => {
    expect(missingPolarCustomer(validationError([{
      loc: ["body", "external_customer_id"],
      msg: "Customer does not exist.",
      type: "value_error",
      input: "user_abc",
    }]))).toBe(true);
  });

  it("recognizes Polar's 422 for a stored customer id", () => {
    expect(missingPolarCustomer(validationError([{
      loc: ["body", "customer_id"],
      msg: "Customer does not exist.",
      type: "value_error",
      input: "11111111-2222-4333-8444-555555555555",
    }]))).toBe(true);
  });

  it("does not treat unrelated 422s as a missing customer", () => {
    expect(missingPolarCustomer(validationError([{
      loc: ["body", "return_url"],
      msg: "Input should be a valid URL.",
      type: "value_error",
      input: "not a url",
    }]))).toBe(false);
    expect(missingPolarCustomer(validationError([{
      loc: ["body", "customer_id"],
      msg: "Input should be a valid UUID.",
      type: "uuid_parsing",
      input: "polar-customer-1",
    }]))).toBe(false);
    expect(missingPolarCustomer(validationError([{
      loc: ["body", "return_url"],
      msg: "Customer does not exist.",
      type: "value_error",
      input: "https://example.com/pricing",
    }]))).toBe(false);
  });

  it("does not treat other statuses or non-errors as a missing customer", () => {
    expect(missingPolarCustomer({ statusCode: 500 })).toBe(false);
    expect(missingPolarCustomer({ statusCode: 409, error: { detail: "Ambiguous" } })).toBe(false);
    expect(missingPolarCustomer(null)).toBe(false);
    expect(missingPolarCustomer("Customer does not exist.")).toBe(false);
    expect(missingPolarCustomer(new Error("boom"))).toBe(false);
  });
});

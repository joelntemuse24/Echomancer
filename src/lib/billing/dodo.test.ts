import { describe, expect, it } from "vitest";
import {
  billingReturnOrigin,
  isDodoCustomerId,
  isDodoSubscriptionId,
  missingDodoCustomer,
  planForProductId,
  productIdForPlan,
} from "./dodo";

describe("Dodo id checks", () => {
  it("recognizes Dodo customer ids", () => {
    expect(isDodoCustomerId("cus_0123456789")).toBe(true);
    expect(isDodoCustomerId("polar-customer-1")).toBe(false);
    expect(isDodoCustomerId("11111111-2222-4333-8444-555555555555")).toBe(false);
    expect(isDodoCustomerId(null)).toBe(false);
  });

  it("recognizes Dodo subscription ids", () => {
    expect(isDodoSubscriptionId("sub_0123456789")).toBe(true);
    expect(isDodoSubscriptionId("polar-subscription-1")).toBe(false);
    expect(isDodoSubscriptionId("22222222-3333-4444-8555-666666666666")).toBe(false);
    expect(isDodoSubscriptionId(null)).toBe(false);
  });
});

describe("missingDodoCustomer", () => {
  it("recognizes a 404 from the Dodo SDK", () => {
    expect(missingDodoCustomer({ status: 404 })).toBe(true);
    expect(missingDodoCustomer({ status: 404, message: "Customer not found" })).toBe(true);
    expect(missingDodoCustomer({ statusCode: 404 })).toBe(true);
  });

  it("does not treat other statuses or non-errors as a missing customer", () => {
    expect(missingDodoCustomer({ status: 422 })).toBe(false);
    expect(missingDodoCustomer({ status: 500 })).toBe(false);
    expect(missingDodoCustomer(null)).toBe(false);
    expect(missingDodoCustomer("Customer does not exist.")).toBe(false);
    expect(missingDodoCustomer(new Error("boom"))).toBe(false);
  });
});

describe("product mapping", () => {
  it("maps configured product ids to plans and ignores unknown products", () => {
    const previousGo = process.env.DODO_PRODUCT_GO;
    const previousPremium = process.env.DODO_PRODUCT_PREMIUM;
    process.env.DODO_PRODUCT_GO = "pdt_go";
    process.env.DODO_PRODUCT_PREMIUM = "pdt_premium";
    try {
      expect(productIdForPlan("go")).toBe("pdt_go");
      expect(productIdForPlan("premium")).toBe("pdt_premium");
      expect(planForProductId("pdt_go")).toBe("go");
      expect(planForProductId("pdt_premium")).toBe("premium");
      expect(planForProductId("pdt_other")).toBeNull();
      expect(planForProductId(null)).toBeNull();
    } finally {
      if (previousGo === undefined) delete process.env.DODO_PRODUCT_GO;
      else process.env.DODO_PRODUCT_GO = previousGo;
      if (previousPremium === undefined) delete process.env.DODO_PRODUCT_PREMIUM;
      else process.env.DODO_PRODUCT_PREMIUM = previousPremium;
    }
  });
});

describe("billingReturnOrigin", () => {
  it("uses the configured app origin", () => {
    const previousAuth = process.env.AUTH_URL;
    process.env.AUTH_URL = "https://sonalit.io/some/path";
    try {
      expect(billingReturnOrigin()).toBe("https://sonalit.io");
    } finally {
      if (previousAuth === undefined) delete process.env.AUTH_URL;
      else process.env.AUTH_URL = previousAuth;
    }
  });
});

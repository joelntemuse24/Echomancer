import { describe, expect, it } from "vitest";
import { responseAnsweredAt } from "./warm-answer";

function responseWithDate(ms: number): Response {
  return new Response("{}", { status: 200, headers: { date: new Date(ms).toUTCString() } });
}

describe("warm answer time", () => {
  const postedAt = 1_000_000;

  it("uses the Date header when the reply was processed late", () => {
    // Answered 5 s after posting; a stalled loop settled it 40 s later.
    expect(responseAnsweredAt(responseWithDate(postedAt + 5_000), postedAt, postedAt + 40_000)).toBe(
      postedAt + 5_000
    );
  });

  it("falls back to settle time without a usable Date header", () => {
    const settledAt = postedAt + 40_000;
    expect(responseAnsweredAt(new Response("{}", { status: 200 }), postedAt, settledAt)).toBe(settledAt);
    expect(
      responseAnsweredAt(
        new Response("{}", { status: 200, headers: { date: "not a date" } }),
        postedAt,
        settledAt
      )
    ).toBe(settledAt);
    expect(responseAnsweredAt(null, postedAt, settledAt)).toBe(settledAt);
    expect(responseAnsweredAt(undefined, postedAt, settledAt)).toBe(settledAt);
  });

  it("rejects Date values outside a sane clock-skew window", () => {
    const settledAt = postedAt + 40_000;
    expect(responseAnsweredAt(responseWithDate(settledAt + 120_000), postedAt, settledAt)).toBe(settledAt);
    expect(responseAnsweredAt(responseWithDate(postedAt - 120_000), postedAt, settledAt)).toBe(settledAt);
  });
});

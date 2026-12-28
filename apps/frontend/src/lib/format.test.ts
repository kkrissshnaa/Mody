/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  calcImpliedProb,
  calcMaxPayout,
  calcOrderCost,
  formatAddress,
  formatCents,
  formatCentsInput,
  formatDateTime,
  formatPercent,
  formatPriceCents,
  formatShares,
  formatTokens,
  parseUsdToCents,
} from "./format";

describe("formatCents", () => {
  it("formats positive, zero, and negative cent values into USD", () => {
    assert.equal(formatCents(1250), "$12.50");
    assert.equal(formatCents(0), "$0.00");
    assert.equal(formatCents(-0), "$0.00");
    assert.equal(formatCents(5), "$0.05");
    assert.equal(formatCents(100000), "$1,000.00");
    assert.equal(formatCents(-250), "-$2.50");
  });

  it("handles missing or non-finite values safely", () => {
    assert.equal(formatCents(null), "—");
    assert.equal(formatCents(undefined), "—");
    assert.equal(formatCents(Number.NaN), "—");
    assert.equal(formatCents(Number.POSITIVE_INFINITY), "—");
  });
});

describe("formatTokens", () => {
  it("formats cent balances as 2-decimal Trading Token amounts", () => {
    assert.equal(formatTokens(10000), "100.00");
    assert.equal(formatTokens(1250), "12.50");
    assert.equal(formatTokens(0), "0.00");
    assert.equal(formatTokens(-0), "0.00");
    assert.equal(formatTokens(100000), "1,000.00");
    assert.equal(formatTokens(null), "—");
    assert.equal(formatTokens(Number.NaN), "—");
  });
});

describe("formatPriceCents", () => {
  it("formats share prices in cents", () => {
    assert.equal(formatPriceCents(65), "65¢");
    assert.equal(formatPriceCents(1), "1¢");
    assert.equal(formatPriceCents(99), "99¢");
    assert.equal(formatPriceCents(64.6), "65¢");
    assert.equal(formatPriceCents(null), "—");
    assert.equal(formatPriceCents(Number.NaN), "—");
  });
});

describe("formatAddress", () => {
  it("truncates long addresses and preserves short ones", () => {
    assert.equal(
      formatAddress("So1aBcDeFgHiJkLmNoPqRsTuVwXyZ1111"),
      "So1a...1111",
    );
    assert.equal(
      formatAddress("  So1aBcDeFgHiJkLmNoPqRsTuVwXyZ1111  ", 6, 4),
      "So1aBc...1111",
    );
    assert.equal(formatAddress("So1a...1111"), "So1a...1111");
    assert.equal(formatAddress("short"), "short");
    assert.equal(formatAddress(""), "—");
    assert.equal(formatAddress("   "), "—");
    assert.equal(formatAddress(null), "—");
  });
});

describe("formatShares and formatPercent", () => {
  it("formats shares with grouping and percentages cleanly", () => {
    assert.equal(formatShares(1250), "1,250");
    assert.equal(formatShares(0), "0");
    assert.equal(formatShares(null), "—");

    assert.equal(formatPercent(65), "65%");
    assert.equal(formatPercent(47.5, 1), "47.5%");
    assert.equal(formatPercent(120), "100%");
    assert.equal(formatPercent(-5), "0%");
    assert.equal(formatPercent(null), "—");
  });

  it("formats valid timestamps and guards invalid ones", () => {
    assert.equal(formatDateTime(null), "—");
    assert.equal(formatDateTime("not-a-date"), "—");
    assert.notEqual(formatDateTime("2026-12-27T16:00:00.000Z"), "—");
  });
});

describe("order and probability calculations", () => {
  it("calculates order cost in cents", () => {
    assert.equal(calcOrderCost(10, 65), 650);
    assert.equal(calcOrderCost(1, 99), 99);
    assert.equal(calcOrderCost(0, 65), 0);
    assert.equal(calcOrderCost(-5, 65), 0);
    assert.equal(calcOrderCost(5, 0), 0);
    assert.equal(calcOrderCost(Number.NaN, 50), 0);
  });

  it("calculates maximum payout in cents ($1 per winning share)", () => {
    assert.equal(calcMaxPayout(10), 1000);
    assert.equal(calcMaxPayout(1), 100);
    assert.equal(calcMaxPayout(0), 0);
    assert.equal(calcMaxPayout(-3), 0);
    assert.equal(calcMaxPayout(Number.POSITIVE_INFINITY), 0);
  });

  it("calculates implied probability from single price or bid/ask spread", () => {
    assert.equal(calcImpliedProb(65), 65);
    assert.equal(calcImpliedProb(40, 60), 50);
    assert.equal(calcImpliedProb(45, 50), 47.5);
    assert.equal(calcImpliedProb(42, null), 42);
    assert.equal(calcImpliedProb(null, 58), 58);
    assert.equal(calcImpliedProb(null, null), null);
    assert.equal(calcImpliedProb(null), null);
    assert.equal(calcImpliedProb(150), null);
    assert.equal(calcImpliedProb(-1, 60), 60);
  });
});

describe("USD cents parsing and input formatting", () => {
  it("parses valid USD strings to exact integer cents without float drift", () => {
    assert.equal(parseUsdToCents("10"), 1000);
    assert.equal(parseUsdToCents("10.5"), 1050);
    assert.equal(parseUsdToCents("19.99"), 1999);
    assert.equal(parseUsdToCents(".25"), 25);
    assert.equal(parseUsdToCents(" 0.01 "), 1);
    assert.equal(parseUsdToCents("0"), 0);
    assert.equal(parseUsdToCents("21474836.47"), 2147483647);
  });

  it("rejects invalid, negative, >2 decimal, and overflowing USD strings", () => {
    assert.equal(parseUsdToCents(""), null);
    assert.equal(parseUsdToCents("   "), null);
    assert.equal(parseUsdToCents("-5"), null);
    assert.equal(parseUsdToCents("1.234"), null);
    assert.equal(parseUsdToCents("10."), null);
    assert.equal(parseUsdToCents("1e5"), null);
    assert.equal(parseUsdToCents("abc"), null);
    assert.equal(parseUsdToCents("21474836.48"), null);
  });

  it("formats cents back into plain decimal input strings", () => {
    assert.equal(formatCentsInput(1250), "12.50");
    assert.equal(formatCentsInput(5), "0.05");
    assert.equal(formatCentsInput(0), "0.00");
    assert.equal(formatCentsInput(-10), "");
    assert.equal(formatCentsInput(null), "");
  });
});

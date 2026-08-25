import { describe, expect, it } from "vitest";
import {
  DAY_IN_LEDGERS,
  classify,
  defaultTtlConfig,
  needsTopUp,
  targetExtension,
} from "./policy.js";

const cfg = defaultTtlConfig;

describe("headroom classification", () => {
  const at = (ledgersLeft: number) => classify(ledgersLeft, cfg);

  it("is healthy with plenty of runway", () => {
    expect(at(60 * DAY_IN_LEDGERS).severity).toBe("healthy");
  });

  it("warns before it is urgent", () => {
    expect(at(cfg.warningLedgers - 1).severity).toBe("warning");
  });

  it("escalates to critical closer in", () => {
    expect(at(cfg.criticalLedgers - 1).severity).toBe("critical");
  });

  it("reports an entry already past its live_until as archived", () => {
    expect(at(0).severity).toBe("archived");
    expect(at(-5).severity).toBe("archived");
  });

  it("puts the boundary on the safe side", () => {
    // Exactly at the threshold is not yet warning: alerts fire early, and an
    // off-by-one here is a false alarm every ledger for a healthy account.
    expect(at(cfg.warningLedgers).severity).toBe("healthy");
    expect(at(cfg.criticalLedgers).severity).toBe("warning");
  });
});

describe("top-up decisions", () => {
  it("tops up once headroom drops below the threshold", () => {
    expect(needsTopUp({ entryKind: "persistent", ledgersLeft: cfg.topUpBelow - 1 }, cfg)).toBe(
      true,
    );
  });

  it("leaves a healthy entry alone", () => {
    expect(needsTopUp({ entryKind: "persistent", ledgersLeft: cfg.topUpBelow + 1 }, cfg)).toBe(
      false,
    );
  });

  it("tops up instance entries too — they carry the contract itself", () => {
    expect(needsTopUp({ entryKind: "instance", ledgersLeft: 1 }, cfg)).toBe(true);
  });

  /**
   * Temporary entries are deleted at expiry, not archived, and cannot be
   * restored or extended back from the dead. Spending fees on them is waste;
   * the correct response is an alert so whatever depends on them is rewritten.
   */
  it("never tops up a temporary entry", () => {
    expect(needsTopUp({ entryKind: "temporary", ledgersLeft: 1 }, cfg)).toBe(false);
  });

  it("does not top up an entry that is already archived", () => {
    expect(needsTopUp({ entryKind: "persistent", ledgersLeft: 0 }, cfg)).toBe(false);
  });
});

describe("extension sizing", () => {
  it("extends to the configured target", () => {
    expect(targetExtension(10, cfg)).toBe(cfg.extendToLedgers);
  });

  it("never asks for less than the entry already has", () => {
    // Extending below current headroom is a fee spent to do nothing.
    const generous = cfg.extendToLedgers + 5000;
    expect(targetExtension(generous, cfg)).toBe(0);
  });

  it("clamps to the network maximum", () => {
    const tight = { ...cfg, extendToLedgers: cfg.maxExtendLedgers + 10_000 };
    expect(targetExtension(10, tight)).toBe(cfg.maxExtendLedgers);
  });
});

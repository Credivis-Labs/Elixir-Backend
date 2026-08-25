export const DAY_IN_LEDGERS = 17280;

export type EntryKind = "instance" | "persistent" | "temporary";
export type Severity = "healthy" | "warning" | "critical" | "archived";

export interface TtlConfig {
  /** Below this much headroom, top up. */
  topUpBelow: number;
  /** Headroom to extend to when topping up. */
  extendToLedgers: number;
  /** Protocol ceiling on a single extension. */
  maxExtendLedgers: number;
  warningLedgers: number;
  criticalLedgers: number;
}

/**
 * Thresholds are deliberately generous. The cost of an unnecessary extension is
 * a small rent payment; the cost of a missed one is an archived treasury account
 * and a RestoreFootprintOp under time pressure.
 */
export const defaultTtlConfig: TtlConfig = {
  topUpBelow: 30 * DAY_IN_LEDGERS,
  extendToLedgers: 90 * DAY_IN_LEDGERS,
  maxExtendLedgers: 6_312_000, // ~1 year, the protocol max
  warningLedgers: 30 * DAY_IN_LEDGERS,
  criticalLedgers: 7 * DAY_IN_LEDGERS,
};

export interface Headroom {
  entryKind: EntryKind;
  /** live_until_ledger - current ledger. Zero or less means already gone. */
  ledgersLeft: number;
}

export interface Classification {
  severity: Severity;
  ledgersLeft: number;
}

export function classify(ledgersLeft: number, cfg: TtlConfig = defaultTtlConfig): Classification {
  if (ledgersLeft <= 0) return { severity: "archived", ledgersLeft };
  if (ledgersLeft < cfg.criticalLedgers) return { severity: "critical", ledgersLeft };
  if (ledgersLeft < cfg.warningLedgers) return { severity: "warning", ledgersLeft };
  return { severity: "healthy", ledgersLeft };
}

/**
 * Temporary entries are excluded on purpose: they are deleted at expiry rather
 * than archived, and no extension brings one back. They are still watched, so
 * an alert fires — but a fee spent extending one buys nothing.
 */
export function needsTopUp(h: Headroom, cfg: TtlConfig = defaultTtlConfig): boolean {
  if (h.entryKind === "temporary") return false;
  if (h.ledgersLeft <= 0) return false;
  return h.ledgersLeft < cfg.topUpBelow;
}

/**
 * How far to extend, in ledgers from now. Returns 0 when the entry already has
 * more headroom than the target — the ledger only ever moves TTL forward, so
 * asking for less is a fee spent to do nothing.
 */
export function targetExtension(ledgersLeft: number, cfg: TtlConfig = defaultTtlConfig): number {
  const target = Math.min(cfg.extendToLedgers, cfg.maxExtendLedgers);
  return ledgersLeft >= target ? 0 : target;
}

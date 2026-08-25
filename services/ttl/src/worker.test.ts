import { testDb } from "@elixir/core/test-db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { DAY_IN_LEDGERS, defaultTtlConfig } from "./policy.js";
import { TtlWorker } from "./worker.js";
import type { TtlReader, TtlSubmitter } from "./chain.js";

const sql = await testDb();

const ACCOUNT = "CDTTLWATCHAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OTHER = "CDTTLWATCHBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

/** Chain stub: headroom per contract, and a record of what was submitted. */
function fakeChain(opts: {
  ledger: number;
  entries: Record<string, { liveUntil: number; kind?: "instance" | "persistent" | "temporary" }>;
  failOn?: string[];
}) {
  const submitted: { contract: string; op: string; toLedger: number }[] = [];
  const reader: TtlReader = {
    async getLatestLedger() {
      return opts.ledger;
    },
    async getEntries(contracts) {
      return contracts
        .filter((c) => opts.entries[c])
        .map((c) => ({
          contract: c,
          entryKind: opts.entries[c]!.kind ?? "instance",
          liveUntilLedger: opts.entries[c]!.liveUntil,
        }));
    },
  };
  const submitter: TtlSubmitter = {
    async extend(contract, _kind, toLedger) {
      if (opts.failOn?.includes(contract)) throw new Error("simulated submit failure");
      submitted.push({ contract, op: "extend", toLedger });
      return { txHash: `hash-${contract}-${toLedger}`, feeCharged: 1234n };
    },
    async restore(contract, _kind) {
      if (opts.failOn?.includes(contract)) throw new Error("simulated restore failure");
      submitted.push({ contract, op: "restore", toLedger: 0 });
      return { txHash: `restore-${contract}`, feeCharged: 5678n };
    },
  };
  return { reader, submitter, submitted };
}

describe.skipIf(!sql)("TTL worker", () => {
  const clean = async () => {
    for (const c of [ACCOUNT, OTHER]) {
      await sql!`delete from ttl_alerts where contract = ${c}`;
      await sql!`delete from ttl_operations where contract = ${c}`;
      await sql!`delete from ttl_watch where contract = ${c}`;
      await sql!`delete from accounts where address = ${c}`;
    }
  };

  beforeEach(async () => {
    await clean();
    await sql!`insert into accounts (address, network, config_epoch, threshold)
               values (${ACCOUNT}, 'testnet', 0, 1)`;
  });

  afterAll(async () => {
    await clean();
    await sql!.end();
  });

  // Existing behavioural tests cover the submitting path, so they opt in
  // explicitly. `topUpEnabled` defaults to false — see the gate tests below.
  const worker = (chain: ReturnType<typeof fakeChain>, topUpEnabled = true) =>
    new TtlWorker(sql!, chain.reader, chain.submitter, {
      network: "testnet",
      config: defaultTtlConfig,
      topUpEnabled,
    });

  it("records headroom for every managed account", async () => {
    const chain = fakeChain({
      ledger: 1000,
      entries: { [ACCOUNT]: { liveUntil: 1000 + 60 * DAY_IN_LEDGERS } },
    });
    const report = await worker(chain).runOnce();
    expect(report.checked).toBe(1);
    const [row] = await sql!`select * from ttl_watch where contract = ${ACCOUNT}`;
    expect(Number(row!.liveUntilLedger)).toBe(1000 + 60 * DAY_IN_LEDGERS);
    expect(row!.archived).toBe(false);
  });

  it("leaves a healthy entry untouched", async () => {
    const chain = fakeChain({
      ledger: 1000,
      entries: { [ACCOUNT]: { liveUntil: 1000 + 60 * DAY_IN_LEDGERS } },
    });
    const report = await worker(chain).runOnce();
    expect(report.toppedUp).toBe(0);
    expect(chain.submitted).toHaveLength(0);
  });

  it("tops up an entry below the threshold", async () => {
    const chain = fakeChain({
      ledger: 1000,
      entries: { [ACCOUNT]: { liveUntil: 1000 + 5 * DAY_IN_LEDGERS } },
    });
    const report = await worker(chain).runOnce();
    expect(report.toppedUp).toBe(1);
    expect(chain.submitted[0]).toMatchObject({ contract: ACCOUNT, op: "extend" });
  });

  it("records the top-up with its fee so rent spend is attributable", async () => {
    const chain = fakeChain({
      ledger: 1000,
      entries: { [ACCOUNT]: { liveUntil: 1000 + 5 * DAY_IN_LEDGERS } },
    });
    await worker(chain).runOnce();
    const [op] = await sql!`
      select * from ttl_operations where contract = ${ACCOUNT} and operation = 'extend'`;
    expect(op!.status).toBe("succeeded");
    expect(Number(op!.feeCharged)).toBe(1234);
    expect(op!.txHash).toBeTruthy();
  });

  it("raises a warning alert well before archival", async () => {
    const chain = fakeChain({
      ledger: 1000,
      entries: { [ACCOUNT]: { liveUntil: 1000 + 20 * DAY_IN_LEDGERS } },
    });
    await worker(chain).runOnce();
    const [alert] = await sql!`
      select * from ttl_alerts where contract = ${ACCOUNT} and resolved_at is null`;
    expect(alert!.severity).toBe("warning");
  });

  it("does not stack duplicate alerts across ticks", async () => {
    const chain = fakeChain({
      ledger: 1000,
      entries: { [ACCOUNT]: { liveUntil: 1000 + 20 * DAY_IN_LEDGERS } },
    });
    await worker(chain).runOnce();
    await worker(chain).runOnce();
    const rows = await sql!`
      select * from ttl_alerts where contract = ${ACCOUNT} and resolved_at is null`;
    expect(rows).toHaveLength(1);
  });

  it("resolves the alert once headroom recovers", async () => {
    const low = fakeChain({
      ledger: 1000,
      entries: { [ACCOUNT]: { liveUntil: 1000 + 20 * DAY_IN_LEDGERS } },
    });
    await worker(low).runOnce();
    const healthy = fakeChain({
      ledger: 1000,
      entries: { [ACCOUNT]: { liveUntil: 1000 + 90 * DAY_IN_LEDGERS } },
    });
    await worker(healthy).runOnce();
    const open = await sql!`
      select * from ttl_alerts where contract = ${ACCOUNT} and resolved_at is null`;
    expect(open).toHaveLength(0);
  });

  /** Archival is the case this whole service exists to prevent. */
  it("marks an archived entry and attempts to restore it", async () => {
    const chain = fakeChain({ ledger: 5000, entries: { [ACCOUNT]: { liveUntil: 4000 } } });
    const report = await worker(chain).runOnce();
    expect(report.archived).toBe(1);
    const [row] = await sql!`select * from ttl_watch where contract = ${ACCOUNT}`;
    expect(row!.archived).toBe(true);
    expect(chain.submitted[0]).toMatchObject({ op: "restore" });
    const [alert] = await sql!`
      select * from ttl_alerts where contract = ${ACCOUNT} and severity = 'archived'`;
    expect(alert).toBeTruthy();
  });

  it("never extends a temporary entry, but still alerts on it", async () => {
    const chain = fakeChain({
      ledger: 1000,
      entries: { [ACCOUNT]: { liveUntil: 1000 + 2 * DAY_IN_LEDGERS, kind: "temporary" } },
    });
    const report = await worker(chain).runOnce();
    expect(chain.submitted).toHaveLength(0);
    expect(report.toppedUp).toBe(0);
    const [alert] = await sql!`
      select * from ttl_alerts where contract = ${ACCOUNT} and resolved_at is null`;
    expect(alert!.severity).toBe("critical");
  });

  /**
   * One failing account must not stop the sweep — the next account might be the
   * one that is hours from archival.
   */
  it("keeps going when one top-up fails, and records the failure", async () => {
    await sql!`insert into accounts (address, network, config_epoch, threshold)
               values (${OTHER}, 'testnet', 0, 1)`;
    const chain = fakeChain({
      ledger: 1000,
      entries: {
        [ACCOUNT]: { liveUntil: 1000 + 5 * DAY_IN_LEDGERS },
        [OTHER]: { liveUntil: 1000 + 5 * DAY_IN_LEDGERS },
      },
      failOn: [ACCOUNT],
    });
    const report = await worker(chain).runOnce();
    expect(report.toppedUp).toBe(1);
    expect(report.failed).toBe(1);
    const [failed] = await sql!`
      select * from ttl_operations where contract = ${ACCOUNT} and status = 'failed'`;
    expect(failed!.reason).toMatch(/simulated/);
  });

  it("reports rent spend per account", async () => {
    const chain = fakeChain({
      ledger: 1000,
      entries: { [ACCOUNT]: { liveUntil: 1000 + 5 * DAY_IN_LEDGERS } },
    });
    const w = worker(chain);
    await w.runOnce();
    const spend = await w.rentSpend(ACCOUNT);
    expect(spend).toBe(1234n);
  });

  describe("the top-up gate", () => {
    it("submits nothing when top-up is disabled, but still records and alerts", async () => {
      const chain = fakeChain({
        ledger: 1000,
        entries: { [ACCOUNT]: { liveUntil: 1000 + 3 * DAY_IN_LEDGERS } },
      });
      const report = await worker(chain, false).runOnce();

      expect(chain.submitted).toHaveLength(0);
      expect(report.toppedUp).toBe(0);
      expect(report.skipped).toBe(1);
      expect(report.alerts).toBe(1);

      // Monitoring is the part that must keep working while submission is off.
      const [watch] = await sql!`
        select live_until_ledger from ttl_watch where contract = ${ACCOUNT}`;
      expect(watch).toBeDefined();
      const [alert] = await sql!`
        select severity from ttl_alerts where contract = ${ACCOUNT} and resolved_at is null`;
      expect(alert!.severity).toBe("critical");

      // Nothing may be recorded as an operation that was never attempted.
      const ops = await sql!`select 1 from ttl_operations where contract = ${ACCOUNT}`;
      expect(ops).toHaveLength(0);
    });

    it("does not restore an archived entry when top-up is disabled", async () => {
      const chain = fakeChain({
        ledger: 5000,
        entries: { [ACCOUNT]: { liveUntil: 4000 } },
      });
      const report = await worker(chain, false).runOnce();

      expect(chain.submitted).toHaveLength(0);
      expect(report.restored).toBe(0);
      expect(report.skipped).toBe(1);
      expect(report.archived).toBe(1);

      const [alert] = await sql!`
        select severity from ttl_alerts where contract = ${ACCOUNT} and resolved_at is null`;
      expect(alert!.severity).toBe("archived");
    });

    it("defaults to disabled when the option is omitted", async () => {
      const chain = fakeChain({
        ledger: 1000,
        entries: { [ACCOUNT]: { liveUntil: 1000 + 3 * DAY_IN_LEDGERS } },
      });
      const bare = new TtlWorker(sql!, chain.reader, chain.submitter, {
        network: "testnet",
        config: defaultTtlConfig,
      });
      const report = await bare.runOnce();

      expect(chain.submitted).toHaveLength(0);
      expect(report.skipped).toBe(1);
    });
  });
});

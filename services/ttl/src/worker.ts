import type { Logger, Sql } from "@elixir/core";
import type { LedgerEntryTtl, TtlReader, TtlSubmitter } from "./chain.js";
import {
  classify,
  defaultTtlConfig,
  needsTopUp,
  targetExtension,
  type EntryKind,
  type Severity,
  type TtlConfig,
} from "./policy.js";

export interface TtlWorkerOptions {
  network: "testnet" | "public";
  config?: TtlConfig;
  logger?: Logger;
  /**
   * Whether the worker may submit extend/restore transactions. Off by default:
   * submitting spends real money, so it is an explicit opt-in rather than
   * something a fresh deployment starts doing on its own. When off the worker
   * still checks, records, and alerts — the part that prevents surprise
   * archival — and reports what it would have submitted via `skipped`.
   */
  topUpEnabled?: boolean;
}

export interface SweepReport {
  checked: number;
  toppedUp: number;
  /** Submissions declined because top-up is disabled. */
  skipped: number;
  restored: number;
  archived: number;
  failed: number;
  alerts: number;
}

/**
 * Watches TTL headroom for every managed account and extends it before archival.
 *
 * Liveness, not policy. This worker never decides whether something is allowed —
 * it only keeps entries reachable. Proposal expiry deliberately does not depend
 * on TTL: anyone can extend a TTL, so it is not a trustworthy clock. Expiry uses
 * the absolute expires_at_ledger stored with the proposal.
 */
export class TtlWorker {
  private readonly cfg: TtlConfig;
  private readonly topUpEnabled: boolean;

  constructor(
    private readonly sql: Sql,
    private readonly reader: TtlReader,
    private readonly submitter: TtlSubmitter,
    private readonly opts: TtlWorkerOptions,
  ) {
    this.cfg = opts.config ?? defaultTtlConfig;
    this.topUpEnabled = opts.topUpEnabled ?? false;
  }

  async runOnce(): Promise<SweepReport> {
    const report: SweepReport = {
      checked: 0,
      toppedUp: 0,
      skipped: 0,
      restored: 0,
      archived: 0,
      failed: 0,
      alerts: 0,
    };
    const contracts = await this.managedContracts();
    if (contracts.length === 0) return report;

    const ledger = await this.reader.getLatestLedger();
    const entries = await this.reader.getEntries(contracts);

    for (const entry of entries) {
      report.checked++;
      // One account's failure must not end the sweep — the next account might be
      // the one hours from archival.
      try {
        await this.handle(entry, ledger, report);
      } catch (err) {
        report.failed++;
        this.opts.logger?.error({ err, contract: entry.contract }, "ttl check failed");
      }
    }
    return report;
  }

  private async handle(entry: LedgerEntryTtl, ledger: number, report: SweepReport): Promise<void> {
    const ledgersLeft = entry.liveUntilLedger - ledger;
    const { severity } = classify(ledgersLeft, this.cfg);

    await this.recordWatch(entry, ledger, severity === "archived");

    if (severity === "archived") {
      report.archived++;
      await this.raiseAlert(entry, "archived", ledgersLeft, "Entry is archived and unreachable");
      // Temporary entries are deleted, not archived: no restore can bring one
      // back, so alerting is the only correct action.
      if (entry.entryKind !== "temporary") {
        if (!this.topUpEnabled) {
          report.skipped++;
          this.opts.logger?.warn(
            { contract: entry.contract, entryKind: entry.entryKind },
            "archived entry needs restore but top-up is disabled",
          );
        } else if (await this.restore(entry, report)) {
          report.restored++;
        }
      }
      return;
    }

    if (severity === "healthy") {
      await this.resolveAlerts(entry);
    } else {
      await this.raiseAlert(
        entry,
        severity,
        ledgersLeft,
        `${ledgersLeft} ledgers of TTL headroom remain`,
      );
      report.alerts++;
    }

    if (needsTopUp({ entryKind: entry.entryKind, ledgersLeft }, this.cfg)) {
      const extendTo = targetExtension(ledgersLeft, this.cfg);
      if (extendTo > 0) {
        if (!this.topUpEnabled) {
          report.skipped++;
          this.opts.logger?.warn(
            { contract: entry.contract, entryKind: entry.entryKind, ledgersLeft, extendTo },
            "entry needs top-up but top-up is disabled",
          );
        } else if (await this.extend(entry, ledgersLeft, extendTo, report)) {
          report.toppedUp++;
        }
      }
    }
  }

  private async extend(
    entry: LedgerEntryTtl,
    ledgersLeft: number,
    extendTo: number,
    report: SweepReport,
  ): Promise<boolean> {
    const [op] = await this.sql<{ id: string }[]>`
      insert into ttl_operations (contract, entry_kind, operation, status, from_ledger, to_ledger)
      values (${entry.contract}, ${entry.entryKind}, 'extend', 'pending',
              ${ledgersLeft}, ${extendTo})
      returning id`;
    try {
      const out = await this.submitter.extend(entry.contract, entry.entryKind, extendTo);
      await this.sql`
        update ttl_operations
        set status = 'succeeded', tx_hash = ${out.txHash},
            fee_charged = ${out.feeCharged.toString()}, updated_at = now()
        where id = ${op!.id}`;
      await this.sql`
        update ttl_watch set last_topup_ledger = ${extendTo}, updated_at = now()
        where contract = ${entry.contract} and entry_kind = ${entry.entryKind}`;
      return true;
    } catch (err) {
      report.failed++;
      await this.failOperation(op!.id, err);
      return false;
    }
  }

  private async restore(entry: LedgerEntryTtl, report: SweepReport): Promise<boolean> {
    const [op] = await this.sql<{ id: string }[]>`
      insert into ttl_operations (contract, entry_kind, operation, status)
      values (${entry.contract}, ${entry.entryKind}, 'restore', 'pending')
      returning id`;
    try {
      const out = await this.submitter.restore(entry.contract, entry.entryKind);
      await this.sql`
        update ttl_operations
        set status = 'succeeded', tx_hash = ${out.txHash},
            fee_charged = ${out.feeCharged.toString()}, updated_at = now()
        where id = ${op!.id}`;
      return true;
    } catch (err) {
      report.failed++;
      await this.failOperation(op!.id, err);
      return false;
    }
  }

  private async failOperation(id: string, err: unknown): Promise<void> {
    await this.sql`
      update ttl_operations
      set status = 'failed', reason = ${err instanceof Error ? err.message : String(err)},
          updated_at = now()
      where id = ${id}`;
  }

  private async recordWatch(
    entry: LedgerEntryTtl,
    ledger: number,
    archived: boolean,
  ): Promise<void> {
    await this.sql`
      insert into ttl_watch (contract, entry_kind, network, live_until_ledger,
                             checked_at_ledger, archived)
      values (${entry.contract}, ${entry.entryKind}, ${this.opts.network},
              ${entry.liveUntilLedger}, ${ledger}, ${archived})
      on conflict (contract, entry_kind) do update
      set live_until_ledger = excluded.live_until_ledger,
          checked_at_ledger = excluded.checked_at_ledger,
          archived = excluded.archived,
          updated_at = now()`;
  }

  /**
   * One open alert per contract/kind/severity. Re-raising on every tick would
   * bury the operator in noise for a condition they already know about, which
   * is how real alerts get ignored.
   */
  private async raiseAlert(
    entry: LedgerEntryTtl,
    severity: Severity,
    ledgersLeft: number,
    message: string,
  ): Promise<void> {
    await this.sql`
      insert into ttl_alerts (contract, entry_kind, severity, message, ledgers_left)
      values (${entry.contract}, ${entry.entryKind}, ${severity}, ${message}, ${ledgersLeft})
      on conflict (contract, entry_kind, severity) where resolved_at is null
      do nothing`;
  }

  private async resolveAlerts(entry: LedgerEntryTtl): Promise<void> {
    await this.sql`
      update ttl_alerts set resolved_at = now()
      where contract = ${entry.contract} and entry_kind = ${entry.entryKind}
        and resolved_at is null`;
  }

  private async managedContracts(): Promise<string[]> {
    const rows = await this.sql<{ address: string }[]>`
      select address from accounts where network = ${this.opts.network} order by address`;
    return rows.map((r) => r.address);
  }

  /** Total rent spent on an account. Feeds unit economics (#12). */
  async rentSpend(contract: string): Promise<bigint> {
    const [row] = await this.sql<{ total: string | null }[]>`
      select coalesce(sum(fee_charged), 0)::text as total
      from ttl_operations where contract = ${contract} and status = 'succeeded'`;
    return BigInt(row?.total ?? "0");
  }

  /** Open alerts, most severe first. Operator-facing. */
  async openAlerts(): Promise<readonly unknown[]> {
    return this.sql`
      select * from ttl_alerts where resolved_at is null
      order by case severity when 'archived' then 0 when 'critical' then 1 else 2 end,
               created_at desc`;
  }
}

export type { EntryKind };

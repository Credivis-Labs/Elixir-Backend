import { Address, rpc, xdr } from "@stellar/stellar-sdk";
import type { EntryKind } from "./policy.js";

export interface LedgerEntryTtl {
  contract: string;
  entryKind: EntryKind;
  /** Last ledger at which the entry is still live. */
  liveUntilLedger: number;
}

/**
 * The slice of chain state the worker reads. Kept narrow so tests can fake it
 * and so a Galexie-backed reader can replace RPC without touching the worker.
 */
export interface TtlReader {
  getLatestLedger(): Promise<number>;
  getEntries(contracts: string[]): Promise<LedgerEntryTtl[]>;
}

export interface SubmitOutcome {
  txHash: string;
  feeCharged: bigint;
}

/**
 * Extension and restore are separated because they are different operations
 * with different costs and different failure meanings: an extend that fails is
 * a retry, a restore that fails is an incident.
 */
export interface TtlSubmitter {
  extend(contract: string, entryKind: EntryKind, toLedger: number): Promise<SubmitOutcome>;
  restore(contract: string, entryKind: EntryKind): Promise<SubmitOutcome>;
}

/**
 * Ledger key for a contract's instance entry — the one that carries the
 * contract itself. If it archives, the account is unreachable until restored,
 * which is the failure this service exists to prevent.
 */
export function instanceKey(contract: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contract).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      // Not a constructor call in this SDK: the enum members are values.
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

export function rpcTtlReader(url: string): TtlReader {
  const server = new rpc.Server(url, { allowHttp: url.startsWith("http://") });
  return {
    async getLatestLedger() {
      return (await server.getLatestLedger()).sequence;
    },
    /**
     * One batched getLedgerEntries call rather than a request per account: the
     * sweep runs over every managed account on a short interval, and per-entry
     * round trips would make the poll interval a function of customer count.
     */
    async getEntries(contracts) {
      if (contracts.length === 0) return [];
      const keys = contracts.map(instanceKey);
      const res = await server.getLedgerEntries(...keys);
      const out: LedgerEntryTtl[] = [];
      for (const entry of res.entries) {
        const contract = contractFromKey(entry.key);
        if (!contract || entry.liveUntilLedgerSeq === undefined) continue;
        out.push({
          contract,
          entryKind: "instance",
          liveUntilLedger: entry.liveUntilLedgerSeq,
        });
      }
      return out;
    },
  };
}

/**
 * In this SDK a LedgerKey is a discriminated plain object, not a class with
 * `switch()` accessors. `contract` is an ScAddress, so it needs decoding rather
 * than string coercion — coercing yields base64 and silently never matches.
 */
function contractFromKey(key: xdr.LedgerKey): string | null {
  const cd = (key as { contractData?: { contract?: xdr.ScAddress } }).contractData;
  if (!cd?.contract) return null;
  try {
    return Address.fromScAddress(cd.contract).toString();
  } catch {
    return null;
  }
}

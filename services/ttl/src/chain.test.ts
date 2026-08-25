import { Address, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { instanceKey } from "./chain.js";

/**
 * The ledger key is the one place this service talks raw XDR. Getting it wrong
 * means querying the wrong entry and reporting healthy TTL for an account that
 * is actually archiving.
 */
describe("instance ledger key", () => {
  const contract = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

  it("addresses the contract it was asked for", () => {
    const cd = instanceKey(contract).contractData;
    expect(Address.fromScAddress(cd.contract).toString()).toBe(contract);
  });

  it("asks for the persistent instance entry, not a temporary one", () => {
    // A temporary entry cannot be restored; querying the wrong durability would
    // silently report on an entry the account does not depend on.
    const cd = instanceKey(contract).contractData;
    expect(cd.durability).toBe(xdr.ContractDataDurability.persistent);
    expect(cd.key).toStrictEqual(xdr.ScVal.scvLedgerKeyContractInstance());
  });
});

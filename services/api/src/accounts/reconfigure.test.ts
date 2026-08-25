import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { AccountError } from "./service.js";
import { applyChange, buildReconfigureIntent, describeChange } from "./reconfigure.js";

const alice = Keypair.random().publicKey();
const bob = Keypair.random().publicKey();
const carol = Keypair.random().publicKey();
const dave = Keypair.random().publicKey();

const current = [
  { signer: alice, roles: 7 },
  { signer: bob, roles: 7 },
  { signer: carol, roles: 7 },
];

describe("config change resolution", () => {
  it("adds a signer and keeps the threshold when still satisfiable", () => {
    const next = applyChange(current, 2, { kind: "add_signer", signer: dave, roles: 7 });
    expect(next.signers).toHaveLength(4);
    expect(next.threshold).toBe(2);
  });

  it("carries the requested roles onto an added signer", () => {
    const next = applyChange(current, 2, { kind: "add_signer", signer: dave, roles: 3 });
    expect(next.signers.find((s) => s.signer === dave)?.roles).toBe(3);
  });

  it("refuses to add a signer that is already on the account", () => {
    expect(() => applyChange(current, 2, { kind: "add_signer", signer: bob, roles: 7 })).toThrow(
      AccountError,
    );
  });

  it("removes a signer", () => {
    const next = applyChange(current, 2, { kind: "remove_signer", signer: carol });
    expect(next.signers.map((s) => s.signer)).toEqual(expect.arrayContaining([alice, bob]));
    expect(next.signers).toHaveLength(2);
  });

  it("refuses to remove a signer that is not on the account", () => {
    expect(() => applyChange(current, 2, { kind: "remove_signer", signer: dave })).toThrow(
      AccountError,
    );
  });

  it("refuses a removal that would strand the threshold above the signer count", () => {
    expect(() => applyChange(current, 3, { kind: "remove_signer", signer: carol })).toThrow(
      /unsatisfiable/i,
    );
  });

  it("allows a removal that lowers the threshold in the same change", () => {
    const next = applyChange(current, 3, {
      kind: "remove_signer",
      signer: carol,
      threshold: 2,
    });
    expect(next.signers).toHaveLength(2);
    expect(next.threshold).toBe(2);
  });

  it("sets a threshold on its own", () => {
    const next = applyChange(current, 2, { kind: "set_threshold", threshold: 3 });
    expect(next.threshold).toBe(3);
    expect(next.signers).toHaveLength(3);
  });

  it("refuses a threshold above the signer count", () => {
    expect(() => applyChange(current, 2, { kind: "set_threshold", threshold: 4 })).toThrow(
      /unsatisfiable/i,
    );
  });

  it("refuses a zero threshold", () => {
    expect(() => applyChange(current, 2, { kind: "set_threshold", threshold: 0 })).toThrow(
      /unsatisfiable/i,
    );
  });

  it("refuses to remove the last signer", () => {
    expect(() =>
      applyChange([{ signer: alice, roles: 7 }], 1, { kind: "remove_signer", signer: alice }),
    ).toThrow(/unsatisfiable/i);
  });
});

describe("reconfigure intent", () => {
  const account = "CBQHNAXSI55GX2GN6D67GK7TYHIZQIXHNIMLPJPYMXVJVXWDHWXDDFDA";

  it("targets the account's own reconfigure entrypoint", () => {
    const next = applyChange(current, 2, { kind: "add_signer", signer: dave, roles: 7 });
    const intent = buildReconfigureIntent(account, "testnet", next);
    expect(intent.target).toBe(account);
    expect(intent.method).toBe("reconfigure");
    expect(intent.chain).toEqual({ kind: "stellar", network: "testnet" });
  });

  it("passes signer_count and threshold as the contract expects", () => {
    const next = applyChange(current, 2, { kind: "add_signer", signer: dave, roles: 7 });
    const intent = buildReconfigureIntent(account, "testnet", next);
    const arg = (name: string) => intent.args.find((a) => a.name === name);
    expect(arg("signer_count")).toMatchObject({ type: "u32", value: 4 });
    expect(arg("threshold")).toMatchObject({ type: "u32", value: 2 });
    expect(arg("rule_id")).toMatchObject({ type: "u32" });
  });

  /**
   * The contract takes a count, not a list (Elixir-Contracts#7 — apply_signers is
   * still commented out). The resulting set has to travel with the proposal or the
   * indexer has nothing to reconcile against when the event lands.
   */
  it("carries the resolved signer set so the change is reconstructible off chain", () => {
    const next = applyChange(current, 2, { kind: "add_signer", signer: dave, roles: 7 });
    const intent = buildReconfigureIntent(account, "testnet", next);
    const signers = intent.args.find((a) => a.name === "signers");
    expect(signers?.value).toEqual(next.signers);
  });
});

describe("change descriptions", () => {
  it("says plainly what an add does", () => {
    expect(describeChange({ kind: "add_signer", signer: dave, roles: 7 }, 2, 2)).toMatch(
      /add signer/i,
    );
  });

  it("calls out a threshold move inside a signer change", () => {
    expect(describeChange({ kind: "remove_signer", signer: carol }, 3, 2)).toMatch(
      /threshold from 3 to 2/i,
    );
  });
});

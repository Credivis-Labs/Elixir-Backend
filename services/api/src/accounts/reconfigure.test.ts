import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { assertApplicable, AccountError } from "./service.js";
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

  it("passes the signer set and threshold as the contract expects", () => {
    const next = applyChange(current, 2, { kind: "add_signer", signer: dave, roles: 7 });
    const intent = buildReconfigureIntent(account, "testnet", next);
    const arg = (name: string) => intent.args.find((a) => a.name === name);
    expect(arg("rule_id")).toMatchObject({ type: "u32" });
    expect(arg("threshold")).toMatchObject({ type: "u32", value: 2 });
    expect(arg("signers")?.value).toHaveLength(4);
    expect(arg("signer_count")).toBeUndefined();
  });

  /**
   * The contract takes `Vec<Signer>`, and OZ models a signer as an enum rather
   * than a bare address. Every entry this service stores is a G-address the host
   * verifies natively, which is the `Delegated` variant.
   */
  it("encodes each signer as an OZ Delegated variant", () => {
    const next = applyChange(current, 2, { kind: "add_signer", signer: dave, roles: 7 });
    const intent = buildReconfigureIntent(account, "testnet", next);
    const signers = intent.args.find((a) => a.name === "signers");
    expect(signers?.value).toEqual(
      next.signers.map((s) => ({ kind: "Delegated", address: s.signer })),
    );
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

  describe("the encoded contract call", () => {
    const intent = buildReconfigureIntent("CACCOUNT", "testnet", {
      signers: [
        { signer: alice, roles: 7 },
        { signer: bob, roles: 7 },
      ],
      threshold: 2,
    });

    it("matches elixir_account::reconfigure(rule_id, signers, threshold)", () => {
      expect(intent.method).toBe("reconfigure");
      expect(intent.args.map((a) => a.name)).toEqual(["rule_id", "signers", "threshold"]);
    });

    it("sends the signer set itself, not a count", () => {
      const signers = intent.args.find((a) => a.name === "signers")!;
      expect(signers.type).toMatch(/^vec</);
      expect(signers.value).toEqual([
        { kind: "Delegated", address: alice },
        { kind: "Delegated", address: bob },
      ]);
    });

    it("carries no argument the contract does not take", () => {
      expect(intent.args.find((a) => a.name === "signer_count")).toBeUndefined();
      expect(intent.args.every((a) => !a.type.startsWith("off_chain:"))).toBe(true);
    });
  });

  describe("the signer cap", () => {
    const many = (n: number) =>
      Array.from({ length: n }, () => ({ signer: Keypair.random().publicKey(), roles: 7 }));

    it("refuses a set above MAX_SIGNERS", () => {
      expect(() =>
        applyChange(many(15), 8, { kind: "add_signer", signer: dave, roles: 7 }),
      ).toThrow(AccountError);
    });

    it("guards the transient peak, which the current change kinds cannot reach", () => {
      // add/remove/set_threshold each move the set by at most one signer, so the
      // union of old and new never exceeds the resulting size and assertSatisfiable
      // rejects first. assertApplicable is the guard for a wholesale replacement —
      // it is asserted directly so it stays correct before such a change kind exists.
      const fifteen = many(15);
      const replacement = many(15);
      expect(() => assertApplicable(fifteen, replacement)).toThrow(/added before/i);
      expect(() => assertApplicable(fifteen, fifteen)).not.toThrow();
      expect(() => assertApplicable(fifteen, fifteen.slice(0, 14))).not.toThrow();
    });

    it("allows shrinking a full set, which is the first half of a swap", () => {
      const fifteen = many(15);
      const next = applyChange(fifteen, 8, {
        kind: "remove_signer",
        signer: fifteen[14]!.signer,
      });
      expect(next.signers).toHaveLength(14);
    });
  });
});

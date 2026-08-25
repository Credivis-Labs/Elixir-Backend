import { testDb } from "@elixir/core/test-db";
import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { AccountError, AccountService } from "./service.js";

const sql = await testDb();

describe.skipIf(!sql)("account provisioning and signer set", () => {
  const account = "CBQHNAXSI55GX2GN6D67GK7TYHIZQIXHNIMLPJPYMXVJVXWDHWXDDFDA";
  const alice = Keypair.random().publicKey();
  const bob = Keypair.random().publicKey();
  const carol = Keypair.random().publicKey();
  const svc = new AccountService(sql!);

  beforeEach(async () => {
    await sql!`delete from proposals where account = ${account}`;
    await sql!`delete from accounts where address = ${account}`;
  });

  afterAll(async () => {
    await sql!`delete from proposals where account = ${account}`;
    await sql!`delete from accounts where address = ${account}`;
    await sql!.end();
  });

  const base = () => ({
    address: account,
    network: "testnet" as const,
    threshold: 2,
    signers: [
      { signer: alice, roles: 7 },
      { signer: bob, roles: 7 },
      { signer: carol, roles: 7 },
    ],
  });

  it("registers an account with its signer set", async () => {
    const created = await svc.create(base());
    expect(created.address).toBe(account);
    expect(created.threshold).toBe(2);
    expect(created.configEpoch).toBe(0n);
    expect(created.signers).toHaveLength(3);
    expect(created.signers.map((s) => s.signer).sort()).toEqual([alice, bob, carol].sort());
  });

  it("refuses a threshold larger than the signer count", async () => {
    await expect(svc.create({ ...base(), threshold: 4 })).rejects.toMatchObject({
      code: "unsatisfiable_threshold",
    });
  });

  it("refuses a zero threshold", async () => {
    await expect(svc.create({ ...base(), threshold: 0 })).rejects.toMatchObject({
      code: "unsatisfiable_threshold",
    });
  });

  it("refuses an empty signer set", async () => {
    await expect(svc.create({ ...base(), signers: [], threshold: 1 })).rejects.toMatchObject({
      code: "unsatisfiable_threshold",
    });
  });

  it("refuses duplicate signers in one request", async () => {
    await expect(
      svc.create({
        ...base(),
        signers: [
          { signer: alice, roles: 7 },
          { signer: alice, roles: 1 },
        ],
      }),
    ).rejects.toMatchObject({ code: "duplicate_signer" });
  });

  it("refuses a signer that is not a valid ed25519 public key", async () => {
    await expect(
      svc.create({ ...base(), signers: [{ signer: "not-a-key", roles: 7 }], threshold: 1 }),
    ).rejects.toMatchObject({ code: "invalid_signer" });
  });

  it("refuses to register the same account twice", async () => {
    await svc.create(base());
    await expect(svc.create(base())).rejects.toMatchObject({ code: "already_exists" });
  });

  it("writes signers atomically — a rejected create leaves no rows behind", async () => {
    await expect(svc.create({ ...base(), threshold: 9 })).rejects.toBeInstanceOf(AccountError);
    const rows = await sql!`select 1 from account_signers where account = ${account}`;
    expect(rows).toHaveLength(0);
  });

  it("reads back an account with its signers", async () => {
    await svc.create(base());
    const got = await svc.get(account, alice);
    expect(got.threshold).toBe(2);
    expect(got.signers).toHaveLength(3);
  });

  it("hides accounts from non-signers", async () => {
    await svc.create(base());
    await expect(svc.get(account, Keypair.random().publicKey())).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("reports a missing account as not found", async () => {
    await expect(svc.get(account, alice)).rejects.toMatchObject({ code: "not_found" });
  });

  it("lists the signer set for a signer", async () => {
    await svc.create(base());
    const signers = await svc.listSigners(account, bob);
    expect(signers).toHaveLength(3);
    expect(signers.every((s) => s.roles === 7)).toBe(true);
  });
});

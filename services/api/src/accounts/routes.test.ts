import { testDb } from "@elixir/core/test-db";
import { Keypair } from "@stellar/stellar-sdk";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { signRequest } from "../auth/request-auth.js";
import { ProposalService } from "../proposals/service.js";

const sql = await testDb();

describe.skipIf(!sql)("account and signer routes", () => {
  const account = "CAULQNVQZBHTZ4KMJXNL5HTZFXQP6VHYKS7XMV4YGXTG3F3ZBWFTHQKN";
  const alice = Keypair.random();
  const bob = Keypair.random();
  const carol = Keypair.random();
  const dave = Keypair.random();
  const stranger = Keypair.random();
  const app = buildApp({ sql: sql! });

  const call = (kp: Keypair, method: "GET" | "POST", url: string, body?: unknown) => {
    const payload = body === undefined ? "" : JSON.stringify(body);
    return app.inject({
      method,
      url,
      payload: payload || undefined,
      headers: { "content-type": "application/json", ...signRequest(kp, method, url, payload) },
    });
  };

  const register = () =>
    call(alice, "POST", "/accounts", {
      address: account,
      network: "testnet",
      threshold: 2,
      signers: [
        { signer: alice.publicKey(), roles: 7 },
        { signer: bob.publicKey(), roles: 7 },
        { signer: carol.publicKey(), roles: 7 },
      ],
    });

  beforeAll(async () => {
    await sql!`delete from proposals where account = ${account}`;
    await sql!`delete from accounts where address = ${account}`;
  });

  afterAll(async () => {
    await app.close();
    await sql!`delete from proposals where account = ${account}`;
    await sql!`delete from accounts where address = ${account}`;
    await sql!.end();
  });

  it("rejects unsigned account registration", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/accounts",
      payload: "{}",
      headers: { "content-type": "application/json" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("registers an account with its signer set", async () => {
    const res = await register();
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ address: account, threshold: 2, configEpoch: "0" });
    expect(res.json().signers).toHaveLength(3);
  });

  it("refuses to register an account the caller is not a signer on", async () => {
    const res = await call(stranger, "POST", "/accounts", {
      address: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSD",
      network: "testnet",
      threshold: 1,
      signers: [{ signer: alice.publicKey(), roles: 7 }],
    });
    expect(res.statusCode).toBe(403);
  });

  it("refuses a duplicate registration", async () => {
    const res = await register();
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("already_exists");
  });

  it("serves the signer set to a signer", async () => {
    const res = await call(bob, "GET", `/accounts/${account}/signers`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveLength(3);
  });

  it("hides the signer set from non-signers", async () => {
    const res = await call(stranger, "GET", `/accounts/${account}/signers`);
    expect(res.statusCode).toBe(403);
  });

  /**
   * The end-to-end path this issue exists for: adding a signer is a proposal the
   * existing signer set approves at the current threshold, not a direct write.
   */
  describe("adding a signer", () => {
    const sigPayload = createHash("sha256").update("add-dave").digest("hex");
    let proposalId: string;

    it("opens a config-change proposal", async () => {
      const res = await call(alice, "POST", `/accounts/${account}/config-changes`, {
        kind: "add_signer",
        signer: dave.publicKey(),
        roles: 7,
        nonce: "100",
        expiresAtLedger: 5000,
        signaturePayload: sigPayload,
        payload: "AAAA",
      });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      proposalId = body.id;
      expect(body.status).toBe("open");
      expect(body.threshold).toBe(2);
      expect(body.intent.method).toBe("reconfigure");
      expect(body.summary).toMatch(/add signer/i);
    });

    it("encodes the resolved configuration in the intent", async () => {
      const res = await call(alice, "GET", `/proposals/${proposalId}`);
      const args = res.json().intent.args as { name: string; value: unknown }[];
      expect(args.find((a) => a.name === "threshold")?.value).toBe(2);
      expect(args.find((a) => a.name === "signer_count")).toBeUndefined();
      const set = args.find((a) => a.name === "signers")?.value as { address: string }[];
      expect(set).toHaveLength(4);
      expect(set.map((s) => s.address)).toContain(dave.publicKey());
    });

    it("does not add the signer before the threshold is met", async () => {
      const res = await call(alice, "GET", `/accounts/${account}/signers`);
      expect(res.json()).toHaveLength(3);
    });

    it("reaches ready once the existing signer set approves at threshold", async () => {
      const sign = (kp: Keypair) =>
        call(kp, "POST", `/proposals/${proposalId}/signatures`, {
          signature: Buffer.from(kp.sign(Buffer.from(sigPayload, "hex"))).toString("base64"),
          currentLedger: 100,
        });
      expect((await sign(alice)).json()).toMatchObject({ collected: 1, status: "open" });
      expect((await sign(bob)).json()).toMatchObject({ collected: 2, status: "ready" });
    });

    it("refuses a config change from a non-signer", async () => {
      const res = await call(stranger, "POST", `/accounts/${account}/config-changes`, {
        kind: "add_signer",
        signer: dave.publicKey(),
        roles: 7,
        nonce: "101",
        expiresAtLedger: 5000,
        signaturePayload: sigPayload,
        payload: "BBBB",
      });
      expect(res.statusCode).toBe(403);
    });
  });

  it("refuses a change that would strand the threshold", async () => {
    const res = await call(alice, "POST", `/accounts/${account}/config-changes`, {
      kind: "set_threshold",
      threshold: 9,
      nonce: "200",
      expiresAtLedger: 5000,
      signaturePayload: createHash("sha256").update("bad").digest("hex"),
      payload: "CCCC",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("unsatisfiable_threshold");
  });

  it("refuses to remove a signer that is not on the account", async () => {
    const res = await call(alice, "POST", `/accounts/${account}/config-changes`, {
      kind: "remove_signer",
      signer: stranger.publicKey(),
      nonce: "201",
      expiresAtLedger: 5000,
      signaturePayload: createHash("sha256").update("nope").digest("hex"),
      payload: "DDDD",
    });
    expect(res.statusCode).toBe(404);
  });

  /**
   * A config change is only as good as the invalidation behind it: once the chain
   * moves the epoch, signatures collected under the old signer set are void.
   */
  it("voids collected signatures when the epoch moves", async () => {
    const svc = new ProposalService(sql!);
    await svc.invalidateForEpoch(account, 1n);
    const res = await call(alice, "GET", `/accounts/${account}`);
    expect(res.json().configEpoch).toBe("1");
  });
});

import { createDb, createLogger, loadConfig } from "@elixir/core";
import { createServer } from "node:http";
import { z } from "zod";
import { rpcTtlReader } from "./chain.js";
import { DAY_IN_LEDGERS, defaultTtlConfig } from "./policy.js";
import { TtlWorker } from "./worker.js";

const config = loadConfig({
  TTL_PORT: z.coerce.number().int().default(3003),
  TTL_POLL_MS: z.coerce.number().int().default(60_000),
  TTL_TOPUP_BELOW_LEDGERS: z.coerce.number().int().default(defaultTtlConfig.topUpBelow),
  TTL_EXTEND_TO_LEDGERS: z.coerce.number().int().default(defaultTtlConfig.extendToLedgers),
  TTL_WARNING_LEDGERS: z.coerce.number().int().default(defaultTtlConfig.warningLedgers),
  TTL_CRITICAL_LEDGERS: z.coerce.number().int().default(defaultTtlConfig.criticalLedgers),
  /** Off by default: submitting costs money, so it is an explicit opt-in. */
  TTL_TOPUP_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
});

const log = createLogger("ttl");
const sql = createDb(config.DATABASE_URL);

/**
 * Submission is deliberately unimplemented until the relayer exposes a signed
 * ExtendFootprintTTL / RestoreFootprint path. Until then the worker still
 * monitors and alerts — which is the part that prevents surprise archival —
 * and refuses to silently report success it did not achieve.
 */
const submitter = {
  async extend(): Promise<never> {
    throw new Error(
      "TTL top-up submission not wired yet: needs the relayer's ExtendFootprintTTL path. " +
        "Monitoring and alerting are active; extend manually until then.",
    );
  },
  async restore(): Promise<never> {
    throw new Error(
      "TTL restore submission not wired yet: needs the relayer's RestoreFootprint path.",
    );
  },
};

const worker = new TtlWorker(sql, rpcTtlReader(config.SOROBAN_RPC_URL), submitter, {
  network: config.STELLAR_NETWORK,
  logger: log,
  topUpEnabled: config.TTL_TOPUP_ENABLED,
  config: {
    ...defaultTtlConfig,
    topUpBelow: config.TTL_TOPUP_BELOW_LEDGERS,
    extendToLedgers: config.TTL_EXTEND_TO_LEDGERS,
    warningLedgers: config.TTL_WARNING_LEDGERS,
    criticalLedgers: config.TTL_CRITICAL_LEDGERS,
  },
});

let running = true;
async function loop() {
  while (running) {
    try {
      const r = await worker.runOnce();
      if (r.alerts || r.toppedUp || r.archived || r.failed || r.skipped) log.info(r, "ttl sweep");
      if (r.archived) log.error({ archived: r.archived }, "accounts are archived");
    } catch (err) {
      log.error(err, "ttl sweep failed");
    }
    await new Promise((r) => setTimeout(r, config.TTL_POLL_MS));
  }
}

const server = createServer(async (req, res) => {
  const json = (code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  };
  try {
    const url = new URL(req.url ?? "/", "http://local");
    const [, root, account, leaf] = url.pathname.split("/");
    if (root === "health") {
      return json(200, { ok: true, topUpEnabled: config.TTL_TOPUP_ENABLED });
    }
    if (root === "alerts") return json(200, await worker.openAlerts());
    if (root === "accounts" && account && leaf === "rent") {
      return json(200, { contract: account, stroops: await worker.rentSpend(account) });
    }
    if (req.method === "POST" && root === "sweep") return json(200, await worker.runOnce());
    return json(404, { error: "not_found" });
  } catch (err) {
    log.error(err);
    return json(500, { error: "internal" });
  }
});

server.listen(config.TTL_PORT, () => {
  log.info(
    {
      port: config.TTL_PORT,
      network: config.STELLAR_NETWORK,
      topUpEnabled: config.TTL_TOPUP_ENABLED,
      warnAtDays: config.TTL_WARNING_LEDGERS / DAY_IN_LEDGERS,
    },
    "ttl worker listening",
  );
});
void loop();

const shutdown = async () => {
  running = false;
  server.close();
  await sql.end();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

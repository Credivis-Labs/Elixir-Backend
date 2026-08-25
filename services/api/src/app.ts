import type { Intent, Logger, Sql } from "@elixir/core";
import Fastify, {
  type FastifyInstance,
  type FastifyRequest,
  type FastifyServerOptions,
} from "fastify";
import { z } from "zod";
import {
  applyChange,
  buildReconfigureIntent,
  describeChange,
  type ConfigChange,
} from "./accounts/reconfigure.js";
import { AccountError, AccountService } from "./accounts/service.js";
import { verifyRequest } from "./auth/request-auth.js";
import { ProposalError, ProposalService } from "./proposals/service.js";

declare module "fastify" {
  interface FastifyRequest {
    signer: string;
    rawBody: string;
  }
}

const intentSchema = z.object({
  chain: z.union([
    z.object({ kind: z.literal("stellar"), network: z.enum(["public", "testnet"]) }),
    z.object({ kind: z.literal("evm"), chainId: z.number().int() }),
  ]),
  target: z.string().min(1),
  method: z.string().min(1),
  args: z.array(z.object({ name: z.string(), type: z.string(), value: z.unknown() })),
  value: z
    .string()
    .regex(/^\d+$/)
    .transform((v) => BigInt(v))
    .optional(),
});

const createSchema = z.object({
  account: z.string().min(1),
  intent: intentSchema,
  payload: z.string().min(1),
  signaturePayload: z.string().regex(/^[0-9a-f]{64}$/i),
  nonce: z
    .string()
    .regex(/^\d+$/)
    .transform((v) => BigInt(v)),
  expiresAtLedger: z.number().int().positive(),
});

const signSchema = z.object({
  signature: z.string().min(1),
  currentLedger: z.number().int().positive(),
});

const signerSchema = z.object({
  signer: z.string().min(1),
  roles: z.number().int().min(0).max(7),
});

const createAccountSchema = z.object({
  address: z.string().min(1),
  network: z.enum(["testnet", "public"]),
  threshold: z.number().int().nonnegative(),
  signers: z.array(signerSchema),
});

const configChangeSchema = z.intersection(
  z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("add_signer"),
      signer: z.string().min(1),
      roles: z.number().int().min(0).max(7),
    }),
    z.object({ kind: z.literal("remove_signer"), signer: z.string().min(1) }),
    z.object({ kind: z.literal("set_threshold"), threshold: z.number().int().nonnegative() }),
  ]),
  z.object({
    threshold: z.number().int().nonnegative().optional(),
    nonce: z
      .string()
      .regex(/^\d+$/)
      .transform((v) => BigInt(v)),
    expiresAtLedger: z.number().int().positive(),
    signaturePayload: z.string().regex(/^[0-9a-f]{64}$/i),
    payload: z.string().min(1),
  }),
);

export interface AppDeps {
  sql: Sql;
  logger?: Logger;
  now?: () => number;
}

export function buildApp({ sql, logger, now }: AppDeps): FastifyInstance {
  const opts: FastifyServerOptions = logger ? { loggerInstance: logger } : { logger: false };
  const app = Fastify(opts);
  const proposals = new ProposalService(sql);
  const accounts = new AccountService(sql);

  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    req.rawBody = body as string;
    try {
      done(null, body === "" ? undefined : JSON.parse(body as string));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  app.get("/health", async () => ({ ok: true }));

  app.register(async (authed) => {
    authed.addHook("preHandler", async (req, reply) => {
      const res = verifyRequest(
        req.headers,
        req.method,
        req.url,
        req.rawBody ?? "",
        now ? now() : undefined,
      );
      if (!res.ok) {
        return reply.code(401).send({ error: "unauthorized", message: res.reason });
      }
      req.signer = res.signer;
    });

    /**
     * Bootstrap an account's off-chain record. The caller must be one of the
     * signers it registers: this mirrors a set the chain already accepts, so
     * registering an account you have no part in is meaningless.
     */
    authed.post("/accounts", async (req, reply) => {
      const body = createAccountSchema.parse(req.body);
      if (!body.signers.some((s) => s.signer === req.signer)) {
        return reply
          .code(403)
          .send({ error: "forbidden", message: "Registering signer must be in the signer set" });
      }
      const acct = await accounts.create(body);
      return reply.code(201).send(serialize(acct));
    });

    authed.get("/accounts/:account", async (req) => {
      const { account } = req.params as { account: string };
      return serialize(await accounts.get(account, req.signer));
    });

    authed.get("/accounts/:account/signers", async (req) => {
      const { account } = req.params as { account: string };
      return serialize(await accounts.listSigners(account, req.signer));
    });

    /**
     * Propose a signer-set or threshold change. This is not a direct write:
     * changing who can sign is itself a proposal that the current signer set has
     * to approve at the current threshold, exactly like moving money.
     *
     * The resolved configuration is validated before the proposal exists, so a
     * change that would leave the account unsatisfiable can never collect
     * signatures.
     */
    authed.post("/accounts/:account/config-changes", async (req, reply) => {
      const { account } = req.params as { account: string };
      const body = configChangeSchema.parse(req.body);
      const acct = await accounts.get(account, req.signer);

      const change = toConfigChange(body);
      const next = applyChange(acct.signers, acct.threshold, change);
      const intent = buildReconfigureIntent(account, acct.network, next);

      const p = await proposals.create({
        account,
        proposer: req.signer,
        intent,
        payload: body.payload,
        signaturePayload: body.signaturePayload,
        nonce: body.nonce,
        expiresAtLedger: BigInt(body.expiresAtLedger),
      });
      return reply.code(201).send({
        ...(serialize(p) as object),
        summary: describeChange(change, acct.threshold, next.threshold),
      });
    });

    authed.post("/proposals", async (req, reply) => {
      const body = createSchema.parse(req.body);
      const { value, ...rest } = body.intent;
      const intent = (value === undefined ? rest : { ...rest, value }) as Intent;
      const p = await proposals.create({
        account: body.account,
        proposer: req.signer,
        intent,
        payload: body.payload,
        signaturePayload: body.signaturePayload,
        nonce: body.nonce,
        expiresAtLedger: BigInt(body.expiresAtLedger),
      });
      return reply.code(201).send(serialize(p));
    });

    authed.get("/proposals/:id", async (req) => {
      const { id } = req.params as { id: string };
      return serialize(await proposals.get(id, req.signer));
    });

    authed.get("/accounts/:account/proposals", async (req) => {
      const { account } = req.params as { account: string };
      return (await proposals.list(account, req.signer)).map(serialize);
    });

    authed.post("/proposals/:id/signatures", async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = signSchema.parse(req.body);
      const p = await proposals.addSignature(
        id,
        req.signer,
        body.signature,
        BigInt(body.currentLedger),
      );
      return reply.code(201).send(serialize(p));
    });
  });

  app.setErrorHandler((err, _req: FastifyRequest, reply) => {
    if (err instanceof AccountError) {
      return reply.code(err.status).send({ error: err.code, message: err.message });
    }
    if (err instanceof ProposalError) {
      return reply.code(err.status).send({ error: err.code, message: err.message });
    }
    if (err instanceof z.ZodError) {
      return reply.code(400).send({ error: "validation", issues: err.issues });
    }
    app.log.error(err);
    return reply.code(500).send({ error: "internal" });
  });

  return app;
}

/**
 * Split the request body into the change itself and the proposal envelope.
 * `threshold` is overloaded: on set_threshold it is the change, on the signer
 * operations it is the optional accompanying threshold move.
 */
function toConfigChange(body: z.infer<typeof configChangeSchema>): ConfigChange {
  switch (body.kind) {
    case "add_signer":
      return {
        kind: "add_signer",
        signer: body.signer,
        roles: body.roles,
        ...(body.threshold === undefined ? {} : { threshold: body.threshold }),
      };
    case "remove_signer":
      return {
        kind: "remove_signer",
        signer: body.signer,
        ...(body.threshold === undefined ? {} : { threshold: body.threshold }),
      };
    case "set_threshold":
      return { kind: "set_threshold", threshold: body.threshold };
  }
}

function serialize(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

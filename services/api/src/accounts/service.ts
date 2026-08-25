import type { Sql } from "@elixir/core";
import { StrKey } from "@stellar/stellar-sdk";

export type Network = "testnet" | "public";

/**
 * OZ's `MAX_SIGNERS` for a single context rule (stellar-accounts
 * smart_account::MAX_SIGNERS). A configuration above this is rejected by the
 * contract, so refuse it here rather than let it collect signatures first.
 */
export const MAX_SIGNERS = 15;

export interface SignerEntry {
  signer: string;
  roles: number;
}

export interface Account {
  address: string;
  network: Network;
  configEpoch: bigint;
  threshold: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface AccountWithSigners extends Account {
  signers: SignerEntry[];
}

export class AccountError extends Error {
  constructor(
    public readonly code:
      | "not_found"
      | "forbidden"
      | "already_exists"
      | "unsatisfiable_threshold"
      | "duplicate_signer"
      | "invalid_signer"
      | "too_many_signers",
    message: string,
    public readonly status = 400,
  ) {
    super(message);
  }
}

export interface CreateAccountInput {
  address: string;
  network: Network;
  threshold: number;
  signers: readonly SignerEntry[];
}

interface AccountRow {
  address: string;
  network: Network;
  configEpoch: bigint | string;
  threshold: number;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * The off-chain mirror of an account's signer set.
 *
 * Authority lives on chain: `config_epoch` here tracks what the indexer last saw,
 * and the proposal service voids collected signatures whenever it moves. Nothing
 * in this service grants signing power on its own — it records who the chain
 * should already accept, so authorization has something to read.
 *
 * Signer set and threshold are always written together. A signer change that
 * leaves a stale threshold can render an account permanently unsatisfiable, which
 * is why `elixir_account::reconfigure` takes both at once and never exposes a raw
 * add_signer. The same rule holds here.
 */
export class AccountService {
  constructor(private readonly sql: Sql) {}

  async create(input: CreateAccountInput): Promise<AccountWithSigners> {
    assertSatisfiable(input.threshold, input.signers);

    const [existing] = await this.sql`select 1 from accounts where address = ${input.address}`;
    if (existing) {
      throw new AccountError("already_exists", "Account is already registered", 409);
    }

    // One transaction: an account must never exist without the signer set that
    // makes it usable, and a rejected create must leave nothing behind.
    const row = await this.sql.begin(async (tx) => {
      const [acct] = await tx<AccountRow[]>`
        insert into accounts (address, network, config_epoch, threshold)
        values (${input.address}, ${input.network}, 0, ${input.threshold})
        returning *`;
      for (const s of input.signers) {
        await tx`
          insert into account_signers (account, signer, roles)
          values (${input.address}, ${s.signer}, ${s.roles})`;
      }
      return acct!;
    });

    return { ...toAccount(row), signers: await this.signers(input.address) };
  }

  async get(address: string, reader: string): Promise<AccountWithSigners> {
    const [row] = await this.sql<AccountRow[]>`
      select * from accounts where address = ${address}`;
    if (!row) throw new AccountError("not_found", "Account is not managed here", 404);
    await this.requireSigner(address, reader);
    return { ...toAccount(row), signers: await this.signers(address) };
  }

  async listSigners(address: string, reader: string): Promise<SignerEntry[]> {
    const [row] = await this.sql`select 1 from accounts where address = ${address}`;
    if (!row) throw new AccountError("not_found", "Account is not managed here", 404);
    await this.requireSigner(address, reader);
    return this.signers(address);
  }

  private async signers(address: string): Promise<SignerEntry[]> {
    return this.sql<SignerEntry[]>`
      select signer, roles from account_signers where account = ${address} order by signer`;
  }

  private async requireSigner(address: string, reader: string): Promise<void> {
    const [row] = await this.sql`
      select 1 from account_signers where account = ${address} and signer = ${reader}`;
    if (!row) throw new AccountError("forbidden", "Not a signer on this account", 403);
  }
}

/**
 * Mirrors the contract's own guards: refuse any configuration the chain would
 * refuse, before it can be stored or proposed.
 *
 * Covers `Error::UnsatisfiableThreshold` and OZ's `TooManySigners` (#3010).
 */
export function assertSatisfiable(threshold: number, signers: readonly SignerEntry[]): void {
  const seen = new Set<string>();
  for (const s of signers) {
    if (!StrKey.isValidEd25519PublicKey(s.signer)) {
      throw new AccountError("invalid_signer", `Not a valid ed25519 public key: ${s.signer}`);
    }
    if (seen.has(s.signer)) {
      throw new AccountError("duplicate_signer", `Signer listed twice: ${s.signer}`);
    }
    seen.add(s.signer);
  }
  if (signers.length > MAX_SIGNERS) {
    throw new AccountError(
      "too_many_signers",
      `${signers.length} signers exceeds the contract limit of ${MAX_SIGNERS}.`,
    );
  }
  if (threshold === 0 || threshold > signers.length) {
    throw new AccountError(
      "unsatisfiable_threshold",
      `Threshold ${threshold} is unsatisfiable with ${signers.length} signer(s). ` +
        "The account would be permanently unable to authorize anything.",
    );
  }
}

/**
 * Reject a change the contract could not apply in one call, even though both the
 * current and the next set are individually within `MAX_SIGNERS`.
 *
 * `apply_signers` adds the incoming signers before removing the departing ones,
 * and OZ validates the rule after that append. The transient peak is therefore
 * the union of the two sets. A full 15-signer rule cannot swap a signer in one
 * call: remove first, then add.
 */
export function assertApplicable(
  current: readonly SignerEntry[],
  next: readonly SignerEntry[],
): void {
  const union = new Set(current.map((s) => s.signer));
  for (const s of next) union.add(s.signer);
  if (union.size > MAX_SIGNERS) {
    throw new AccountError(
      "too_many_signers",
      `Applying this change would hold ${union.size} signers at once, above the ` +
        `contract limit of ${MAX_SIGNERS}. Signers are added before the departing ` +
        "ones are removed, so remove signers in a separate change first.",
    );
  }
}

function toAccount(row: AccountRow): Account {
  return {
    address: row.address,
    network: row.network,
    configEpoch: BigInt(row.configEpoch),
    threshold: row.threshold,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

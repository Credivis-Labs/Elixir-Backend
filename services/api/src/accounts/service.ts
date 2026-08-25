import type { Sql } from "@elixir/core";
import { StrKey } from "@stellar/stellar-sdk";

export type Network = "testnet" | "public";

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
      | "invalid_signer",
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
 * Mirrors the contract's own guard (`Error::UnsatisfiableThreshold`): refuse any
 * configuration the chain would refuse, before it can be stored or proposed.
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
  if (threshold === 0 || threshold > signers.length) {
    throw new AccountError(
      "unsatisfiable_threshold",
      `Threshold ${threshold} is unsatisfiable with ${signers.length} signer(s). ` +
        "The account would be permanently unable to authorize anything.",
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

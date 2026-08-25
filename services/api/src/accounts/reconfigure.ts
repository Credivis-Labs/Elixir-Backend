import type { Intent } from "@elixir/core";
import {
  assertApplicable,
  assertSatisfiable,
  AccountError,
  type Network,
  type SignerEntry,
} from "./service.js";

/**
 * Rule id for the config-scoped context rule the contract authorizes
 * `reconfigure` under. Fixed until context rules are configurable per account
 * (Elixir-Contracts#8 guards rule selection).
 */
export const CONFIG_RULE_ID = 0;

export type ConfigChange =
  | { kind: "add_signer"; signer: string; roles: number; threshold?: number }
  | { kind: "remove_signer"; signer: string; threshold?: number }
  | { kind: "set_threshold"; threshold: number };

export interface ResolvedConfig {
  signers: SignerEntry[];
  threshold: number;
}

/**
 * Resolve a requested change against the current configuration into the complete
 * next configuration.
 *
 * Every change produces a full signer set plus a threshold, never a delta. The
 * contract applies both in one atomic `reconfigure` for a reason: a signer-set
 * change that leaves the threshold stale can render the account permanently
 * unsatisfiable. Refusing that here means it can never reach a proposal, let
 * alone the chain.
 */
export function applyChange(
  current: readonly SignerEntry[],
  currentThreshold: number,
  change: ConfigChange,
): ResolvedConfig {
  let signers: SignerEntry[];
  let threshold: number;

  switch (change.kind) {
    case "add_signer": {
      if (current.some((s) => s.signer === change.signer)) {
        throw new AccountError("duplicate_signer", `${change.signer} is already a signer`, 409);
      }
      signers = [...current, { signer: change.signer, roles: change.roles }];
      threshold = change.threshold ?? currentThreshold;
      break;
    }
    case "remove_signer": {
      if (!current.some((s) => s.signer === change.signer)) {
        throw new AccountError("not_found", `${change.signer} is not a signer`, 404);
      }
      signers = current.filter((s) => s.signer !== change.signer);
      threshold = change.threshold ?? currentThreshold;
      break;
    }
    case "set_threshold": {
      signers = [...current];
      threshold = change.threshold;
      break;
    }
  }

  assertSatisfiable(threshold, signers);
  assertApplicable(current, signers);
  return { signers, threshold };
}

/**
 * Encode the resolved configuration as a call to `elixir_account::reconfigure`.
 *
 * The contract signature is `reconfigure(rule_id: u32, signers: Vec<Signer>,
 * threshold: u32)` — the signer set itself, not a count. OZ models a signer as
 * an enum: `Delegated(Address)` for a key the host verifies natively, and
 * `External(Address, Bytes)` for one checked by a verifier contract. Only
 * `Delegated` is emitted here because that is the only kind this service stores;
 * passkey signers arrive as `External` and need `SignerEntry` to carry the
 * verifier and key data before they can be encoded.
 */
export function buildReconfigureIntent(
  account: string,
  network: Network,
  next: ResolvedConfig,
): Intent {
  return {
    chain: { kind: "stellar", network },
    target: account,
    method: "reconfigure",
    args: [
      { name: "rule_id", type: "u32", value: CONFIG_RULE_ID },
      {
        name: "signers",
        type: "vec<smart_account::Signer>",
        value: next.signers.map((s) => ({ kind: "Delegated", address: s.signer })),
      },
      { name: "threshold", type: "u32", value: next.threshold },
    ],
  };
}

/** Plain-language summary. Signers approve what they can read, not a bitmask. */
export function describeChange(
  change: ConfigChange,
  currentThreshold: number,
  nextThreshold: number,
): string {
  const move =
    currentThreshold === nextThreshold
      ? ""
      : ` and move the threshold from ${currentThreshold} to ${nextThreshold}`;
  switch (change.kind) {
    case "add_signer":
      return `Add signer ${change.signer} with roles ${change.roles}${move}`;
    case "remove_signer":
      return `Remove signer ${change.signer}${move}`;
    case "set_threshold":
      return `Set the threshold from ${currentThreshold} to ${change.threshold}`;
  }
}

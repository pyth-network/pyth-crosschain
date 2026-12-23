/** biome-ignore-all lint/suspicious/noConsole: this is a CLI script */

/**
 * Rotates the Lazer update signing key on Solana Lazer programs whose
 * `top_authority` is a key you hold, such as the ops key on Solana devnet and
 * testnet. The multisig vault governs Solana mainnet, so
 * `generate_lazer_add_trusted_signer_proposal.ts` covers mainnet instead.
 *
 * On each chain the script sends one transaction, with the instructions in
 * this order:
 * 1. Remove the keys passed with `--remove-*-signer` (expiry 0).
 * 2. Give the current key its new expiry, `--current-expires-at`.
 * 3. Add the new key with `--expires-at`, or update its expiry.
 *
 * The removals come first because the program holds at most 2 signers in each
 * set, and a full set rejects a new key. The script stops before sending if a
 * set would overflow.
 *
 * Steps 1 and 2 apply a key only where the program trusts it today, because an
 * update for an unknown key would add it.
 *
 * The secp256k1 key goes into the ECDSA set as its EVM address. The ed25519
 * key goes into the ed25519 set.
 */

import { readFileSync } from "node:fs";

import type { TransactionInstruction } from "@solana/web3.js";
import {
  Keypair,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";

import { SolanaLazerContract } from "../src/core/contracts";
import { DefaultStore } from "../src/node/utils/store";
import {
  parseEd25519Key,
  parseSecp256k1Key,
  secp256k1ToEvmAddress,
} from "./lazer_signer_keys";

const parser = yargs(hideBin(process.argv))
  .usage(
    "Usage: $0 --chain <id>.. (--top-authority-key <path> | --dry-run) " +
      "[--secp256k1-signer <hex33>] [--ed25519-signer <base58|hex>] [--expires-at <unix seconds>] " +
      "[--current-secp256k1-signer <hex33>] [--current-ed25519-signer <base58|hex>] [--current-expires-at <unix seconds>] " +
      "[--remove-ecdsa-signer <0x address>..] [--remove-ed25519-signer <base58|hex>..]",
  )
  .options({
    chain: {
      demandOption: true,
      desc: "Chain ids of the Solana Lazer contracts to update, for example solana_devnet solana_testnet",
      string: true,
      type: "array",
    },
    "current-ed25519-signer": {
      desc: "Current ed25519 signer, base58 or hex, to give a new expiry where trusted",
      type: "string",
    },
    "current-expires-at": {
      desc: "New expiry (unix seconds) of the current signer. Required with --current-*-signer",
      type: "number",
    },
    "current-secp256k1-signer": {
      desc: "Current 33-byte compressed secp256k1 signer, hex. Its EVM address gets the new expiry where trusted",
      type: "string",
    },
    "dry-run": {
      default: false,
      desc: "Simulate the transactions with the on-chain top_authority as signer, but do not send them",
      type: "boolean",
    },
    "ed25519-signer": {
      desc: "New ed25519 signer, base58 or hex. Added to the ed25519 set",
      type: "string",
    },
    "expires-at": {
      desc: "Expiry (unix seconds) of the new signer. Required with a new signer",
      type: "number",
    },
    "remove-ecdsa-signer": {
      desc: "EVM addresses to remove from the ECDSA set, where trusted",
      string: true,
      type: "array",
    },
    "remove-ed25519-signer": {
      desc: "ed25519 keys, base58 or hex, to remove from the ed25519 set, where trusted",
      string: true,
      type: "array",
    },
    "secp256k1-signer": {
      desc: "New 33-byte compressed secp256k1 signer, hex. Its EVM address is added to the ECDSA set",
      type: "string",
    },
    "top-authority-key": {
      desc: "Path to the keypair file (JSON array) of the programs' top_authority. It signs and pays. Required unless --dry-run",
      type: "string",
    },
  });

type SetName = "ecdsa" | "ed25519";

/** One signer change on one set. `onlyWhereTrusted` skips unknown keys. */
type Change = {
  expiresAt: bigint;
  key: string;
  label: string;
  onlyWhereTrusted: boolean;
  set: SetName;
};

function parseExpiry(flag: string, value: number | undefined): bigint {
  if (value === undefined) {
    throw new Error(`Pass --${flag}`);
  }
  if (value < Date.now() / 1000) {
    throw new Error(`--${flag} ${value.toString()} is in the past`);
  }
  return BigInt(value);
}

const evmAddress = (value: string) => {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new Error(`${value} is not a 0x-prefixed 20-byte EVM address`);
  }
  return value.toLowerCase();
};

/** Collects the changes from the flags, in the order they must run. */
function parseChanges(argv: Awaited<typeof parser.argv>): Change[] {
  const changes: Change[] = [];

  for (const value of argv["remove-ecdsa-signer"] ?? []) {
    changes.push({
      expiresAt: 0n,
      key: evmAddress(String(value)),
      label: "remove",
      onlyWhereTrusted: true,
      set: "ecdsa",
    });
  }
  for (const value of argv["remove-ed25519-signer"] ?? []) {
    changes.push({
      expiresAt: 0n,
      key: parseEd25519Key(String(value)).toBase58(),
      label: "remove",
      onlyWhereTrusted: true,
      set: "ed25519",
    });
  }

  const current = {
    ecdsa: argv["current-secp256k1-signer"],
    ed25519: argv["current-ed25519-signer"],
  };
  if (current.ecdsa !== undefined || current.ed25519 !== undefined) {
    const expiresAt = parseExpiry(
      "current-expires-at",
      argv["current-expires-at"],
    );
    if (current.ecdsa !== undefined) {
      const address = secp256k1ToEvmAddress(
        parseSecp256k1Key("current-secp256k1-signer", current.ecdsa),
      );
      console.log(`--current-secp256k1-signer has EVM address ${address}`);
      changes.push({
        expiresAt,
        key: address.toLowerCase(),
        label: "current signer",
        onlyWhereTrusted: true,
        set: "ecdsa",
      });
    }
    if (current.ed25519 !== undefined) {
      changes.push({
        expiresAt,
        key: parseEd25519Key(current.ed25519).toBase58(),
        label: "current signer",
        onlyWhereTrusted: true,
        set: "ed25519",
      });
    }
  }

  const next = {
    ecdsa: argv["secp256k1-signer"],
    ed25519: argv["ed25519-signer"],
  };
  if (next.ecdsa !== undefined || next.ed25519 !== undefined) {
    const expiresAt = parseExpiry("expires-at", argv["expires-at"]);
    if (next.ecdsa !== undefined) {
      const address = secp256k1ToEvmAddress(
        parseSecp256k1Key("secp256k1-signer", next.ecdsa),
      );
      console.log(`--secp256k1-signer has EVM address ${address}`);
      changes.push({
        expiresAt,
        key: address.toLowerCase(),
        label: "new signer",
        onlyWhereTrusted: false,
        set: "ecdsa",
      });
    }
    if (next.ed25519 !== undefined) {
      changes.push({
        expiresAt,
        key: parseEd25519Key(next.ed25519).toBase58(),
        label: "new signer",
        onlyWhereTrusted: false,
        set: "ed25519",
      });
    }
  }

  if (changes.length === 0) {
    throw new Error("Pass at least one signer to add, update or remove");
  }
  return changes;
}

/**
 * Builds the instructions for one contract. Tracks each set's contents as the
 * changes apply, so it can skip untrusted keys and catch an overflowing set.
 */
async function buildInstructions(
  contract: SolanaLazerContract,
  topAuthority: PublicKey,
  changes: Change[],
): Promise<TransactionInstruction[]> {
  const capacity = await contract.getSignerCapacity();
  const sets: Record<SetName, Map<string, bigint>> = {
    ecdsa: new Map(
      (await contract.getTrustedEcdsaSigners()).map((s) => [
        s.address.toLowerCase(),
        s.expiresAt,
      ]),
    ),
    ed25519: new Map(
      (await contract.getTrustedSigners()).map((s) => [
        s.publicKey,
        s.expiresAt,
      ]),
    ),
  };
  for (const set of ["ed25519", "ecdsa"] as const) {
    console.log(
      `  ${set} set (${sets[set].size.toString()} of ${capacity[set].toString()}):`,
    );
    for (const [key, expiresAt] of sets[set]) {
      console.log(`    ${key} expires at ${expiresAt.toString()}`);
    }
  }

  const instructions: TransactionInstruction[] = [];
  for (const change of changes) {
    const set = sets[change.set];
    const trusted = set.has(change.key);
    if (change.onlyWhereTrusted && !trusted) {
      console.log(
        `  ${change.label}: skipped, ${change.key} is not in the ${change.set} set`,
      );
      continue;
    }
    if (!trusted && set.size >= capacity[change.set]) {
      throw new Error(
        `The ${change.set} set on ${contract.chain.getId()} is full ` +
          `(${set.size.toString()} of ${capacity[change.set].toString()}), so ${change.key} cannot be added. ` +
          `Free a slot with --remove-${change.set}-signer`,
      );
    }
    instructions.push(
      change.set === "ecdsa"
        ? contract.buildUpdateTrustedEcdsaSignerInstruction(
            topAuthority,
            change.key,
            change.expiresAt,
          )
        : contract.buildUpdateTrustedSignerInstruction(
            topAuthority,
            new PublicKey(change.key),
            change.expiresAt,
          ),
    );
    if (change.expiresAt === 0n) {
      set.delete(change.key);
    } else {
      set.set(change.key, change.expiresAt);
    }
    let action = trusted ? "update" : "add";
    if (change.expiresAt === 0n) action = "remove";
    console.log(
      `  ${change.label}: ${action} ${change.key} in the ${change.set} set` +
        (change.expiresAt === 0n
          ? ""
          : `, expires at ${change.expiresAt.toString()}`),
    );
  }
  return instructions;
}

async function main() {
  const argv = await parser.argv;
  if (!argv["dry-run"] && argv["top-authority-key"] === undefined) {
    throw new Error("Pass --top-authority-key, or --dry-run to only simulate");
  }
  const changes = parseChanges(argv);
  const keypair =
    argv["top-authority-key"] === undefined
      ? undefined
      : Keypair.fromSecretKey(
          Uint8Array.from(
            JSON.parse(readFileSync(argv["top-authority-key"], "utf8")),
          ),
        );

  const chainIds = argv.chain.map(String);
  const contracts = chainIds.map((id) => {
    const contract = Object.values(DefaultStore.lazer_contracts).find(
      (c) => c instanceof SolanaLazerContract && c.chain.getId() === id,
    );
    if (contract === undefined) {
      throw new Error(`No Solana Lazer contract on chain ${id}`);
    }
    return contract as SolanaLazerContract;
  });

  // Check every chain before sending anything, so a bad chain does not leave
  // the others half rotated.
  const plans: {
    contract: SolanaLazerContract;
    instructions: TransactionInstruction[];
    topAuthority: PublicKey;
  }[] = [];
  for (const contract of contracts) {
    console.log(`\n${contract.getId()}`);
    const topAuthority = new PublicKey(await contract.getTopAuthority());
    console.log(`  top_authority ${topAuthority.toBase58()}`);
    if (keypair !== undefined && !keypair.publicKey.equals(topAuthority)) {
      throw new Error(
        `--top-authority-key is ${keypair.publicKey.toBase58()}, but the top_authority on ${contract.chain.getId()} is ${topAuthority.toBase58()}`,
      );
    }
    const instructions = await buildInstructions(
      contract,
      topAuthority,
      changes,
    );
    if (instructions.length === 0) {
      console.log("  nothing to do");
      continue;
    }

    const connection = contract.chain.getConnection();
    const { blockhash } = await connection.getLatestBlockhash();
    const tx = new VersionedTransaction(
      new TransactionMessage({
        instructions,
        payerKey: topAuthority,
        recentBlockhash: blockhash,
      }).compileToV0Message(),
    );
    const simulation = await connection.simulateTransaction(tx, {
      replaceRecentBlockhash: true,
      sigVerify: false,
    });
    if (simulation.value.err !== null) {
      for (const line of simulation.value.logs ?? []) {
        console.error(`    ${line}`);
      }
      throw new Error(
        `Simulation failed on ${contract.chain.getId()}: ${JSON.stringify(simulation.value.err)}`,
      );
    }
    console.log(
      `  simulation succeeded (${instructions.length.toString()} instruction(s))`,
    );
    plans.push({ contract, instructions, topAuthority });
  }

  if (argv["dry-run"] || keypair === undefined) {
    console.log("\nDry run, no transaction was sent");
    return;
  }

  for (const { contract, instructions, topAuthority } of plans) {
    const connection = contract.chain.getConnection();
    const latest = await connection.getLatestBlockhash();
    const tx = new VersionedTransaction(
      new TransactionMessage({
        instructions,
        payerKey: topAuthority,
        recentBlockhash: latest.blockhash,
      }).compileToV0Message(),
    );
    tx.sign([keypair]);
    const signature = await connection.sendTransaction(tx);
    const confirmation = await connection.confirmTransaction(
      { ...latest, signature },
      "confirmed",
    );
    // A confirmed transaction can still have failed, for example if the set
    // changed after the simulation. Stop before touching the other chains.
    if (confirmation.value.err !== null) {
      throw new Error(
        `Signer update ${signature} failed on ${contract.chain.getId()}: ${JSON.stringify(confirmation.value.err)}`,
      );
    }
    console.log(`\n${contract.getId()}: sent ${signature}`);
    console.log(`  ed25519 set:`);
    for (const s of await contract.getTrustedSigners()) {
      console.log(`    ${s.publicKey} expires at ${s.expiresAt.toString()}`);
    }
    console.log(`  ecdsa set:`);
    for (const s of await contract.getTrustedEcdsaSigners()) {
      console.log(`    ${s.address} expires at ${s.expiresAt.toString()}`);
    }
  }
}

await main();

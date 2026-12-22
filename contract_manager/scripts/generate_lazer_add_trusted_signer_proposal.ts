/** biome-ignore-all lint/suspicious/noConsole: this is a CLI script */

/**
 * Rotates the Lazer update signing key on every Lazer contract that one
 * governance authority governs: it adds the new signer and, optionally,
 * schedules the current signer to expire.
 *
 * Two ways to send the governance actions:
 * - Default: one multisig proposal from `--vault`.
 * - `--direct`: Wormhole messages that `--emitter` posts itself, with no
 *   proposal. Some testnet contracts take governance from the ops key this way.
 *
 * A Lazer signing key has three on-chain forms, and each ecosystem stores one or
 * more of them:
 * - EVM address (20 bytes): EVM contracts, Solana `trusted_ecdsa_signers`.
 * - ed25519 public key (32 bytes): Solana `trusted_signers`, Cardano.
 * - compressed secp256k1 public key (33 bytes, hex): Sui, IOTA, Stellar.
 *
 * Every contract whose key form was not passed is skipped, and the skip is
 * printed. EVM, Sui, IOTA, Stellar and Cardano get a Wormhole governance
 * payload. Solana gets a direct instruction, signed by the vault authority,
 * which is the program's `top_authority` on mainnet.
 *
 * Before building actions, the script reads who governs each contract: the
 * Wormhole emitter its executor or state accepts, or Solana's `top_authority`.
 * A contract the chosen authority does not govern is left out and listed at
 * the end, since its action would fail when it executes.
 *
 * The current signer only gets a new expiry where it is trusted today. On most
 * contracts an update for an unknown signer adds it, so the script checks first.
 */

import { ECDH } from "node:crypto";

import type { ProposedAction } from "@pythnetwork/xc-admin-common";
import { PublicKey } from "@solana/web3.js";
import { getAddress, isAddress } from "viem";
import { publicKeyToAddress } from "viem/accounts";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";

import {
  CardanoLazerContract,
  EvmExecutorContract,
  EvmLazerContract,
  IotaLazerContract,
  SolanaLazerContract,
  StellarExecutorContract,
  StellarLazerContract,
  SuiLazerContract,
} from "../src/core/contracts";
import { loadHotWallet, WormholeEmitter } from "../src/node/utils/governance";
import { DefaultStore } from "../src/node/utils/store";

const parser = yargs(hideBin(process.argv))
  .usage(
    "Usage: $0 --expires-at <unix seconds> [--evm-signer <0x address>] " +
      "[--ed25519-signer <base58|hex>] [--secp256k1-signer <hex33>] " +
      "[--current-expires-at <unix seconds> --current-<form>-signer <key>..] " +
      "[--network mainnet|testnet|all] [--chain <id>..] [--exclude-chain <id>..] " +
      "[--direct [--emitter <base58>] [--wormhole-cluster <cluster>]] " +
      "[--ops-key-path <path> | --dry-run]",
  )
  .options({
    chain: {
      desc: "Only include contracts on these chain ids. Defaults to every chain of the network",
      type: "array",
    },
    "current-ed25519-signer": {
      desc: "Current ed25519 signer public key, base58 or hex, to schedule to expire",
      type: "string",
    },
    "current-evm-signer": {
      desc: "EVM address of the current secp256k1 signer, to schedule to expire",
      type: "string",
    },
    "current-expires-at": {
      desc: "New expiration timestamp (unix seconds) of the current signer. Required with any --current-*-signer",
      type: "number",
    },
    "current-secp256k1-signer": {
      desc: "Current 33-byte compressed secp256k1 signer public key, hex, to schedule to expire",
      type: "string",
    },
    direct: {
      default: false,
      desc: "Post Wormhole messages from --emitter instead of proposing to --vault",
      type: "boolean",
    },
    "dry-run": {
      default: false,
      desc: "Build and print every action, but do not submit anything",
      type: "boolean",
    },
    "ed25519-signer": {
      desc: "ed25519 signer public key, base58 or hex. Added to Solana (ed25519 set) and Cardano",
      type: "string",
    },
    emitter: {
      default: "opsLibxVY7Vz5eYMmSfX8cLFCFVYTtH6fr6MiifMpA7",
      desc: "With --direct: the key that posts the messages. --ops-key-path must hold it",
      type: "string",
    },
    "evm-signer": {
      desc: "EVM address of the secp256k1 signer. Added to EVM and Solana (ECDSA set)",
      type: "string",
    },
    "exclude-chain": {
      desc: "Leave out contracts on these chain ids",
      type: "array",
    },
    "expires-at": {
      desc: "Expiration timestamp (unix seconds) of the new signer. Required with any new signer",
      type: "number",
    },
    network: {
      choices: ["mainnet", "testnet", "all"] as const,
      default: "all" as "mainnet" | "testnet" | "all",
      desc: "Which contracts to include. Contracts the authority does not govern are left out",
      type: "string",
    },
    "ops-key-path": {
      desc: "Path to the ops key file: pays for the proposal, or with --direct posts the messages. Required unless --dry-run",
      type: "string",
    },
    "secp256k1-signer": {
      desc: "33-byte compressed secp256k1 signer public key, hex without 0x. Added to Sui, IOTA and Stellar. Must match --evm-signer if both are set",
      type: "string",
    },
    vault: {
      default: "mainnet-beta_FVQyHcooAtThJ83XFrNnv74BcinbRH3bRmfFamAHBfuj",
      desc: "Vault ID",
      type: "string",
    },
    "wormhole-cluster": {
      default: "devnet",
      desc: "With --direct: the Solana cluster whose Wormhole program receives the messages",
      type: "string",
    },
  });

/** EVM address of a compressed secp256k1 public key. */
function secp256k1ToEvmAddress(compressedHex: string): string {
  const uncompressed = ECDH.convertKey(
    compressedHex,
    "secp256k1",
    "hex",
    "hex",
    "uncompressed",
  ) as string;
  return publicKeyToAddress(`0x${uncompressed}`);
}

type Signers = {
  evm?: string;
  ed25519?: PublicKey;
  secp256k1?: string;
};

/** Parses one signer's key forms. `flag` is the option prefix, for errors. */
function parseSigners(
  flag: "" | "current-",
  input: {
    evm: string | undefined;
    ed25519: string | undefined;
    secp256k1: string | undefined;
  },
): Signers | undefined {
  const signers: Signers = {};
  if (input.evm !== undefined) {
    // Strict isAddress rejects a mixed-case address with a bad checksum, which
    // getAddress alone would silently re-checksum.
    if (!isAddress(input.evm)) {
      throw new Error(
        `--${flag}evm-signer ${input.evm} is not a valid address (bad format or checksum)`,
      );
    }
    signers.evm = getAddress(input.evm);
  }
  if (input.ed25519 !== undefined) {
    const hex = input.ed25519.replace(/^0x/, "");
    signers.ed25519 = /^[0-9a-fA-F]{64}$/.test(hex)
      ? new PublicKey(Buffer.from(hex, "hex"))
      : new PublicKey(input.ed25519);
  }
  if (input.secp256k1 !== undefined) {
    const key = input.secp256k1.replace(/^0x/, "").toLowerCase();
    if (!/^0[23][0-9a-f]{64}$/.test(key)) {
      throw new Error(
        `--${flag}secp256k1-signer must be a 33-byte compressed key: 02 or 03 followed by 64 hex chars`,
      );
    }
    const derived = secp256k1ToEvmAddress(key);
    console.log(`--${flag}secp256k1-signer has EVM address ${derived}`);
    if (signers.evm !== undefined && derived !== signers.evm) {
      throw new Error(
        `--${flag}secp256k1-signer has EVM address ${derived}, which is not --${flag}evm-signer ${signers.evm}`,
      );
    }
    signers.secp256k1 = key;
    // The secp256k1 key implies the EVM address, so EVM chains and the Solana
    // ECDSA set get the signer without the EVM flag.
    signers.evm ??= derived;
  }
  if (
    signers.evm === undefined &&
    signers.ed25519 === undefined &&
    signers.secp256k1 === undefined
  ) {
    return undefined;
  }
  return signers;
}

/** Checks an expiry flag: required when its signer is set, and in the future. */
function parseExpiry(
  flag: string,
  value: number | undefined,
): bigint | undefined {
  if (value === undefined) return undefined;
  if (value < Date.now() / 1000) {
    throw new Error(`--${flag} must be in the future`);
  }
  return BigInt(value);
}

/**
 * One signer update applied to every contract: the key forms, their new
 * expiry, and whether to skip contracts that do not trust the key today.
 */
type SignerUpdate = {
  label: string;
  signers: Signers;
  expiresAt: bigint;
  onlyWhereTrusted: boolean;
};

type LazerContract = (typeof DefaultStore.lazer_contracts)[string];

/** Wormhole chain id of Solana, where the vault and the ops key emit from. */
const SOLANA_WORMHOLE_CHAIN = 1;

/**
 * Who can govern the contract: `<chain>/<emitter hex>` for a contract that takes
 * Wormhole governance, or the `top_authority` in base58 for Solana.
 */
async function getGovernor(contract: LazerContract): Promise<string> {
  const emitter = (chain: number, address: string) =>
    `${chain.toString()}/${address.replace(/^0x/, "").toLowerCase()}`;
  if (contract instanceof EvmLazerContract) {
    const source = await new EvmExecutorContract(
      contract.chain,
      await contract.getOwner(),
    ).getGovernanceDataSource();
    return emitter(source.emitterChain, source.emitterAddress);
  }
  if (contract instanceof StellarLazerContract) {
    const config = await new StellarExecutorContract(
      contract.chain,
      await contract.getExecutor(),
    ).getConfig();
    return emitter(config.ownerEmitterChain, config.ownerEmitterAddress);
  }
  if (
    contract instanceof SuiLazerContract ||
    contract instanceof IotaLazerContract
  ) {
    // The two methods take their own chain's client type.
    const info =
      contract instanceof SuiLazerContract
        ? await contract.chain.getStateGovernanceInfo(
            contract.chain.getProvider(),
            contract.stateId,
          )
        : await contract.chain.getStateGovernanceInfo(
            contract.chain.getProvider(),
            contract.stateId,
          );
    return emitter(info.emitterChain, info.emitterAddress);
  }
  if (contract instanceof CardanoLazerContract) {
    const source = await contract.getGovernanceDataSource();
    return emitter(source.emitterChain, source.emitterAddress);
  }
  if (contract instanceof SolanaLazerContract) {
    return await contract.getTopAuthority();
  }
  throw new Error("unsupported contract type");
}

const sameHex = (a: string, b: string) =>
  a.replace(/^0x/, "").toLowerCase() === b.replace(/^0x/, "").toLowerCase();

/** Whether the contract trusts the key today, in the form it stores. */
async function isTrusted(
  contract: LazerContract,
  form: "evm" | "ed25519" | "secp256k1",
  key: string,
): Promise<boolean> {
  if (contract instanceof EvmLazerContract) {
    return (await contract
      .getContract()
      .methods.isValidSigner(key)
      .call()) as boolean;
  }
  if (contract instanceof SolanaLazerContract) {
    return form === "ed25519"
      ? (await contract.getTrustedSigners()).some(
          (signer) => signer.publicKey === key,
        )
      : (await contract.getTrustedEcdsaSigners()).some((signer) =>
          sameHex(signer.address, key),
        );
  }
  // Cardano, Sui, IOTA and Stellar return hex public keys.
  return (await contract.getTrustedSigners()).some((signer) =>
    sameHex(signer.publicKey, key),
  );
}

/**
 * Build the actions that apply one signer update to one contract. Returns the
 * actions and a line per action (or per skipped key form) for the log.
 */
async function buildActions(
  contract: LazerContract,
  update: SignerUpdate,
  vaultAuthority: PublicKey,
): Promise<{ actions: ProposedAction[]; notes: string[] }> {
  const actions: ProposedAction[] = [];
  const notes: string[] = [];
  const { signers, expiresAt, label } = update;

  /**
   * Runs `add` for one key form, unless the flag is missing or, for an update
   * that only touches trusted keys, the contract does not trust the key.
   */
  const forKey = async <K>(
    form: "evm" | "ed25519" | "secp256k1",
    key: K | undefined,
    display: (key: K) => string,
    add: (
      key: K,
    ) =>
      | Promise<{ action: ProposedAction; note: string }>
      | { action: ProposedAction; note: string },
  ) => {
    if (key === undefined) {
      notes.push(`${label}: skipped, needs its ${form} key`);
      return;
    }
    if (
      update.onlyWhereTrusted &&
      !(await isTrusted(contract, form, display(key)))
    ) {
      notes.push(`${label}: skipped, ${display(key)} is not trusted here`);
      return;
    }
    const { action, note } = await add(key);
    actions.push(action);
    notes.push(`${label}: ${note}, expires at ${expiresAt.toString()}`);
  };

  if (contract instanceof EvmLazerContract) {
    await forKey(
      "evm",
      signers.evm,
      (key) => key,
      async (key) => ({
        action: {
          payload: await contract.generateUpdateTrustedSignerPayload(
            key,
            Number(expiresAt),
          ),
        },
        note: `executor payload updateTrustedSigner(${key})`,
      }),
    );
  } else if (contract instanceof SolanaLazerContract) {
    await forKey(
      "ed25519",
      signers.ed25519,
      (key) => key.toBase58(),
      async (key) => ({
        action: {
          instruction: contract.buildUpdateTrustedSignerInstruction(
            vaultAuthority,
            key,
            expiresAt,
          ),
        },
        note: `instruction update(${key.toBase58()})`,
      }),
    );
    await forKey(
      "evm",
      signers.evm,
      (key) => key,
      async (key) => ({
        action: {
          instruction: contract.buildUpdateTrustedEcdsaSignerInstruction(
            vaultAuthority,
            key,
            expiresAt,
          ),
        },
        note: `instruction update_ecdsa_signer(${key})`,
      }),
    );
  } else if (contract instanceof CardanoLazerContract) {
    await forKey(
      "ed25519",
      signers.ed25519,
      (key) => key.toBuffer().toString("hex"),
      (key) => {
        const hex = key.toBuffer().toString("hex");
        return {
          action: {
            payload: contract.generateUpdateTrustedSignerPayload(
              hex,
              expiresAt,
            ),
          },
          note: `payload UpdateTrustedSigner256Bit(${hex})`,
        };
      },
    );
  } else if (
    contract instanceof SuiLazerContract ||
    contract instanceof IotaLazerContract
  ) {
    await forKey(
      "secp256k1",
      signers.secp256k1,
      (key) => key,
      (key) => ({
        action: {
          payload: contract.chain.generateGovernanceUpdateTrustedSignerPayload(
            key,
            expiresAt,
          ),
        },
        note: `payload UpdateTrustedSigner264Bit(${key})`,
      }),
    );
  } else if (contract instanceof StellarLazerContract) {
    await forKey(
      "secp256k1",
      signers.secp256k1,
      (key) => key,
      async (key) => ({
        action: {
          payload: await contract.generateUpdateTrustedSignerPayload(
            key,
            expiresAt,
          ),
        },
        note: `executor payload update_trusted_signer(${key})`,
      }),
    );
  } else {
    notes.push("skipped: unsupported contract type");
  }
  return { actions, notes };
}

async function main() {
  const argv = await parser.argv;

  if (!argv["dry-run"] && argv["ops-key-path"] === undefined) {
    throw new Error("Pass --ops-key-path, or --dry-run to only print actions");
  }

  const updates: SignerUpdate[] = [];
  const newSigners = parseSigners("", {
    ed25519: argv["ed25519-signer"],
    evm: argv["evm-signer"],
    secp256k1: argv["secp256k1-signer"],
  });
  const newExpiry = parseExpiry("expires-at", argv["expires-at"]);
  if (newSigners !== undefined) {
    if (newExpiry === undefined) {
      throw new Error("Pass --expires-at for the new signer");
    }
    updates.push({
      expiresAt: newExpiry,
      label: "new signer",
      onlyWhereTrusted: false,
      signers: newSigners,
    });
  }
  const currentSigners = parseSigners("current-", {
    ed25519: argv["current-ed25519-signer"],
    evm: argv["current-evm-signer"],
    secp256k1: argv["current-secp256k1-signer"],
  });
  const currentExpiry = parseExpiry(
    "current-expires-at",
    argv["current-expires-at"],
  );
  if (currentSigners !== undefined) {
    if (currentExpiry === undefined) {
      throw new Error("Pass --current-expires-at for the current signer");
    }
    updates.push({
      expiresAt: currentExpiry,
      label: "current signer",
      onlyWhereTrusted: true,
      signers: currentSigners,
    });
  }
  if (updates.length === 0) {
    throw new Error("Pass at least one new or current signer key");
  }

  const chainFilter = argv.chain?.map(String);
  const excluded = new Set(argv["exclude-chain"]?.map(String) ?? []);

  // The authority whose actions the contracts must accept, in the forms
  // getGovernor returns. Solana instructions need the vault authority as
  // signer, so a direct emitter never governs a Solana program.
  let authority: PublicKey;
  let vault: (typeof DefaultStore.vaults)[string] | undefined;
  if (argv.direct) {
    authority = new PublicKey(argv.emitter);
    console.log(
      `Direct messages from ${authority.toBase58()} on ${argv["wormhole-cluster"]}`,
    );
  } else {
    vault = DefaultStore.vaults[argv.vault];
    if (!vault) {
      throw new Error(`Vault with ID '${argv.vault}' does not exist.`);
    }
    authority = vault.getEmitter();
    console.log(`Vault ${vault.getId()}, authority ${authority.toBase58()}`);
  }
  const governors = new Set([
    `${SOLANA_WORMHOLE_CHAIN.toString()}/${authority.toBuffer().toString("hex")}`,
  ]);
  if (!argv.direct) governors.add(authority.toBase58());

  const contracts = Object.values(DefaultStore.lazer_contracts).filter(
    (contract) =>
      (argv.network === "all" ||
        contract.chain.isMainnet() === (argv.network === "mainnet")) &&
      !excluded.has(contract.chain.getId()) &&
      (chainFilter === undefined ||
        chainFilter.includes(contract.chain.getId())),
  );
  if (chainFilter !== undefined) {
    const found = new Set(contracts.map((c) => c.chain.getId()));
    const missing = chainFilter.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw new Error(`No Lazer contract on chain(s): ${missing.join(", ")}`);
    }
  }

  const actions: ProposedAction[] = [];
  const failed: string[] = [];
  const notGoverned: string[] = [];
  for (const contract of contracts) {
    console.log(`\n${contract.getId()}`);
    try {
      const governor = await getGovernor(contract);
      if (!governors.has(governor)) {
        notGoverned.push(`${contract.getId()} (governed by ${governor})`);
        console.log(`  skipped: governed by ${governor}, not this authority`);
        continue;
      }
      for (const update of updates) {
        const built = await buildActions(contract, update, authority);
        actions.push(...built.actions);
        for (const note of built.notes) console.log(`  ${note}`);
      }
    } catch (error) {
      failed.push(contract.getId());
      console.error(`  failed: ${String(error)}`);
    }
  }

  // A partial run would leave chains without the update, so stop.
  if (failed.length > 0) {
    throw new Error(
      `Could not build actions for ${failed.length.toString()} contract(s): ${failed.join(", ")}. Fix the cause or leave them out with --exclude-chain`,
    );
  }
  if (notGoverned.length > 0) {
    console.log(
      `\nLeft out ${notGoverned.length.toString()} contract(s) this authority does not govern:`,
    );
    for (const line of notGoverned) console.log(`  ${line}`);
  }
  if (actions.length === 0) {
    throw new Error("No actions to submit");
  }

  console.log(`\n${actions.length.toString()} action(s) in total`);
  if (argv["dry-run"]) {
    console.log("Dry run, nothing was submitted");
    return;
  }

  const wallet = loadHotWallet(argv["ops-key-path"] as string);
  console.log("Using wallet", wallet.publicKey.toBase58());
  if (argv.direct) {
    if (!wallet.publicKey.equals(authority)) {
      throw new Error(
        `--ops-key-path holds ${wallet.publicKey.toBase58()}, not --emitter ${authority.toBase58()}`,
      );
    }
    const emitter = new WormholeEmitter(argv["wormhole-cluster"], wallet);
    for (const action of actions) {
      if (!("payload" in action)) {
        throw new Error("A direct emitter can only send Wormhole payloads");
      }
      const message = await emitter.sendMessage(action.payload);
      console.log(
        `Posted message, emitter ${message.emitter.toBase58()} sequence ${message.sequenceNumber.toString()}`,
      );
    }
    return;
  }
  if (vault === undefined) throw new Error("No vault to propose to");
  vault.connect(wallet);
  const proposal = await vault.proposeActions(actions);
  console.log("Proposal address", proposal.address.toBase58());
}

await main();

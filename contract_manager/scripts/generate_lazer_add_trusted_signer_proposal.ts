/** biome-ignore-all lint/suspicious/noConsole: this is a CLI script */

/**
 * Proposes one multisig proposal that rotates the Lazer update signing key on
 * every Lazer contract the vault governs: it adds the new signer and,
 * optionally, schedules the current signer to expire.
 *
 * A Lazer signing key has three on-chain forms, and each ecosystem stores one or
 * more of them:
 * - compressed secp256k1 public key (33 bytes, hex): Sui, IOTA, Stellar.
 * - EVM address (20 bytes), derived from the secp256k1 key: EVM contracts,
 *   Solana `trusted_ecdsa_signers`.
 * - ed25519 public key (32 bytes): Solana `trusted_signers`, Cardano.
 *
 * Every contract whose key form was not passed is skipped, and the skip is
 * printed. EVM, Sui, IOTA, Stellar and Cardano get a Wormhole governance
 * payload. Solana gets a direct instruction, signed by the vault authority,
 * which is the program's `top_authority` on mainnet.
 *
 * Before building actions, the script reads who governs each contract: the
 * Wormhole emitter its executor or state accepts, or Solana's `top_authority`.
 * A contract the vault does not govern is left out and listed at the end,
 * since its action would fail when the proposal executes.
 *
 * The current signer gets its new expiry on every contract. Where it is not
 * trusted today, the update adds it, and the script says so.
 *
 * The script also lists every contract's trusted signers, and calls out the
 * keys that are neither the new nor the current signer passed to the run, such
 * as test keys left on a testnet.
 */

import type { ProposedAction } from "@pythnetwork/xc-admin-common";
import { PublicKey } from "@solana/web3.js";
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
import { loadHotWallet } from "../src/node/utils/governance";
import { DefaultStore } from "../src/node/utils/store";
import {
  parseEd25519Key,
  parseSecp256k1Key,
  secp256k1ToEvmAddress,
} from "./lazer_signer_keys";

const parser = yargs(hideBin(process.argv))
  .usage(
    "Usage: $0 --expires-at <unix seconds> " +
      "[--ed25519-signer <base58|hex>] [--secp256k1-signer <hex33>] " +
      "[--current-expires-at <unix seconds> --current-<form>-signer <key>..] " +
      "[--network mainnet|testnet|all] [--chain <id>..] [--exclude-chain <id>..] " +
      "[--ops-key-path <path> | --dry-run]",
  )
  .options({
    chain: {
      desc: "Only include contracts on these chain ids. Defaults to every chain of the network",
      type: "array",
    },
    "current-ed25519-signer": {
      desc: "Current ed25519 signer public key, base58 or hex, to schedule to expire. Added where it is not trusted",
      type: "string",
    },
    "current-expires-at": {
      desc: "New expiration timestamp (unix seconds) of the current signer. Required with any --current-*-signer",
      type: "number",
    },
    "current-secp256k1-signer": {
      desc: "Current 33-byte compressed secp256k1 signer public key, hex, to schedule to expire. Its EVM address is expired on EVM and Solana (ECDSA set). Added where it is not trusted",
      type: "string",
    },
    "dry-run": {
      default: false,
      desc: "Build and print every action, but do not submit the proposal",
      type: "boolean",
    },
    "ed25519-signer": {
      desc: "ed25519 signer public key, base58 or hex. Added to Solana (ed25519 set) and Cardano",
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
      desc: "Which contracts to include. Contracts the vault does not govern are left out",
      type: "string",
    },
    "ops-key-path": {
      desc: "Path to the ops key file that pays for the proposal. Required unless --dry-run",
      type: "string",
    },
    "secp256k1-signer": {
      desc: "33-byte compressed secp256k1 signer public key, hex without 0x. Added to Sui, IOTA and Stellar, and as its EVM address to EVM and Solana (ECDSA set)",
      type: "string",
    },
    vault: {
      default: "mainnet-beta_FVQyHcooAtThJ83XFrNnv74BcinbRH3bRmfFamAHBfuj",
      desc: "Vault ID",
      type: "string",
    },
  });

type Signers = {
  evm?: string;
  ed25519?: PublicKey;
  secp256k1?: string;
};

/** Parses one signer's key forms. `flag` is the option prefix, for errors. */
function parseSigners(
  flag: "" | "current-",
  input: {
    ed25519: string | undefined;
    secp256k1: string | undefined;
  },
): Signers | undefined {
  const signers: Signers = {};
  if (input.ed25519 !== undefined) {
    signers.ed25519 = parseEd25519Key(input.ed25519);
  }
  if (input.secp256k1 !== undefined) {
    const key = parseSecp256k1Key(`${flag}secp256k1-signer`, input.secp256k1);
    const derived = secp256k1ToEvmAddress(key);
    console.log(`--${flag}secp256k1-signer has EVM address ${derived}`);
    signers.secp256k1 = key;
    // EVM chains and the Solana ECDSA set store the key as its EVM address.
    signers.evm = derived;
  }
  if (signers.ed25519 === undefined && signers.secp256k1 === undefined) {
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
 * expiry, and whether to point out contracts where the update adds the key
 * because it is not trusted there today.
 */
type SignerUpdate = {
  label: string;
  signers: Signers;
  expiresAt: bigint;
  noteWhereAdded: boolean;
};

type LazerContract = (typeof DefaultStore.lazer_contracts)[string];

/** Wormhole chain id of Solana, where the vault's emitter lives. */
const SOLANA_WORMHOLE_CHAIN = 1;

/**
 * Who can govern the contract: `<chain>/<emitter hex>` for a contract that takes
 * Wormhole governance, the `top_authority` in base58 for Solana, or
 * `wallet <address>` for an EVM proxy still owned by a wallet.
 */
async function getGovernor(contract: LazerContract): Promise<string> {
  const emitter = (chain: number, address: string) =>
    `${chain.toString()}/${address.replace(/^0x/, "").toLowerCase()}`;
  if (contract instanceof EvmLazerContract) {
    const owner = await contract.getOwner();
    // A proxy not yet handed over to its executor is owned by a wallet, which
    // has no executor fields to read. The vault does not govern it.
    if ((await contract.chain.getWeb3().eth.getCode(owner)) === "0x") {
      return `wallet ${owner}`;
    }
    const source = await new EvmExecutorContract(
      contract.chain,
      owner,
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

/** A key as lowercase hex without `0x`, the form used to compare keys. */
const normalizeKey = (key: string) => key.replace(/^0x/, "").toLowerCase();

/**
 * Every signer the contract trusts, with the key in the form the contract
 * stores it. Solana lists its ed25519 keys in base58 and its ECDSA keys as EVM
 * addresses. `hex` is the key as lowercase hex, for comparison.
 */
async function listTrustedSigners(
  contract: LazerContract,
): Promise<{ expiresAt: bigint; hex: string; key: string }[]> {
  const fromHex = (key: string, expiresAt: bigint | number | string) => ({
    expiresAt: BigInt(expiresAt),
    hex: normalizeKey(key),
    key,
  });
  if (contract instanceof EvmLazerContract) {
    const signers = (await contract
      .getContract()
      .methods.getTrustedSigners()
      .call()) as { expiresAt: bigint | string; pubkey: string }[];
    return signers.map((s) => fromHex(s.pubkey, s.expiresAt));
  }
  if (contract instanceof SolanaLazerContract) {
    const ed25519 = (await contract.getTrustedSigners()).map((s) => ({
      expiresAt: s.expiresAt,
      hex: new PublicKey(s.publicKey).toBuffer().toString("hex"),
      key: s.publicKey,
    }));
    const ecdsa = (await contract.getTrustedEcdsaSigners()).map((s) =>
      fromHex(s.address, s.expiresAt),
    );
    return [...ed25519, ...ecdsa];
  }
  // Cardano, Sui, IOTA and Stellar return hex public keys.
  return (await contract.getTrustedSigners()).map((s) =>
    fromHex(s.publicKey, s.expiresAt),
  );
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
   * Runs `add` for one key form, unless the flag is missing. For an update
   * with `noteWhereAdded`, says when the contract does not trust the key yet.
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
      // The EVM address comes from the secp256k1 key.
      const needed = form === "evm" ? "secp256k1" : form;
      notes.push(`${label}: skipped, needs its ${needed} key`);
      return;
    }
    const added =
      update.noteWhereAdded && !(await isTrusted(contract, form, display(key)));
    const { action, note } = await add(key);
    actions.push(action);
    notes.push(
      `${label}: ${note}, expires at ${expiresAt.toString()}` +
        (added ? ` (not trusted here yet, so this adds it)` : ""),
    );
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
      noteWhereAdded: false,
      signers: newSigners,
    });
  }
  const currentSigners = parseSigners("current-", {
    ed25519: argv["current-ed25519-signer"],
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
      noteWhereAdded: true,
      signers: currentSigners,
    });
  }
  if (updates.length === 0) {
    throw new Error("Pass at least one new or current signer key");
  }

  const chainFilter = argv.chain?.map(String);
  const excluded = new Set(argv["exclude-chain"]?.map(String) ?? []);

  const vault = DefaultStore.vaults[argv.vault];
  if (!vault) {
    throw new Error(`Vault with ID '${argv.vault}' does not exist.`);
  }
  const authority = vault.getEmitter();
  console.log(`Vault ${vault.getId()}, authority ${authority.toBase58()}`);
  // The vault in the forms getGovernor returns: its Wormhole emitter, and its
  // authority as Solana's `top_authority`.
  const governors = new Set([
    `${SOLANA_WORMHOLE_CHAIN.toString()}/${authority.toBuffer().toString("hex")}`,
    authority.toBase58(),
  ]);

  const allContracts = Object.values(DefaultStore.lazer_contracts);
  const deprecated = allContracts.filter(
    (contract) => contract instanceof EvmLazerContract && contract.deprecated,
  );
  const contracts = allContracts.filter(
    (contract) =>
      !deprecated.includes(contract) &&
      (argv.network === "all" ||
        contract.chain.isMainnet() === (argv.network === "mainnet")) &&
      !excluded.has(contract.chain.getId()) &&
      (chainFilter === undefined ||
        chainFilter.includes(contract.chain.getId())),
  );
  if (deprecated.length > 0) {
    console.log(
      `Ignoring ${deprecated.length.toString()} deprecated contract(s): ${deprecated.map((c) => c.getId()).join(", ")}`,
    );
  }
  if (chainFilter !== undefined) {
    const found = new Set(contracts.map((c) => c.chain.getId()));
    const missing = chainFilter.filter((id) => !found.has(id));
    const deprecatedChains = new Set(deprecated.map((c) => c.chain.getId()));
    const deprecatedRequested = missing.filter((id) =>
      deprecatedChains.has(id),
    );
    if (deprecatedRequested.length > 0) {
      throw new Error(
        `The Lazer contract on chain(s) ${deprecatedRequested.join(", ")} is marked deprecated in the store`,
      );
    }
    if (missing.length > 0) {
      throw new Error(`No Lazer contract on chain(s): ${missing.join(", ")}`);
    }
  }

  const actions: ProposedAction[] = [];
  const failed: string[] = [];
  const notGoverned: string[] = [];
  // Every form of the keys this run passes, as lowercase hex.
  const knownKeys = new Set(
    updates.flatMap(({ signers }) =>
      [
        signers.evm,
        signers.ed25519?.toBuffer().toString("hex"),
        signers.secp256k1,
      ]
        .filter((key) => key !== undefined)
        .map(normalizeKey),
    ),
  );
  const unrecognized: string[] = [];
  const unlisted: string[] = [];
  for (const contract of contracts) {
    console.log(`\n${contract.getId()}`);
    // Listing the signers only informs; a contract that cannot list them, such
    // as an old EVM version without getTrustedSigners, does not stop the run.
    try {
      const now = BigInt(Math.floor(Date.now() / 1000));
      for (const signer of await listTrustedSigners(contract)) {
        if (knownKeys.has(signer.hex)) continue;
        const expiry = `expires at ${signer.expiresAt.toString()}${signer.expiresAt <= now ? ", expired" : ""}`;
        unrecognized.push(`${contract.getId()}: ${signer.key} (${expiry})`);
        console.log(`  unrecognized signer ${signer.key} (${expiry})`);
      }
    } catch (error) {
      unlisted.push(contract.getId());
      console.log(`  could not list the trusted signers: ${String(error)}`);
    }
    try {
      const governor = await getGovernor(contract);
      if (!governors.has(governor)) {
        notGoverned.push(`${contract.getId()} (governed by ${governor})`);
        console.log(`  skipped: governed by ${governor}, not this vault`);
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
      `\nLeft out ${notGoverned.length.toString()} contract(s) this vault does not govern:`,
    );
    for (const line of notGoverned) console.log(`  ${line}`);
  }
  if (unrecognized.length > 0) {
    console.log(
      `\n${unrecognized.length.toString()} trusted signer(s) that are neither the new nor the current signer:`,
    );
    for (const line of unrecognized) console.log(`  ${line}`);
  }
  if (unlisted.length > 0) {
    console.log(
      `\nCould not list the trusted signers of ${unlisted.length.toString()} contract(s): ${unlisted.join(", ")}`,
    );
  }
  if (actions.length === 0) {
    throw new Error("No actions to propose");
  }

  console.log(`\n${actions.length.toString()} action(s) in total`);
  if (argv["dry-run"]) {
    console.log("Dry run, no proposal was submitted");
    return;
  }

  const wallet = loadHotWallet(argv["ops-key-path"] as string);
  console.log("Using wallet", wallet.publicKey.toBase58());
  vault.connect(wallet);
  const proposal = await vault.proposeActions(actions);
  console.log("Proposal address", proposal.address.toBase58());
}

await main();

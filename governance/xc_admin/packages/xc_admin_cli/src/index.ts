import type { Idl } from "@coral-xyz/anchor";
import { BN, Program } from "@coral-xyz/anchor";
import NodeWallet from "@coral-xyz/anchor/dist/cjs/nodewallet";
import type { Wallet } from "@coral-xyz/anchor/dist/cjs/provider";
import { TOKEN_PROGRAM_ID } from "@coral-xyz/anchor/dist/cjs/utils/token";
import {
  AccountType,
  parseBaseData,
  parsePriceData,
  pythOracleProgram,
} from "@pythnetwork/client";
import type { PythCluster } from "@pythnetwork/client/lib/cluster";
import {
  getPythClusterApiUrl,
  getPythProgramKeyForCluster,
} from "@pythnetwork/client/lib/cluster";
import {
  SOLANA_LAZER_PROGRAM_ID,
  SOLANA_LAZER_STORAGE_ID,
} from "@pythnetwork/pyth-lazer-sdk";
import {
  DEFAULT_RECEIVER_PROGRAM_ID,
  getConfigPda,
  pythSolanaReceiverIdl,
} from "@pythnetwork/pyth-solana-receiver";
import {
  DEFAULT_PRIORITY_FEE_CONFIG,
  TransactionBuilder,
} from "@pythnetwork/solana-utils";
import {
  BPF_UPGRADABLE_LOADER,
  createDetermisticPriceStoreInitializePublisherInstruction,
  createPriceStoreInstruction,
  EXPRESS_RELAY_PROGRAM_ID,
  expressRelayIdl,
  fetchStakeAccounts,
  findDetermisticStakeAccountAddress,
  getMultisigCluster,
  getProposalInstructions,
  INTEGRITY_POOL_PROGRAM_ID,
  idlSetBuffer,
  integrityPoolIdl,
  isPriceStorePublisherInitialized,
  lazerIdl,
  MultisigParser,
  MultisigVault,
  PROGRAM_AUTHORITY_ESCROW,
} from "@pythnetwork/xc-admin-common";
import {
  decodeTransferInstruction,
  getAssociatedTokenAddress,
  getMint,
} from "@solana/spl-token";
import type { AccountMeta, TransactionInstruction } from "@solana/web3.js";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  StakeProgram,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import SquadsMesh from "@sqds/mesh";
import { program } from "commander";
import fs from "fs";
import { LedgerNodeWallet } from "./ledger";
import { buildTokenTransfer } from "./token_transfer";

export async function loadHotWalletOrLedger(
  wallet: string,
  lda: number,
  ldc: number,
): Promise<Wallet> {
  if (wallet === "ledger") {
    return await LedgerNodeWallet.createWallet(lda, ldc);
  } else {
    return new NodeWallet(
      Keypair.fromSecretKey(
        Uint8Array.from(JSON.parse(fs.readFileSync(wallet, "ascii"))),
      ),
    );
  }
}

async function loadVaultFromOptions(options: any): Promise<MultisigVault> {
  const wallet = await loadHotWalletOrLedger(
    options.wallet,
    options.ledgerDerivationAccount,
    options.ledgerDerivationChange,
  );
  // This is the cluster where we want to perform the action
  const cluster: PythCluster = options.cluster;
  // This is the cluster where the multisig lives that can perform actions on ^
  const multisigCluster = getMultisigCluster(cluster);
  const vault: PublicKey = new PublicKey(options.vault);

  const squad = SquadsMesh.endpoint(
    options.rpcUrlOverride ?? getPythClusterApiUrl(multisigCluster),
    wallet,
  );

  return new MultisigVault(wallet, multisigCluster, squad, vault);
}

const multisigCommand = (name: string, description: string) =>
  program
    .command(name)
    .description(description)
    .requiredOption("-c, --cluster <network>", "solana cluster to use")
    .requiredOption(
      "-w, --wallet <filepath>",
      'path to the operations key or "ledger"',
    )
    .requiredOption(
      "-v, --vault <pubkey>",
      "multisig address, all the addresses can be found in xc_admin_common/src/multisig.ts",
    )
    .option(
      "-lda, --ledger-derivation-account <number>",
      "ledger derivation account to use",
    )
    .option(
      "-ldc, --ledger-derivation-change <number>",
      "ledger derivation change to use",
    )
    .option(
      "-u, --rpc-url-override <string>",
      "RPC URL to override the default for the cluster. Make sure this is an RPC URL of the cluster where the multisig lives. For Pythnet proposals it should be a Solana Mainnet RPC URL.",
    );

program
  .name("xc_admin_cli")
  .description("CLI for interacting with Pyth's xc_admin")
  .version("0.1.0");

multisigCommand(
  "escrow-program-accept-authority",
  "Accept authority from the program authority escrow",
)
  .requiredOption(
    "-p, --program-id <pubkey>",
    "program whose authority we want to transfer",
  )
  .requiredOption(
    "-a, --current <pubkey>",
    "current authority (before the transfer)",
  )

  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const targetCluster: PythCluster = options.cluster;

    const programId: PublicKey = new PublicKey(options.programId);
    const current: PublicKey = new PublicKey(options.current);

    const programAuthorityEscrowIdl = await Program.fetchIdl(
      PROGRAM_AUTHORITY_ESCROW,
      vault.getAnchorProvider(),
    );

    const programAuthorityEscrow = new Program(
      programAuthorityEscrowIdl!,
      PROGRAM_AUTHORITY_ESCROW,
      vault.getAnchorProvider(),
    );
    const programDataAccount = PublicKey.findProgramAddressSync(
      [programId.toBuffer()],
      BPF_UPGRADABLE_LOADER,
    )[0];

    const proposalInstruction = await programAuthorityEscrow.methods
      .accept?.()
      .accounts({
        bpfUpgradableLoader: BPF_UPGRADABLE_LOADER,
        currentAuthority: current,
        newAuthority: await vault.getVaultAuthorityPDA(targetCluster),
        programAccount: programId,
        programDataAccount,
      })
      .instruction();

    if (proposalInstruction) {
      await vault.proposeInstructions(
        [proposalInstruction],
        targetCluster,
        DEFAULT_PRIORITY_FEE_CONFIG,
      );
    }
  });

multisigCommand(
  "solana-receiver-program-accept-governance-authority-transfer",
  "Accept governance authority transfer for the solana receiver program",
).action(async (options: any) => {
  const vault = await loadVaultFromOptions(options);
  const targetCluster: PythCluster = options.cluster;

  const programSolanaReceiver = new Program(
    pythSolanaReceiverIdl,
    DEFAULT_RECEIVER_PROGRAM_ID,
    vault.getAnchorProvider(),
  );

  const proposalInstruction = await programSolanaReceiver.methods
    .acceptGovernanceAuthorityTransfer()
    .accounts({
      config: getConfigPda(DEFAULT_RECEIVER_PROGRAM_ID),
      payer: await vault.getVaultAuthorityPDA(targetCluster),
    })
    .instruction();

  await vault.proposeInstructions(
    [proposalInstruction],
    targetCluster,
    DEFAULT_PRIORITY_FEE_CONFIG,
  );
});

multisigCommand(
  "solana-receiver-program-request-governance-authority-transfer",
  "Request governance authority transfer for the solana receiver program",
)
  .requiredOption(
    "-t, --target <pubkey>",
    "The new governance authority to take over. " +
      "If the target is another multisig, it will be the multisig's vault authority PDA.",
  )
  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const targetCluster: PythCluster = options.cluster;
    const target: PublicKey = new PublicKey(options.target);

    const programSolanaReceiver = new Program(
      pythSolanaReceiverIdl,
      DEFAULT_RECEIVER_PROGRAM_ID,
      vault.getAnchorProvider(),
    );

    const proposalInstruction = await programSolanaReceiver.methods
      .requestGovernanceAuthorityTransfer(target)
      .accounts({
        config: getConfigPda(DEFAULT_RECEIVER_PROGRAM_ID),
        payer: await vault.getVaultAuthorityPDA(targetCluster),
      })
      .instruction();

    await vault.proposeInstructions(
      [proposalInstruction],
      targetCluster,
      DEFAULT_PRIORITY_FEE_CONFIG,
    );
  });

multisigCommand("upgrade-program", "Upgrade a program from a buffer")
  .requiredOption(
    "-p, --program-id <pubkey>",
    "program that you want to upgrade",
  )
  .requiredOption("-b, --buffer <pubkey>", "buffer account")

  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const cluster: PythCluster = options.cluster;
    const programId: PublicKey = new PublicKey(options.programId);
    const buffer: PublicKey = new PublicKey(options.buffer);

    const programDataAccount = PublicKey.findProgramAddressSync(
      [programId.toBuffer()],
      BPF_UPGRADABLE_LOADER,
    )[0];

    // This is intruction is not in @solana/web3.js, source : https://docs.rs/solana-program/latest/src/solana_program/bpf_loader_upgradeable.rs.html#200
    const proposalInstruction: TransactionInstruction = {
      // 4-bytes instruction discriminator, got it from https://docs.rs/solana-program/latest/src/solana_program/loader_upgradeable_instruction.rs.html#104
      data: Buffer.from([3, 0, 0, 0]),
      keys: [
        { isSigner: false, isWritable: true, pubkey: programDataAccount },
        { isSigner: false, isWritable: true, pubkey: programId },
        { isSigner: false, isWritable: true, pubkey: buffer },
        { isSigner: false, isWritable: true, pubkey: vault.wallet.publicKey },
        { isSigner: false, isWritable: false, pubkey: SYSVAR_RENT_PUBKEY },
        { isSigner: false, isWritable: false, pubkey: SYSVAR_CLOCK_PUBKEY },
        {
          isSigner: true,
          isWritable: false,
          pubkey: await vault.getVaultAuthorityPDA(cluster),
        },
      ],
      programId: BPF_UPGRADABLE_LOADER,
    };

    await vault.proposeInstructions(
      [proposalInstruction],
      cluster,
      DEFAULT_PRIORITY_FEE_CONFIG,
    );
  });

multisigCommand("upgrade-idl", "Upgrade an Anchor Idl from a bufffer")
  .requiredOption(
    "-p, --program-id <pubkey>",
    "program whose idl you want to upgrade",
  )
  .requiredOption("-b, --buffer <pubkey>", "buffer account")
  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const cluster: PythCluster = options.cluster;
    const programId: PublicKey = new PublicKey(options.programId);
    const buffer: PublicKey = new PublicKey(options.buffer);

    const proposalInstruction: TransactionInstruction = await idlSetBuffer(
      programId,
      buffer,
      await vault.getVaultAuthorityPDA(cluster),
    );

    await vault.proposeInstructions(
      [proposalInstruction],
      cluster,
      DEFAULT_PRIORITY_FEE_CONFIG,
    );
  });
async function closeProgramOrBuffer(
  vault: MultisigVault,
  cluster: PythCluster,
  programDataOrBufferAccount: PublicKey,
  spill: PublicKey,
  programId?: PublicKey,
) {
  const accounts = [
    { isSigner: false, isWritable: true, pubkey: programDataOrBufferAccount },
    { isSigner: false, isWritable: true, pubkey: spill },
    {
      isSigner: true,
      isWritable: false,
      pubkey: await vault.getVaultAuthorityPDA(cluster),
    },
  ];
  if (programId) {
    accounts.push({ isSigner: false, isWritable: true, pubkey: programId });
  }

  const proposalInstruction: TransactionInstruction = {
    // 4-bytes instruction discriminator, got it from https://docs.rs/solana-program/latest/src/solana_program/loader_upgradeable_instruction.rs.html
    data: Buffer.from([5, 0, 0, 0]),
    keys: accounts,
    programId: BPF_UPGRADABLE_LOADER,
  };

  await vault.proposeInstructions(
    [proposalInstruction],
    cluster,
    DEFAULT_PRIORITY_FEE_CONFIG,
  );
}

multisigCommand(
  "close-program",
  "Close a program, retrieve the funds. WARNING : THIS WILL BRICK THE PROGRAM AND THE ACCOUNTS IT OWNS FOREVER",
)
  .requiredOption("-p, --program-id <pubkey>", "program that you want to close")
  .requiredOption("-s, --spill <pubkey>", "address to receive the funds")
  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const spill = new PublicKey(options.spill);
    const cluster: PythCluster = options.cluster;
    const programId: PublicKey = new PublicKey(options.programId);

    const programDataAccount = PublicKey.findProgramAddressSync(
      [programId.toBuffer()],
      BPF_UPGRADABLE_LOADER,
    )[0];

    await closeProgramOrBuffer(
      vault,
      cluster,
      programDataAccount,
      spill,
      programId,
    );
  });

multisigCommand("close-buffer", "Close a buffer, retrieve the funds.")
  .requiredOption("-b, --buffer <pubkey>", "buffer that you want to close")
  .requiredOption("-s, --spill <pubkey>", "address to receive the funds")
  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const spill = new PublicKey(options.spill);
    const cluster: PythCluster = options.cluster;
    const bufferAccount = new PublicKey(options.buffer);

    await closeProgramOrBuffer(vault, cluster, bufferAccount, spill);
  });

multisigCommand(
  "deactivate-stake",
  "Deactivate the delegated stake from the account",
)
  .requiredOption(
    "-d, --vote-pubkeys <comma_separated_voter_pubkeys>",
    "vote account unstake from",
  )
  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const cluster: PythCluster = options.cluster;
    const authorizedPubkey: PublicKey =
      await vault.getVaultAuthorityPDA(cluster);

    const voteAccounts: PublicKey[] = options.votePubkeys
      ? options.votePubkeys.split(",").map((m: string) => new PublicKey(m))
      : [];

    const stakeAccounts = (
      await Promise.all(
        voteAccounts.map((voteAccount: PublicKey) =>
          fetchStakeAccounts(
            new Connection(getPythClusterApiUrl(cluster)),
            authorizedPubkey,
            voteAccount,
          ),
        ),
      )
    ).flatMap((stakeAccounts, index) => {
      if (stakeAccounts.length === 0) {
        console.log(
          `Skipping vote account ${voteAccounts[index]?.toBase58()} - no stake accounts found`,
        );
      }
      return stakeAccounts;
    });

    const instructions = stakeAccounts.flatMap(
      (stakeAccount) =>
        StakeProgram.deactivate({ authorizedPubkey, stakePubkey: stakeAccount })
          .instructions,
    );

    const proposalAddresses = await vault.proposeInstructions(
      instructions,
      cluster,
      DEFAULT_PRIORITY_FEE_CONFIG,
    );

    console.log(
      "Successfully proposed at: https://proposals.pyth.network/?tab=proposals&proposal=" +
        proposalAddresses[0]?.toBase58(),
    );
  });

multisigCommand(
  "delegate-stake",
  "Delegate a stake account to the given vote account",
)
  .requiredOption("-s, --stake-account <pubkey>", "stake account to delegate")
  .requiredOption("-d, --vote-account <pubkey>", "vote account to delegate to")
  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const cluster: PythCluster = options.cluster;
    const authorizedPubkey: PublicKey =
      await vault.getVaultAuthorityPDA(cluster);

    const stakeAccount: PublicKey = new PublicKey(options.stakeAccount);
    const voteAccount: PublicKey = new PublicKey(options.voteAccount);

    const instructions = StakeProgram.delegate({
      authorizedPubkey,
      stakePubkey: stakeAccount,
      votePubkey: voteAccount,
    }).instructions;

    await vault.proposeInstructions(
      instructions,
      cluster,
      DEFAULT_PRIORITY_FEE_CONFIG,
    );
  });

async function accountExists(
  cluster: PythCluster,
  accountPubkey: PublicKey,
): Promise<boolean> {
  const connection = new Connection(getPythClusterApiUrl(cluster));
  const account = await connection.getAccountInfo(accountPubkey);
  return account !== null;
}

multisigCommand(
  "initialize-stake-accounts",
  "Initialize stake accounts and assign them to the given vote accounts",
)
  .requiredOption(
    "-d, --vote-pubkeys <comma_separated_voter_pubkeys>",
    "vote account to delegate to",
  )
  .option(
    "-a, --amount <number>",
    "Amount of stake to assign (in SOL)",
    "100000",
  )
  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const cluster: PythCluster = options.cluster;
    const authorizedPubkey: PublicKey =
      await vault.getVaultAuthorityPDA(cluster);

    const votePubkeys: PublicKey[] = options.votePubkeys
      ? options.votePubkeys.split(",").map((m: string) => new PublicKey(m))
      : [];

    const amount = Number(options.amount);

    const instructions: TransactionInstruction[] = [];

    for (const votePubkey of votePubkeys) {
      const [stakePubkey, seed] = await findDetermisticStakeAccountAddress(
        authorizedPubkey,
        votePubkey,
      );

      if (await accountExists(cluster, stakePubkey)) {
        throw new Error(
          "Stake account for validator " +
            votePubkey.toBase58() +
            " already exists, it may be already permissioned",
        );
      }

      instructions.push(
        SystemProgram.createAccountWithSeed({
          basePubkey: authorizedPubkey,
          fromPubkey: authorizedPubkey,
          lamports: amount * LAMPORTS_PER_SOL,
          newAccountPubkey: stakePubkey,
          programId: StakeProgram.programId,
          seed: seed,
          space: StakeProgram.space,
        }),
      );
      instructions.push(
        StakeProgram.initialize({
          authorized: {
            staker: authorizedPubkey,
            withdrawer: authorizedPubkey,
          },
          stakePubkey,
        }),
      );
      instructions.push(
        StakeProgram.delegate({
          authorizedPubkey,
          stakePubkey,
          votePubkey,
        }).instructions[0]!,
      );
    }

    const proposalAddresses = await vault.proposeInstructions(
      instructions,
      cluster,
      DEFAULT_PRIORITY_FEE_CONFIG,
    );

    // This should be a single proposal normally
    console.log(
      "Successfully proposed at: https://proposals.pyth.network/?tab=proposals&proposal=" +
        proposalAddresses[0]?.toBase58(),
    );
  });

multisigCommand(
  "init-price",
  "Init price (useful for changing the exponent), only to be used on unused price feeds",
)
  .requiredOption("-p, --price <pubkey>", "Price account to modify")
  .requiredOption("-e, --exponent <number>", "New exponent")
  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const cluster: PythCluster = options.cluster;
    const priceAccount: PublicKey = new PublicKey(options.price);
    const exponent = options.exponent;

    const proposalInstruction: TransactionInstruction = await pythOracleProgram(
      getPythProgramKeyForCluster(cluster),
      vault.getAnchorProvider(),
    )
      .methods.setExponent(exponent, 1)
      .accounts({
        fundingAccount: await vault.getVaultAuthorityPDA(cluster),
        priceAccount,
      })
      .instruction();
    await vault.proposeInstructions(
      [proposalInstruction],
      cluster,
      DEFAULT_PRIORITY_FEE_CONFIG,
    );
  });

multisigCommand(
  "init-price-feed-index",
  "Init price feed indexes to migrate old price feed accounts to the new index",
).action(async (options: any) => {
  const vault = await loadVaultFromOptions(options);

  const cluster: PythCluster = options.cluster;
  const oracleProgramId = getPythProgramKeyForCluster(cluster);
  const connection = new Connection(getPythClusterApiUrl(cluster));

  const allPythAccounts = await connection.getProgramAccounts(oracleProgramId);

  const pricePubkeysToInitialize = [];

  for (const account of allPythAccounts) {
    const data = account.account.data;
    const pubkey = account.pubkey;

    const base = parseBaseData(data);
    if (base?.type === AccountType.Price) {
      const parsed = parsePriceData(data);
      if (parsed.feedIndex === 0) {
        pricePubkeysToInitialize.push(pubkey);
      }
    }
  }

  // Create instructions to initialize the price feed indexes
  const oracleProgram = pythOracleProgram(
    oracleProgramId,
    vault.getAnchorProvider(),
  );

  const instructions: TransactionInstruction[] = [];
  for (const pubkey of pricePubkeysToInitialize) {
    instructions.push(
      await oracleProgram.methods
        .initPriceFeedIndex()
        .accounts({
          fundingAccount: await vault.getVaultAuthorityPDA(cluster),
          priceAccount: pubkey,
        })
        .instruction(),
    );
  }

  await vault.proposeInstructions(
    instructions,
    cluster,
    DEFAULT_PRIORITY_FEE_CONFIG,
  );
});

multisigCommand("init-price-store", "Init price store program").action(
  async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const cluster: PythCluster = options.cluster;
    const authorityKey = await vault.getVaultAuthorityPDA(cluster);
    const instruction = createPriceStoreInstruction({
      data: {
        authorityKey,
        payerKey: authorityKey,
      },
      type: "Initialize",
    });
    await vault.proposeInstructions(
      [instruction],
      cluster,
      DEFAULT_PRIORITY_FEE_CONFIG,
    );
  },
);

multisigCommand("init-price-store-buffers", "Init price store buffers").action(
  async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const cluster: PythCluster = options.cluster;
    const oracleProgramId = getPythProgramKeyForCluster(cluster);
    const connection = new Connection(getPythClusterApiUrl(cluster));
    const authorityKey = await vault.getVaultAuthorityPDA(cluster);

    const allPythAccounts =
      await connection.getProgramAccounts(oracleProgramId);

    // Storing them as string to make sure equal comparison works (for the Set)
    const allPublishers: Set<string> = new Set();

    for (const account of allPythAccounts) {
      const data = account.account.data;
      const base = parseBaseData(data);
      if (base?.type === AccountType.Price) {
        const parsed = parsePriceData(data);
        for (const component of parsed.priceComponents.slice(
          0,
          parsed.numComponentPrices,
        )) {
          allPublishers.add(component.publisher.toBase58());
        }
      }
    }

    const instructions = [];
    for (const publisherKeyBase58 of allPublishers) {
      const publisherKey = new PublicKey(publisherKeyBase58);
      if (await isPriceStorePublisherInitialized(connection, publisherKey)) {
        // Already configured.
        continue;
      }
      instructions.push(
        await createDetermisticPriceStoreInitializePublisherInstruction(
          authorityKey,
          publisherKey,
        ),
      );
    }
    await vault.proposeInstructions(
      instructions,
      cluster,
      DEFAULT_PRIORITY_FEE_CONFIG,
    );
  },
);

program
  .command("parse-transaction")
  .description("Parse a transaction sitting in the multisig")
  .requiredOption("-c, --cluster <network>", "solana cluster to use")
  .requiredOption(
    "-t, --transaction <pubkey>",
    "address of the outstanding transaction",
  )
  .action(async (options: any) => {
    const cluster = options.cluster;
    const transaction: PublicKey = new PublicKey(options.transaction);
    const squad = SquadsMesh.endpoint(
      getPythClusterApiUrl(cluster),
      new NodeWallet(new Keypair()),
    );
    const onChainInstructions = await getProposalInstructions(
      squad,
      await squad.getTransaction(new PublicKey(transaction)),
    );
    const parser = MultisigParser.fromCluster(cluster);
    const parsed = onChainInstructions.map((ix) =>
      parser.parseInstruction({
        data: ix.data as Buffer,
        keys: ix.keys as AccountMeta[],
        programId: ix.programId,
      }),
    );
    console.log(
      JSON.stringify(
        parsed,
        (_, value) => (typeof value === "bigint" ? value.toString() : value), // return everything else unchanged
        2,
      ),
    );
  });

multisigCommand("approve", "Approve a transaction sitting in the multisig")
  .requiredOption(
    "-t, --transaction <pubkey>",
    "address of the outstanding transaction",
  )
  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const transaction: PublicKey = new PublicKey(options.transaction);
    const instruction = await vault.approveProposalIx(transaction);

    const txToSend = TransactionBuilder.batchIntoLegacyTransactions(
      [instruction],
      DEFAULT_PRIORITY_FEE_CONFIG,
    );

    await vault.sendAllTransactions(txToSend);
  });

multisigCommand("propose-token-transfer", "Propose token transfer")
  .requiredOption("-a, --amount <number>", "amount in dollars")
  .requiredOption(
    "-d, --destination <pubkey>",
    "destination token account owner",
  )
  .option(
    "--allow-owner-off-curve",
    "allow a PDA to own the destination associated token account",
  )
  .option(
    "-m --mint <pubkey>",
    "mint to transfer",
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // default value is solana mainnet USDC SPL
  )
  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);

    const cluster: PythCluster = options.cluster;
    const connection = new Connection(getPythClusterApiUrl(cluster)); // from cluster
    const destination: PublicKey = new PublicKey(options.destination);
    const mint: PublicKey = new PublicKey(options.mint);
    const amount: number = options.amount;

    const mintAccount = await getMint(
      connection,
      mint,
      undefined,
      TOKEN_PROGRAM_ID,
    );
    const proposalInstruction = await buildTokenTransfer(
      mint,
      await vault.getVaultAuthorityPDA(cluster),
      destination,
      BigInt(amount) * BigInt(10) ** BigInt(mintAccount.decimals),
      options.allowOwnerOffCurve,
      connection,
    );

    const { destination: recipient } =
      decodeTransferInstruction(proposalInstruction).keys;
    process.stdout.write(
      `Destination token account: ${recipient.pubkey.toBase58()}\n`,
    );
    await vault.proposeInstructions(
      [proposalInstruction],
      cluster,
      DEFAULT_PRIORITY_FEE_CONFIG,
    );
  });

multisigCommand("propose-sol-transfer", "Propose sol transfer")
  .requiredOption("-a, --amount <number>", "amount in sol")
  .requiredOption("-d, --destination <pubkey>", "destination address")
  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);

    const cluster: PythCluster = options.cluster;
    const destination: PublicKey = new PublicKey(options.destination);
    const amount: number = options.amount;

    const proposalInstruction: TransactionInstruction = SystemProgram.transfer({
      fromPubkey: await vault.getVaultAuthorityPDA(cluster),
      lamports: amount * LAMPORTS_PER_SOL,
      toPubkey: destination,
    });

    await vault.proposeInstructions(
      [proposalInstruction],
      cluster,
      DEFAULT_PRIORITY_FEE_CONFIG,
    );
  });

multisigCommand("propose-arbitrary-payload", "Propose arbitrary payload")
  .option("-p, --payload <hex-string>", "Wormhole VAA payload")
  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);

    let payload = options.payload;
    if (payload.startsWith("0x")) {
      payload = payload.substring(2);
    }

    await vault.proposeWormholeMessage(Buffer.from(payload, "hex"));
  });

/**
 * Activate proposal, mostly useful for cleaning up draft proposals that happen when the browser wallet fails to send all transactions succesfully
 */
multisigCommand("activate", "Activate a transaction sitting in the multisig")
  .requiredOption(
    "-t, --transaction <pubkey>",
    "address of the draft transaction",
  )
  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const transaction: PublicKey = new PublicKey(options.transaction);
    const instruction = await vault.activateProposalIx(transaction);

    const txToSend = TransactionBuilder.batchIntoLegacyTransactions(
      [instruction],
      DEFAULT_PRIORITY_FEE_CONFIG,
    );

    await vault.sendAllTransactions(txToSend);
  });

multisigCommand("add-and-delete", "Change the roster of the multisig")
  .option(
    "-a, --add <comma_separated_members>",
    "addresses to add to the multisig",
  )
  .option(
    "-r, --remove <comma_separated_members>",
    "addresses to remove from the multisig",
  )
  .requiredOption(
    "-t, --target-vaults <comma_separated_vaults>",
    "the vault whose roster we want to change",
  )
  .action(async (options: any) => {
    const vault: MultisigVault = await loadVaultFromOptions(options);

    const targetVaults: PublicKey[] = options.targetVaults
      ? options.targetVaults.split(",").map((m: string) => new PublicKey(m))
      : [];

    const proposalInstructions: TransactionInstruction[] = [];

    const membersToAdd: PublicKey[] = options.add
      ? options.add.split(",").map((m: string) => new PublicKey(m))
      : [];

    for (const member of membersToAdd) {
      for (const targetVault of targetVaults) {
        proposalInstructions.push(await vault.addMemberIx(member, targetVault));
      }
    }

    const membersToRemove: PublicKey[] = options.remove
      ? options.remove.split(",").map((m: string) => new PublicKey(m))
      : [];

    for (const member of membersToRemove) {
      for (const targetVault of targetVaults) {
        proposalInstructions.push(
          await vault.removeMemberIx(member, targetVault),
        );
      }
    }

    vault.proposeInstructions(
      proposalInstructions,
      options.cluster,
      DEFAULT_PRIORITY_FEE_CONFIG,
    );
  });

/**
 * READ THIS BEFORE USING THIS COMMAND
 * This command exists because of a bug in mesh where
 * roster change proposals executed through executeInstruction don't work.
 * It is equivalent to executing proposals through the mesh UI.
 * It might not work for some types of proposals that require the crank to
 * execute them.
 * https://github.com/Squads-Protocol/squads-mpl/pull/32
 */
multisigCommand("execute-add-and-delete", "Execute a roster change proposal")
  .requiredOption("-t, --transaction <pubkey>", "address of the proposal")
  .action(async (options: any) => {
    const vault: MultisigVault = await loadVaultFromOptions(options);
    const proposal = new PublicKey(options.transaction);
    await vault.squad.executeTransaction(proposal);
  });

multisigCommand(
  "set-trusted-signer",
  "Set a trusted signer for the Lazer program",
)
  .requiredOption(
    "-s, --signer <pubkey>",
    "public key of the trusted signer to add/update",
  )
  .requiredOption(
    "-e, --expiry-time <seconds>",
    "expiry time in seconds since Unix epoch. Set to 0 to remove the signer.",
  )
  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const targetCluster: PythCluster = options.cluster;

    const trustedSigner = new PublicKey(options.signer);
    const expiryTime = new BN(options.expiryTime);

    // Create Anchor program instance
    const lazerProgram = new Program(
      lazerIdl as Idl,
      SOLANA_LAZER_PROGRAM_ID,
      vault.getAnchorProvider(),
    );

    // Use Anchor to create the instruction
    const updateInstruction = await lazerProgram.methods
      .update?.(trustedSigner, expiryTime)
      .accounts({
        storage: new PublicKey(SOLANA_LAZER_STORAGE_ID),
        topAuthority: await vault.getVaultAuthorityPDA(targetCluster),
      })
      .instruction();

    if (updateInstruction) {
      await vault.proposeInstructions(
        [updateInstruction],
        targetCluster,
        DEFAULT_PRIORITY_FEE_CONFIG,
      );
    }
  });

multisigCommand(
  "upgrade-program-and-set-trusted-ecdsa-signer",
  "Upgrade the Lazer program and set a trusted ECDSA signer",
)
  .requiredOption("-b, --buffer <pubkey>", "buffer account for the upgrade")
  .requiredOption(
    "-s, --signer <address>",
    "public address (hex) of the trusted ECDSA signer to add/update",
  )
  .requiredOption(
    "-e, --expiry-time <seconds>",
    "expiry time in seconds since Unix epoch. Set to 0 to remove the signer.",
  )
  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const targetCluster: PythCluster = options.cluster;

    const buffer: PublicKey = new PublicKey(options.buffer);
    const trustedSigner = Buffer.from(options.signer, "hex");
    const expiryTime = new BN(options.expiryTime);

    const programId = new PublicKey(SOLANA_LAZER_PROGRAM_ID);
    const programDataAccount = PublicKey.findProgramAddressSync(
      [programId.toBuffer()],
      BPF_UPGRADABLE_LOADER,
    )[0];

    // This is intruction is not in @solana/web3.js, source : https://docs.rs/solana-program/latest/src/solana_program/bpf_loader_upgradeable.rs.html#200
    const upgradeInstruction: TransactionInstruction = {
      // 4-bytes instruction discriminator, got it from https://docs.rs/solana-program/latest/src/solana_program/loader_upgradeable_instruction.rs.html#104
      data: Buffer.from([3, 0, 0, 0]),
      keys: [
        { isSigner: false, isWritable: true, pubkey: programDataAccount },
        { isSigner: false, isWritable: true, pubkey: programId },
        { isSigner: false, isWritable: true, pubkey: buffer },
        { isSigner: false, isWritable: true, pubkey: vault.wallet.publicKey },
        { isSigner: false, isWritable: false, pubkey: SYSVAR_RENT_PUBKEY },
        { isSigner: false, isWritable: false, pubkey: SYSVAR_CLOCK_PUBKEY },
        {
          isSigner: true,
          isWritable: false,
          pubkey: await vault.getVaultAuthorityPDA(targetCluster),
        },
      ],
      programId: BPF_UPGRADABLE_LOADER,
    };

    // Create Anchor program instance
    const lazerProgram = new Program(
      lazerIdl as Idl,
      programId,
      vault.getAnchorProvider(),
    );

    // Use Anchor to create the instruction
    const updateSignerInstruction = await lazerProgram.methods
      .updateEcdsaSigner?.(trustedSigner, expiryTime)
      .accounts({
        storage: new PublicKey(SOLANA_LAZER_STORAGE_ID),
        topAuthority: await vault.getVaultAuthorityPDA(targetCluster),
      })
      .instruction();

    if (updateSignerInstruction) {
      await vault.proposeInstructions(
        [upgradeInstruction, updateSignerInstruction],
        targetCluster,
        DEFAULT_PRIORITY_FEE_CONFIG,
      );
    }
  });

multisigCommand(
  "set-publisher-stake-account",
  "Set a publisher stake account for the Integrity Pool program",
)
  .requiredOption("-p, --publisher <pubkey>", "public key of the publisher")
  .requiredOption(
    "-s, --stake-account <pubkey>",
    "public key of the stake account",
  )
  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const targetCluster: PythCluster = options.cluster;

    const newStakeAccountPositionsOption = new PublicKey(options.stakeAccount);

    // Create Anchor program instance
    const integrityPoolProgram = new Program(
      integrityPoolIdl as Idl,
      INTEGRITY_POOL_PROGRAM_ID,
      vault.getAnchorProvider(),
    );

    // Use Anchor to create the instruction
    const setPublisherStakeAccountInstruction =
      await integrityPoolProgram.methods
        .setPublisherStakeAccount?.()
        .accounts({
          currentStakeAccountPositionsOption: INTEGRITY_POOL_PROGRAM_ID, // This corresponds to `None` for optional accounts in Anchor
          newStakeAccountPositionsOption,
          poolData: new PublicKey(
            "poo1zPoi5xrNzi4yk4i23oWcJrNNkDYAniBCewJY8kb",
          ),
          publisher: new PublicKey(options.publisher),
          signer: await vault.getVaultAuthorityPDA(targetCluster),
        })
        .instruction();

    if (setPublisherStakeAccountInstruction) {
      await vault.proposeInstructions(
        [setPublisherStakeAccountInstruction],
        targetCluster,
        DEFAULT_PRIORITY_FEE_CONFIG,
      );
    }
  });

multisigCommand(
  "withdraw-integrity-pool-rewards",
  "Withdraw PYTH rewards from the Integrity Pool reward custody",
)
  .requiredOption(
    "-d, --destination <pubkey>",
    "destination PYTH token account that receives the withdrawn rewards",
  )
  .option(
    "-a, --amount <amount>",
    "amount to withdraw, in raw base units (all digits). If omitted, the full reward custody balance is withdrawn.",
  )
  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const targetCluster: PythCluster = options.cluster;
    const connection = new Connection(
      options.rpcUrlOverride ?? getPythClusterApiUrl(targetCluster),
    );

    const rewardProgramAuthority =
      await vault.getVaultAuthorityPDA(targetCluster);
    const destination = new PublicKey(options.destination);

    const poolConfig = PublicKey.findProgramAddressSync(
      [Buffer.from("pool_config")],
      INTEGRITY_POOL_PROGRAM_ID,
    )[0];

    const integrityPoolProgram = new Program(
      integrityPoolIdl as Idl,
      INTEGRITY_POOL_PROGRAM_ID,
      vault.getAnchorProvider(),
    );

    // Read the reward-custody mint from the on-chain pool config so we derive
    // the custody account (and default amount) against the real configuration.
    const poolConfigData =
      (await integrityPoolProgram.account.poolConfig?.fetch(poolConfig)) as {
        pythTokenMint: PublicKey;
      };
    const pythTokenMint = new PublicKey(poolConfigData.pythTokenMint);
    const poolRewardCustody = await getAssociatedTokenAddress(
      pythTokenMint,
      poolConfig,
      true,
    );

    // Default to the full reward-custody balance when no amount is provided.
    let amount: BN;
    if (options.amount === undefined) {
      const balance =
        await connection.getTokenAccountBalance(poolRewardCustody);
      amount = new BN(balance.value.amount);
    } else {
      amount = new BN(options.amount);
    }

    const withdrawInstruction = await integrityPoolProgram.methods
      .withdraw?.(amount)
      .accounts({
        destination,
        poolRewardCustody,
        rewardProgramAuthority,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();

    if (!withdrawInstruction) {
      throw new Error("Failed to build the withdraw instruction");
    }

    // Simulate the withdraw before proposing so we never queue a proposal that
    // would fail when the multisig executes it. sigVerify is disabled because
    // the reward_program_authority signature is produced by the vault PDA only
    // at execution time.
    const { blockhash } = await connection.getLatestBlockhash();
    const message = new TransactionMessage({
      instructions: [withdrawInstruction],
      payerKey: rewardProgramAuthority,
      recentBlockhash: blockhash,
    }).compileToV0Message();
    const simulation = await connection.simulateTransaction(
      new VersionedTransaction(message),
      { replaceRecentBlockhash: true, sigVerify: false },
    );
    if (simulation.value.err) {
      console.error(simulation.value.logs?.join("\n"));
      throw new Error(
        `Withdraw simulation failed: ${JSON.stringify(simulation.value.err)}`,
      );
    }
    console.log(
      `Withdraw simulation succeeded; proposing withdraw of ${amount.toString()} base units to ${destination.toBase58()}.`,
    );

    await vault.proposeInstructions(
      [withdrawInstruction],
      targetCluster,
      DEFAULT_PRIORITY_FEE_CONFIG,
    );
  });

multisigCommand("withdraw-er-native-fees", "Withdraw Express Relay native fees")
  .requiredOption(
    "-d, --fee-receiver-admin <pubkey>",
    "destination address to receive withdrawn native fees",
  )
  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const targetCluster: PythCluster = options.cluster;
    const admin = await vault.getVaultAuthorityPDA(targetCluster);
    const feeReceiverAdmin = new PublicKey(options.feeReceiverAdmin);
    const expressRelayMetadata = PublicKey.findProgramAddressSync(
      [Buffer.from("metadata")],
      EXPRESS_RELAY_PROGRAM_ID,
    )[0];

    const expressRelayProgram = new Program(
      expressRelayIdl as Idl,
      EXPRESS_RELAY_PROGRAM_ID,
      vault.getAnchorProvider(),
    );

    const withdrawInstruction = await expressRelayProgram.methods
      .withdrawFees?.()
      .accounts({
        admin,
        expressRelayMetadata,
        feeReceiverAdmin,
      })
      .instruction();

    if (withdrawInstruction) {
      await vault.proposeInstructions(
        [withdrawInstruction],
        targetCluster,
        DEFAULT_PRIORITY_FEE_CONFIG,
      );
    }
  });

multisigCommand("withdraw-er-spl-fees", "Withdraw Express Relay SPL fees")
  .requiredOption(
    "-f, --mint-fee <pubkey>",
    "mint of the fee token to withdraw",
  )
  .requiredOption(
    "-d, --fee-receiver-admin <pubkey>",
    "destination address to receive withdrawn SPL fees",
  )
  .action(async (options: any) => {
    const vault = await loadVaultFromOptions(options);
    const targetCluster: PythCluster = options.cluster;
    const connection = new Connection(getPythClusterApiUrl(targetCluster));
    const admin = await vault.getVaultAuthorityPDA(targetCluster);
    const mintFee = new PublicKey(options.mintFee);
    const feeReceiverAdmin = new PublicKey(options.feeReceiverAdmin);
    const mintAccountInfo = await connection.getAccountInfo(mintFee);

    if (!mintAccountInfo) {
      throw new Error(`Mint account not found: ${mintFee.toBase58()}`);
    }

    const tokenProgramFee = mintAccountInfo.owner;
    const expressRelayMetadata = PublicKey.findProgramAddressSync(
      [Buffer.from("metadata")],
      EXPRESS_RELAY_PROGRAM_ID,
    )[0];
    const expressRelayFeeReceiverAta = await getAssociatedTokenAddress(
      mintFee,
      expressRelayMetadata,
      true,
      tokenProgramFee,
    );
    const feeReceiverAdminTa = await getAssociatedTokenAddress(
      mintFee,
      feeReceiverAdmin,
      true,
      tokenProgramFee,
    );

    const expressRelayProgram = new Program(
      expressRelayIdl as Idl,
      EXPRESS_RELAY_PROGRAM_ID,
      vault.getAnchorProvider(),
    );

    const withdrawSplInstruction = await expressRelayProgram.methods
      .withdrawSplFees?.()
      .accounts({
        admin,
        expressRelayFeeReceiverAta,
        expressRelayMetadata,
        feeReceiverAdminTa,
        mintFee,
        tokenProgramFee,
      })
      .instruction();

    if (withdrawSplInstruction) {
      await vault.proposeInstructions(
        [withdrawSplInstruction],
        targetCluster,
        DEFAULT_PRIORITY_FEE_CONFIG,
      );
    }
  });

program.parse();

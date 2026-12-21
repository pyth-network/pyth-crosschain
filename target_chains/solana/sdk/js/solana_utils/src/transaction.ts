/* biome-ignore-all lint/style/noNonNullAssertion: pre-existing; the builder asserts on its last transaction */
/* biome-ignore-all lint/suspicious/useAwait: pre-existing */

import type {
  Instruction,
  TransactionMessage as KitTransactionMessage,
  TransactionMessageWithBlockhashLifetime,
  TransactionMessageWithFeePayer,
  TransactionMessageWithinSizeLimit,
  V1TransactionConfig,
} from "@solana/kit";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  assertIsTransactionMessageWithinSizeLimit,
  blockhash,
  createTransactionMessage,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import type {
  AddressLookupTableAccount,
  BlockhashWithExpiryBlockHeight,
  SignatureResult,
  Signer,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  ComputeBudgetProgram,
  Connection,
  PACKET_DATA_SIZE,
  PublicKey,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";
import type { Logger } from "ts-log";
import { dummyLogger } from "ts-log";
import { buildJitoTipInstruction } from "./jito";

/**
 * If the transaction doesn't contain a `setComputeUnitLimit` instruction, the default compute budget is 200,000 units per instruction.
 */
export const DEFAULT_COMPUTE_BUDGET_UNITS = 200_000;

/**
 * The maximum size of a Solana transaction, leaving some room for the compute budget instructions.
 */
export const PACKET_DATA_SIZE_WITH_ROOM_FOR_COMPUTE_BUDGET =
  PACKET_DATA_SIZE - 52;

/**
 * The maximum number of transactions in a Jito bundle.
 */
export const JITO_BUNDLE_SIZE = 5;

/**
 * An instruction with some extra information that will be used to build transactions.
 */
export type InstructionWithEphemeralSigners = {
  /** The instruction */
  instruction: TransactionInstruction;
  /** The ephemeral signers that need to sign the transaction where this instruction will be */
  signers: Signer[];
  /** The compute units that this instruction requires, useful if greater than `DEFAULT_COMPUTE_BUDGET_UNITS`  */
  computeUnits?: number | undefined;
};

/**
 * The priority fee configuration for transactions
 */
export type PriorityFeeConfig = {
  /**
   * Price in micro-lamports per compute unit. Legacy and V0 transactions pass
   * this to `setComputeUnitPrice`. The V1 builder multiplies this price by each
   * batch's requested compute-unit limit and writes the total fee to the
   * header, rounded up to whole lamports.
   */
  computeUnitPriceMicroLamports?: number;
  /**
   * For V1, use the sum of the batch's declared `computeUnits` when positive.
   * Otherwise the limit is at least 200,000 units per instruction, capped at
   * 1,400,000 units per batch. This limit also determines the total V1 fee.
   */
  tightComputeBudget?: boolean;
  jitoTipLamports?: number;
};

export type V1PriorityFeeConfig = PriorityFeeConfig & {
  /** V1 requires an explicit loaded-account data budget. */
  loadedAccountsDataSizeLimit: number;
};

type V1Message = Extract<KitTransactionMessage, { version: 1 }> &
  TransactionMessageWithFeePayer &
  TransactionMessageWithBlockhashLifetime &
  TransactionMessageWithinSizeLimit;

type TransactionConfig = Required<
  Pick<
    V1TransactionConfig,
    "computeUnitLimit" | "loadedAccountsDataSizeLimit" | "priorityFeeLamports"
  >
>;

function getAccountRole(isSigner: boolean, isWritable: boolean): AccountRole {
  if (isSigner) {
    return isWritable
      ? AccountRole.WRITABLE_SIGNER
      : AccountRole.READONLY_SIGNER;
  }
  return isWritable ? AccountRole.WRITABLE : AccountRole.READONLY;
}

function toV1Instruction(instruction: TransactionInstruction): Instruction {
  return {
    accounts: instruction.keys.map(({ isSigner, isWritable, pubkey }) => ({
      address: address(pubkey.toBase58()),
      role: getAccountRole(isSigner, isWritable),
    })),
    data: new Uint8Array(instruction.data),
    programAddress: address(instruction.programId.toBase58()),
  };
}

// Kit 8.5 enforces this instruction count even for small V1 messages.
const MAX_V1_INSTRUCTIONS = 64;
const MAX_LOADED_ACCOUNTS_DATA_SIZE_BYTES = 64 * 1024 * 1024;
const MAX_COMPUTE_UNITS = 1_400_000;

function getV1ResourceLimits(
  instructions: TransactionInstruction[],
  computeUnits: number,
  priorityFeeConfig: V1PriorityFeeConfig,
): Omit<TransactionConfig, "priorityFeeLamports"> {
  const computeUnitLimit =
    priorityFeeConfig.tightComputeBudget && computeUnits > 0
      ? computeUnits
      : Math.max(
          Math.min(
            DEFAULT_COMPUTE_BUDGET_UNITS * instructions.length,
            MAX_COMPUTE_UNITS,
          ),
          computeUnits,
        );
  const { loadedAccountsDataSizeLimit } = priorityFeeConfig;
  if (
    !Number.isInteger(computeUnitLimit) ||
    computeUnitLimit < 1 ||
    computeUnitLimit > MAX_COMPUTE_UNITS
  ) {
    throw new RangeError("Expected a compute-unit limit between 1 and 1400000");
  }
  if (
    !Number.isInteger(loadedAccountsDataSizeLimit) ||
    loadedAccountsDataSizeLimit < 1 ||
    loadedAccountsDataSizeLimit > MAX_LOADED_ACCOUNTS_DATA_SIZE_BYTES
  ) {
    throw new RangeError(
      "Expected a positive loaded-account data limit up to 64 MiB",
    );
  }
  return { computeUnitLimit, loadedAccountsDataSizeLimit };
}

function getV1PriorityFeeLamports(
  computeUnitPriceMicroLamports: number,
  computeUnitLimit: number,
): bigint {
  if (
    !Number.isSafeInteger(computeUnitPriceMicroLamports) ||
    computeUnitPriceMicroLamports < 0
  ) {
    throw new RangeError("Expected a non-negative integer compute-unit price");
  }
  const priorityFeeLamports =
    (BigInt(computeUnitPriceMicroLamports) * BigInt(computeUnitLimit) +
      999_999n) /
    1_000_000n;
  if (priorityFeeLamports > 0xffff_ffff_ffff_ffffn) {
    throw new RangeError("Expected a u64 total priority fee");
  }
  return priorityFeeLamports;
}

/**
 * A default priority fee configuration. Using a priority fee is helpful even when you're not writing to hot accounts.
 */
export const DEFAULT_PRIORITY_FEE_CONFIG: PriorityFeeConfig = {
  computeUnitPriceMicroLamports: 50_000,
};

/**
 * Get the size of a transaction that would contain the provided array of instructions
 * This is based on {@link https://solana.com/docs/core/transactions}.
 *
 * Each transaction has the following layout :
 *
 * - A compact array of all signatures
 * - A 3-bytes message header
 * - A compact array with all the account addresses
 * - A recent blockhash
 * - A compact array of instructions
 *
 * If the transaction is a `VersionedTransaction`, it also contains an extra byte at the beginning, indicating the version and an array of `MessageAddressTableLookup` at the end.
 * After this field there is an array of indexes into the address lookup table that represents the accounts from the address lookup table used in the transaction.
 *
 * Each instruction has the following layout :
 * - One byte indicating the index of the program in the account addresses array
 * - A compact array of indices into the account addresses array, indicating which accounts are used by the instruction
 * - A compact array of serialized instruction data
 */
export function getSizeOfTransaction(
  instructions: TransactionInstruction[],
  versionedTransaction = true,
  addressLookupTable?: AddressLookupTableAccount,
): number {
  const programs = new Set<string>();
  const signers = new Set<string>();
  let accounts = new Set<string>();

  instructions.map((ix) => {
    programs.add(ix.programId.toBase58());
    accounts.add(ix.programId.toBase58());
    ix.keys.map((key) => {
      if (key.isSigner) {
        signers.add(key.pubkey.toBase58());
      }
      accounts.add(key.pubkey.toBase58());
    });
  });

  const instruction_sizes: number = instructions
    .map(
      (ix) =>
        1 +
        getSizeOfCompressedU16(ix.keys.length) +
        ix.keys.length +
        getSizeOfCompressedU16(ix.data.length) +
        ix.data.length,
    )
    .reduce((a, b) => a + b, 0);

  let numberOfAddressLookups = 0;
  if (addressLookupTable) {
    const lookupTableAddresses = new Set(
      addressLookupTable.state.addresses.map((address) => address.toBase58()),
    );
    const totalNumberOfAccounts = accounts.size;
    accounts = new Set(
      [...accounts].filter((account) => !lookupTableAddresses.has(account)),
    );
    accounts = new Set([...accounts, ...programs, ...signers]);
    numberOfAddressLookups = totalNumberOfAccounts - accounts.size; // This number is equal to the number of accounts that are in the lookup table and are neither signers nor programs
  }

  return (
    getSizeOfCompressedU16(signers.size) +
    signers.size * 64 + // array of signatures
    3 +
    getSizeOfCompressedU16(accounts.size) +
    32 * accounts.size + // array of account addresses
    32 + // recent blockhash
    getSizeOfCompressedU16(instructions.length) +
    instruction_sizes + // array of instructions
    (versionedTransaction ? 1 + getSizeOfCompressedU16(0) : 0) + // transaction version and number of address lookup tables
    (versionedTransaction && addressLookupTable ? 32 : 0) + // address lookup table address (we only support 1 address lookup table)
    (versionedTransaction && addressLookupTable ? 2 : 0) + // number of address lookup indexes
    numberOfAddressLookups // address lookup indexes
  );
}

/**
 * Get the size of n in bytes when serialized as a CompressedU16. Compact arrays use a CompactU16 to store the length of the array.
 */
export function getSizeOfCompressedU16(n: number) {
  return 1 + Number(n >= 128) + Number(n >= 16_384);
}

/**
 * Builds unsigned native V1 messages from a complete, ordered instruction list.
 * Include any account closures after the instructions that consume the updates.
 * This standalone path does not inherit or bypass receiver-specific build hooks.
 * Accounts are inlined and the caller supplies the V1 signing flow.
 *
 * The total priority fee for each batch is the micro-lamport price multiplied
 * by its requested compute limit, rounded up to lamports. Without a tight
 * budget, the estimate reserves at least 200k units per instruction up to 1.4M.
 */
export async function buildV1TransactionMessages({
  connection,
  instructions: inputs,
  payer,
  ...args
}: V1PriorityFeeConfig & {
  connection: Connection;
  instructions: readonly InstructionWithEphemeralSigners[];
  payer: PublicKey;
}): Promise<{ message: V1Message; signers: Signer[] }[]> {
  const batches: {
    computeUnits: number;
    instructions: TransactionInstruction[];
    signers: Signer[];
    tip: TransactionInstruction | undefined;
  }[] = [];
  for (const { instruction, signers, computeUnits = 0 } of inputs) {
    if (instruction.programId.equals(ComputeBudgetProgram.programId)) {
      throw new Error(
        "V1 transaction messages use header configuration instead of ComputeBudgetProgram instructions",
      );
    }
    if (
      !Number.isSafeInteger(computeUnits) ||
      computeUnits < 0 ||
      computeUnits > MAX_COMPUTE_UNITS
    ) {
      throw new RangeError("Invalid compute-unit limit for instruction");
    }
    const last = batches.at(-1);
    // Keep the existing conservative packet budget. Reserve space for the
    // native header and count the actual tip in both size and instruction limits.
    if (
      !last ||
      last.instructions.length >= MAX_V1_INSTRUCTIONS - (last.tip ? 1 : 0) ||
      last.computeUnits + computeUnits > MAX_COMPUTE_UNITS ||
      getSizeOfTransaction([
        ...last.instructions,
        instruction,
        ...(last.tip ? [last.tip] : []),
      ]) > PACKET_DATA_SIZE_WITH_ROOM_FOR_COMPUTE_BUDGET
    ) {
      batches.push({
        computeUnits,
        instructions: [instruction],
        signers: [...signers],
        tip:
          args.jitoTipLamports && batches.length % JITO_BUNDLE_SIZE === 0
            ? buildJitoTipInstruction(payer, args.jitoTipLamports)
            : undefined,
      });
    } else {
      last.instructions.push(instruction);
      last.signers.push(...signers);
      last.computeUnits += computeUnits;
    }
  }
  if (batches.length === 0) return [];
  const { blockhash: recentBlockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash({ commitment: "confirmed" });
  return batches.map(({ instructions, signers, computeUnits, tip }) => {
    const instructionsToSend = tip ? [...instructions, tip] : instructions;
    const limits = getV1ResourceLimits(instructionsToSend, computeUnits, args);
    const priorityFeeLamports = getV1PriorityFeeLamports(
      args.computeUnitPriceMicroLamports ?? 0,
      limits.computeUnitLimit,
    );
    const config: TransactionConfig = { ...limits, priorityFeeLamports };
    const message = pipe(
      createTransactionMessage({ version: 1 }),
      (transactionMessage) =>
        setTransactionMessageFeePayer(
          address(payer.toBase58()),
          transactionMessage,
        ),
      (transactionMessage) =>
        setTransactionMessageLifetimeUsingBlockhash(
          {
            blockhash: blockhash(recentBlockhash),
            lastValidBlockHeight: BigInt(lastValidBlockHeight),
          },
          transactionMessage,
        ),
      (transactionMessage) =>
        appendTransactionMessageInstructions(
          instructionsToSend.map(toV1Instruction),
          transactionMessage,
        ),
      (transactionMessage) =>
        setTransactionMessageConfig(config, transactionMessage),
    );
    assertIsTransactionMessageWithinSizeLimit(message);
    return { message, signers };
  });
}

/**
 * This class is helpful for batching instructions into transactions in an efficient way.
 * As you add instructions, it adds them to the current transaction until it's full, then it starts a new transaction.
 */
export class TransactionBuilder {
  readonly transactionInstructions: {
    instructions: TransactionInstruction[];
    signers: Signer[];
    computeUnits: number;
  }[] = [];
  readonly payer: PublicKey;
  readonly connection: Connection;
  readonly addressLookupTable: AddressLookupTableAccount | undefined;

  /** Make a new `TransactionBuilder`. It requires a `payer` to populate the `payerKey` field and a connection to populate `recentBlockhash` in the versioned transactions. */
  constructor(
    payer: PublicKey,
    connection: Connection,
    addressLookupTable?: AddressLookupTableAccount,
  ) {
    this.payer = payer;
    this.connection = connection;
    this.addressLookupTable = addressLookupTable;
  }

  /**
   * Add an `InstructionWithEphemeralSigners` to the builder.
   */
  addInstruction(args: InstructionWithEphemeralSigners) {
    const { instruction, signers, computeUnits } = args;
    if (this.transactionInstructions.length === 0) {
      this.transactionInstructions.push({
        computeUnits: computeUnits ?? 0,
        instructions: [instruction],
        signers: signers,
      });
    } else {
      const sizeWithComputeUnits = getSizeOfTransaction(
        [
          ...(this.transactionInstructions.at(-1)?.instructions ?? []),
          instruction,
          this.transactionInstructions.length % JITO_BUNDLE_SIZE === 0 // This transaction may be the first of a Jito bundle, so we leave room for a Jito tip transfer.
            ? buildJitoTipInstruction(this.payer, 1)
            : ComputeBudgetProgram.setComputeUnitPrice({
                microLamports: 1,
              }),
          ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }),
        ],
        true,
        this.addressLookupTable,
      );
      if (sizeWithComputeUnits <= PACKET_DATA_SIZE) {
        this.transactionInstructions.at(-1)?.instructions.push(instruction);
        this.transactionInstructions.at(-1)?.signers.push(...signers);
        this.transactionInstructions.at(-1)!.computeUnits += computeUnits ?? 0;
      } else
        this.transactionInstructions.push({
          computeUnits: computeUnits ?? 0,
          instructions: [instruction],
          signers: signers,
        });
    }
  }

  /**
   * Add multiple `InstructionWithEphemeralSigners` to the builder.
   */
  addInstructions(instructions: InstructionWithEphemeralSigners[]) {
    for (const { instruction, signers, computeUnits } of instructions) {
      this.addInstruction({ computeUnits, instruction, signers });
    }
  }

  /**
   * Returns all the added instructions batched into versioned transactions, plus for each transaction the ephemeral signers that need to sign it
   */
  async buildVersionedTransactions(
    args: PriorityFeeConfig,
  ): Promise<{ tx: VersionedTransaction; signers: Signer[] }[]> {
    const { blockhash } = await this.connection.getLatestBlockhash({
      commitment: "confirmed",
    });
    return this.transactionInstructions.map(
      ({ instructions, signers, computeUnits }, index) => {
        const instructionsWithComputeBudget: TransactionInstruction[] = [
          ...instructions,
        ];
        if (
          computeUnits > DEFAULT_COMPUTE_BUDGET_UNITS * instructions.length ||
          args.tightComputeBudget
        ) {
          instructionsWithComputeBudget.push(
            ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits }),
          );
        }
        if (args.computeUnitPriceMicroLamports) {
          instructionsWithComputeBudget.push(
            ComputeBudgetProgram.setComputeUnitPrice({
              microLamports: args.computeUnitPriceMicroLamports,
            }),
          );
        }
        if (args.jitoTipLamports && index % JITO_BUNDLE_SIZE === 0) {
          instructionsWithComputeBudget.push(
            buildJitoTipInstruction(this.payer, args.jitoTipLamports),
          );
        }

        // This handles an edge case where a single instruction is too big and therefore needs to be by itself without any compute budget instructions or jito tips
        const instructionsToSend: TransactionInstruction[] = [];
        for (const instruction of instructionsWithComputeBudget) {
          const sizeWithInstruction = getSizeOfTransaction(
            [...instructionsToSend, instruction],
            true,
            this.addressLookupTable,
          );
          if (sizeWithInstruction > PACKET_DATA_SIZE) {
            break;
          }
          instructionsToSend.push(instruction);
        }

        return {
          signers: signers,
          tx: new VersionedTransaction(
            new TransactionMessage({
              instructions: instructionsToSend,
              payerKey: this.payer,
              recentBlockhash: blockhash,
            }).compileToV0Message(
              this.addressLookupTable ? [this.addressLookupTable] : [],
            ),
          ),
        };
      },
    );
  }

  /**
   * Returns all the added instructions batched into transactions, plus for each transaction the ephemeral signers that need to sign it
   */
  buildLegacyTransactions(
    args: PriorityFeeConfig,
  ): { tx: Transaction; signers: Signer[] }[] {
    return this.transactionInstructions.map(
      ({ instructions, signers, computeUnits }, index) => {
        const instructionsWithComputeBudget: TransactionInstruction[] = [
          ...instructions,
        ];
        if (
          computeUnits > DEFAULT_COMPUTE_BUDGET_UNITS * instructions.length ||
          args.tightComputeBudget
        ) {
          instructionsWithComputeBudget.push(
            ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits }),
          );
        }
        if (args.computeUnitPriceMicroLamports) {
          instructionsWithComputeBudget.push(
            ComputeBudgetProgram.setComputeUnitPrice({
              microLamports: args.computeUnitPriceMicroLamports,
            }),
          );
        }
        if (args.jitoTipLamports && index % JITO_BUNDLE_SIZE === 0) {
          instructionsWithComputeBudget.push(
            buildJitoTipInstruction(this.payer, args.jitoTipLamports),
          );
        }

        // This handles an edge case where a single instruction is too big and therefore needs to be by itself without any compute budget instructions or jito tips
        const instructionsToSend: TransactionInstruction[] = [];
        for (const instruction of instructionsWithComputeBudget) {
          const sizeWithInstruction = getSizeOfTransaction(
            [...instructionsToSend, instruction],
            false,
          );
          if (sizeWithInstruction > PACKET_DATA_SIZE) {
            if (instructionsToSend.length === 0) {
              throw new Error(
                `An instruction is too big to be sent in a transaction (${sizeWithInstruction.toString()} > ${PACKET_DATA_SIZE.toString()} bytes)`,
              );
            }
            break;
          }
          instructionsToSend.push(instruction);
        }

        return {
          signers: signers,
          tx: new Transaction().add(...instructionsToSend),
        };
      },
    );
  }

  /**
   * Returns a set of transactions that contain the provided instructions in the same order and with efficient batching
   */
  static batchIntoLegacyTransactions(
    instructions: TransactionInstruction[],
    priorityFeeConfig: PriorityFeeConfig,
  ): Transaction[] {
    const transactionBuilder = new TransactionBuilder(
      PublicKey.unique(),
      new Connection("http://placeholder.placeholder"),
    ); // We only need wallet and connection for `VersionedTransaction` so we can put placeholders here
    for (const instruction of instructions) {
      transactionBuilder.addInstruction({ instruction, signers: [] });
    }
    return transactionBuilder
      .buildLegacyTransactions(priorityFeeConfig)
      .map(({ tx }) => {
        return tx;
      });
  }

  /**
   * Returns a set of versioned transactions that contain the provided instructions in the same order and with efficient batching
   */
  static async batchIntoVersionedTransactions(
    payer: PublicKey,
    connection: Connection,
    instructions: InstructionWithEphemeralSigners[],
    priorityFeeConfig: PriorityFeeConfig,
    addressLookupTable?: AddressLookupTableAccount,
  ): Promise<{ tx: VersionedTransaction; signers: Signer[] }[]> {
    const transactionBuilder = new TransactionBuilder(
      payer,
      connection,
      addressLookupTable,
    );
    transactionBuilder.addInstructions(instructions);
    return transactionBuilder.buildVersionedTransactions(priorityFeeConfig);
  }

  /**
   * Add a priority fee to a legacy transaction
   */
  static addPriorityFee(
    transaction: Transaction,
    priorityFeeConfig: PriorityFeeConfig,
  ) {
    if (priorityFeeConfig.computeUnitPriceMicroLamports) {
      transaction.add(
        ComputeBudgetProgram.setComputeUnitPrice({
          microLamports: priorityFeeConfig.computeUnitPriceMicroLamports,
        }),
      );
    }
  }
}

export const isVersionedTransaction = (
  tx: Transaction | VersionedTransaction,
): tx is VersionedTransaction => {
  return "version" in tx;
};

const TX_RETRY_INTERVAL = 500;

/**
 * Send a signed, serialized transaction and resend it every `TX_RETRY_INTERVAL` milliseconds until it is confirmed, based on https://github.com/rpcpool/optimized-txs-examples
 *
 * This function only handles bytes, so it works for every transaction version, including v1 transactions built with a more recent `@solana/web3.js`.
 *
 * @param serializedTransaction the signed transaction in its wire format
 * @param txSignature the base58 signature of the fee payer, used to track the confirmation
 * @param position the index of the transaction in its batch and the last index of the batch, used in the retry log
 * @param blockhash the blockhash used to confirm the transaction, and its last valid block height
 */
export async function sendAndConfirmSerializedTransaction(
  serializedTransaction: Uint8Array,
  txSignature: string,
  position: { index: number; lastIndex: number },
  blockhash: BlockhashWithExpiryBlockHeight,
  connection: Connection,
  maxRetries?: number,
  logger: Logger = dummyLogger,
): Promise<void> {
  // In the following section, we wait and constantly check for the transaction to be confirmed
  // and resend the transaction if it is not confirmed within a certain time interval
  // thus handling tx retries on the client side rather than relying on the RPC
  let confirmedTx: SignatureResult | null | undefined;
  let retryCount = 0;

  const confirmTransactionPromise = connection
    .confirmTransaction(
      {
        blockhash: blockhash.blockhash,
        lastValidBlockHeight: blockhash.lastValidBlockHeight,
        signature: txSignature,
      },
      "confirmed",
    )
    .then((result) => result.value);

  confirmedTx = undefined;
  while (!confirmedTx) {
    confirmedTx = await Promise.race([
      confirmTransactionPromise,
      new Promise<null>((resolve) =>
        setTimeout(() => {
          resolve(null);
        }, TX_RETRY_INTERVAL),
      ),
    ]);
    if (confirmedTx) {
      break;
    }
    if (maxRetries && maxRetries < retryCount) {
      break;
    }
    logger.debug(
      { index: position.index, retryCount, txSignature },
      `Retrying transaction ${position.index} of ${position.lastIndex} with signature ${txSignature} and retry count ${retryCount}`,
    );
    retryCount++;

    await connection.sendRawTransaction(serializedTransaction, {
      // Setting max retries to 0 as we are handling retries manually
      // Set this manually so that the default is skipped
      maxRetries: 0,
      preflightCommitment: "confirmed",
      // Skipping preflight i.e. tx simulation by RPC as we simulated the tx above
      // This allows Triton RPCs to send the transaction through multiple pathways for the fastest delivery
      skipPreflight: true,
    });
  }
  if (confirmedTx?.err) {
    throw new Error(
      `Transaction ${txSignature} has failed with error: ${JSON.stringify(
        confirmedTx.err,
      )}`,
    );
  }

  if (!confirmedTx) {
    throw new Error("Failed to land the transaction");
  }
}

/**
 * Send a set of transactions to the network based on https://github.com/rpcpool/optimized-txs-examples
 */
export async function sendTransactions(
  transactions: {
    tx: VersionedTransaction | Transaction;
    signers?: Signer[] | undefined;
  }[],
  connection: Connection,
  wallet: AnchorWallet,
  maxRetries?: number,
  logger: Logger = dummyLogger,
): Promise<string[]> {
  const blockhashResult = await connection.getLatestBlockhashAndContext({
    commitment: "confirmed",
  });

  const signatures: string[] = [];

  // Signing logic for versioned transactions is different from legacy transactions
  for (const [index, transaction] of transactions.entries()) {
    const signers = transaction.signers;
    let tx = transaction.tx;

    if (isVersionedTransaction(tx)) {
      if (signers) {
        tx.sign(signers);
      }
    } else {
      tx.feePayer = tx.feePayer ?? wallet.publicKey;
      tx.recentBlockhash = blockhashResult.value.blockhash;

      if (signers) {
        for (const signer of signers) {
          tx.partialSign(signer);
        }
      }
    }

    tx = await wallet.signTransaction(tx);

    // Get the signature of the transaction with different logic for versioned transactions
    const txSignature = bs58.encode(
      isVersionedTransaction(tx)
        ? tx.signatures[0] || new Uint8Array()
        : (tx.signature ?? new Uint8Array()),
    );

    await sendAndConfirmSerializedTransaction(
      tx.serialize(),
      txSignature,
      { index, lastIndex: transactions.length - 1 },
      blockhashResult.value,
      connection,
      maxRetries,
      logger,
    );

    signatures.push(txSignature);
  }

  return signatures;
}

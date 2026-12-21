/* biome-ignore-all lint/style/noNonNullAssertion: pre-existing; the builder asserts on its last transaction */
/* biome-ignore-all lint/suspicious/useAwait: pre-existing */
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
  /** This is the priority fee in micro lamports, it gets passed down to `setComputeUnitPrice`  */
  computeUnitPriceMicroLamports?: number;
  tightComputeBudget?: boolean;
  jitoTipLamports?: number;
};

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
  payer?: PublicKey,
): number {
  const programs = new Set<string>();
  const signers = new Set<string>();
  const accounts = new Set<string>();
  const writable = new Set<string>();

  instructions.map((ix) => {
    programs.add(ix.programId.toBase58());
    accounts.add(ix.programId.toBase58());
    ix.keys.map((key) => {
      if (versionedTransaction && addressLookupTable && key.isWritable) {
        writable.add(key.pubkey.toBase58());
      }
      if (key.isSigner) {
        signers.add(key.pubkey.toBase58());
      }
      accounts.add(key.pubkey.toBase58());
    });
  });

  // The payer is always a writable signer in a compiled transaction, even if
  // no instruction refers to it. Include it here so batching observes the
  // same wire limit as the transaction builders.
  if (payer) {
    const payerAddress = payer.toBase58();
    accounts.add(payerAddress);
    signers.add(payerAddress);
  }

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

  let lookupSize = 0;
  if (versionedTransaction && addressLookupTable) {
    let writableCount = 0;
    let readonlyCount = 0;
    for (const address of addressLookupTable.state.addresses) {
      const key = address.toBase58();
      if (programs.has(key) || signers.has(key) || !accounts.delete(key)) {
        continue;
      }
      if (writable.has(key)) {
        writableCount++;
      } else {
        readonlyCount++;
      }
    }
    // web3.js omits a table when there are no eligible accounts to load.
    if (writableCount + readonlyCount > 0) {
      lookupSize =
        32 +
        getSizeOfCompressedU16(writableCount) +
        writableCount +
        getSizeOfCompressedU16(readonlyCount) +
        readonlyCount;
    }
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
    (versionedTransaction ? 2 + lookupSize : 0) // version and compact count of zero or one lookup tables
  );
}

/**
 * Get the size of n in bytes when serialized as a CompressedU16. Compact arrays use a CompactU16 to store the length of the array.
 */
export function getSizeOfCompressedU16(n: number) {
  return 1 + Number(n >= 128) + Number(n >= 16_384);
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
  readonly maxTransactionSize: number;

  /** Make a new `TransactionBuilder`. It requires a `payer` to populate the `payerKey` field and a connection to populate `recentBlockhash` in the versioned transactions. */
  constructor(
    payer: PublicKey,
    connection: Connection,
    addressLookupTable?: AddressLookupTableAccount,
    maxTransactionSize: number = PACKET_DATA_SIZE,
  ) {
    if (
      !Number.isSafeInteger(maxTransactionSize) ||
      maxTransactionSize <= 0 ||
      maxTransactionSize > PACKET_DATA_SIZE
    ) {
      throw new RangeError(
        `maxTransactionSize must be a positive safe integer no larger than ${PACKET_DATA_SIZE.toString()}, got ${maxTransactionSize.toString()}`,
      );
    }
    this.payer = payer;
    this.connection = connection;
    this.addressLookupTable = addressLookupTable;
    this.maxTransactionSize = maxTransactionSize;
  }

  /**
   * Add an `InstructionWithEphemeralSigners` to the builder.
   */
  addInstruction(args: InstructionWithEphemeralSigners) {
    const { instruction, signers, computeUnits } = args;
    const getSizeWithOverhead = (
      instructions: TransactionInstruction[],
      batchIndex: number,
    ) =>
      getSizeOfTransaction(
        [
          ...instructions,
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }),
          ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }),
          ...(batchIndex % JITO_BUNDLE_SIZE === 0
            ? [buildJitoTipInstruction(this.payer, 1)]
            : []),
        ],
        true,
        this.addressLookupTable,
        this.payer,
      );
    const lastTransaction = this.transactionInstructions.at(-1);
    if (
      lastTransaction &&
      getSizeWithOverhead(
        [...lastTransaction.instructions, instruction],
        this.transactionInstructions.length - 1,
      ) <= this.maxTransactionSize
    ) {
      lastTransaction.instructions.push(instruction);
      lastTransaction.signers.push(...signers);
      lastTransaction.computeUnits += computeUnits ?? 0;
      return;
    }

    // A single instruction may fit without optional fees. Check the exact
    // transaction once its format and fee configuration are known.
    this.transactionInstructions.push({
      computeUnits: computeUnits ?? 0,
      instructions: [instruction],
      signers: [...signers],
    });
  }

  /**
   * Add multiple `InstructionWithEphemeralSigners` to the builder.
   */
  addInstructions(instructions: InstructionWithEphemeralSigners[]) {
    for (const { instruction, signers, computeUnits } of instructions) {
      this.addInstruction({ computeUnits, instruction, signers });
    }
  }

  private getInstructionsForBuild(
    batch: TransactionBuilder["transactionInstructions"][number],
    index: number,
    args: PriorityFeeConfig,
    versioned: boolean,
  ): TransactionInstruction[] {
    const { instructions, computeUnits } = batch;
    const result: TransactionInstruction[] = [...instructions];
    if (
      computeUnits > DEFAULT_COMPUTE_BUDGET_UNITS * instructions.length ||
      args.tightComputeBudget
    ) {
      result.push(
        ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits }),
      );
    }
    if (args.computeUnitPriceMicroLamports) {
      result.push(
        ComputeBudgetProgram.setComputeUnitPrice({
          microLamports: args.computeUnitPriceMicroLamports,
        }),
      );
    }
    if (args.jitoTipLamports && index % JITO_BUNDLE_SIZE === 0) {
      result.push(buildJitoTipInstruction(this.payer, args.jitoTipLamports));
    }

    const size = getSizeOfTransaction(
      result,
      versioned,
      this.addressLookupTable,
      this.payer,
    );
    if (size > this.maxTransactionSize) {
      throw new Error(
        `Transaction with requested fees and compute budget does not fit (${size.toString()} > ${this.maxTransactionSize.toString()} bytes)`,
      );
    }
    return result;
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
    return this.transactionInstructions.map((batch, index) => {
      const instructionsToSend = this.getInstructionsForBuild(
        batch,
        index,
        args,
        true,
      );
      return {
        signers: batch.signers,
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
    });
  }

  /**
   * Returns all the added instructions batched into transactions, plus for each transaction the ephemeral signers that need to sign it
   */
  buildLegacyTransactions(
    args: PriorityFeeConfig,
  ): { tx: Transaction; signers: Signer[] }[] {
    return this.transactionInstructions.map((batch, index) => {
      const instructionsToSend = this.getInstructionsForBuild(
        batch,
        index,
        args,
        false,
      );
      return {
        signers: batch.signers,
        tx: new Transaction().add(...instructionsToSend),
      };
    });
  }

  /**
   * Returns a set of transactions that contain the provided instructions in the same order and with efficient batching
   */
  static batchIntoLegacyTransactions(
    instructions: TransactionInstruction[],
    priorityFeeConfig: PriorityFeeConfig,
    maxTransactionSize: number = PACKET_DATA_SIZE,
  ): Transaction[] {
    const transactionBuilder = new TransactionBuilder(
      PublicKey.unique(),
      new Connection("http://placeholder.placeholder"),
      undefined,
      maxTransactionSize,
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
    maxTransactionSize: number = PACKET_DATA_SIZE,
  ): Promise<{ tx: VersionedTransaction; signers: Signer[] }[]> {
    const transactionBuilder = new TransactionBuilder(
      payer,
      connection,
      addressLookupTable,
      maxTransactionSize,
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

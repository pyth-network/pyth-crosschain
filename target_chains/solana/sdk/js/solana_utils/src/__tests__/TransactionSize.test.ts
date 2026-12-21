import crypto from "node:crypto";

// @ts-expect-error
globalThis.crypto = crypto;

import {
  compileTransaction,
  decompileTransactionMessage,
  getCompiledTransactionMessageDecoder,
} from "@solana/kit";
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";

import {
  getSizeOfCompressedU16,
  getSizeOfTransaction,
  TransactionBuilder,
} from "..";

it("Unit test compressed u16 size", () => {
  expect(getSizeOfCompressedU16(127)).toBe(1);
  expect(getSizeOfCompressedU16(128)).toBe(2);
  expect(getSizeOfCompressedU16(16_383)).toBe(2);
  expect(getSizeOfCompressedU16(16_384)).toBe(3);
});

it("Unit test for getSizeOfTransaction", () => {
  jest.setTimeout(60_000);

  const payer = new Keypair();

  const ixsToSend: TransactionInstruction[] = [];

  ixsToSend.push(
    SystemProgram.createAccount({
      fromPubkey: payer.publicKey,
      lamports: 1_000_000_000,
      newAccountPubkey: PublicKey.unique(),
      programId: SystemProgram.programId,
      space: 100,
    }),
  );

  ixsToSend.push(
    SystemProgram.createAccountWithSeed({
      basePubkey: PublicKey.unique(),
      fromPubkey: PublicKey.unique(),
      lamports: 1_000_000_000,
      newAccountPubkey: PublicKey.unique(),
      programId: SystemProgram.programId,
      seed: "seed",
      space: 100,
    }),
  );

  ixsToSend.push(
    new TransactionInstruction({
      data: Buffer.from([1, 2, 3]),
      keys: [{ isSigner: true, isWritable: true, pubkey: PublicKey.unique() }],
      programId: PublicKey.unique(),
    }),
  );

  ixsToSend.push(ComputeBudgetProgram.setComputeUnitLimit({ units: 69 }));

  ixsToSend.push(
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }),
  );

  const transaction = new Transaction();
  for (const ix of ixsToSend) {
    transaction.add(ix);
  }

  transaction.recentBlockhash = "GqdFtdM7zzWw33YyHtBNwPhyBsdYKcfm9gT47bWnbHvs"; // Mock blockhash from devnet
  transaction.feePayer = payer.publicKey;
  expect(transaction.serialize({ requireAllSignatures: false })).toHaveLength(
    getSizeOfTransaction(ixsToSend, false),
  );

  const versionedTransaction = new VersionedTransaction(
    new TransactionMessage({
      instructions: ixsToSend,
      payerKey: payer.publicKey,
      recentBlockhash: transaction.recentBlockhash,
    }).compileToV0Message(),
  );
  expect(versionedTransaction.serialize()).toHaveLength(
    getSizeOfTransaction(ixsToSend),
  );

  const addressLookupTable: AddressLookupTableAccount =
    new AddressLookupTableAccount({
      key: PublicKey.unique(),
      state: {
        addresses: [
          SystemProgram.programId,
          ComputeBudgetProgram.programId,
          ...ixsToSend.flatMap((ix) => ix.keys.map((key) => key.pubkey)),
        ],
        deactivationSlot: BigInt(0),
        lastExtendedSlot: 0,
        lastExtendedSlotStartIndex: 0,
      },
    });

  const versionedTransactionWithAlt = new VersionedTransaction(
    new TransactionMessage({
      instructions: ixsToSend,
      payerKey: payer.publicKey,
      recentBlockhash: transaction.recentBlockhash,
    }).compileToV0Message([addressLookupTable]),
  );

  expect(versionedTransactionWithAlt.serialize()).toHaveLength(
    getSizeOfTransaction(ixsToSend, true, addressLookupTable),
  );
});

it("builds an unsigned V1 message with header resource limits", async () => {
  const payer = new Keypair();
  const signer = new Keypair();
  const instruction = new TransactionInstruction({
    data: Buffer.from([1, 2, 3]),
    keys: [
      { isSigner: true, isWritable: true, pubkey: payer.publicKey },
      { isSigner: true, isWritable: false, pubkey: signer.publicKey },
      { isSigner: false, isWritable: true, pubkey: PublicKey.unique() },
    ],
    programId: PublicKey.unique(),
  });
  const connection = {
    getLatestBlockhash: async () => ({
      blockhash: "GqdFtdM7zzWw33YyHtBNwPhyBsdYKcfm9gT47bWnbHvs",
      lastValidBlockHeight: 42,
    }),
  } as unknown as Connection;
  const builder = new TransactionBuilder(payer.publicKey, connection);
  builder.addInstruction({
    computeUnits: 300_000,
    instruction,
    signers: [signer],
  });

  const [{ message, signers }] = await builder.buildV1TransactionMessages({
    computeUnitPriceMicroLamports: 50_000,
    loadedAccountsDataSizeLimit: 4_000_000,
  });
  const decoded = decompileTransactionMessage(
    getCompiledTransactionMessageDecoder().decode(
      compileTransaction(message).messageBytes,
    ),
  );

  expect(decoded.version).toBe(1);
  expect(decoded.config).toEqual({
    computeUnitLimit: 300_000,
    loadedAccountsDataSizeLimit: 4_000_000,
    priorityFeeLamports: 15_000n,
  });
  expect(decoded.instructions).toHaveLength(1);
  expect(
    decoded.instructions[0]?.accounts.map((account) => account.address),
  ).toEqual(instruction.keys.map((account) => account.pubkey.toBase58()));
  expect(Array.from(decoded.instructions[0]?.data ?? [])).toEqual([1, 2, 3]);
  expect(signers).toEqual([signer]);
});

it("uses V1's required default limit and rejects unsupported lookup tables", async () => {
  const payer = new Keypair();
  const instruction = new TransactionInstruction({
    data: Buffer.alloc(0),
    keys: [],
    programId: PublicKey.unique(),
  });
  const connection = {
    getLatestBlockhash: async () => ({
      blockhash: "GqdFtdM7zzWw33YyHtBNwPhyBsdYKcfm9gT47bWnbHvs",
      lastValidBlockHeight: 42,
    }),
  } as unknown as Connection;
  const builder = new TransactionBuilder(payer.publicKey, connection);
  builder.addInstruction({ instruction, signers: [] });

  const [{ message }] = await builder.buildV1TransactionMessages({
    loadedAccountsDataSizeLimit: 1,
  });
  expect(message.config?.computeUnitLimit).toBe(200_000);

  // The implicit 200k per instruction is capped at the transaction limit.
  const batch = new TransactionBuilder(payer.publicKey, connection);
  for (let i = 0; i < 8; i++) {
    batch.addInstruction({ instruction, signers: [] });
  }
  const [{ message: capped }] = await batch.buildV1TransactionMessages({
    computeUnitPriceMicroLamports: 1,
    loadedAccountsDataSizeLimit: 1,
  });
  expect(capped.config?.computeUnitLimit).toBe(1_400_000);
  expect(capped.config?.priorityFeeLamports).toBe(2n);

  const withLookupTable = new TransactionBuilder(
    payer.publicKey,
    connection,
    new AddressLookupTableAccount({
      key: PublicKey.unique(),
      state: {
        addresses: [],
        deactivationSlot: BigInt(0),
        lastExtendedSlot: 0,
        lastExtendedSlotStartIndex: 0,
      },
    }),
  );
  await expect(
    withLookupTable.buildV1TransactionMessages({
      loadedAccountsDataSizeLimit: 1,
    }),
  ).rejects.toThrow("address lookup tables");

  const excessiveCompute = new TransactionBuilder(payer.publicKey, connection);
  excessiveCompute.addInstruction({
    computeUnits: 1_400_001,
    instruction,
    signers: [],
  });
  await expect(
    excessiveCompute.buildV1TransactionMessages({
      loadedAccountsDataSizeLimit: 1,
      tightComputeBudget: true,
    }),
  ).rejects.toThrow("compute-unit limit");

  const withLegacyComputeBudget = new TransactionBuilder(
    payer.publicKey,
    connection,
  );
  withLegacyComputeBudget.addInstruction({
    instruction: ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }),
    signers: [],
  });
  await expect(
    withLegacyComputeBudget.buildV1TransactionMessages({
      loadedAccountsDataSizeLimit: 1,
    }),
  ).rejects.toThrow("ComputeBudgetProgram");
});

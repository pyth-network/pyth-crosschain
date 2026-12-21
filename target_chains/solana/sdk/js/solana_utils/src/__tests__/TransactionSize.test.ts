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
  buildV1TransactionMessages,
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
  const [{ message, signers }] = await buildV1TransactionMessages({
    computeUnitPriceMicroLamports: 50_000,
    connection,
    instructions: [{ computeUnits: 300_000, instruction, signers: [signer] }],
    loadedAccountsDataSizeLimit: 4_000_000,
    payer: payer.publicKey,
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

describe("V1 batching", () => {
  const payer = new Keypair().publicKey;
  const instruction = new TransactionInstruction({
    data: Buffer.alloc(0),
    keys: [],
    programId: PublicKey.unique(),
  });
  const defaults = {
    connection: {
      getLatestBlockhash: async () => ({
        blockhash: "GqdFtdM7zzWw33YyHtBNwPhyBsdYKcfm9gT47bWnbHvs",
        lastValidBlockHeight: 42,
      }),
    } as unknown as Connection,
    instructions: [{ instruction, signers: [] }],
    loadedAccountsDataSizeLimit: 1,
    payer,
  };

  it("keeps receiver subclasses from inheriting a build path that skips cleanup", () => {
    expect(TransactionBuilder.prototype).not.toHaveProperty(
      "buildV1TransactionMessages",
    );
  });

  it("reserves a slot for a Jito tip and keeps signers with their batch", async () => {
    const signer = new Keypair();
    const last = new TransactionInstruction({
      data: Buffer.of(42),
      keys: [{ isSigner: true, isWritable: false, pubkey: signer.publicKey }],
      programId: instruction.programId,
    });
    const inputs = [
      ...Array.from({ length: 64 }, () => ({ instruction, signers: [] })),
      { instruction: last, signers: [signer] },
    ];
    for (const jitoTipLamports of [0, 1]) {
      const batches = await buildV1TransactionMessages({
        ...defaults,
        instructions: inputs,
        jitoTipLamports,
      });
      expect(batches.map(({ message }) => message.instructions.length)).toEqual(
        [64, jitoTipLamports ? 2 : 1],
      );
      expect(batches[0]?.signers).toEqual([]);
      expect(batches[1]?.signers).toEqual([signer]);
      expect(batches[1]?.message.instructions.at(-1)?.data).toEqual(
        Uint8Array.of(42),
      );
    }
    expect(inputs[0]?.signers).toEqual([]);
  });

  it("reserves space for the tip and header near the packet boundary", async () => {
    const ix = new TransactionInstruction({
      ...instruction,
      data: Buffer.alloc(550),
    });
    const batches = await buildV1TransactionMessages({
      ...defaults,
      instructions: [
        { instruction: ix, signers: [] },
        { instruction: ix, signers: [] },
      ],
      jitoTipLamports: 1,
    });
    expect(batches.map(({ message }) => message.instructions.length)).toEqual([
      2, 1,
    ]);
    expect(batches[0]?.message.instructions[1]?.programAddress).toBe(
      SystemProgram.programId.toBase58(),
    );
  });

  it("prices each V1 batch using its requested compute limit", async () => {
    const input = {
      ...defaults,
      computeUnitPriceMicroLamports: 50_000,
      instructions: [{ computeUnits: 12_345, instruction, signers: [] }],
    };
    const [{ message }] = await buildV1TransactionMessages(input);
    const [{ message: tight }] = await buildV1TransactionMessages({
      ...input,
      tightComputeBudget: true,
    });

    expect(message.config?.computeUnitLimit).toBe(200_000);
    expect(message.config?.priorityFeeLamports).toBe(10_000n);
    expect(tight.config?.computeUnitLimit).toBe(12_345);
    expect(tight.config?.priorityFeeLamports).toBe(618n);
  });

  it("caps implicit compute and rounds the total priority fee up", async () => {
    const [{ message }] = await buildV1TransactionMessages(defaults);
    expect(message.config?.computeUnitLimit).toBe(200_000);
    const [{ message: capped }] = await buildV1TransactionMessages({
      ...defaults,
      computeUnitPriceMicroLamports: 1,
      instructions: Array.from({ length: 8 }, () => ({
        instruction,
        signers: [],
      })),
    });
    expect(capped.config?.computeUnitLimit).toBe(1_400_000);
    expect(capped.config?.priorityFeeLamports).toBe(2n);
  });

  it("rejects excessive resource limits, legacy compute instructions and oversized messages", async () => {
    await expect(
      buildV1TransactionMessages({
        ...defaults,
        loadedAccountsDataSizeLimit: 64 * 1024 * 1024 + 1,
      }),
    ).rejects.toThrow("loaded-account");
    await expect(
      buildV1TransactionMessages({
        ...defaults,
        instructions: [{ computeUnits: 1_400_001, instruction, signers: [] }],
        tightComputeBudget: true,
      }),
    ).rejects.toThrow("compute-unit limit");
    await expect(
      buildV1TransactionMessages({
        ...defaults,
        instructions: [
          {
            instruction: ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }),
            signers: [],
          },
        ],
      }),
    ).rejects.toThrow("ComputeBudgetProgram");
    const large = new TransactionInstruction({
      ...instruction,
      data: Buffer.alloc(5000),
    });
    await expect(
      buildV1TransactionMessages({
        ...defaults,
        instructions: [{ instruction: large, signers: [] }],
      }),
    ).rejects.toThrow(/size/i);
  });
});

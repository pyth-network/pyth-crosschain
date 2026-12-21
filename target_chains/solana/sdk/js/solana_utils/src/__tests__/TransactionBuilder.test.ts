import type { Connection } from "@solana/web3.js";
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Keypair,
  PACKET_DATA_SIZE,
  PublicKey,
  TransactionInstruction,
} from "@solana/web3.js";

import { buildJitoTipInstruction } from "../jito";
import { getSizeOfTransaction, TransactionBuilder } from "../transaction";

const MOCK_BLOCKHASH = "GqdFtdM7zzWw33YyHtBNwPhyBsdYKcfm9gT47bWnbHvs";
function createMockConnection(): Connection {
  return {
    getLatestBlockhash: async () => ({
      blockhash: MOCK_BLOCKHASH,
      lastValidBlockHeight: 100,
    }),
  } as unknown as Connection;
}

function createSizedInstruction(dataLength: number): TransactionInstruction {
  return new TransactionInstruction({
    data: Buffer.alloc(dataLength, 1),
    keys: [
      {
        isSigner: false,
        isWritable: true,
        pubkey: PublicKey.unique(),
      },
    ],
    programId: PublicKey.unique(),
  });
}

describe("TransactionBuilder maxTransactionSize", () => {
  it("defaults maxTransactionSize to PACKET_DATA_SIZE and splits instructions over 1232 bytes", async () => {
    const payer = Keypair.generate().publicKey;
    const connection = createMockConnection();
    const instructions = [
      { instruction: createSizedInstruction(600), signers: [] },
      { instruction: createSizedInstruction(600), signers: [] },
    ];

    const builder = new TransactionBuilder(payer, connection);
    expect(builder.maxTransactionSize).toBe(PACKET_DATA_SIZE);

    const versionedTxs =
      await TransactionBuilder.batchIntoVersionedTransactions(
        payer,
        connection,
        instructions,
        {},
      );
    expect(versionedTxs).toHaveLength(2);

    const legacyTxs = TransactionBuilder.batchIntoLegacyTransactions(
      instructions.map(({ instruction }) => instruction),
      {},
    );
    expect(legacyTxs).toHaveLength(2);
  });

  it("rejects limits larger than the legacy and V0 wire formats", () => {
    const payer = Keypair.generate().publicKey;
    const connection = createMockConnection();
    expect(
      () => new TransactionBuilder(payer, connection, undefined, 8192),
    ).toThrow(RangeError);
  });

  it("reports the configured maxTransactionSize when a single legacy instruction exceeds the limit", () => {
    const oversizedInstruction = createSizedInstruction(900);

    expect(() =>
      TransactionBuilder.batchIntoLegacyTransactions(
        [oversizedInstruction],
        {},
        512,
      ),
    ).toThrow(/512 bytes/);
  });

  it("includes a distinct payer when measuring batches", async () => {
    const payer = Keypair.generate().publicKey;
    const connection = createMockConnection();
    const instruction = createSizedInstruction(400);

    await expect(
      TransactionBuilder.batchIntoVersionedTransactions(
        payer,
        connection,
        [{ instruction, signers: [] }],
        {},
        undefined,
        512,
      ),
    ).rejects.toThrow(/512 bytes/);
  });

  it("serializes batches within the legacy and V0 packet limit", async () => {
    const payer = Keypair.generate().publicKey;
    const connection = createMockConnection();
    const instructions = [
      { instruction: createSizedInstruction(600), signers: [] },
      { instruction: createSizedInstruction(600), signers: [] },
    ];
    const builder = new TransactionBuilder(payer, connection);
    builder.addInstructions(instructions);

    const versioned = await builder.buildVersionedTransactions({});
    expect(versioned).toHaveLength(2);
    for (const { tx } of versioned) {
      expect(tx.serialize().length).toBeLessThanOrEqual(PACKET_DATA_SIZE);
    }

    const legacy = builder.buildLegacyTransactions({});
    expect(legacy).toHaveLength(2);
    for (const { tx } of legacy) {
      tx.feePayer = payer;
      tx.recentBlockhash = MOCK_BLOCKHASH;
      expect(
        tx.serialize({ requireAllSignatures: false, verifySignatures: false })
          .length,
      ).toBeLessThanOrEqual(PACKET_DATA_SIZE);
    }
  });

  it("builds an exact-fit single user instruction without adding a budget", async () => {
    const payer = Keypair.generate().publicKey;
    const connection = createMockConnection();
    const instruction = createSizedInstruction(450);
    const exactSize = getSizeOfTransaction(
      [instruction],
      true,
      undefined,
      payer,
    );
    const builder = new TransactionBuilder(
      payer,
      connection,
      undefined,
      exactSize,
    );

    builder.addInstruction({ instruction, signers: [] });

    const [{ tx }] = await builder.buildVersionedTransactions({});
    expect(tx.message.compiledInstructions).toHaveLength(1);
    expect(tx.serialize().length).toBeLessThanOrEqual(exactSize);
  });

  it("only discounts lookup accounts for V0 at the packet boundary", async () => {
    const payer = PublicKey.unique();
    const instruction = createSizedInstruction(300);
    instruction.keys.push(...createSizedInstruction(0).keys);
    const table = new AddressLookupTableAccount({
      key: PublicKey.unique(),
      state: {
        addresses: [
          payer,
          instruction.programId,
          ...instruction.keys.map(({ pubkey }) => pubkey),
        ],
        deactivationSlot: BigInt(0),
        lastExtendedSlot: 0,
        lastExtendedSlotStartIndex: 0,
      },
    });
    const exactSize = getSizeOfTransaction([instruction], true, table, payer);
    const builder = new TransactionBuilder(
      payer,
      createMockConnection(),
      table,
      exactSize,
    );
    builder.addInstruction({ instruction, signers: [] });
    const [{ tx }] = await builder.buildVersionedTransactions({});
    expect(tx.serialize()).toHaveLength(exactSize);
    expect(() => builder.buildLegacyTransactions({})).toThrow(/does not fit/);
  });

  it.each([
    { computeUnitPriceMicroLamports: 1 },
    { jitoTipLamports: 1 },
    { tightComputeBudget: true },
  ])("rejects a batch that cannot fit %j", async (fees) => {
    const payer = Keypair.generate().publicKey;
    const instruction = createSizedInstruction(450);
    const exactSize = getSizeOfTransaction(
      [instruction],
      true,
      undefined,
      payer,
    );
    const builder = new TransactionBuilder(
      payer,
      createMockConnection(),
      undefined,
      exactSize,
    );
    builder.addInstruction({ computeUnits: 1, instruction, signers: [] });
    await expect(builder.buildVersionedTransactions(fees)).rejects.toThrow(
      /does not fit/,
    );
    expect(() => builder.buildLegacyTransactions(fees)).toThrow(/does not fit/);
  });

  it("checks the final tip account when it differs from the one used for sizing", async () => {
    const payer = PublicKey.unique();
    const first = createSizedInstruction(50);
    const second = createSizedInstruction(50);
    const random = jest.spyOn(Math, "random").mockReturnValue(0);
    try {
      const tip = buildJitoTipInstruction(payer, 1);
      first.keys.push(...tip.keys);
      const exactSize = getSizeOfTransaction(
        [
          first,
          second,
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }),
          ComputeBudgetProgram.setComputeUnitLimit({ units: 2 }),
          tip,
        ],
        true,
        undefined,
        payer,
      );
      const builder = new TransactionBuilder(
        payer,
        createMockConnection(),
        undefined,
        exactSize,
      );
      builder.addInstructions(
        [first, second].map((instruction) => ({
          computeUnits: 1,
          instruction,
          signers: [],
        })),
      );
      const fees = {
        computeUnitPriceMicroLamports: 1,
        jitoTipLamports: 1,
        tightComputeBudget: true,
      };
      const transactions = await builder.buildVersionedTransactions(fees);
      expect(transactions.map(({ tx }) => tx.serialize().length)).toEqual([
        exactSize,
      ]);
      random.mockReturnValue(0.9);
      await expect(builder.buildVersionedTransactions(fees)).rejects.toThrow(
        /does not fit/,
      );
    } finally {
      random.mockRestore();
    }
  });

  it("rejects invalid maxTransactionSize values", () => {
    const payer = Keypair.generate().publicKey;
    const connection = createMockConnection();

    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        () => new TransactionBuilder(payer, connection, undefined, invalid),
      ).toThrow(RangeError);
    }
  });
});

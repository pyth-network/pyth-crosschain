import type { Connection } from "@solana/web3.js";
import {
  Keypair,
  PACKET_DATA_SIZE,
  PublicKey,
  TransactionInstruction,
} from "@solana/web3.js";

import { TransactionBuilder } from "../transaction";

const MOCK_BLOCKHASH = "GqdFtdM7zzWw33YyHtBNwPhyBsdYKcfm9gT47bWnbHvs";
const TX_V2_SIZE_LIMIT = 8192;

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

  it("batches instructions into a single transaction when configured for 8192-byte TxV2 limit", async () => {
    const payer = Keypair.generate().publicKey;
    const connection = createMockConnection();
    const instructions = [
      { instruction: createSizedInstruction(600), signers: [] },
      { instruction: createSizedInstruction(600), signers: [] },
      { instruction: createSizedInstruction(600), signers: [] },
    ];

    const versionedTxs =
      await TransactionBuilder.batchIntoVersionedTransactions(
        payer,
        connection,
        instructions,
        { computeUnitPriceMicroLamports: 10_000 },
        undefined,
        TX_V2_SIZE_LIMIT,
      );
    expect(versionedTxs).toHaveLength(1);
    expect(versionedTxs[0]?.tx.message.compiledInstructions.length).toBe(4);

    const legacyTxs = TransactionBuilder.batchIntoLegacyTransactions(
      instructions.map(({ instruction }) => instruction),
      {},
      TX_V2_SIZE_LIMIT,
    );
    expect(legacyTxs).toHaveLength(1);
    expect(legacyTxs[0]?.instructions).toHaveLength(3);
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

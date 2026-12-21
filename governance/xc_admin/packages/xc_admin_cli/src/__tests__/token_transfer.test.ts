import {
  getAssociatedTokenAddressSync,
  NATIVE_MINT,
  TokenOwnerOffCurveError,
} from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { buildTokenTransfer } from "../token_transfer";

const [vault] = PublicKey.findProgramAddressSync(
  [Buffer.from("vault")],
  SystemProgram.programId,
);
const [recipient] = PublicKey.findProgramAddressSync(
  [Buffer.from("recipient")],
  SystemProgram.programId,
);
const wallet = Keypair.generate().publicKey;

test("accepts a wallet owner without an opt-in", async () => {
  const ix = await buildTokenTransfer(NATIVE_MINT, vault, wallet, 1n);
  expect(ix.keys[1]?.pubkey).toEqual(
    getAssociatedTokenAddressSync(NATIVE_MINT, wallet),
  );
});

test("rejects a PDA destination by default", async () => {
  await expect(
    buildTokenTransfer(NATIVE_MINT, vault, recipient, 1n),
  ).rejects.toThrow(TokenOwnerOffCurveError);
});

test("allows a PDA destination on request and keeps the vault as transfer authority", async () => {
  const ix = await buildTokenTransfer(NATIVE_MINT, vault, recipient, 1n, true);
  expect(ix.keys[0]?.pubkey).toEqual(
    getAssociatedTokenAddressSync(NATIVE_MINT, vault, true),
  );
  expect(ix.keys[1]?.pubkey).toEqual(
    getAssociatedTokenAddressSync(NATIVE_MINT, recipient, true),
  );
  expect(ix.keys[1]?.isSigner).toBe(false);
  expect(ix.keys[2]).toMatchObject({ isSigner: true, pubkey: vault });
});

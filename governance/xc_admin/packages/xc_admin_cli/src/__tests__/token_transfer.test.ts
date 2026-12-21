import {
  AccountLayout,
  AccountState,
  getAssociatedTokenAddressSync,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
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
const ata = getAssociatedTokenAddressSync(NATIVE_MINT, recipient, true);
const getAccountInfo = jest.fn();
const connection = { getAccountInfo };

function tokenAccount(owner = recipient, state = AccountState.Initialized) {
  const data = Buffer.alloc(AccountLayout.span);
  AccountLayout.encode(
    {
      amount: 0n,
      closeAuthority: PublicKey.default,
      closeAuthorityOption: 0,
      delegate: PublicKey.default,
      delegatedAmount: 0n,
      delegateOption: 0,
      isNative: 0n,
      isNativeOption: 0,
      mint: NATIVE_MINT,
      owner,
      state,
    },
    data,
  );
  return { data, owner: TOKEN_PROGRAM_ID };
}

beforeEach(() => {
  getAccountInfo.mockReset();
});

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

test("checks the derived account for an opted-in PDA transfer", async () => {
  getAccountInfo.mockResolvedValue(tokenAccount());
  const ix = await buildTokenTransfer(
    NATIVE_MINT,
    vault,
    recipient,
    1n,
    true,
    connection,
  );
  expect(getAccountInfo).toHaveBeenCalledWith(ata);
  expect(ix.keys[1]?.pubkey).toEqual(ata);
});

test("fails with the ATA address before proposing a transfer to a missing account", async () => {
  getAccountInfo.mockResolvedValue(null);
  await expect(
    buildTokenTransfer(NATIVE_MINT, vault, recipient, 1n, true, connection),
  ).rejects.toThrow(ata.toBase58());
});

test.each([
  tokenAccount(wallet),
  tokenAccount(recipient, AccountState.Frozen),
  tokenAccount(recipient, AccountState.Uninitialized),
])("rejects an unusable or reassigned destination", async (info) => {
  getAccountInfo.mockResolvedValue(info);
  await expect(
    buildTokenTransfer(NATIVE_MINT, vault, recipient, 1n, true, connection),
  ).rejects.toThrow(ata.toBase58());
});

test("propagates RPC errors without treating the destination as absent", async () => {
  getAccountInfo.mockRejectedValue(new Error("RPC offline"));
  await expect(
    buildTokenTransfer(NATIVE_MINT, vault, recipient, 1n, true, connection),
  ).rejects.toThrow("RPC offline");
});

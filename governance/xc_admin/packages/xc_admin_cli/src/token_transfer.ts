import {
  createTransferInstruction,
  getAssociatedTokenAddress,
} from "@solana/spl-token";
import type { PublicKey } from "@solana/web3.js";

export async function buildTokenTransfer(
  mint: PublicKey,
  vaultAuthority: PublicKey,
  destination: PublicKey,
  amount: bigint,
  allowOwnerOffCurve = false,
) {
  const sourceTokenAccount = await getAssociatedTokenAddress(
    mint,
    vaultAuthority,
    true,
  );
  const destinationTokenAccount = await getAssociatedTokenAddress(
    mint,
    destination,
    allowOwnerOffCurve,
  );
  return createTransferInstruction(
    sourceTokenAccount,
    destinationTokenAccount,
    vaultAuthority,
    amount,
  );
}

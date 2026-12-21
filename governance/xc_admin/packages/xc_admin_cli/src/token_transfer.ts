import {
  createTransferInstruction,
  getAssociatedTokenAddress,
  unpackAccount,
} from "@solana/spl-token";
import type { Connection, PublicKey } from "@solana/web3.js";

export async function buildTokenTransfer(
  mint: PublicKey,
  vaultAuthority: PublicKey,
  destination: PublicKey,
  amount: bigint,
  allowOwnerOffCurve = false,
  connection?: Pick<Connection, "getAccountInfo">,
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
  if (connection && allowOwnerOffCurve) {
    const info = await connection.getAccountInfo(destinationTokenAccount);
    if (!info) {
      throw new Error(
        `Destination token account ${destinationTokenAccount.toBase58()} does not exist. Create it before proposing the transfer.`,
      );
    }
    const account = unpackAccount(destinationTokenAccount, info);
    if (
      !account.owner.equals(destination) ||
      !account.mint.equals(mint) ||
      !account.isInitialized ||
      account.isFrozen
    ) {
      throw new Error(
        `Destination token account ${destinationTokenAccount.toBase58()} cannot receive this transfer.`,
      );
    }
  }
  return createTransferInstruction(
    sourceTokenAccount,
    destinationTokenAccount,
    vaultAuthority,
    amount,
  );
}

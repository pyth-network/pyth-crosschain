/**
 * Parsers for the forms of a Lazer update signing key, shared by the Lazer
 * signer scripts.
 */

import { ECDH } from "node:crypto";

import { PublicKey } from "@solana/web3.js";
import { publicKeyToAddress } from "viem/accounts";

/**
 * Checks a 33-byte compressed secp256k1 public key and returns it as lowercase
 * hex without `0x`. `flag` names the option, for the error.
 */
export function parseSecp256k1Key(flag: string, value: string): string {
  const key = value.replace(/^0x/, "").toLowerCase();
  if (!/^0[23][0-9a-f]{64}$/.test(key)) {
    throw new Error(
      `--${flag} must be a 33-byte compressed key: 02 or 03 followed by 64 hex chars`,
    );
  }
  return key;
}

/** EVM address (checksummed) of a compressed secp256k1 public key. */
export function secp256k1ToEvmAddress(compressedHex: string): string {
  const uncompressed = ECDH.convertKey(
    compressedHex,
    "secp256k1",
    "hex",
    "hex",
    "uncompressed",
  ) as string;
  return publicKeyToAddress(`0x${uncompressed}`);
}

/** Parses an ed25519 public key given as base58 or as 32-byte hex. */
export function parseEd25519Key(value: string): PublicKey {
  const hex = value.replace(/^0x/, "");
  return /^[0-9a-fA-F]{64}$/.test(hex)
    ? new PublicKey(Buffer.from(hex, "hex"))
    : new PublicKey(value);
}

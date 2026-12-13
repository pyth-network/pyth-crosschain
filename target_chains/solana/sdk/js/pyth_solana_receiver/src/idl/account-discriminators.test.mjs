import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

const idl = JSON.parse(
  readFileSync(new URL("./pyth_solana_receiver.json", import.meta.url), "utf8"),
);
const idlTypes = readFileSync(
  new URL("./pyth_solana_receiver.ts", import.meta.url),
  "utf8",
);

const fixtures = {
  PriceUpdateV2: Buffer.from([34, 241, 35, 99, 157, 126, 244, 205]),
  TwapUpdate: Buffer.from([104, 192, 188, 72, 246, 166, 12, 81]),
};

function convertedAccountDiscriminator(name) {
  return createHash("sha256").update(`account:${name}`).digest().subarray(0, 8);
}

function identifyAccount(data) {
  const discriminator = data.subarray(0, 8);
  const match = idl.accounts.find((account) =>
    convertedAccountDiscriminator(account.name).equals(discriminator),
  );
  if (!match) {
    throw new Error("Account not found");
  }
  return match.name;
}

test("PriceUpdateV2 and TwapUpdate fixtures are identified after IDL conversion", () => {
  assert.equal(identifyAccount(fixtures.PriceUpdateV2), "PriceUpdateV2");
  assert.equal(identifyAccount(fixtures.TwapUpdate), "TwapUpdate");
  assert.deepEqual(
    [...convertedAccountDiscriminator("PriceUpdateV2")],
    [...fixtures.PriceUpdateV2],
  );
  assert.deepEqual(
    [...convertedAccountDiscriminator("TwapUpdate")],
    [...fixtures.TwapUpdate],
  );
});

test("published IDL uses the Rust account names that Anchor convert hashes", () => {
  const names = idl.accounts.map((account) => account.name);
  assert.deepEqual(names, ["Config", "PriceUpdateV2", "TwapUpdate"]);
  assert.match(idlTypes, /name: "PriceUpdateV2"/);
  assert.match(idlTypes, /name: "TwapUpdate"/);
  assert.doesNotMatch(idlTypes, /name: "priceUpdateV2"/);
  assert.doesNotMatch(idlTypes, /name: "twapUpdate"[,;]/);
});

test("camelCase legacy names do not identify the on-chain fixtures", () => {
  assert.notDeepEqual(
    [...convertedAccountDiscriminator("priceUpdateV2")],
    [...fixtures.PriceUpdateV2],
  );
  assert.notDeepEqual(
    [...convertedAccountDiscriminator("twapUpdate")],
    [...fixtures.TwapUpdate],
  );
});

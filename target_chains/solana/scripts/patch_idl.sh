#! /bin/bash
cat target/idl/pyth_solana_receiver.json |
# ADD EXTERNAL TYPES
# Legacy Anchor builds store priceUpdateV2 and twapUpdate. `anchor idl convert`
# hashes account:<name> as written, but the on-chain discriminators are the
# Rust struct names. Rename only those two so converted IDLs identify them.
jq --slurpfile external_types target/idl/external_types.json '
  def use_rust_account_name:
    if .name == "priceUpdateV2" then .name = "PriceUpdateV2"
    elif .name == "twapUpdate" then .name = "TwapUpdate"
    else .
    end;
  .types += $external_types[]
  | .accounts = ((.accounts // []) | map(use_rust_account_name))
  | .types = ((.types // []) | map(use_rust_account_name))
' > target/idl/tmp.json && mv target/idl/tmp.json target/idl/pyth_solana_receiver.json

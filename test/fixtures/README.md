# Fixtures

Real, public transactions as returned by `GET /v2/transactions/{txid}` on the Nodely indexers
(`mainnet-idx.4160.nodely.dev`, `testnet-idx.4160.nodely.dev`), saved unmodified.

| File | Network | Transaction | What it is |
|---|---|---|---|
| `mainnet-native.json` | Mainnet | `U6NDFMOV…` round 64318882 | First Falcon-1024 (`f1`) transaction on mainnet: native account, salt 3 |
| `mainnet-rekeyed.json` | Mainnet | `J5TRA2BK…` | Ed25519 account rekeyed to a Falcon key, signed with `pqsig` |
| `testnet-native.json` | Testnet | `26MHQA7J…` | Native Falcon account |
| `testnet-rekeyed.json` | Testnet | `VIGY2DKZ…` | Account rekeyed to a Falcon key |
| `mainnet-ed25519.json`, `mainnet-msig.json`, `mainnet-lsig.json` | Mainnet | | Negative cases: Ed25519, multisig, plain LogicSig |

`own-testnet-*.json` appear after you run `node scripts/testnet-accounts.ts run`
with your own Testnet keys; the tests pick them up automatically.

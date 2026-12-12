# Algorand Quantum Readiness (SPQR)

A public dashboard of how much of Algorand mainnet is controlled by post-quantum
(Falcon) keys: Falcon accounts (native and rekeyed), post-quantum transactions,
the ALGO behind Falcon keys as a share of supply, and who holds the admin keys
of major ASAs.

A small indexer runs on your own Linux server (a Raspberry Pi is enough). It
reads mainnet through [Nodely](https://nodely.io)'s free public API, keeps its
state in SQLite, and publishes static JSON plus the site to GitHub Pages once
an hour. Visitors never call an Algorand API.

```
Nodely indexer + algod (free tier)
   ├─ follower    newest rounds, every minute          ─┐
   ├─ backfiller  history since 22 Aug 2026, spare budget ├─ SQLite ─ exporter ─ public/data/*.json ─┐
   └─ refresher   balances, rekeys, supply, ASA roles   ─┘                                          ├─ gh-pages
                                                                         site/ (Vite build) ────────┘
```

## How detection works

Checked against go-algorand v5.1.1 (mainnet consensus v43) and algosdk 3.9.0.

- Since go-algorand v5.0.0 (consensus v42, mainnet round **64,318,659**, 22 Aug 2026),
  a transaction can carry a salted-key signature, `pqsig = { sch, slt, pk, sig }`,
  at the top level or inside a delegated LogicSig (`lsig.pqsig`).
- The address it authorises is `SHA512_256("PQA" || sch || slt || pk)`. `sch` is a
  2-byte scheme id (`f1` = Falcon-1024) and `slt` is the lowest salt that puts the
  address off the Ed25519 curve.
- `pqsig` is a generic envelope. go-algorand also defines `f5` (Falcon-512), `ed`,
  `ls` (a LogicSig program) and, in development, ML-DSA (`m4`/`m6`/`m8`) and
  ECDSA (`k1`/`r1`). Only the Falcon family is counted. On mainnet today only
  `f1` is enabled.
- **Native**: the sender equals the derived address. **Rekeyed**: the sender's
  `auth-addr` equals it. **Pending**: an account rekeyed to a known Falcon key
  that has not signed for it yet. **Reverted**: an account later rekeyed to a
  non-Falcon key.
- The indexer is queried with `sig-type=pqsig` (and `sig-type=lsig` for delegated
  LogicSigs) over bounded round windows. Scanning every block would not fit the
  free tier: blocks average about 80 kB, which is about 2.5 GB/day.

The code is in [src/detect/](src/detect/), tested on real Mainnet and Testnet
transactions in [test/fixtures/](test/fixtures/).

## Free-tier budget

Nodely free tier: 5 req/s, 128k requests/day, 2 GB/day, reset 00:00 UTC.
All jobs share one rate limiter (4 req/s) and one daily budget, both in SQLite
so they survive restarts. Bytes are counted decompressed, which is the safer
number. If Nodely confirms that it meters compressed bytes, set
`AQR_COUNT_WIRE_BYTES=1`; the history then fills about 3× faster.

- Every job stops at 90% of either daily limit.
- The follower and refresher get a reserve for the rest of the day, projected
  from their own usage. The backfiller only spends what is left.
- If live work alone would cross the cap, the follower polls less often. It
  never skips rounds; it scans the same rounds later.
- HTTP 429 honours `Retry-After`. Other failures retry with exponential backoff.
  Indexer statement timeouts make the backfiller shrink its window.

Measured on mainnet (12 Dec 2026), steady state without backfill: about
**7,500 requests/day and 60 MB/day** decompressed (39 MB gzip). That is
6% and 3% of the limits.

## Run locally

Node.js 24 or later (LTS).

```sh
npm install
npm test
npm run build            # service → dist/
npm start                # follower + backfiller + refresher + hourly export
npm run status           # budget, backfill progress and counts
npm run export           # write public/data/*.json once
npm run dev:site         # site at http://localhost:5173, reading public/data/
```

### Your own Testnet fixtures (optional)

```sh
node scripts/testnet-accounts.ts create   # keys → .secrets/ (git-ignored)
# fund the Falcon address with ~5 Testnet ALGO from a Testnet dispenser
node scripts/testnet-accounts.ts run      # native Falcon tx, rekey, rekeyed Falcon tx
npm test                                  # the new own-testnet-* fixtures are checked
```

## Run on your server (Raspberry Pi / Linux)

```sh
# 1. Code and build (as root or with sudo)
sudo useradd --system --home /opt/algorand-quantum-readiness --shell /usr/sbin/nologin aqr
sudo git clone https://github.com/OWNER/algorand-quantum-readiness /opt/algorand-quantum-readiness
cd /opt/algorand-quantum-readiness
sudo npm ci && sudo npm approve-scripts better-sqlite3 esbuild 2>/dev/null; sudo npm rebuild better-sqlite3
sudo npm run build && sudo npm run build:site
sudo mkdir -p var public && sudo chown -R aqr:aqr var public

# 2. Configuration (no secrets in it)
sudo cp deploy/aqr.env.example /etc/aqr.env && sudo chmod 640 /etc/aqr.env && sudo chgrp aqr /etc/aqr.env

# 3. Service
sudo cp deploy/aqr.service /etc/systemd/system/aqr.service
sudo systemctl daemon-reload && sudo systemctl enable --now aqr
journalctl -u aqr -f
```

The service resumes from its SQLite checkpoints after a restart or power cut.
Logs carry an hourly and a daily line: requests, bytes, rounds scanned,
backfill percentage and ETA.

### Publish to GitHub Pages with a deploy key

1. On the server, create a key that only this service uses:
   `sudo mkdir -p /etc/aqr && sudo ssh-keygen -t ed25519 -N "" -C aqr-pages -f /etc/aqr/deploy_key && sudo chown aqr:aqr /etc/aqr/deploy_key`
2. On GitHub, open the repository, then *Settings → Deploy keys → Add deploy key*.
   Paste `/etc/aqr/deploy_key.pub` and tick **Allow write access**. The key can
   write to this one repository and nothing else.
3. In `/etc/aqr.env`, set `AQR_PAGES_REMOTE=git@github.com:OWNER/algorand-quantum-readiness.git`
   and `AQR_PUBLISH=1`. Then run `sudo systemctl restart aqr`, or publish
   once by hand with `sudo -u aqr env $(cat /etc/aqr.env | xargs) npm run publish-site`.
4. On GitHub, under *Settings → Pages*, set the source to the `gh-pages` branch, root folder.

Every hour the publisher force-pushes one fresh commit (site and data) to
`gh-pages`. The branch keeps no history; the history is in your SQLite database.
After changing the site, run `npm run build:site` on the server again.

## Configuration

- `config/assets.json`: the curated ASAs (edit by pull request). Optional per
  asset: a fixed `holders` count, and `contracts` ({address: app id}, checked
  on-chain before use).
- `config/wallets.json`, `config/roadmap.json`: hand-maintained tables, published as-is.
- Environment variables: see [deploy/aqr.env.example](deploy/aqr.env.example).

## Data files (`public/data/`)

`summary.json`, `timeseries.json`, `weekly_txns.json`, `assets.json`, `wallets.json`
and `roadmap.json`. Every generated file carries `generated_at`, `data_round` and
`partial`, which stays true until the history backfill completes.

## Credits

Data via [Nodely](https://nodely.io)'s free Algorand API. Not financial advice.

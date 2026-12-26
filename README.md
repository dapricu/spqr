# Algorand Quantum Readiness (SPQR)

*A project maintained by **lumirogue.algo** · [lumirogue.com](https://lumirogue.com) · live at [spqr.lumirogue.com](https://spqr.lumirogue.com)*

A public dashboard of how much of Algorand mainnet is controlled by post-quantum
(Falcon) keys: Falcon accounts (native, rekeyed and LogicSig), post-quantum
transactions and who sends them, the ALGO behind Falcon keys as a share of
supply, and who holds the admin keys of major ASAs.

A small indexer runs on your own Linux server (a modest VPS is plenty, and it
can share the machine with other services). It reads mainnet through
[Nodely](https://nodely.io)'s free public API, keeps its state in SQLite, and
publishes static JSON plus the site to GitHub Pages once an hour. Visitors
never call an Algorand API.

```
Nodely indexer + algod (free tier)
   ├─ follower    newest rounds, every minute             ─┐
   ├─ backfiller  history, spare budget only               ├─ SQLite ─ exporter ─ public/data/*.json ─┐
   └─ refresher   balances, rekeys, ASA roles              ─┘                                          ├─ gh-pages
                                                                            site/ (Vite build) ────────┘
```

## How detection works

Checked against go-algorand v5.1.1 (mainnet consensus v43), algosdk 3.9.0 and
the Algorand Foundation's [falcon-signatures](https://github.com/algorandfoundation/falcon-signatures).

- **Native Falcon accounts** (go-algorand v5.0.0, consensus v42, from mainnet round
  **64,318,659**, 22 Aug 2026): a transaction carries a salted-key signature
  `pqsig = { sch, slt, pk, sig }`, at the top level or inside a delegated LogicSig
  (`lsig.pqsig`). The address it authorises is `SHA512_256("PQA" || sch || slt || pk)`,
  where `sch` is a 2-byte scheme id (`f1` = Falcon-1024) and `slt` is the lowest
  salt that puts the address off the Ed25519 curve.
- `pqsig` is a generic envelope. go-algorand also defines `f5` (Falcon-512), `ed`,
  `ls` (a LogicSig program) and, in development, ML-DSA (`m4`/`m6`/`m8`) and
  ECDSA (`k1`/`r1`). Only the Falcon family is counted. On mainnet today only
  `f1` is enabled.
- **LogicSig era** (AVM v12, consensus v41, from round **54,012,570**, 25 Sep 2025):
  before native accounts, Falcon was used through the Foundation's LogicSig
  template, a contract account running `falcon_verify(TxID, arg0, pk)`. Its
  1,805 bytes are fixed except for a counter byte and the key, so it is
  recognised exactly; its address is `SHA512_256("Program" || program)`. The
  first one on mainnet was in round 54,015,837 (25 Sep 2025).
- **Native**: the sender equals the derived address. **Rekeyed**: the sender's
  `auth-addr` equals it. **Pending**: an account rekeyed to a known Falcon key
  that has not signed for it yet (dated by the day it is discovered).
  **Reverted**: an account later rekeyed to a key that is not Falcon. While
  history is incomplete, a rekey to an unknown address *off* the Ed25519 curve
  is left undecided, since it may be a Falcon key not seen yet.
- The indexer is queried with `sig-type=pqsig` and `sig-type=lsig` over bounded
  round windows. Scanning every block would not fit the free tier: blocks
  average about 80 kB, which is about 2.5 GB/day.

The code is in [src/detect/](src/detect/), tested on real Mainnet and Testnet
transactions in [test/fixtures/](test/fixtures/).

## Storage

Transactions are stored as **daily counts per sender and kind**, not one row
each. That keeps the database small (tens of MB) and still gives per-day and
per-week figures, distinct senders and the share of the ten busiest. A round
window's counts, its "processed" mark and the follower's cursor are written in
one SQLite transaction, so after a crash a window is simply scanned again and
never counted twice. Older databases are migrated automatically on start.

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

Backfill order: first native Falcon signatures since v5.0.0 (until that is done
the site marks its figures *partial*), then the LogicSig era since AVM v12,
which is much more data for few hits and so goes last. Progress and ETA for both
are in the logs and in `summary.json`.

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

## Run on your VPS

The service needs no open port, about 100–200 MB of RAM and a few tens of MB of
disk, and it runs as its own unprivileged user, so it sits safely next to other
services. systemd caps it at 512 MB and runs it at low CPU priority
([deploy/aqr.service](deploy/aqr.service)).

**Shared IP:** Nodely's free-tier limits apply per client. If something else on
the same VPS also uses Nodely's free API, lower `AQR_REQUESTS_PER_DAY` and
`AQR_BYTES_PER_DAY` in `/etc/aqr.env` to leave it room.

```sh
# 0. Node.js 24 LTS and git (Debian/Ubuntu shown; skip if already installed)
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt-get install -y nodejs git

# 1. User, code and build
sudo useradd --system --home-dir /opt/algorand-quantum-readiness --no-create-home --shell /usr/sbin/nologin aqr
sudo git clone https://github.com/dapricu/spqr /opt/algorand-quantum-readiness
cd /opt/algorand-quantum-readiness
sudo npm ci                 # npm ≥ 11 may skip install scripts: then also run
                            #   sudo npm approve-scripts better-sqlite3 esbuild && sudo npm rebuild
sudo npm run build && sudo npm run build:site
sudo mkdir -p var public && sudo chown -R aqr:aqr var public

# 2. Configuration (no secrets in it)
sudo cp deploy/aqr.env.example /etc/aqr.env && sudo chown root:aqr /etc/aqr.env && sudo chmod 640 /etc/aqr.env

# 3. Service
sudo cp deploy/aqr.service /etc/systemd/system/aqr.service
sudo systemctl daemon-reload && sudo systemctl enable --now aqr
journalctl -u aqr -f
```

The service resumes from its SQLite checkpoints after a restart or a reboot.
Logs carry an hourly and a daily line: requests, bytes, rounds scanned,
backfill percentage and ETA.

**Updating:** `cd /opt/algorand-quantum-readiness && sudo git pull && sudo npm ci && sudo npm run build && sudo npm run build:site && sudo systemctl restart aqr`.

### Publish to GitHub Pages with a deploy key

1. On the server, create a key that only this service uses:
   `sudo mkdir -p /etc/aqr && sudo ssh-keygen -t ed25519 -N "" -C aqr-pages -f /etc/aqr/deploy_key && sudo chown aqr:aqr /etc/aqr/deploy_key`
2. On GitHub, open the repository, then *Settings → Deploy keys → Add deploy key*.
   Paste `/etc/aqr/deploy_key.pub` and tick **Allow write access**. The key can
   write to this one repository and nothing else.
3. In `/etc/aqr.env`, set `AQR_PAGES_REMOTE=git@github.com:OWNER/algorand-quantum-readiness.git`
   and `AQR_PUBLISH=1`, then `sudo systemctl restart aqr`. To publish once by hand:
   `sudo -u aqr bash -c 'set -a; . /etc/aqr.env; set +a; cd /opt/algorand-quantum-readiness && node dist/src/main.js publish'`
4. On GitHub, under *Settings → Pages*, set the source to the `gh-pages` branch, root folder.
5. Custom domain **spqr.lumirogue.com**: at your DNS provider add a `CNAME` record
   `spqr` → `OWNER.github.io`. Then, in *Settings → Pages*, enter
   `spqr.lumirogue.com` as the custom domain and tick *Enforce HTTPS* once the
   certificate is issued. Keep `AQR_CNAME=spqr.lumirogue.com` in `/etc/aqr.env`:
   the branch is replaced every hour, and the `CNAME` file in it is what keeps
   GitHub serving the domain.

Every hour the publisher force-pushes one fresh commit (site and data) to
`gh-pages`. The branch keeps no history; the history is in your SQLite database.
GitHub's host key is stored in `var/known_hosts` on first use. After changing
the site, run `npm run build:site` on the server again.

Set `AQR_SITE_URL=https://spqr.lumirogue.com/`
so links shared on X, Telegram and others show the preview card: `data/og.png`,
redrawn every hour with the current figures.

### When the server stops publishing

- The site says so itself: after 3 hours without fresh data it shows a notice
  with the time of the last update.
- [.github/workflows/freshness.yml](.github/workflows/freshness.yml) checks the
  published `summary.json` every hour from GitHub's side (so it works while
  your server is down), opens an issue labelled `stale-data` (GitHub emails
  you) and closes it once fresh data is back. It uses
  `https://spqr.lumirogue.com/` unless you set a repository variable
  `SITE_URL` (*Settings → Secrets and variables → Actions → Variables*).
  GitHub pauses scheduled workflows after 60 days without commits to the
  repository; re-enable it from the Actions tab if that happens.

## Configuration

- `config/assets.json`: the curated ASAs (edit by pull request). Optional per
  asset: a fixed `holders` count, and `contracts` ({address: app id}, checked
  on-chain before use).
- `config/wallets.json`, `config/roadmap.json`: hand-maintained tables, published as-is.
- Environment variables: see [deploy/aqr.env.example](deploy/aqr.env.example).

## Data files (`public/data/`)

JSON read by the site: `summary.json`, `timeseries.json` (with the SPQR index
history and new accounts per week), `weekly_txns.json`, `assets.json` (with each
asset's status history), `wallets.json` and `roadmap.json`. Every generated file
carries `generated_at`, `data_round` and `partial`, which stays true until the
core history backfill completes.

CSV for reuse, linked from the site: `accounts_daily.csv`, `weekly_txns.csv`,
`spqr_index.csv`, `assets.csv`. Plus `og.png`, the link-preview card.

`post_quantum_accounts.csv` lists every account SPQR counts, one row each, so its
length is the total: address, kind, type (falcon, ml-dsa or multisig), the key that
controls it and its scheme, first and last round it signed, balance, and one
transaction it signed (`evidence_txid`). To check a row without trusting SPQR, fetch
that transaction from any indexer (`GET /v2/transactions/{id}`) and derive the
address from its `pqsig`: SHA-512/256("PQA" || scheme || salt || public key) must be
the key address (for the Falcon LogicSig template accounts of 2025, SHA-512/256("Program" ||
program)). An account rekeyed to a key that has not signed for it yet has no
transaction; its `auth-addr` (`GET /v2/accounts/{address}`) is the key.

The SPQR index history starts on the day the service first runs: past balances
are not available from the free API, so it grows one point a day.

## Licence

- **Code**: [Apache License 2.0](LICENSE).
- **Published data and site text**: [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
  Reuse freely, crediting "SPQR (spqr.lumirogue.com), data via Nodely".
- Fonts (Cinzel, EB Garamond, JetBrains Mono) keep their SIL Open Font License.

See [NOTICE](NOTICE).

## Credits

Maintained by **lumirogue.algo** ([lumirogue.com](https://lumirogue.com)).
Data via [Nodely](https://nodely.io)'s free Algorand API. Falcon LogicSig
template from the Algorand Foundation's falcon-signatures. Not financial advice.

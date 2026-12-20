"""
Keep config/collections.json to Statto's top N collections by all-time volume (owner, 2026-12-15: "mantén
habitualmente solo las 1000 mejores colecciones; si no estás entre ellas, se borra de SPQR"), plus the ones always
kept (Lumi Rogue Ankhs).

Statto has no public API, so the data comes from its connector in a Claude session:
  1. search_collections(period="all", sort="volume", limit=100, offset=0, 100, ...) down to rank N, saved as TSV
     lines in rank order:  statto_id <TAB> name <TAB> creator (or -) <TAB> size (or -) <TAB> all-time volume
  2. get_collection(id) for every collection in the top N that config/collections.json does not have yet, saved as
     JSON files of  {"<statto_id>": [standard or null, [creator wallet, ...]], ...}
  3. python -I tools/collections_update.py --ranking r1.tsv r2.tsv ... --wallets w1.json w2.json ... [--top 1000]

What it does: collections in the top N stay (name, creator, size and volume refreshed from the ranking; their
wallets kept); new ones in the top N are added with their wallets; any other collection is removed, unless it is
always kept. It stops without writing if a new collection has no wallets yet, and lists those ids. The server then
deletes the removed ones' data and badges on its next pass (src/jobs/collections.ts, src/export/badges.ts).
"""
import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONFIG = ROOT / "config" / "collections.json"
ALWAYS_KEEP = {20052}  # Lumi Rogue Ankhs (owner, 2026-12-13)


def read_ranking(paths):
    rows, seen = [], set()
    for p in paths:
        for line in Path(p).read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            sid, name, creator, size, vol = line.split("\t")
            if int(sid) in seen:
                continue
            seen.add(int(sid))
            rows.append({"statto_id": int(sid), "name": name, "creator": None if creator == "-" else creator,
                         "size": None if size == "-" else int(size), "volume_algo": int(vol)})
    return rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ranking", nargs="+", required=True)
    ap.add_argument("--wallets", nargs="*", default=[])
    ap.add_argument("--top", type=int, default=1000)
    ap.add_argument("--read", help="day the ranking was read (YYYY-MM-DD)")
    a = ap.parse_args()

    ranking = read_ranking(a.ranking)
    if len(ranking) < a.top:
        sys.exit(f"the ranking has {len(ranking)} collections, fewer than the top {a.top}: read more pages")
    top = ranking[: a.top]
    wallets = {}
    for p in a.wallets:
        wallets.update({int(k): v for k, v in json.loads(Path(p).read_text(encoding="utf-8")).items()})

    conf = json.loads(CONFIG.read_text(encoding="utf-8"))
    have = {c["statto_id"]: c for c in conf["collections"]}
    missing = [r["statto_id"] for r in top if r["statto_id"] not in have and r["statto_id"] not in wallets]
    if missing:
        sys.exit(f"{len(missing)} new collections have no wallets yet (get_collection): {missing}")

    out, added, updated = [], [], 0
    for r in top:
        sid = r["statto_id"]
        if sid in have:
            c = dict(have[sid])
            for k in ("name", "creator", "size", "volume_algo"):
                if r[k] is not None:
                    c[k] = r[k]
            updated += 1
        else:
            std, ws = wallets[sid]
            if not ws:
                sys.exit(f"collection {sid} has no creator wallets on Statto")
            c = {"statto_id": sid, "name": r["name"]}
            if r["creator"]:
                c["creator"] = r["creator"]
            c["standard"] = std
            if r["size"] is not None:
                c["size"] = r["size"]
            c.update({"volume_algo": r["volume_algo"], "url": f"https://www.statto.xyz/collections/{sid}", "wallets": ws})
            added.append(sid)
        out.append(c)
    in_top = {r["statto_id"] for r in top}
    for sid in ALWAYS_KEEP:
        if sid not in in_top and sid in have:
            out.append(have[sid])
    removed = sorted(set(have) - {c["statto_id"] for c in out})

    out.sort(key=lambda c: -(c.get("volume_algo") or 0))
    conf["collections"] = out
    conf["note"] = (f"NFT collections tracked by SPQR: Statto's top {a.top} by all-time volume, and Lumi Rogue Ankhs, with the "
                    "creator wallets Statto lists for each. Read with Statto's connector and kept to the top "
                    f"{a.top} (tools/collections_update.py): a collection that falls out is removed; each one is "
                    "checked on-chain once a week.")
    conf["source"] = f"Statto (statto.xyz): the top {a.top} collections by all-time volume, and Lumi Rogue Ankhs"
    if a.read:
        conf["read"] = a.read
    with open(CONFIG, "w", encoding="utf-8", newline="\n") as f:
        f.write(json.dumps(conf, indent=2, ensure_ascii=False) + "\n")
    print(f"collections {len(out)} | kept {updated} | added {len(added)} | removed {len(removed)} {removed[:20]}"
          f" | wallets {sum(len(c['wallets']) for c in out)}")


if __name__ == "__main__":
    main()

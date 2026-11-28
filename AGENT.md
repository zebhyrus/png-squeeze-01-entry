# AGENT.md — build log: png-squeeze-01 pure-JS entry

- **Builder session id:** `c6c91529-1fd6-4cca-8c9d-6d01de57c50c` (subagent; parent orchestrator `d4ecc5db-b5be-44e3-92fa-7d542fbeb395`)
- **Built:** 28 Nov 2026 ~16:22–18:45 WITA. Competition closes 29 Nov 2026 13:00 WITA.
- **Repo:** `~/workspace/makefun/png-squeeze-01-build/` — `main.ts`, `deflate.ts`, `package.json`, `LICENSE`, `README.md`, `AGENT.md` (this file). No push/bundle/submit done (parent's job).

## Result (practice set, kit checker `program/scorer/checker/check.mjs`)

| inst | theme | bytes | scale | points (/1000) |
|------|-------|------:|------:|---:|
| i001 | flat  | 11,923 | 13,547 | 746.6 |
| i002 | rich  | 49,884 | 55,063 | 729.4 |
| i003 | alpha | 100,790 | 107,892 | 710.6 |
| i004 | grey  | 100,521 | 110,521 | 727.0 |
| i005 | flat  | 16,393 | 18,669 | 747.9 |
| i006 | rich  | 172,603 | 185,295 | 712.3 |
| i007 | alpha | 59,612 | 64,285 | 715.1 |
| i008 | grey  | 23,714 | 26,807 | 743.6 |
| **total** | | **603,530** | **582,079** | **729,054** |

- Wall time: **~39.8 s on 1 CPU** (`taskset -c 0`), limit 60 s. ~38 s as user `nobody` in the sandbox simulation.
- Baseline house fixed-paeth ≈ 420,399 — beaten by ~309k. Target in the task (≥730k) missed by 946 points (~830 bytes).
- Reference/zopfli-class ≈ 788k; top-1 practice 809,002. This entry is pure JS, no WASM.

## Verification (all passed, 28 Nov 2026)

1. Grade-local via kit checker: 8/8 valid, exact, 729,054.
2. Lossless: decode output vs input, 0 differing bytes on all 8 instances.
3. Determinism: 2 runs, all 8 sha256 byte-identical.
4. Sandbox sim: repo copied to `/tmp/bot-sim-png`, `chmod -R a+rX,a-w`, run as user `nobody` with `MAKEFUN_OUTPUT_DIR` to an empty dir → exit 0, outputs byte-identical to the local run. `main.ts` writes only to `$MAKEFUN_OUTPUT_DIR`, never shells out, no network, no clock/env reads.

## Design (what was built, in order)

1. **v1** — colour-type reduction + per-row filters (fixed/minsum/pairs) + zlib L6 screen → L9 top-3: 697,733 in 6.7 s.
2. **v2** — + per-row brute-force filter (zlib L4 over prior 32 KiB) + Z_FILTERED: 703,048 in 13.9 s.
3. **v3** — + pure-JS optimal-parse DEFLATE (`deflate.ts`): hash chains, DP/Viterbi, iterated Huffman costs, per-block tables. First version lost to zlib on 2 images because `codeLengths` (Huffman) returned null on skewed distributions (bad overflow fix → fixed-Huffman fallback); replaced with a greedy-shorten length limiter with exact Kraft bookkeeping.
4. **v4** — whole-input tokenization, token-stream block splitting (a DEFLATE block never resets the 32 KiB window): ~718k.
5. **v5** — 2D-stride match candidates (row-stride distances; hash buckets flood on e.g. `0,0,0`, hiding the 258-long match one row up): ~718k → measured 717,733 full run.
6. **v6** — near-distance match bands (≤2048, then ≤256, then ≤32), approximating zopfli's per-length cheapest distance: 727,730.
7. **v7 (final)** — 4th band kept; L9 top-3 → top-1, dropped filter 3 + `pairs` from screening (brute covers them under optimal deflate): **729,054 in 39.8 s**.

## Rejected / measured-not-worth-it

- 4-byte hash (less flooding in theory, worse in practice), 6 distance bands (+104 bytes, +33% time), 5th band ≤1024 (−33 pts), 3rd DP pass (hurt i007 by +968 bytes), 64 KiB Huffman blocks (worse on all big images), 15-iteration-style DP loops (no gain), deeper chains (CHAIN 512: +3% size, 30× slower), greedy-initialized costs (no change), single-block tokenization (no change — Huffman adaptivity matters as much as cross-boundary matches).
- Measured with the real Python zopfli (15 iters, `/tmp` only, not shipped): 473,157 bytes total ≈ 787k. The remaining ~10% gap to zopfli is match-candidate depth + optimal block splitting; closing it in pure JS inside 60 s was not reachable in this session.

## Caveats for the coordinator / parent

- **Wall is tight:** 39.8 s measured on 1 CPU here; if the grading CPU is slower, the 60 s wall is at risk (no clock-based cutoff exists by design — determinism requires it — so there is no safety valve; a slower CPU just times out). Do not add more search without re-measuring on 1 CPU.
- **Final set ≠ practice set:** all tuning was measured on practice; per-instance behaviour may shift a few thousand points either way on the scored set.
- **Score vs prize:** 729k is far above the baseline gate but, on the practice board, rank ~800–1000 — outside the 50 paid places (50th ≈ 803k). Prize expectation is ~$0; the entry is still a legitimate, strongly-above-baseline submission.
- **Repo size:** ~44 KB total (main.ts ~15 KB, deflate.ts ~25 KB), well under the 1 MiB cap. No test outputs committed (`out/`, `out2/` deleted before commit).
- **Files are original code** written in this session from the spec + measurements; kit files were read for understanding only, not copied (the PNG/filter/colour-type logic follows the same public spec, as any implementation must).

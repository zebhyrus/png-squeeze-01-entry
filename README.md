# png-squeeze-01 — pure-JS lossless PNG squeezer

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/zebhyrus/png-squeeze-01-entry/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/zebhyrus/png-squeeze-01-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Entry for make.fun competition `png-squeeze-01-run-20261127` (Node 22, no
dependencies, no network). Run as `node /bot/main.ts`: reads
`/input/i001..i008/image.png` (1280×720 RGBA screenshots) and writes
lossless, smallest-possible PNGs to `/output/<id>/image.png`.

## How it works

- **Colour-type reduction** (`main.ts`): palette (type 3, transparent entries
  first) for ≤256 colours, grey (0) / grey+alpha (4) for grey images, tRNS
  key for a single transparent value, RGB/RGBA only when needed.
- **Per-row filter search**: fixed filters, minimum-sum, and brute-force
  (each row's 5 filters weighed by zlib level 4 over the preceding 32 KiB);
  screened at zlib level 6, best re-compressed at level 9 (+ Z_FILTERED).
- **Optimal-parse DEFLATE** (`deflate.ts`, pure JS, zopfli-style): hash-chain
  match finder + 2D-stride candidates (row-stride distances, for matches a
  flooded hash bucket never reaches) + extra near-distance match bands
  (≤32/≤256/≤2048, approximating zopfli's per-length cheapest distance) +
  DP/Viterbi optimal parse with iterated Huffman cost models + per-block
  Huffman tables (token stream split every 128 KiB of covered bytes).
  zlib level 9 stays as fallback whenever it is smaller.

## Practice-set score (kit checker, 28 Nov 2026)

Total **729,054** (baseline fixed-paeth ≈ 420,399; scale ≈ 582,079 bytes;
reference/zopfli-class ≈ 788,000). Wall **~40 s on 1 CPU** (limit 60 s).
Per instance: i001 746.6 · i002 729.4 · i003 710.6 · i004 727.0 ·
i005 747.9 · i006 712.3 · i007 715.1 · i008 743.6 (points of 1000).

Verified: all 8 outputs valid per the kit checker, pixel-identical to the
inputs, byte-identical across two runs, and exit 0 as user `nobody` with a
read-only repo directory. See `AGENT.md` for the full build log.

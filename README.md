# png-squeeze — squeeze screenshots into the smallest PNG

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127) [![make.fun rank](https://make.fun/badge/png-squeeze-01-run-20261127/oxizbinance-aox/png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127) [![make.fun reward](https://make.fun/badge/png-squeeze-01-run-20261127/oxizbinance-aox/png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Entry for the make.fun bounty [Squeeze screenshots into the smallest PNG](https://make.fun/bounty/png-squeeze-01-run-20261127) ($100 pot, closes 29 Nov 2026 12:00 WIB). One program re-encodes each 1280×720 RGBA screenshot as a PNG, losslessly, in as few bytes as possible.

## Practice-set score

**712,991 / 1,000,000** on the kit practice set (kit checker, all 8 instances
`exact`, i.e. every pixel decodes bit-identically), wall time **36.5 s** for the
whole set of 8 (budget 60 s), deterministic: two runs write byte-identical
files. The house baseline (fixed-paeth 1.0.0) scores 420,399 — this entry beats
it by 292,592 points (+69.6%).

| instance | theme | bytes | points (of 1,000) | winning stream |
|---|---|---:|---:|:---|
| i001 | flat colours | 12,496 | 718.370 | zlib level 9 |
| i002 | rich colour | 52,273 | 700.442 | zlib level 9 |
| i003 | transparent background | 100,965 | 709.469 | optimal-parse |
| i004 | grey | 103,409 | 709.564 | optimal-parse |
| i005 | flat colours | 16,552 | 742.251 | zlib level 9 |
| i006 | rich colour | 173,841 | 707.875 | optimal-parse |
| i007 | transparent background | 60,890 | 701.871 | zlib level 9 |
| i008 | grey | 24,900 | 714.083 | zlib level 9 |

The safety net earns its keep: the optimal parse wins the three largest
images (rich, grey, and transparent themes), zlib level 9 wins the other
five, and the program keeps whichever is smaller per image.

## How it works

For every screenshot, the program searches the whole legal space and keeps the
smallest lossless result — nothing is left to a single fixed choice:

1. **Forms.** The image is analysed once (opaque? grey? how many distinct
   colours?). Every form it can legally take is enumerated: a palette form
   (two palette orders, by frequency and by luminance) when it holds at most
   256 colours, a grey form when every pixel is grey, RGB or RGBA otherwise,
   plus a `tRNS` transparency key when exactly one transparent colour exists
   and no opaque pixel shares it. A flat screenshot shrinks to 1 byte a pixel
   as a palette; a grey one to 1 byte a pixel as grey; a rich one stays RGB.
2. **Filters.** Every per-row filter choice is tried for every form: the five
   uniform filters (None, Sub, Up, Average, Paeth), a min-sum choice, a
   fewest-distinct-pairs choice, and a per-row brute-force trial that deflates
   each row at level 4 against the previous 32 KiB and keeps the shortest.
3. **Screening.** Every (form, filter) pair is ranked by its zlib level 6
   stream (the kit's own screen level). The winner goes forward.
4. **Optimal-parse DEFLATE.** The winning filtered data is re-encoded by an
   optimal-parse compressor written for this entry: a forward dynamic program
   over hash-chain LZ77 matches (3-byte hash, 64-candidate chains with
   next-byte pruning, 258-byte max match), scored first with fixed-Huffman
   costs and then a second time with costs refined from the first pass's own
   symbol frequencies, emitted as dynamic Huffman blocks (boundary
   package-merge code lengths, canonical codes, run-length-coded code-length
   tables) of 512 KiB. The zlib level 9 stream of the same data is the safety
   net — whichever stream is smaller wins for that image, so no image ever
   does worse than zlib level 9.
5. **Output.** A single-IDAT PNG with only the chunks the checker reads
   (IHDR, PLTE, tRNS, IDAT, IEND), correct CRC-32 on every chunk.

Everything is deterministic: fixed iteration order, no clock, no randomness,
no network, no environment reads beyond the two directories. The program is a
single self-contained TypeScript file (`main.ts`) using only Node built-ins.

## Run it

```sh
MAKEFUN_INPUT_DIR=<dir of <id>/image.png> MAKEFUN_OUTPUT_DIR=<dir> node main.ts
```

It writes `<output>/<id>/image.png` for every input id. Node 24 (type
stripping) or newer; no dependencies to install.

## Claims

- Lossless: every output decodes to the input's exact pixels, including fully
  transparent pixels' colours (verified `exact` on all 8 practice instances
  by the kit's own scorer/checker).
- Deterministic: two executions write identical bytes for every instance
  (verified by md5 over two full practice-set runs).
- Self-contained: one file, Node built-ins only (`node:fs`, `node:path`,
  `node:zlib`); no network, no native modules, no WASM.
- Inside the budget: 36.5 s wall for 8 instances on the practice set (limit
  60 s), peak memory far below the 512 MB limit.
- No entry fee; no account, key, or credential is needed to run it.

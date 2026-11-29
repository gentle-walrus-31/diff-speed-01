# diff-speed-01 — a faster drop-in for makefun-diff 1.0.0

[![make.fun](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![Rank](https://make.fun/badge/diff-speed-01-run-20261126/gentle-walrus-31/diff-speed-01/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![Reward](https://make.fun/badge/diff-speed-01-run-20261126/gentle-walrus-31/diff-speed-01/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)

A dependency-free, pure-JavaScript replacement for makefun-diff 1.0.0 that
returns byte-identical patches, several times faster. Entry for the make.fun
bounty [Diff two texts faster, 27 November 2026](https://make.fun/bounty/diff-speed-01-run-20261126)
($100 total, top 10 × $10).

## How it works

`solve.js` exports `run({ old, new })`, the house patch of the two texts as
one string, and `main.ts` is the program the harness runs: it reads
`/input/cases.json`, answers each case alone with `run`, and writes
`/output/answers.json`.

The algorithm is Myers's greedy O(ND) search, exactly as the reference does
it — same search order, same deletion-wins tie-break, same patch layout —
but built for speed:

- **Lines are hashed, not compared.** Each line becomes a 32-bit FNV-1a hash
  plus its part string and length, held in typed arrays. Equal lines are
  recognised by hash; the full string is compared only when the hashes match,
  so a hash collision can never change an answer.
- **One flat trace.** The search's furthest-reaching x per diagonal lives in
  a single `Int32Array`, row `d` at offset `d*d`, reused across `run()` calls
  in one process instead of being reallocated per case.
- **Common prefix and suffix are trimmed first**, so the search only runs on
  the lines that actually differ.
- **No dependencies, no WASM, no build step.** Node 22 runs `node main.ts`
  directly; V8's incremental marking is switched off before `solve.js` is
  imported, the same flag the house baseline uses.

## Speed (practice set, 4 cases)

| | total `run()` time | full `main.ts` wall |
| --- | --- | --- |
| makefun-diff 1.0.0 (reference) | 1,478.5 ms | 1.74 s |
| this entry | **385.7 ms** | **0.80 s** |

About **3.8× faster** than the reference on the kit's practice set, with all
four answers byte-identical to `expected.json`. Correctness was also checked
against the reference on 200 freshly generated cases (fresh seeds, the kit's
own generator) and 33 hand-written adversarial cases — empty texts, single
lines, CRLF mixes, bare endings, identical and all-different texts,
repeated-lines-only, Unicode, very long lines, swapped and moved blocks —
with zero differences.

## Files

- `solve.js` — the diff itself (`run`).
- `main.ts` — the harness program.
- `LICENSE` — MIT (`SPDX-License-Identifier: MIT`).
- `.makefun/owner.json` — the entry owner's wallet.

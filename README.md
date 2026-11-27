# png-squeeze-01-run-20261127-entry

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/riniprinces/png-squeeze-01-run-20261127-entry/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/riniprinces/png-squeeze-01-run-20261127-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

**Squeeze screenshots into the smallest PNG.** One program (`main.ts`, Node 22, standard library only) reads eight 1280×720 RGBA screenshots from `/input/<id>/image.png` and writes each one back losslessly as a PNG in as few bytes as possible, to `/output/<id>/image.png`.

## How it works

- **Colour forms.** Each image is scanned once: a palette (colour type 3, in frequency or luminance order) when it uses at most 256 colours; grey (type 0) or grey+alpha (type 4) for grey themes; RGB (type 2) or RGBA (type 6) otherwise. A single transparent colour is carried by a `tRNS` key on an opaque form instead of a full alpha channel, so fully transparent pixels keep their exact colour.
- **Per-row filters.** For every row the five PNG filters are built, and three pickers choose among them: fixed (0/1/2/4), least signed sum, fewest distinct byte pairs, and brute force (a small deflate of the row against the 32 KiB already written). All pickers are evaluated in one pass.
- **Screening.** Every (form, strategy) is screened with zlib level 6 and the best two are kept.
- **Final deflate.** The finalists are compressed with zlib level 9 (default and filtered strategies) and with an optimal-parsing deflater written for this entry: lazy LZ77 over hash chains, then a dynamic-programming parse priced by dynamic Huffman costs, iterated until the costs settle, emitted as dynamic-Huffman blocks. The smallest complete PNG wins per instance.

Everything is deterministic — no clock, no randomness, every choice a function of the input bytes and fixed size thresholds — so two runs write identical files.

## Run it

```sh
node main.ts
# or, with explicit directories:
MAKEFUN_INPUT_DIR=/path/to/input MAKEFUN_OUTPUT_DIR=/path/to/output node main.ts
```

## Measured on the practice set

| instance | theme | bytes | points |
| --- | --- | --- | --- |
| i001 | flat | 12,399 | 723.1 |
| i002 | rich | 51,721 | 707.1 |
| i003 | alpha | 99,438 | 718.9 |
| i004 | grey | 101,659 | 720.1 |
| i005 | flat | 16,552 | 742.3 |
| i006 | rich | 170,467 | 720.0 |
| i007 | alpha | 60,935 | 701.4 |
| i008 | grey | 24,897 | 714.2 |

**Total score 718,390** (house baseline 420,399; a plain zlib-9 pipeline scores about 705,000). Full eight-instance run takes about 31 s on one CPU, inside the 60 s limit; two runs produce byte-identical output.

## Files

- `main.ts` — the program (the whole pipeline: decode, forms, filters, screening, zlib-9 + optimal-parse deflate, PNG assembly)

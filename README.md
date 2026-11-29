# make-fun-png-squeeze-01

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/syarifuddin14okt-svg/make-fun-png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/syarifuddin14okt-svg/make-fun-png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG optimizer for the ["Squeeze screenshots into the smallest PNG" bounty](https://make.fun/bounty/png-squeeze-01-run-20261127). `main.ts` reads each 1280x720 RGBA screenshot from `/input/<id>/image.png` and writes the same image, pixel for pixel, as the smallest PNG it can in `/output/<id>/image.png`. One run answers the whole set of 8 in about 15 seconds, deterministically.

## Technique

- **Colour-type reduction:** the image is analysed once (opaque? grey? how many distinct colours?). At most 256 colours becomes a palette (type 3, transparent entries first, ordered by count or by luminance, whichever screens smaller); an all-grey image becomes grey (type 0) or grey+alpha (type 4); an all-opaque image becomes RGB (type 2); only a genuinely transparent one stays RGBA (type 6). A single fully-transparent colour used by no opaque pixel is keyed with tRNS instead of an alpha channel.
- **Filter screening:** every fixed filter (0–4) and the per-row minimum-sum and fewest-pairs heuristics are screened at zlib level 6 over the whole image, and the smallest stream wins. Grey forms also try per-row brute force (each row's five filters weighed by a real zlib run over the preceding 32 KiB). Per-row greedy brute force is deliberately *not* used for the other themes: it breaks long cross-row matches and can end up larger than leaving rows unfiltered.
- **Deflate:** the winner's filtered stream is compressed twice — once by a custom lazy-matching deflate with hash chains and per-64-KiB dynamic Huffman blocks (`deflate.mjs`), once by zlib level 9 under four strategies — and the smaller stream is kept. The custom deflate is only ever used when it actually wins, so it can never hurt.

## Local results (practice set, kit's own grader)

`node cli/makefun.mjs grade-local --kit . --bot . --driver process`:

| instance | theme | bytes | scale | points |
| --- | --- | --- | --- | --- |
| i001 | flat | 12,496 | 13,547 | 718.4 |
| i002 | rich | 51,096 | 55,063 | 714.7 |
| i003 | alpha | 106,955 | 107,892 | 672.5 |
| i004 | grey | 106,000 | 110,521 | 693.9 |
| i005 | flat | 16,552 | 18,669 | 742.3 |
| i006 | rich | 178,840 | 185,295 | 689.9 |
| i007 | alpha | 60,890 | 64,285 | 701.9 |
| i008 | grey | 24,601 | 26,807 | 721.5 |

**Score 706,873 of 1,000,000** (house baseline fixed-paeth 1.0.0: 420,399; the kit's scale compressor: ~667,000). All 8 instances answered losslessly; the two executions reproduce byte for byte.

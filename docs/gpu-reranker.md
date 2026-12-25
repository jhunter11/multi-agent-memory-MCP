# Rerankers on the graphics card

This part is optional. It needs Windows and a graphics card with DirectX 12.

Without it, one small model reads the best 30 records on the CPU. With it, recall reads in two steps on the graphics card:

1. The small model has 17 million parameters. It reads up to three passages of each record, in the order of the first ranking. It stops when 48 rows are full, after about 100 passages of normal length.
2. The large model has 150 million parameters. It reads the best passage of each record, in the new order. It stops when 16 rows are full, after about 35 records.

The first score counts for 50% of the order, and the second score for 80%. See [the benchmark](benchmark.md) for the effect.

## What it uses

We measured these values on an RTX 5070 with a store of several thousand records.

| Resource        | Amount                         |
| --------------- | ------------------------------ |
| Graphics memory | About 630 MB                   |
| Main memory     | About 730 MB                   |
| Disk            | 337 MB for the two model files |

Only [the shared process](meta-memory.md#the-shared-process) uses the card. More agents do not add more memory. The memory is free again when that process stops, 30 minutes after the last recall.

## Install

1. Install the default models with `prepare-meta.mjs`. Recall uses them when the card cannot run.
2. Install the Python packages with `pip install torch transformers onnx`.
3. Run `python scripts/export-gpu-rerankers.py <model-root>` with the same model folder.
4. Run `prepare-meta.mjs` again. It stops the shared process, and the next recall starts it with the new models.

The script downloads the published models at fixed revisions. It compares the scores with the original models and writes a file only if they agree.

To turn the option off, delete the two `onnx/packed_fp16.onnx` files and run `prepare-meta.mjs` again.

## When the card cannot run

If the card does not start, the shared process uses the small model on the CPU. It stops after ten minutes, and the next process asks the card again.
If the card fails later, or gives no answer in 6 seconds, the shared process stops. The recall then runs alone on the CPU and still returns a full result.
A card that hangs also stops every timer of the process. A second thread sees this and ends the process after 30 seconds.
The next recalls also run alone for one minute. After that, the next recall starts a new shared process.

## Why the files are different from the published models

**Rows with one shape.** DirectML plans its work again for each new input shape. For text of different lengths, that took more time than the work itself.
The new files always read rows of 512 tokens. Each row holds up to eight pairs of query and passage. A pair sees only its own tokens, so the scores stay the same.

**Masks.** The published models hide a token with the lowest half-precision number. A token far from the text has only hidden neighbors.
On DirectML the sum of such a row overflows, and one invalid number then spoils the score. The new files hide tokens with -10000.

At full precision, the scores of the new files and the published models differ by less than 0.001.
At half precision on the card, the largest difference on 86 pairs was 0.01 for the small model and 0.02 for the large one. The scores of those pairs cover a range of 13 and 14.

# Benchmark

The public question sets measure how well recall ranks text. The synthetic fixture checks the links between records.

## Public question sets

Each system ranked the same records for the same questions. The saved result has the place of each piece of evidence.
[The result files](../benchmark/public) contain no text of the sets. `scripts/report-public.mjs` computes each number between the next two lines from them, and the release gate checks this page against them.

<!-- public results: start -->

**Ranking quality (nDCG@10):**

| Set              | Questions | Words only | 0.2.0 | 0.5.0, processor | 0.5.0, graphics card |
| ---------------- | --------: | ---------: | ----: | ---------------: | -------------------: |
| LongMemEval-S    |       328 |       90.8 |  92.4 |             95.1 |                 97.3 |
| LoCoMo           |     1,036 |       48.6 |  44.8 |             59.1 |                 71.4 |
| ArguAna          |     1,406 |       40.9 |  50.8 |             61.7 |                 66.8 |
| SciFact (tuned)  |       300 |       68.4 |  71.9 |             75.6 |                 77.8 |
| NFCorpus (tuned) |       323 |       32.3 |  34.7 |             36.6 |                 36.0 |

**Change of that quality with the graphics card, and its 95% interval:**

| Set              |             From 0.2.0 | From 0.5.0 on the processor |
| ---------------- | ---------------------: | --------------------------: |
| LongMemEval-S    |    +4.9 (+3.3 to +6.6) |         +2.2 (+1.2 to +3.3) |
| LoCoMo           | +26.6 (+24.8 to +28.3) |      +12.4 (+11.4 to +13.4) |
| ArguAna          | +16.1 (+14.4 to +17.8) |         +5.2 (+4.1 to +6.3) |
| SciFact (tuned)  |    +5.9 (+3.4 to +8.5) |         +2.2 (+0.4 to +4.0) |
| NFCorpus (tuned) |    +1.3 (-0.2 to +2.8) |         -0.6 (-1.7 to +0.4) |

**Questions with all the evidence in the first five results, in percent, all questions:**

| Set                    | Questions | Words only | 0.2.0 | 0.5.0, processor | 0.5.0, graphics card |
| ---------------------- | --------: | ---------: | ----: | ---------------: | -------------------: |
| LongMemEval-S, by chat |       470 |       86.2 |  89.1 |             93.0 |                 95.1 |
| LoCoMo, by message     |     1,535 |       48.3 |  46.4 |             58.3 |                 70.4 |
| LoCoMo, by chat        |     1,535 |       78.4 |  77.5 |             81.8 |                 86.4 |

**LoCoMo by type of question, same measure, by message:**

| Type        | Questions | Words only | 0.2.0 | 0.5.0, processor | 0.5.0, graphics card |
| ----------- | --------: | ---------: | ----: | ---------------: | -------------------: |
| multi-hop   |       282 |        8.5 |  10.3 |             16.0 |                 27.7 |
| open-domain |        92 |       16.3 |  18.5 |             20.7 |                 37.0 |
| single-hop  |       841 |       60.2 |  56.7 |             72.5 |                 84.3 |
| temporal    |       320 |       61.6 |  59.1 |             69.1 |                 81.3 |

**Place of the last piece of evidence with the graphics card, in percent of the questions that need five or fewer:**

| Questions           | Number | First 5 | 6 to 10 | 11 to 100 | Not in the first 100 |
| ------------------- | -----: | ------: | ------: | --------: | -------------------: |
| LongMemEval-S       |    467 |    95.7 |     3.0 |       0.6 |                  0.6 |
| LoCoMo              |  1,512 |    71.5 |     5.8 |      10.6 |                 12.1 |
| LoCoMo, multi-hop   |    262 |    29.8 |     9.2 |      26.0 |                 35.1 |
| LoCoMo, open-domain |     89 |    38.2 |     9.0 |      16.9 |                 36.0 |
| LoCoMo, single-hop  |    841 |    84.3 |     4.6 |       6.4 |                  4.6 |
| LoCoMo, temporal    |    320 |    81.3 |     5.0 |       7.5 |                  6.3 |

<!-- public results: end -->

### How to read the tables

- **Words only** is the word search of this version without a model.
- **0.2.0** is the default ranking of the last public version, with the same embedding model.
- **0.5.0, processor** uses the small reranker. Every computer can run it.
- **0.5.0, graphics card** uses [two rerankers](gpu-reranker.md) on a Windows graphics card.
- nDCG@10 is 100 when all the evidence is at the top of the list. Evidence at a lower place counts less.
- An interval that does not contain zero shows a change that is probably not chance. For LoCoMo, it compares whole conversations, because the questions about one conversation depend on each other.

A record is one chat in LongMemEval-S, one message in LoCoMo, and one document in the other sets.
For LongMemEval-S, a record holds only the messages of the user, not the answers of the assistant.
We left out the questions that have no evidence to find. These are the unanswerable questions of LongMemEval-S and the adversarial questions of LoCoMo.

The first two tables leave out the questions that helped to choose the settings.
"Tuned" marks a set that helped to choose them, so its result is not independent.
The tables with percentages use all questions, because other projects report full sets.

### Limits

- We ran these tests ourselves. Nobody has repeated them yet.
- The sets hold chats and documents of other people. They do not show how well agents find the records that they write.
- A ranking score does not show that an agent finishes more work. We have no such test.
- Each LongMemEval-S question has about 48 chats, and each LoCoMo conversation has at most 689 messages. The largest document set has about 8,700 records. We did not test larger stores.
- All records have the same trust, date, and scope here. The sets do not test these factors or the links.
- The graphics card did not improve the ranking of NFCorpus.
- Questions that join facts from many chats stay difficult. The last two tables show how much is lost.

Before you compare a score with another project, make sure that both use the same rule and the same unit.
"One piece of evidence found" is much easier than "all evidence found", and a chat is easier to find than a message.

### No answer scores

We do not report how often a model answers correctly. In our test, Claude Sonnet 5.6 answered 150 LongMemEval questions without any memory, and 80.7% of the answers were correct.
We then changed the facts in 78 of the chats. Without a memory, 3.8% of the answers were correct, and 71 of 78 answers gave the old public fact.
The model probably saw the public set in its training. We tested one model only.

### Run it yourself

You need a clone of this repository, Node.js 22 or newer, and the local models.

1. Install and build with `npm ci` and `npm run build`.
2. Install the local models with [this command](upgrade-v0.3.md#prepare-the-database). It needs a memory database, and the benchmark does not read it. For the last column, also do [the steps for the graphics card](gpu-reranker.md#install).
3. Download the sets into one data folder. The scripts do not download them.

   | Set                        | File                                                                                                                                                                                                                                                                                                                                         | License         |
   | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
   | LongMemEval-S              | [`longmemeval_s_cleaned.json`](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/98d7416c24c778c2fee6e6f3006e7a073259d48f/longmemeval_s_cleaned.json), 277 MB                                                                                                                                                           | MIT             |
   | LoCoMo                     | [`locomo10.json`](https://raw.githubusercontent.com/snap-research/locomo/cbfbc1dba6bc53d00625212a0f22d55ffee7c1fc/data/locomo10.json), 3 MB                                                                                                                                                                                                  | CC BY-NC 4.0    |
   | ArguAna, SciFact, NFCorpus | [`arguana.zip`](https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/arguana.zip), [`scifact.zip`](https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip), [`nfcorpus.zip`](https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/nfcorpus.zip), 9 MB. Unpack them into the data folder. | See each source |

4. Run one set, for example LoCoMo:

   ```text
   node scripts/benchmark-public.mjs locomo --data <data folder> --models <model folder> --out my-result.json
   ```

   The script stops if a file differs from the file of our results.

5. For the 0.2.0 column, build the tag `v0.2.0` in a second clone. Then add `--previous <that clone>/dist`.
6. `npm run report:public` prints the tables of the files in `benchmark/public`.

Different processors and graphics cards round numbers differently, so a few questions can change their place.

### How we chose the settings

1. The script divides LongMemEval-S by a hash of the question ID. It uses three of the ten LoCoMo conversations for tuning.
2. A grid over passage size, weights, and reranker depth used the tuning questions, SciFact, and NFCorpus.
3. For the graphics card, only tuning questions chose the design. Two candidates for the large model then ran on the other questions. The better one on the tuning questions was also the better one there.

A larger embedding model made no useful difference after the reranker. The reranker score does not show if an answer exists, so recall does not use it to stay silent.
Trust, scope, and age come from a private set of real questions. The boost for new records helped a little. The boost for near scopes made no difference that the test could show.

## Synthetic fixture

The fixture seed is `20260828`. The fixture contains:

- 100 direct questions.
- 100 one-hop questions.
- 100 two-hop questions.
- 100 negative questions.
- 350 decoy records.

The fixture hash is `3355d651277048f4cc7b5c309d28057b854f9271105d03fc4e86dc7a0abedca5`.

The test measures Recall@5, MRR, direct recall, linked recall, negative abstention, direct loss, and decoy contamination.

### Result of the fixture

The two-hop configuration reached `1.0000` Recall@5. Lexical-only retrieval reached `0.3333`.

Direct Recall@5 stayed at `1.0000`. Negative abstention stayed at `1.0000`. Decoy contamination stayed at `0.0000`.

The two-hop MRR was `0.6111`. Linked records rank after their lexical seed, which explains the MRR difference.

### Limits of the fixture

The synthetic keys create clear graph-retrieval cases. Real projects have ambiguity, stale records, conflicting edges, and different query distributions.

Run a project-specific evaluation before you change a production memory policy.

## Private pilot

An earlier private fixture family tested one-hop retrieval in a multi-agent tiered system.

Direct Recall@5 stayed at `0.92`. Link-only Recall@5 rose from `0.00` to `0.27`. A 350-decoy run reached `0.19`.

Those numbers describe one private fixture family. This repository contains no source records or question text from that pilot.

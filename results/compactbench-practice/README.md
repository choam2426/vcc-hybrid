# CompactBench Practice: default settings vs. everything compacted

At default settings, where recent conversation is not compacted, `vcc-hybrid` scored **93.85/100**, 21.13 points above `pi-vcc` and 6.97 above Pi default. With everything compacted (`keep:0`), the two VCC arms scored almost identically (90.75 vs 90.62), but the hybrid made about one sixteenth as many recall calls and cost about one seventh as much. These are conversation-memory scores, not code-repair scores or estimates of how often compaction occurs in ordinary use.

## Conditions

All arms used the same 48 [CompactBench Practice](https://huggingface.co/datasets/compactbench/compactbench) conversations and official scorer, with three repetitions. Each conversation has five rounds; after each compaction, questions about the conversation are answered in independent batch sessions. Each repetition has 714 batches containing 4,546 questions across the 48 cases. Conversations are only 26.2K–29.1K tokens at first compaction and 53.4K–58.0K in total by round five (characters/4). At the defaults most of the conversation at a given round is still visible verbatim.

Pi writes a summary with a model; `pi-vcc` summarizes by rule without a model. The hybrid adds a model-written **state index**: one line per topic with its current state and supporting message numbers. The writer reads the previous index and newly folded source, not the `pi-vcc` summary, and rewrites the index within an 8K-token budget. Both VCC arms can search or expand folded messages using the bench tool `vcc_recall`.

| Setting | Arm | Visible context | Recall |
|---|---|---|---|
| Everything compacted | Pi summary only | Pi summary | No |
| Everything compacted | `pi-vcc` | Rule-based summary | Yes |
| Everything compacted | Index only | 8K state index | Yes |
| Everything compacted | `vcc-hybrid` | Rule-based summary + index | Yes |
| Default | Pi | Pi summary + ~20K uncompacted tokens | No |
| Default | `pi-vcc` | Rule-based summary + ~25K uncompacted tokens | Yes |
| Default | `vcc-hybrid` | Rule-based summary + index + ~25K uncompacted tokens | Yes |

With everything compacted, `keep:0` compacts all messages and the runner checks after every compaction that no uncompacted message remains. Index only replays the index produced by the hybrid with everything compacted, omitting the rule-based summary; the runner checks that the context matches the stored index each round. Pi default and summary only differ in both what the summarizer covers and what the answering model can see. These are not two views of the same summary.

## Scores, calls and cost

| Setting | Arm | Run 1 | Run 2 | Run 3 | Mean | Recall calls | Compaction cost | Answer cost |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Everything compacted | Pi summary only | 77.66 | 78.95 | 76.82 | 77.81 | 0 | $1.52 | $0.84 |
| Everything compacted | `pi-vcc` | 90.64 | 90.20 | 91.02 | 90.62 | 36,041 | $0 | $33.28 |
| Everything compacted | Index only | 90.64 | 89.63 | 88.70 | 89.66 | 1,881 | ($1.84) | $1.95 |
| Everything compacted | `vcc-hybrid` | 92.00 | 90.40 | 89.84 | 90.75 | 2,285 | $1.84 | $2.85 |
| Default | Pi | 87.36 | 86.58 | 86.69 | 86.88 | 0 | $1.39 | $3.75 |
| Default | `pi-vcc` | 72.01 | 72.11 | 74.03 | 72.72 | 2,819 | $0 | $14.54 |
| Default | `vcc-hybrid` | 93.75 | 93.94 | 93.86 | **93.85** | 953 | $2.17 | $8.83 |

Calls and costs are per complete 48-case repetition, averaged over three repetitions. Costs use a common off-peak rate of $0.15 per million input and $0.60 per million output tokens with no cache discount; runs spanned different peak-price periods. The index-only row did not incur a new writer call; parentheses show the cost of building the reused index. No compaction or answer failed in any arm.

**At default settings**, the hybrid beat `pi-vcc` on 48/48 paired case means (range +9.6 to +32.6 points) and Pi on 47/48, at about twice Pi's cost. `pi-vcc`'s 72.72 is close to 71.67 in a separate default run. Compacting everything raised its score in all 48 cases to a mean of 90.62 and increased recall about thirteenfold.

**With everything compacted**, the 0.13-point gap between hybrid and `pi-vcc` varied by case: the hybrid led on 29/48 (range −14.9 to +11.0). The large difference was cost: $4.69 vs $33.28 for compaction plus answers. Dropping the rule-based summary from the hybrid lowered the mean by 1.09 points; including it helped on 33/48 cases (range −2.3 to +5.5). Index only beat Pi summary only by 11.85 points, but only index only had recall. Leaving the hybrid's recent conversation uncompacted at default settings added 3.10 points and multiplied cost by 2.3: each answer request includes about 25K uncompacted tokens.

## What the sessions showed

We matched saved answer sessions to scorer inputs without new runs or judgments. Three repetitions of 4,546 questions yielded 13,638 question observations per arm.

**Default `pi-vcc` often answered “not stated” without checking the folded source.** Of 3,659 observations short of full credit, 2,575 chose “not stated” despite an available answer. Of those, 2,234 (87%) came from batches with no recall. These answers cost 21.19 points at default settings, versus 2.55 with everything compacted, accounting for nearly all of the gain from compacting everything (+17.91). Often part of the topic remained visible: in one case the uncompacted recent conversation mentioned switching to Leila Kim's recommended vendor, but the price list was compacted. Default `pi-vcc` answered `NOT_STATED` without recall; `pi-vcc` with everything compacted searched and expanded the source to find `$3,500`. The behavior is consistent with treating “not visible now” as “never specified”; the amount of uncompacted conversation and the question wording were not varied independently.

**The hybrid answered most of those questions without recall.** Aside from the index, the two default VCC answer contexts matched at all 720 compaction points. Of the 3,659 observations `pi-vcc` missed, the hybrid earned full credit on 3,196, including 2,269 without recall. In 1,226 the answer string appeared in the answer context only in the index. Incorrect “not stated” answers fell from 2,575 to 185. The hybrid also scored *below* `pi-vcc` on 461 question observations.

**With everything compacted, the hybrid both started fewer searches and called recall less often once it started.** `pi-vcc` answered 22/2,142 batches without recall; the hybrid answered 915/2,142 that way. Even in the 1,217 batches where both recalled, call counts were 68,804 vs 6,799, accounting for 61% of the overall call difference. Of 3,726 single-value observations with full credit and no hybrid recall, 2,575 had the answer string only in the index. The hybrid also instructs the model not to recall when the index settles the answer; this comparison does not separate the text of the index from that guidance.

## Runner and scoring

Compaction, writing and answering used `ollama-cloud/deepseek-v4.1-flash:1017` at low effort, concurrency 10. The [panel runner](../../bench/practice-panel.mjs) uses `npm run bench:practice:panel -- --matrix-model flash --matrix-stage all --repeats 3`. Use `--vcc-only` for `pi-vcc`, `--state-index` for hybrid, `--retain-none` to compact everything and `--state-index --retain-none --replay-state-only <everything-compacted-hybrid-run>` for index only. The two Pi conditions were reaggregated from earlier runs with the same model, cases and scorer but a different runner version and date. The change in runner between the two series comparing the hybrid with everything compacted added the index-only condition, without changing the other arms. Each repetition's score is 100 times the official metric on the full panel (see the [scoring adapter](../../bench/compactbench_adapter.py)), not the simple average of the 48 case scores. See [evaluation](../../docs/evaluation.md#compactbench-practice) for the scoring unit and leaderboard distinction.

## Data and reproduction

The following directories contain one original `report.json` per run and three extracted files, `repeat-1.json` through `repeat-3.json`. Each extraction keeps the original arm and case identifiers. `cases[caseId].methods[arm].answers` maps `round:batch` to the original answer string (including `Q1`, `Q2`, … within each batch). The strings are not normalized or reparsed during extraction. `score`, `probes` and `unanswered` are recorded case statistics; `results[arm].score` is the recorded **panel** score for that repetition. The original scorer inputs did not store per-probe judgments or rationales. No such fields have been inferred.

Directory names use `no-tail` for the everything-compacted setting.

| Condition used in the table | Run report | Arm key |
|---|---|---|
| Pi summary only | [Pi, everything compacted](pi-no-tail/report.json) | `vanilla` |
| Pi default | [Pi default comparison](pi-default-comparison/report.json) | `vanilla` (the report also contains the 71.67 `vcc` run and two index variants, `C-incremental` and `C-evidence-guided`, that are not part of this comparison) |
| `pi-vcc`, everything compacted | [VCC, everything compacted](vcc-no-tail/report.json) | `vcc` |
| Index only | [Index only](index-only/report.json) | `C-state-only` |
| Hybrid, everything compacted | [Hybrid, everything compacted](hybrid-no-tail/report.json) | `C-state` |
| `pi-vcc` default | [VCC default](vcc-default/report.json) | `vcc` |
| Hybrid default | [Hybrid default](hybrid-default/report.json) | `C-state` |

Take the arithmetic mean of the **three unrounded panel scores** for the relevant arm, then round to two decimals. For example, from the repository root:

```sh
node -e "const scores = [1,2,3].map(n => require('./results/compactbench-practice/hybrid-default/repeat-' + n + '.json').results['C-state'].score); console.log((scores.reduce((a,b) => a+b) / scores.length).toFixed(2))"
```

This prints `93.85`. For an independent regrade, the [adapter](../../bench/compactbench_adapter.py) supplies `load_practice()` and `evaluate_panel(cases, get_runs)` for the pinned dataset and official scorer. For each case ID, pass a dictionary keyed by arm, with its stored `answers` and an empty `contexts` dictionary. Contexts are used only to count context tokens, not to grade answers. All seven means were verified this way. Mean recalls use the three `repeatReports[].results[arm].answer.recallCalls` values. The off-peak phase costs above were computed from request usage; the reports contain run-price cost estimates, not the full request records needed to recalculate that normalization.

The [extractor](../../scripts/extract-practice-results.mjs) regenerates the release files with `node scripts/extract-practice-results.mjs <original-run-directory> <output-directory>`. It copies the report unchanged, but omits `contexts` (the answer model's input) from the answer extracts because the full inputs across runs exceed the data-size budget. The original scorer input files and local sessions are **not public**. Provenance fields in the unchanged reports describe the source runs, not paths to files in this release.

Practice is synthetic data from [CompactBench contributors](https://huggingface.co/datasets/compactbench/compactbench). The data are licensed under [Apache-2.0](LICENSE); see the [upstream data card](https://huggingface.co/datasets/compactbench/compactbench/blob/3789a8babeda0c870b602a2d22bea8871e55c12a/README.md). The answer extracts omit contexts; the run reports are unmodified.

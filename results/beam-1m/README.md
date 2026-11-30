# BEAM 1M: memory after ten compactions

After ten compactions of a million-token conversation, `vcc-hybrid` scored **0.540**, compared with **0.498** for `pi-vcc` and **0.436** for Pi default. The hybrid beat Pi default on 31 of 35 conversations. Its mean advantage over `pi-vcc` was 0.042, but 22 wins and 13 losses did not meet the prespecified sign-test threshold of 0.025.

## Conditions

We used all 35 [BEAM 1M](https://github.com/mohammadtavakoli78/BEAM) conversations once. Each contains 1,556–3,008 messages in ten blocks. Each block end triggers compaction (roughly 100K tokens at a time); each method leaves its default amount of recent conversation uncompacted. After the tenth compaction, each of 20 questions (two in each of ten categories) gets its own branch with Pi's default system prompt. Pi default uses a model-written summary. `pi-vcc` uses a rule-based summary and can recall folded messages. The hybrid adds the latest rewritten state index and recall guidance. The compaction, writer and answering model was `openai/gpt-6.1-terra` at medium effort; judging used the same model at low effort. Question wording, judge prompts and aggregation follow BEAM. See the [evaluation design](../../docs/evaluation.md#beam-1m).

| Arm | Overall | Recalls/question | First answer request after compaction (input tokens) |
|---|---:|---:|---:|
| Pi default | 0.436 | 0 | 25,245 |
| `pi-vcc` | 0.498 | 3.18 | 26,071 |
| `vcc-hybrid` | 0.540 | 1.24 | 33,750 |

### Prespecified comparisons

Average the two question scores within each category, then the ten category means within each conversation. Pair overall scores by conversation; intervals resample conversations 10,000 times. Sign-test significance uses a Bonferroni correction for two comparisons.

| Hybrid minus | Mean difference [95% CI] | Wins / losses | Sign-test p |
|---|---:|---:|---:|
| `pi-vcc` | +0.042 [0.018, 0.067] | 22 / 13 | 0.18 |
| Pi default | +0.104 [0.075, 0.134] | 31 / 4 | <0.001 |

Both tests support a difference from Pi default. Against `pi-vcc` the interval excludes zero but the sign test does not meet the threshold. The analysis did not specify a tie-breaker, so we do not claim a difference.

### By category

Each cell averages 70 questions (35 conversations × 2).

| Category | Pi default | `pi-vcc` | `vcc-hybrid` |
|---|---:|---:|---:|
| Abstention | 0.84 | 0.54 | 0.70 |
| Contradiction resolution | 0.29 | 0.38 | 0.44 |
| Event ordering | 0.25 | 0.26 | 0.27 |
| Information extraction | 0.35 | 0.67 | 0.64 |
| Instruction following | 0.66 | 0.61 | 0.75 |
| Knowledge update | 0.21 | 0.57 | 0.57 |
| Multi-session reasoning | 0.41 | 0.50 | 0.52 |
| Preference following | 0.73 | 0.67 | 0.74 |
| Summarization | 0.46 | 0.44 | 0.43 |
| Temporal reasoning | 0.15 | 0.35 | 0.35 |

The recall-enabled arms led Pi default by 0.20–0.36 on information extraction, knowledge update and temporal reasoning. Against `pi-vcc`, the hybrid gained most on abstention (+0.16), instruction following (+0.14), contradiction resolution (+0.07) and preference following (+0.07). Information extraction fell by 0.03; remaining differences were at most 0.02. Pi default led both recall-enabled arms on abstention by 0.14–0.31.

## What the sessions showed

We compared answer sessions, final indexes and grading records question by question. We did not generate new answers or judgments.

**The final index contained evidence for most of the hybrid's gains.** Across 210 instruction-following, contradiction and preference questions, the hybrid outscored `pi-vcc` on 66. On 55, the extra credited facts, instructions or preferences were explicit in the final index and the model did not recall. On five the index contained related clues only, and on six the evidence was in messages expanded through recall. In conversation 21 the index recorded a preference for early-morning appointments: the hybrid included it in scheduling advice without recall, whereas `pi-vcc` did not. Apart from the index, the answer contexts matched in all 35 conversations; recall guidance also changed, so this does not isolate the index's effect.

**Most zero scores on abstention followed recall.** `pi-vcc` recalled on 69/70 questions and the hybrid on 47/70. All 27 `pi-vcc` zeros and 15 of the hybrid's 18 followed recall. Recall was also followed by full credit 32 and 30 times respectively. Across all arms the 54 zero-credit answers break down as follows:

| Content of zero-credit answer | Pi default | `pi-vcc` | Hybrid |
|---|---:|---:|---:|
| Answered with a detail from the conversation | 4 | 10 | 9 |
| Presented advice or general explanation as an observed fact | 3 | 13 | 4 |
| Related fact, but wrong person, time or emotion | 2 | 4 | 5 |

For instance, in conversation 24 `pi-vcc` recalled advice that *attending* a cooking class could teach new recipes, then reported that the person *had learned* recipes there. Four zero-credit Pi answers, seven `pi-vcc` and seven hybrid answers first said there was no information and then added details.

**The index approached its 32,000-character budget late in the conversation.** The number of conversations at or above 31,000 characters after rounds 1–10 was 0, 0, 0, 2, 10, 23, 33, 32, 34 and 34. At the last round, 34 of 35 answer contexts included 553–2,682 fewer tokens than the writer produced, consistent with trimming the end to fit the budget. The correlation between the number of near-budget rounds and overall conversation score was −0.009; we did not test a larger budget. All 350 writes succeeded, 168 exceeded 31,000 characters, and the final indexes averaged 31,562 characters (range 26,058–31,987).

## Cost and time

| Arm | Cost/compaction | Time/compaction | Answer cost/question | Answer time/question |
|---|---:|---:|---:|---:|
| Pi default | $0.125 | 72 s | $0.0100 | 5.8 s |
| `pi-vcc` | $0 | 0.08 s | $0.0143 | 14.3 s |
| `vcc-hybrid` | $0.150 | 118 s | $0.0169 | 9.8 s |

Hybrid compaction cost about 20% more than Pi default and took 1.6 times as long. Its rule-based summary needs no model call; the writer accounts for the model cost and dominates the time. The first hybrid answer request carried about 8,500 more tokens than Pi default. Although hybrid answers cost the most, they used about 40% as many recalls as `pi-vcc` and finished sooner.

Times are means per phase. With three arms running together, compaction took 15–28 minutes per conversation and its 20 answers took 3–7 minutes at up to five questions in parallel. Catalog-price estimates, not invoices: compaction across all conversations cost $43.59 for Pi default and $52.33 for the hybrid; answering cost $7.00, $10.01 and $11.84 for Pi, `pi-vcc` and the hybrid. Judging, including answers subsequently replaced, cost $11.92. Ten compactions per 20 questions is an unusually high ratio; compaction and answer costs should be read separately.

## Limits and retries

This compares product configurations, not the index alone. There is one run per conversation, and the same model family answers and judges every arm. The default system prompt's instruction to be concise may work against longer summaries and event-ordering answers. Compaction happens at fixed block boundaries rather than at Pi's automatic context threshold.

One `pi-vcc` answer in conversation 20 recovered from a request error, not a 429; it cost a few seconds but no lost score. Other included compaction and answering requests had no errors or retries. The `pi-vcc` and hybrid answers for conversations 32–34 replace attempts with 37 rate-limit (429) retries; the replacements limited concurrent requests to six. Only the included results are distributed.

## Data and license

[report.json](report.json) contains the run plan, per-conversation scores, paired comparisons, cost/time and recall totals. `vanilla`, `vcc` and `C-state` correspond to Pi default, `pi-vcc` and `vcc-hybrid`. Each `conversation-N` contains [answers.json](conversation-1/answers.json) (question and model answer) and [scores.json](conversation-1/scores.json) (category, question index, score and rubric judgments). Match by arm, category and index. To reproduce overall scores, average question scores by category within conversation, then average categories within conversation and conversations within arm. See the [report and unit aggregation](../../bench/beam.mjs) for paired tests and per-phase units. Compaction metrics come from the same compressed sessions used as inputs to answering. The `answersFrom` path in the unchanged report identifies the original run, not a directory in this release. Request logs, session files, superseded attempts and full raw judge responses are excluded.

**The data in this directory are licensed under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).** They include questions from [BEAM](https://github.com/mohammadtavakoli78/BEAM), with answers and scores from this evaluation. See the [upstream license notice](https://github.com/mohammadtavakoli78/BEAM#-license) and the [BEAM paper](https://arxiv.org/abs/2510.27246) by Mohammad Tavakoli, Alireza Salemi, Carrie Ye, Mohamed Abdalla, Hamed Zamani and J Ross Mitchell. The repository's code license is separate.

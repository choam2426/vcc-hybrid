# vcc-hybrid

[한국어](README.ko.md)

`vcc-hybrid` is a [Pi](https://github.com/earendil-works/pi) extension that keeps track of current decisions and their source messages when a long conversation is compacted.

## Install in Pi

```sh
pi install npm:vcc-hybrid
```

Remove `pi-vcc` first if you use it: both extensions handle Pi's compaction. Then work as usual. To inspect the result, run `/compact` and open the index with `/vcc-hybrid state`.

## What survives compaction?

Suppose the team plans to ship on Friday, then moves the release to Monday in message 412. When someone asks “When do we ship?”, finding the Friday message isn't enough. The agent needs to know which decision still holds.

```text
[State Index]
- Release date — moved to Monday; Friday plan cancelled (#412).
```

Pi sees **a rule-based summary, an index of current facts with source numbers, and the recent conversation in full**. The agent can answer the release question from that line or use `vcc_hybrid_recall` to open message 412 for the exact wording. To search the source yourself, run `/vcc-hybrid recall release`.

![Older messages become a summary and an index; the release-date entry points back to message 412.](docs/charts/how-it-works-dark.svg)

## When does the index get rewritten?

The npm release (v0.1.1) writes the index at compaction. The **development version on `main`** starts that work earlier:

![The writer reads through message 412 while the agent continues from 413. Both parts are available after compaction.](docs/charts/write-ahead-dark.svg)

1. **Write ahead.** Near the compaction threshold, the session model reads the previous index and the current conversation. It rewrites the whole index, so a newer decision can replace an older one rather than just adding another entry.
2. **Compact.** If the write is still running, compaction waits. When it uses that index, it keeps every message that arrived after the writer's snapshot. If there is no usable index, it writes one at compaction instead.
3. **Resume.** The index heading identifies the last message the writer saw. If a later message changes the release date again, that message takes precedence.

To keep two recent user turns explicitly, use `/compact keep:2`. To emphasize a topic, use a prompt such as `/compact focus on deployment constraints`. See the [method](docs/method.md) for thresholds and failure handling.

## Benchmark results (v0.1.0)

All measurements were made in Pi with the state-index prompt shipped in v0.1.0, against Pi's default summary and `pi-vcc`. We did not compare with Claude Code's or Codex's compaction. The three benchmarks measure different things; their scores should not be combined. See the [evaluation design](docs/evaluation.md).

### CompactBench Practice

Each of 48 conversations was compacted at the end of each round, then tested on earlier details. We ran each condition three times with DeepSeek V4.1 Flash at low effort. At first compaction the conversations were only about 26–29K tokens long, so most of the conversation stayed uncompacted at default settings.

![Average score, vcc_recall calls and estimated cost for Pi, pi-vcc and vcc-hybrid, with default settings and with everything compacted.](docs/charts/practice-dark.svg)

| Setting | Arm | Run 1 | Run 2 | Run 3 | Mean /100 | Recall calls | Compaction cost | Answer cost |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Default | Pi | 87.36 | 86.58 | 86.69 | 86.88 | 0 | $1.39 | $3.75 |
| Default | `pi-vcc` | 72.01 | 72.11 | 74.03 | 72.72 | 2,819 | $0 | $14.54 |
| Default | `vcc-hybrid` | 93.75 | 93.94 | 93.86 | **93.85** | 953 | $2.17 | $8.83 |
| Everything compacted | Pi summary only | 77.66 | 78.95 | 76.82 | 77.81 | 0 | $1.52 | $0.84 |
| Everything compacted | `pi-vcc` | 90.64 | 90.20 | 91.02 | 90.62 | 36,041 | $0 | $33.28 |
| Everything compacted | Index only | 90.64 | 89.63 | 88.70 | 89.66 | 1,881 | ($1.84) | $1.95 |
| Everything compacted | `vcc-hybrid` | 92.00 | 90.40 | 89.84 | 90.75 | 2,285 | $1.84 | $2.85 |

Recall calls and estimated costs are per 48-conversation run, averaged over the three runs at common off-peak prices. The parenthesized $1.84 is the cost of building the reused index, not a new charge for the index-only arm.

The hybrid had the highest mean score at default settings. With everything compacted, it scored just 0.13 points above `pi-vcc` but made about 1/16 as many recalls at about 1/7 of the combined compaction and answer cost. [Analysis by condition and source data](results/compactbench-practice/README.md)

### Code repair after compaction

Each arm resumed 22 unfinished repairs nine times per task with GPT-6.1 Terra at medium effort. Each metric uses six resumes per task (132 per arm); the eight-work-response checkpoint and final outcomes use different combinations of runs. This tests a single compaction before resuming, not repeated compaction during a long task.

![Pass rate within eight work responses and cost per resume for full history, Pi summary, pi-vcc and vcc-hybrid.](docs/charts/code-repair-dark.svg)

| Arm | Pass within 8 work responses | Final pass | Responses/resume | Recalls/resume | Est. cost/resume |
|---|---:|---:|---:|---:|---:|
| Full history (uncompacted) | 118/132 (89%) | 124/132 (94%) | 7.8 | 0 | $0.026 |
| Pi summary | 100/132 (76%) | 123/132 (93%) | 10.7 | 0 | $0.031 |
| `pi-vcc` | 104/132 (79%) | 121/132 (92%) | 11.3 | 1.2 | $0.027 |
| `vcc-hybrid` | 112/132 (85%) | 121/132 (92%) | 9.2 | 0.4 | $0.032 |

The hybrid passed 85% of resumes within the official eight-work-response limit, but its pass-rate comparisons with Pi summary and `pi-vcc` did not meet the corrected significance threshold. Without a response limit, it finished in fewer responses on average than either of the other compacted arms. [Per-task results and paired tests](results/code-repair-resume/README.md)

### BEAM 1M

Each arm ran all 35 million-token conversations once with GPT-6.1 Terra at medium effort. Each conversation was compacted ten times before the agent answered 20 questions.

![Overall score, recall, compaction cost and time, answer cost per question, and score by question type for Pi, pi-vcc and vcc-hybrid on BEAM 1M.](docs/charts/beam-dark.svg)

| Arm | Overall score | Recalls/question | Input tokens in first answer request after compaction |
|---|---:|---:|---:|
| Pi default | 0.436 | 0 | 25,245 |
| `pi-vcc` | 0.498 | 3.18 | 26,071 |
| `vcc-hybrid` | 0.540 | 1.24 | 33,750 |

| Arm | Est. cost/compaction | Time/compaction | Est. answer cost/question | Answer time/question |
|---|---:|---:|---:|---:|
| Pi default | $0.125 | 72 s | $0.0100 | 5.8 s |
| `pi-vcc` | $0 | 0.08 s | $0.0143 | 14.3 s |
| `vcc-hybrid` | $0.150 | 118 s | $0.0169 | 9.8 s |

The hybrid outscored Pi default on 31 of 35 conversations. It outscored `pi-vcc` on 22, which did not meet the sign-test threshold. Compaction took longer than with `pi-vcc`, but the hybrid made fewer recalls and averaged 9.8 rather than 14.3 seconds per answer. [Category scores and paired comparisons](results/beam-1m/README.md)

## Check locally

```sh
mise install
mise exec -- npm ci --ignore-scripts
mise exec -- npm run typecheck
mise exec -- npm test
mise exec -- npm run pi:vanilla -- --version
mise exec -- npm run pi:vcc -- --version
mise exec -- npm run bench:practice -- --dry-run
```

Both version checks use Pi 1.6.0 from the [lockfile](package-lock.json). `pi:vanilla` loads no extension; `pi:vcc` loads only `@sting8k/pi-vcc` 0.12.0. The [bench adapter](bench/hybrid-compaction.mjs) connects the hybrid to the [Pi runner](bench/pi-baseline.mjs). The dry run checks the compaction, recall and grading path on one case with a mock model. It downloads data and scorer dependencies on first use but makes no paid model calls. Mock scores are not performance results. [Verification details](docs/method.md#verification) distinguish unit tests, session replay and real-model tests.

## License

The code is [MIT](LICENSE). [extension/vcc/](extension/vcc/) derives from `pi-vcc` by sting8k and retains its [MIT notice](extension/vcc/LICENSE). CompactBench Practice data are Apache-2.0. [BEAM result data](results/beam-1m/README.md#data-and-license) are CC BY-SA 4.0. [Code repair results](results/code-repair-resume/README.md#data-and-aggregation) use Compact-Bench; its own contributions are Apache-2.0 and upstream material retains its own terms.

## Acknowledgments and references

- [VCC](https://github.com/lllyasviel/VCC) (View-oriented Conversation Compiler) is the rule-based approach `pi-vcc` builds on: [View-oriented Conversation Compiler for Agent Trace Analysis](https://arxiv.org/abs/2603.29678).
- [pi-vcc](https://github.com/sting8k/pi-vcc) supplies the rule-based summary and recall design; [Pi](https://github.com/earendil-works/pi) supplies the agent and compaction API.
- [CompactBench](https://github.com/compactbench/compactbench): [Practice dataset](https://huggingface.co/datasets/compactbench/compactbench) and [scoring methodology](https://compactbench.com/methodology/).
- [Compact-Bench](https://github.com/cai-jianfeng/compact-bench): [task-preservation study](https://arxiv.org/abs/2610.31710) and [dataset](https://huggingface.co/datasets/caijanfeng/compact-bench), with tasks derived from [SWE-bench](https://github.com/SWE-bench/SWE-bench).
- [BEAM](https://github.com/mohammadtavakoli78/BEAM): [Beyond a Million Tokens: Benchmarking and Enhancing Long-Term Memory in LLMs](https://arxiv.org/abs/2510.27246).
- [You don’t need long context](https://arxiv.org/abs/2611.05306): [Appendix A](https://arxiv.org/html/2611.05306v1#A1) describes compaction as selecting what the next stretch of work needs, rather than summarizing the execution trace.
- [Citation metadata](CITATION.cff).

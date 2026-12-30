# vcc-hybrid

[한국어](README.ko.md)

`vcc-hybrid` is a [Pi](https://github.com/earendil-works/pi) extension that keeps track of current decisions and their source messages when a long conversation is compacted.

## Install in Pi

```sh
pi install npm:vcc-hybrid
```

Remove `pi-vcc` first if you use it: both extensions handle Pi's compaction. Then work as usual. To inspect the result, run `/compact` and open the index with `/vcc-hybrid state`.

**What gets sent:** When the [background writer](#when-does-background-compact-start) starts, it sends the conversation to the session model with Pi's edits and deletions applied. **Text another extension masks only in the agent's outgoing request may still reach the model.** The writer can proceed even when the two requests differ. This can increase costs, even if compaction never uses the index.

## Why a state index?

If a summary leaves out the answer, the agent can search the original messages. But it has to know when to look, and a search can return an earlier decision instead of its replacement. Finding a failed test run doesn't establish that the test still fails.

## The state index

Each line records **the last known state of one topic and the message that supports it**. For example, `- Logout test failed (#15)` gives the result; opening #15 gives the exact error. Messages that arrived after the index was written are newer evidence.

![A schema constraint and a test failure become two index entries, each pointing to its original message.](docs/charts/index-sources.svg)

**Figure 1. The index points into the log; it doesn't duplicate it.** The first line settles whether the schema can change. The second doesn't say which HTTP status the test received. Rather than searching the session for “logout,” the agent can open #15 and read the exact value: `500`.

## How it works

**Background compact writes the state index while the agent works.** Pi replaces older messages only at compaction.

### What the next turn sees

Compaction replaces older conversation in the model's input, not in the session log. The conversation portion of the next request has three parts, in order:

1. **VCC rule-based summary.** The extension uses summary code derived from [`pi-vcc`](https://github.com/sting8k/pi-vcc), a Pi implementation inspired by [VCC](https://github.com/lllyasviel/VCC). It extracts files, commands and user requests from older messages. No model call is needed for this part.
2. **State index.** At the end of the summary, `[State Index]` records decisions, constraints and progress by topic, with source message numbers. The model sees the latest index on this branch, not a stack of earlier indexes. It can open a cited original with `vcc_hybrid_recall`.
3. **Recent conversation.** Pi includes the retained messages themselves, including tool results. When compaction uses the index from background compact, **everything after the last message the writer saw stays here**. Earlier recent turns can stay too.

![Three snapshots of the same 272K window: nearly full, compacted into a summary, index and recent messages, then filling again as new turns arrive.](docs/charts/compaction.svg)

**Figure 2. Compaction reduces usage, not the size of the window.** At #17 the index still reports the logout failure as of #15, but the retained output says `12 passed` at #17. New questions, replies and tool results append after it, starting at #18. When usage reaches the threshold again, the cycle repeats. All three bars use the same 272K window as Figure 3. Only conversation content is shown; segment sizes after compaction are illustrative.

### When does background compact start?

At the end of a completed turn, after its tool results are saved, the extension checks context usage. Pi's compaction threshold is the model's context window minus the reserved tokens. The writer can start one margin earlier: **30,000 tokens or 15% of the full window, whichever is smaller**.

The writer sends the current conversation (including the previous index) to the session model at the session's thinking level, with one extra instruction: return the complete updated index. This is an extra request outside the conversation; its instruction and reply do not become conversation turns. The agent keeps working, so messages that arrive after the snapshot are not in that index.

![The writer can start around 226K, before the 256K compaction threshold in a 272K window.](docs/charts/compaction-threshold.svg)

**Figure 3. Writing and compaction start at different points.** The bar spans a 272K window. Reserving about 16K puts the compaction threshold near 256K. With a 30K head start, the writer can launch at a turn boundary from about 226K onward. In this example #15 is the last message at launch: the writer sees the current conversation **through #15**, not just messages starting at #15. The 30K margin is not a retention budget.

### What if compaction starts before the writer finishes?

![The agent works alongside the writer until #17, then waits for the existing request to finish.](docs/charts/compaction-timing.svg)

**Figure 4. Compaction waits for the existing request.** The timeline zooms in on the same run from #15. At #17 the agent reaches the threshold and waits for the existing write; it does not launch a second one. The finished index still describes the conversation as of #15, so the result at #17 remains in the recent messages in Figure 2.

| At compaction | What happens |
|---|---|
| A usable index is ready | Use it immediately, build the rule-based summary and keep the unread messages. |
| The writer is still running | Wait. If the result is usable, follow the same path; if the write fails, write at compaction instead. |
| No usable index | Write at compaction. This also applies when a requested focus changes what the index should emphasize, or the cut would remove messages the index never saw. |

If background compact fails, the extension can retry once on a later turn before compaction. If the update at compaction also fails, the extension keeps the previous index and its coverage marker, so a later update can revisit the missed messages.

### What changes on the next compaction?

At the next update the writer reads the previous index alongside the current conversation. With #17 in view, it can revise “Logout test failed (#15)” to “Logout test passes after the fix (#15, #17).” The schema constraint still holds. The new index **replaces** the old one; the agent doesn't inherit two indexes that disagree about the latest result.

To keep two recent user turns explicitly, use `/compact keep:2`. To emphasize a topic, use a prompt such as `/compact focus on deployment constraints`. See the [method](docs/method.md) for thresholds and failure handling, or the [design](docs/design.md) for what to preserve when changing compaction or recall.

## Benchmark results (v0.1.0)

All measurements were made in Pi with the state-index prompt shipped in v0.1.0, against Pi's default summary and `pi-vcc`. In these runs, the index was written at compaction; the reported times and costs were not measured with background compact. We did not compare with Claude Code's or Codex's compaction. The three benchmarks measure different things; their scores should not be combined. See the [evaluation design](docs/evaluation.md).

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

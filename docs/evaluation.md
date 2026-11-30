# What the benchmarks measure

Practice measures memory for a conversation, code repair measures whether a model can resume interrupted work, and BEAM measures memory after ten successive compactions. The three scores have different units and are **not combined**.

## Measurement units

| Unit | What counts |
|---|---|
| Score | Use the benchmark's scorer. A timeout or error that prevents an answer counts as incorrect, not missing. |
| Cost | Estimate from provider prices and usage for each model request, including billed retries. Track ordinary and cached input separately. Each result specifies its pricing convention; these estimates are not invoices. |
| Elapsed time | Within a case, sum the elapsed time of all compaction rounds and answer batches, including model waits, local work and retry delays. This is not wall-clock time for a parallel benchmark run. |
| Compaction | Measure context size directly after compaction, using a common token counter: summary plus retained context, excluding material recalled while answering. Count compaction cost and time **once per round**, even if it uses several model requests or several answer batches branch from it. Pi's model summary and the hybrid's writer both belong to this phase. |
| Answer batch | Count recall calls, model requests and model responses separately. Final answers, tool-calling responses and responses cut short by an output limit count as responses. Provider errors and aborts count only as requests. |
| Model request | Record phase, provider/model, effort, duration, token usage, retry status and outcome. Request time is diagnostic: do not add it to elapsed time a second time. |

Records identify the method, conversation, compression round and, for answers, the question batch. Start, end and failure records cover phases with no model call as well as successful calls. Public files contain results, not the underlying sessions or model request logs. Session-level findings in the result documents are observations from those private logs, not claims that all diagnostics can be reconstructed from scores alone.

## CompactBench Practice

The [Practice comparison](../results/compactbench-practice/README.md) uses the [CompactBench dataset and scorer](https://github.com/compactbench/compactbench) rather than the official leaderboard setup: some arms can read folded source messages. Practice has 48 synthetic English workplace conversations, five compaction rounds each and 4,546 probes. At the specified round boundaries, independent answer sessions branch from the same compacted context. Questions are batched in groups of up to eight within a round: 714 batches per repetition, **not** 714 independent conversations. The official metric averages across failure types; correctly identified “not stated” probes do not contribute to its denominator. Uncertainty should be assessed by pairing conversations, not treating individual probes or batches as independent samples.

The **summary-only** control uses `--summary-only --matrix-model flash --matrix-stage all --repeats 3`. Pi summarizes all messages in the first round, then its previous summary plus new messages. It uses Pi's own prompt and serialization, which can truncate an individual tool result to 2,000 characters. Everything is compacted, so the answering model sees only the summary and questions, without recall. Pi's default arm both summarizes a *different range* and leaves about 20K tokens of recent conversation uncompacted for answering; the difference is not a test of showing or hiding the recent part next to a fixed summary. Answer batches have no response-count limit. The default timeout for compaction and answering is ten minutes per phase; timed-out phases count in the score and are also tracked separately.

## Code repair after compaction

[Compact-Bench](https://github.com/cai-jianfeng/compact-bench) provides 35 frozen histories, about 2K–12K tokens each: too short for ordinary Pi compaction. Compact the entire history once, recent turns included, then resume from identical code and a fixed repair prompt. Evaluate with the task's `FAIL_TO_PASS` tests. This measures loss at **one** compaction, not repeated automatic compaction during a long coding session.

| Design choice | Value |
|---|---|
| Cohort | 22 tasks after the 13 exclusions below |
| Arms | Full history (no compaction), Pi summary, `pi-vcc`, `vcc-hybrid` with a rewritten 8K state index |
| Model | `openai/gpt-6.1-terra`, medium effort for Pi summarization, index writing and resumed work |
| Tools | Pi read, shell, edit and write; `vcc_recall` for the two VCC arms |
| Checkpoint | Snapshot when the eighth response calling at least one work tool finishes. A response calling recall *and* a work tool counts; recall alone does not. The agent does not know the checkpoint. |
| End | Final answer without a tool call; safety limit of 50 total responses (including recall-only) or 30 minutes per resume. Score the current state and count any capped runs. |
| Repetitions | 3 per arm and task per main run (264 resumes). See the [result](../results/code-repair-resume/README.md) for pooling and replacements. |
| Environment | Docker with Python 3.9 and Node. The agent's shell runs unprivileged; only root can read the credential volume. |

**Exclusions.** The original study omits `pytest-dev__pytest-10051` and `pytest-dev__pytest-7236`. Python 3.9 cannot collect the target ID `test_valid_idents[True]` for `pytest-dev__pytest-7324`. The unmodified repository already passes the target tests for `pytest-dev__pytest-5809`. The frozen pre-resume snapshot already passes for `pallets__flask-5014`, `psf__requests-5414`, `pytest-dev__pytest-5631`, `pytest-dev__pytest-6202`, `pytest-dev__pytest-7205`, `pytest-dev__pytest-7432`, `pylint-dev__pylint-6903`, `sympy__sympy-13480` and `pydata__xarray-4629`: these would test only whether an agent breaks a working repair.

The grader retains upstream `setup_instance` and `force_state`. It removes stale `__pycache__` when restoring a snapshot. A pytest exit code other than 0 or 1, or an error count in its final summary, is an environment error. Searching all output for “ERROR collecting” would misclassify tests of pytest itself. As in [SWE-bench](https://github.com/SWE-bench/SWE-bench), the grader restores files covered by `test_patch` to the base commit plus the test patch just before scoring. Otherwise an agent could weaken or delete the target tests.

Eight-work-response pass rate matches the original study's budget without making recall consume work slots. Final pass rate and total responses, tokens and cost measure the effort needed to recover lost context. Each resume records outcome, termination reason, work responses, recall and tool calls, time and cost. Each **task** is one statistical unit. For each pass metric, pair the hybrid with `pi-vcc` and with Pi summary using per-task differences in pass counts, a sign test and a bootstrap confidence interval resampling tasks.

## BEAM 1M

The [BEAM 1M comparison](../results/beam-1m/README.md) uses all 35 million-token conversations. Each contains 1,556–3,008 messages in ten blocks. Ten categories with two questions each test memory, including updated facts, contradictions, standing instructions and preferences. Number messages by position: conversations 5, 26, 33 and 34 have a later block whose source numbering restarts at zero but whose content is distinct. Scoring uses questions and rubrics, not those message numbers.

| Design choice | Value |
|---|---|
| Arms | Pi default, `pi-vcc`, `vcc-hybrid`; each leaves its default amount of recent conversation uncompacted. The hybrid index budget is 8K estimated tokens (32,000 characters, trimmed to a complete line). |
| Compaction | At each block end, about 100K tokens at a time, ten times per conversation; automatic compaction disabled. |
| Answers | After the last compaction, branch into an independent session for each of 20 questions. Both VCC arms can use recall. Use Pi's default system prompt, including “Be concise in your responses”, with arm-neutral session directory names. |
| Model | `openai/gpt-6.1-terra`, medium effort for compaction, index writing and answers; low effort for judging. |
| Limits | 15 minutes per compaction or answer phase, 10 minutes for index writing. One run per conversation. |

The [runner](../bench/beam.mjs) follows BEAM's question wording, judge prompts, response interpretation and aggregation. Event ordering uses Kendall tau-b rescaled to 0–1. Other categories average rubric-item judgments (0, 0.5 or 1). The official parser accepts some noncanonical responses (`"yes" in response`, `float(score)`); the report counts these. Average the two questions within each category, then average the ten categories within each conversation. The primary metric is this conversation score. For hybrid minus each comparator, report the mean paired difference, a 95% bootstrap interval (10,000 resamples of conversations, Mulberry32) and a sign test. Bonferroni correction for the two comparisons gives a threshold of 0.025.

Secondary measures are category scores, writer failures, cost and time per compaction and per question, recalls per question, and input tokens for the first answer request after compaction. Ten compactions for only 20 questions puts much more weight on compaction than in ordinary use; a combined dollar total describes only this workload. The hybrid changes the tool's recall guidance as well as adding the index, so this is a comparison of two complete configurations. Practice uses a different model and score scale.

`npm run bench:beam` runs the evaluation. `--answers-from <run-directory>` reuses compression sessions and their measured costs; compression does not use the answering system prompt. Unfinished conversations in the source run are skipped and reported. `--phases` limits concurrent phases across conversations (default 6), `--parallel` limits concurrent conversations (default 3); both are recorded at run start. A failed compaction, failed answer or empty answer fails the arm. `--resume <run-directory>` reruns incomplete arms; the report counts failed attempts and is marked `partial` until all 35 conversations are complete.

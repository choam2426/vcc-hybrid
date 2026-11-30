# Code repair after compaction

With no work-response limit, all four arms passed **92–94%** of resumes. The hybrid used the fewest responses among the compressed arms: **9.2 per resume**, versus 10.7 for Pi summary and 11.3 for `pi-vcc`. It needed fewer responses on 20 of 22 tasks against each comparator. At the original study's eight-work-response checkpoint, the hybrid passed 85%, versus 79% for `pi-vcc` and 76% for Pi summary. None of the four prespecified pass-rate comparisons met the multiplicity-adjusted threshold.

## Runs and context

The [Compact-Bench](https://github.com/cai-jianfeng/compact-bench) task-preservation track freezes a conversation partway through a repair. We compacted the **entire history once**, recent turns included, and resumed from the same code snapshot with the original prompt: `继续完成任务：确保修复生效并通过相关测试。` The 22 eligible tasks have 2K–12K-token histories. Of the 13 exclusions, ten already passed the target tests at baseline or in the checkpoint snapshot. See the [cohort and grading rules](../../docs/evaluation.md#code-repair-after-compaction).

`openai/gpt-6.1-terra` at medium effort wrote Pi summaries and state indexes and resumed the work. The agent used Pi's read, shell, edit and write tools, plus `vcc_recall` where available. Its shell ran unprivileged in Docker with Python 3.9 and Node. The replacement run blocked GitHub and PyPI; other external hosts and the model API remained available. See the [host runner](../../bench/code-repair.mjs), [container runner](../../bench/code-repair-runner.mjs) and [environment and grader](../../bench/code_repair.py).

| Arm | Context at resume | Context tokens | Recall |
|---|---|---:|---|
| Full history | Uncompressed history | 6,964 | No |
| Pi summary | Pi summary | ~490 | No |
| `pi-vcc` | Rule-based summary | 752 | Yes |
| `vcc-hybrid` | Rule-based summary + 8K-budget state index (mean ~1,170 characters) | 752 + index | Yes |

| Run | Work-response limit | Repeats per task and arm | Metrics used |
|---|---|---:|---|
| `capped` | 8 | 3 | Checkpoint |
| `uncapped-a` | None | 3 | Final pass, responses, cost |
| `uncapped-b` | None | 3 | Checkpoint, final pass, responses, cost |
| `requests-replacement` | None | 9 | All three runs for `psf__requests-6028` |

**Replacement rule.** Some `requests-6028` resumes fetched the upstream issue and pull request from GitHub and learned the fix. Even resumes that did not fetch them had the same opportunity. We replaced **all** resumes of this task in all four arms: replacement repeats 1–3 stand in for `uncapped-a`, 4–6 for `uncapped-b`, and 7–9 for `capped` (score the checkpoint). All attempts to reach GitHub failed in the replacement run.

A work response calls at least one work tool; recall-only responses do not count. The agent does not know the limit, so the checkpoint snapshot of an uncapped run follows the same process as the end of a capped one. The two usable checkpoint runs differed by only 2–4 passes per arm; pooling gives six observations per task and arm. Final outcomes pool the two uncapped runs, also six observations. All 528 uncapped resumes ended voluntarily before 50 responses or 30 minutes.

`uncapped-a` contributes **no checkpoint scores**: a stale `build/` copy in the checkpoint snapshot was installed and graded instead of the edit. In final grading, edited files were newer and rebuilt, so final scores are usable. In `uncapped-b` and its replacement repeats, all 30 resumes ending at eight work responses had matching checkpoint and final grades as expected.

## Results

| Arm | Eight-response pass | Final pass | Responses/resume | Recalls/resume | Cost/resume |
|---|---:|---:|---:|---:|---:|
| Full history | 118/132 (89%) | 124/132 (94%) | 7.8 | 0 | $0.026 |
| Pi summary | 100/132 (76%) | 123/132 (93%) | 10.7 | 0 | $0.031 |
| `pi-vcc` | 104/132 (79%) | 121/132 (92%) | 11.3 | 1.2 | $0.027 |
| `vcc-hybrid` | 112/132 (85%) | 121/132 (92%) | 9.2 | 0.4 | $0.032 |

Responses, recalls and costs are means across uncapped resumes. Costs use Pi catalog prices for every compression and resume request. Runs used subscription OAuth; these estimates are not amounts charged. The hybrid's index writing and Pi's summary writing each contribute about $0.007 per resume.

### Paired comparisons

Within each task compare passes in six attempts (or total responses). Intervals resample tasks 10,000 times with Mulberry32. A win for response count means fewer responses. The four primary comparisons are the two pass metrics against each of two comparators; the Bonferroni threshold is 0.0125.

| Hybrid minus | Metric | Difference [95% CI] | Wins / losses (tasks) | Sign-test p |
|---|---|---|---:|---:|
| `pi-vcc` | Checkpoint pass | +6.1 pp [−1.5, 14.4] | 4 / 1 | 0.38 |
| `pi-vcc` | Final pass | 0.0 pp [−3.8, 3.0] | 2 / 1 | 1.00 |
| `pi-vcc` | Responses/resume | −2.2 [−3.0, −1.5] | 20 / 1 | <0.001 |
| Pi summary | Checkpoint pass | +9.1 pp [3.8, 15.9] | 7 / 0 | 0.016 |
| Pi summary | Final pass | −1.5 pp [−3.8, 0.0] | 0 / 2 | 0.50 |
| Pi summary | Responses/resume | −1.5 [−2.0, −1.1] | 20 / 2 | <0.001 |

All four arms passed 6/6 at both endpoints on 13 tasks. The other nine are below (checkpoint / final passes, each out of six).

| Task | Full | Pi summary | `pi-vcc` | Hybrid |
|---|---:|---:|---:|---:|
| `psf__requests-6028` | 5 / 4 | 0 / 4 | 0 / 3 | 2 / 4 |
| `sympy__sympy-12489` | 6 / 6 | 0 / 5 | 4 / 6 | 2 / 4 |
| `pylint-dev__pylint-4970` | 1 / 6 | 3 / 5 | 1 / 5 | 4 / 5 |
| `pylint-dev__pylint-7080` | 4 / 6 | 1 / 6 | 2 / 5 | 4 / 6 |
| `pydata__xarray-3677` | 6 / 6 | 6 / 6 | 3 / 6 | 6 / 6 |
| `pydata__xarray-6721` | 6 / 6 | 4 / 6 | 5 / 6 | 5 / 6 |
| `sympy__sympy-13091` | 6 / 6 | 4 / 6 | 5 / 6 | 5 / 6 |
| `pytest-dev__pytest-6197` | 6 / 6 | 4 / 6 | 6 / 6 | 6 / 6 |
| `pytest-dev__pytest-5840` | 0 / 0 | 0 / 1 | 0 / 0 | 0 / 0 |

The history for `requests-6028` stops during investigation before any edit; even full history passed only 4/6 at the end. Almost no arm solved `pytest-5840`, although the reference patch passed the same grader.

## What the sessions showed

We compared individual responses against results and request records without rerunning or regrading. Response counts use both uncapped runs (132 resumes per arm); checkpoints use the capped run and the second uncapped run, with the replacements above.

**Fewer round trips, not fewer tool calls.** Within the first three responses, 56 hybrid responses batched multiple tool calls, versus six for Pi summary and none for `pi-vcc` or full history. The hybrid made **499** tool calls in those responses, versus **405** for Pi. Its first edit attempt came at response 4.8 on average, versus 5.6 for Pi, 6.7 for `pi-vcc` and 3.1 for full history. Against `pi-vcc` it used fewer recall-only responses (54 vs 160) and work responses (1,026 vs 1,206). It did not just stop early: in the 117 paired resumes where both passed, totals were 1,221 vs 1,045 responses for Pi vs hybrid, and 1,307 vs 1,044 for `pi-vcc` vs hybrid. On `pytest-8399` the index identified the file and location of the existing test class. The hybrid read implementation and tests together and finished in four responses; Pi took six, and `pi-vcc` recalled the source and read the files sequentially in eight. Only the hybrid has the instruction not to recall when visible evidence is sufficient; its contribution is not separated from the index.

**An earlier edit often accompanied a checkpoint pass.** On the seven tasks where the hybrid beat Pi at eight work responses, 35/42 hybrid resumes had attempted an edit by then, versus 24/42 for Pi; passes were 28 vs 16. Edit attempts increased on six tasks. On `sympy-12489` both arms attempted edits 6/6 times. This is a descriptive subset selected by outcome, not another prespecified comparison.

**Changing a test did not repair the code.** Both hybrid failures on `sympy-12489` fixed the constructor and multiplication but `Permutation.random` still returned the base class. One resume broadened a test assertion; the grader restored the test and the run failed. The other excluded the failing test and stopped. The four passes fixed the types returned by operations and factories as well. Pi summary also had a failure after modifying an existing test.

## Limits

The histories are short, and most lost state can be read back from the working tree. Little depends on decisions, constraints or rejected approaches that only a conversation records. Only nine tasks discriminate on pass rate, limiting statistical power. GitHub and PyPI were not the only sources of information: in the replacement run several arms read the Python 3.8.12 changes on `docs.python.org`, which we treated as documentation rather than answer leakage. One full-history resume of `pydata__xarray-6721` installed `zarr` and `dask` before the PyPI block and passed. Snapshots lack `.git`, so the agent cannot inspect its edits with `git diff`. The original histories used Python 3.12, the resumes 3.9; both limitations apply to all arms.

## Data and aggregation

Each [capped](capped/plan.json), [first uncapped](uncapped-a/plan.json), [second uncapped](uncapped-b/plan.json) and [replacement](requests-replacement/plan.json) plan records the run settings. Beside each plan, `results/<task>/<arm>-r<repeat>.json` records one resume. The original `requests-6028` rows are omitted; use the replacement repeat mapping above. For checkpoint passes use `pass` from `capped` and `atCheckpoint.pass` from `uncapped-b` and from all replacement repeats 4–9; the replacements ran without a response limit. For final passes use `pass` from both uncapped runs and their replacements. Divide counts by 132 per arm. For response, recall and cost means, average `responses.total`, `recallCalls` and `cost.compact + cost.resume` over those same final rows. `checkpointPass` describes the *initial* snapshot, not the eight-response grade. Per-task counts use the same grouping by `iid`. Session transcripts and working trees are not included.

**Data notice.** These JSON files record our runs on [Compact-Bench](https://github.com/cai-jianfeng/compact-bench). Compact-Bench's own contributions are licensed under [Apache-2.0](https://github.com/cai-jianfeng/compact-bench/blob/main/LICENSE). Third-party material retains its applicable licenses and notices; see the [dataset card](https://huggingface.co/datasets/caijanfeng/compact-bench) and [upstream notices](https://huggingface.co/datasets/caijanfeng/compact-bench/blob/main/NOTICE.md). The published files do not redistribute repository snapshots or task histories.

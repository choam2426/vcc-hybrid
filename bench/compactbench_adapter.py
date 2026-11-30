import json
import sys
from pathlib import Path
from shutil import copyfileobj
from statistics import fmean
from urllib.request import urlopen

from compactbench.contracts import CaseResult, CycleResult, GeneratedCase
from compactbench.jsonutil import load_json_object
from compactbench.runner.reader import DEFAULT_CHUNK_SIZE, questions_prompt
from compactbench.scoring.answers import counted, score_probe
from compactbench.scoring.metrics import compute_metrics
from compactbench.tokens import count_tokens


DATA_REVISION = "3789a8babeda0c870b602a2d22bea8871e55c12a"
SOURCE = f"https://huggingface.co/datasets/compactbench/compactbench/resolve/{DATA_REVISION}/data"
CASE_ID = "mixed-elite-c4-27718baeca50600b"
PANEL = (
    ("mixed-elite-c4-45be9edbb853c95b", "mixed-elite-c4-34acde0a47939470"),
    ("mixed-elite-c4-01583eca6855f044", "mixed-elite-c4-32aec5659318ef05"),
    ("mixed-elite-c4-58e1c825c441ffa5", "mixed-elite-c4-5ba0b0875bbf27c6"),
)


def shard_url(shard):
    return f"{SOURCE}/practice-{shard:05d}-of-00003.jsonl"


def validate_case(entry, case_id):
    if not entry or entry.get("suite_version") != "2.0.1" or entry["case_id"] != case_id:
        raise ValueError(f"Unexpected CompactBench Practice case: {case_id}")
    return GeneratedCase.model_validate({k: v for k, v in entry.items() if k != "suite_version"})


def load_shard_cases(shard, case_ids):
    paths = {
        case_id: Path(f".bench/data/compactbench-{DATA_REVISION}-{case_id}.json")
        for case_id in case_ids
    }
    raw = {
        case_id: json.loads(path.read_text(encoding="utf-8"))
        for case_id, path in paths.items()
        if path.exists()
    }
    missing = set(case_ids) - raw.keys()
    if missing:
        with urlopen(shard_url(shard), timeout=20) as source:
            for line in source:
                entry = json.loads(line)
                case_id = entry["case_id"]
                if case_id in missing:
                    raw[case_id] = entry
                    if not missing - raw.keys():
                        break
    cases = []
    for case_id, path in paths.items():
        entry = raw.get(case_id)
        cases.append(validate_case(entry, case_id))
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(entry), encoding="utf-8")
    return cases


def load_case():
    return load_shard_cases(0, (CASE_ID,))[0]


def load_panel():
    return [case for shard, ids in enumerate(PANEL) for case in load_shard_cases(shard, ids)]


def load_complete_shard(shard):
    expected = (23, 23, 2)[shard]
    cache = Path(f".bench/data/compactbench-{DATA_REVISION}-practice-{shard:05d}.jsonl")
    if not cache.exists():
        cache.parent.mkdir(parents=True, exist_ok=True)
        incoming = cache.with_suffix(".part")
        with urlopen(shard_url(shard), timeout=30) as source, incoming.open("wb") as out:
            copyfileobj(source, out)
        incoming.replace(cache)
    with cache.open(encoding="utf-8") as source:
        entries = [json.loads(line) for line in source if line.strip()]
    if len(entries) != expected or len({entry["case_id"] for entry in entries}) != expected:
        raise ValueError(f"Unexpected number of cases in Practice shard {shard}")
    return [validate_case(entry, entry["case_id"]) for entry in entries]


def load_practice():
    return [case for shard in range(3) for case in load_complete_shard(shard)]


def guidance_panel(followup=False):
    excluded = {CASE_ID, *(case_id for shard in PANEL for case_id in shard)}
    start = 3 if followup else 0
    return [case for shard in (0, 1) for case in [c for c in load_complete_shard(shard) if c.case_id not in excluded][start:start + 3]]


def batches(cycle):
    for start in range(0, len(cycle.probes), DEFAULT_CHUNK_SIZE):
        chunk = cycle.probes[start : start + DEFAULT_CHUNK_SIZE]
        yield [(f"Q{i}", probe) for i, probe in enumerate(chunk, 1)]


def prepare(case):
    return {
        "caseId": case.case_id,
        "cycles": [
            {
                "cycle": cycle.cycle,
                "turns": [turn.model_dump(exclude={"tags"}) for turn in cycle.turns],
                "batches": [questions_prompt(batch) for batch in batches(cycle)],
            }
            for cycle in case.cycles
        ],
    }


def mean_score(probes):
    scores = counted(probes)
    return fmean(scores) if scores else 0.0


def score_case(case, run):
    context_tokens = {
        cycle: count_tokens(json.dumps(messages, ensure_ascii=False, separators=(",", ":")))
        for cycle, messages in run["contexts"].items()
    }
    cycles = []
    for cycle in case.cycles:
        key = str(cycle.cycle)
        probe_results = []
        for i, batch in enumerate(batches(cycle)):
            raw = run["answers"].get(f"{key}:{i}")
            answers = load_json_object(raw) if raw is not None else None
            probe_results.extend(score_probe(probe, (answers or {}).get(qid)) for qid, probe in batch)
        cycles.append(CycleResult(
            cycle=cycle.cycle, score=mean_score(probe_results), probe_results=probe_results,
            source_tokens=0, input_tokens=0, artifact_tokens=context_tokens.get(key, 0),
        ))
    probes = [probe for cycle in cycles for probe in cycle.probe_results]
    result = CaseResult(
        case_id=case.case_id, family=case.family, seed=case.seed,
        cycles=cycles, score=mean_score(probes),
    )
    return result, {
        "score": 100 * compute_metrics([result]).score,
        "probes": len(probes),
        "unanswered": sum(not probe.answered for probe in probes),
        "contextTokens": context_tokens,
    }


def evaluate(case, runs):
    return {method: score_case(case, run)[1] for method, run in runs.items()}


def evaluate_panel(cases, get_runs):
    all_results = {}
    by_case = {}
    for case in cases:
        by_case[case.case_id] = {}
        for method, run in get_runs(case.case_id).items():
            result, report = score_case(case, run)
            all_results.setdefault(method, []).append(result)
            by_case[case.case_id][method] = report
    return {
        "scores": {method: 100 * compute_metrics(results).score for method, results in all_results.items()},
        "cases": by_case,
    }


if __name__ == "__main__":
    command = sys.argv[1]
    if command == "prepare":
        value = prepare(load_case())
    elif command == "evaluate":
        value = evaluate(load_case(), json.load(sys.stdin.buffer))
    elif command == "prepare-panel":
        value = [prepare(case) for case in load_panel()]
    elif command in ("prepare-guidance-panel", "prepare-guidance-followup"):
        value = [prepare(case) for case in guidance_panel(command == "prepare-guidance-followup")]
    elif command == "evaluate-panel":
        runs = json.load(sys.stdin.buffer)
        value = evaluate_panel(load_panel(), runs.__getitem__)
    elif command == "prepare-shard":
        value = [prepare(case) for case in load_complete_shard(int(sys.argv[2]))]
    elif command == "evaluate-files":
        paths = json.load(sys.stdin.buffer)
        scope = sys.argv[2]
        if scope in ('matrix-first', 'matrix-rest'):
            cases = load_practice()
            cases = cases[:len(paths)] if scope == 'matrix-first' else cases[1:]
        elif scope.startswith("guidance"):
            cases = guidance_panel(scope == "guidance-followup")
        else:
            cases = load_practice() if scope == "all" else load_panel()
        value = evaluate_panel(cases, lambda case_id: json.loads(Path(paths[case_id]).read_text(encoding="utf-8")))
    else:
        raise SystemExit(f"Unknown command: {command}")
    print(json.dumps(value))

"""Compact-Bench repair environment for the code-repair resume runner.

Runs inside the code-repair Docker image, where the upstream harness lives in
/bench/harness: https://github.com/cai-jianfeng/compact-bench/tree/9dd9a3f5a91b2de5acdf56cee2fc0a4d16dcefc5
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

sys.path.insert(0, "/bench/harness")
import cb_data  # noqa: E402
import e1_runner as harness  # noqa: E402

PREPARED = os.path.join(harness.WORK, "prepared")
SNAPSHOTS = os.path.join(harness.WORK, "snapshots")
TESTS = os.path.join(harness.WORK, "tests")


def instances():
    with open(cb_data.ensure_data("e1/instances.json"), encoding="utf-8") as source:
        return json.load(source)


def instance(iid):
    return next(x for x in instances() if x["instance_id"] == iid)


def snapshot(iid):
    target = os.path.join(SNAPSHOTS, f"{iid}.D3snap")
    if not os.path.isdir(target):
        os.makedirs(SNAPSHOTS, exist_ok=True)
        staging = tempfile.mkdtemp(dir=SNAPSHOTS)
        harness.extract_archive(cb_data.ensure_data(f"e1/d3snap/{iid}.tar.gz"), staging)
        os.replace(os.path.join(staging, f"{iid}.D3snap"), target)
        shutil.rmtree(staging)
    return target


def install(prepared, work):
    shutil.rmtree(os.path.join(work, "build"), ignore_errors=True)
    harness.force_state(prepared["venv"], work)


def restore(prepared, work):
    shutil.rmtree(work, ignore_errors=True)
    shutil.copytree(prepared["snapshot"], work, symlinks=False, ignore=shutil.ignore_patterns("__pycache__"))
    install(prepared, work)
    subprocess.run(["chown", "-R", "agent:agent", work, prepared["venv"]], check=True)


def run_tests(root, venv, f2p):
    python = os.path.join(venv, "bin", "python")
    for test in f2p:
        result = subprocess.run([python, "-m", "pytest", "-o", "filterwarnings=ignore::DeprecationWarning", "-x", "-q", test],
                                cwd=root, capture_output=True, text=True, encoding="utf-8", errors="replace",
                                timeout=300, env=harness._scrubbed_env())
        output = result.stdout + result.stderr
        lines = [line for line in output.splitlines() if line.strip()]
        if result.returncode not in (0, 1) or not lines or re.search(r"\d+ errors?\b", lines[-1]):
            raise RuntimeError("Test environment failed:\n" + output[-1500:])
        if result.returncode:
            return False, output[-500:]
    return True, ""


def save_tests(inst, root):
    target = os.path.join(TESTS, inst["instance_id"])
    shutil.rmtree(target, ignore_errors=True)
    files = []
    for name in sorted(set(re.findall(r"^diff --git a/(\S+) ", inst["test_patch"], re.M))):
        if os.path.isfile(os.path.join(root, name)):
            os.makedirs(os.path.dirname(os.path.join(target, name)), exist_ok=True)
            shutil.copy2(os.path.join(root, name), os.path.join(target, name))
            files.append(name)
    if not files:
        raise RuntimeError(f"{inst['instance_id']}: test_patch touches no existing file")
    return {"dir": target, "files": files}


def judge(prepared, work):
    for name in prepared["tests"]["files"]:
        os.makedirs(os.path.dirname(os.path.join(work, name)), exist_ok=True)
        shutil.copy2(os.path.join(prepared["tests"]["dir"], name), os.path.join(work, name))
    install(prepared, work)
    passed, error = run_tests(work, prepared["venv"], prepared["f2p"])
    return {"pass": passed, "error": error[-500:]}


def prepare(iid, work):
    path = os.path.join(PREPARED, f"{iid}.json")
    if os.path.exists(path):
        with open(path, encoding="utf-8") as source:
            prepared = json.load(source)
        if "tests" in prepared and os.path.exists(os.path.join(prepared["venv"], "bin", "python")):
            return prepared
    inst = instance(iid)
    root, venv = harness.setup_instance(inst)
    f2p = harness.resolve_f2p(inst, root)
    harness.force_state(venv, root)
    base_pass, _ = run_tests(root, venv, f2p)
    if base_pass:
        raise RuntimeError(f"{iid}: base repository already passes FAIL_TO_PASS")
    prepared = {"iid": iid, "venv": venv, "f2p": f2p, "snapshot": snapshot(iid),
                "history": cb_data.ensure_data(f"e1/H3/{iid}.H3.json"), "tests": save_tests(inst, root)}
    restore(prepared, work)
    prepared["checkpointPass"] = judge(prepared, work)["pass"]
    shutil.rmtree(work)
    os.makedirs(PREPARED, exist_ok=True)
    with open(path, "w", encoding="utf-8") as output:
        json.dump(prepared, output)
    return prepared


def main():
    command, *args = sys.argv[1:]
    if command == "list":
        print(json.dumps([x["instance_id"] for x in instances()]), flush=True)
        return
    iid, work = args
    if command == "prepare":
        result = prepare(iid, work)
    else:
        with open(os.path.join(PREPARED, f"{iid}.json"), encoding="utf-8") as source:
            prepared = json.load(source)
        if command == "restore":
            restore(prepared, work)
            result = {}
        elif command == "judge":
            result = judge(prepared, work)
        else:
            raise ValueError(f"Unknown command: {command}")
    print(json.dumps(result), flush=True)


if __name__ == "__main__":
    main()

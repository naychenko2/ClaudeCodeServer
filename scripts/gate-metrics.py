#!/usr/bin/env python3
# coding: utf-8
"""gate-metrics.py — метрики гейта по ветке: affected-miss, полные прогоны до L2, стена L2 (В2-G2).

Зачем: критерии успеха второй волны — affected-miss = 0 на первых 10 ветках, полных прогонов
на ветку ≤ 1,2, p50 стены L2 не вырос. Скрипт считает все три числа одной командой; правило
уровней L0/L1/L2 — docs/operations/testing.md, «Уровни прогона L0/L1/L2»; журнал —
docs/research/gate-metrics-2026-12.md.

Запуск (python3 -I, только stdlib + git + gh CLI; только ЧИТАЕТ — git, gh, файлы; пишет в stdout):
    python3 -I scripts/gate-metrics.py [--branch B | --pr N] [--run-id ID] [--base SHA]
                                       [--full-runs ФАЙЛ] [--selector-tree КАТАЛОГ] [--repo owner/name]
    без сети (самотест, разбор чужих данных):
    python3 -I scripts/gate-metrics.py --branch B --head-sha SHA --run-json ПРОГОН.json \
        --trx-dir КАТАЛОГ --affected-file СПИСОК.txt [--ci-yml ci.yml] [--full-runs ФАЙЛ]

Вывод: JSON-отчёт в stdout, последней строкой — сводка «gate-metrics: …» (с --json-only — только JSON).

(а) affected-miss. Упавшие тесты CI-прогона ветки берутся из TRX артефактов `trx-<key>` и
`test-hang-artifacts-<key>` (ci.yml, шаг Upload и выгрузка при падении), тест-проект — по
codeBase/storage теста в TRX. Набор отбора — `scripts/tests-affected.sh` на диффе
`<base>..<head>` (stdin-режим); base — merge-base с master. miss = упавший проект вне набора.
Флак не считается: упавший тест — флак, если (1) тот же тест где-то в TRX прогона прошёл или
(2) его шард (job «Backend (test <name>)», name по key из матрицы ci.yml) в ПОСЛЕДНЕЙ попытке
прогона зелёный — значит, упал в ранней попытке и прошёл перезапуском. Тест без проекта в TRX
считается промахом (консервативно: промах не прячется).

(б) Полные прогоны: строки `data/test-runs/full-runs.jsonl` (В2-G1, `{at, sessionId, tree,
branch, headSha, target, outcome}`) по ветке: branch совпал, либо branch пуст (detached HEAD), а
headSha — коммит ветки. Отказ (`refused`) прогоном не считается, показывается отдельно. Файл
дописывает сервер — неполная последняя строка (и любая битая) пропускается без падения.
Путь: --full-runs, иначе $CCS_DATA_DIR/test-runs/full-runs.jsonl, иначе <репо>/data/test-runs/….

(в) Стена L2 — `scripts/ci-phase-timing.py` по тому же прогону (от старта первой job до конца
последней); rerun=true — стена включает паузу до ручного перезапуска. Базовая линия — медиана
стены CI В2-A (docs/research/gate-speed-baseline-2026-12.md).
"""
import argparse
import importlib.util
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import zipfile
import xml.etree.ElementTree as ET

_here = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("cpt", os.path.join(_here, "ci-phase-timing.py"))
cpt = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cpt)

# p50 стены L2 по базовой линии В2-A: медиана стены CI по 3 выборкам, секунды
BASELINE_P50_L2 = 830
BASELINE_SOURCE = "docs/research/gate-speed-baseline-2026-12.md"
TEST_JOB_PREFIX = "Backend (test "
ARTIFACT_PREFIXES = ("trx-", "test-hang-artifacts-")
UNKNOWN_PROJECT = "?"
MATRIX_RE = re.compile(r'\{\s*name:\s*"([^"]+)"\s*,\s*key:\s*([\w-]+)')


# ---------- разбор входа ----------

def matrix_keys(ci_text):
    """{key: name} матрицы шардов из текста ci.yml («- { name: "monolith 1/6", key: m1, … }»)."""
    return {key: name for name, key in MATRIX_RE.findall(ci_text or "")}


def artifact_key(name):
    for prefix in ARTIFACT_PREFIXES:
        if name.startswith(prefix):
            return name[len(prefix):]
    return None


def project_of(path):
    """Имя проекта из пути dll/csproj: «…/ClaudeHomeServer.Tests.dll» → «ClaudeHomeServer.Tests»."""
    if not path:
        return None
    base = os.path.basename(path.replace("\\", "/"))
    for ext in (".dll", ".csproj"):
        if base.lower().endswith(ext):
            return base[:-len(ext)]
    return base or None


def read_trx(path):
    """[(тест, проект|None, исход)] одного TRX. Тест — testName результата (у xUnit — полное имя)."""
    root = ET.parse(path).getroot()
    ns = root.tag[1:root.tag.index("}")] if root.tag.startswith("{") else ""
    tag = (lambda n: "{%s}%s" % (ns, n)) if ns else (lambda n: n)
    defs = {}
    for ut in root.iter(tag("UnitTest")):
        method = ut.find(tag("TestMethod"))
        cls = method.get("className") if method is not None else None
        code = (method.get("codeBase") if method is not None else None) or ut.get("storage")
        defs[ut.get("id")] = (cls, project_of(code))
    out = []
    for r in root.iter(tag("UnitTestResult")):
        cls, project = defs.get(r.get("testId"), (None, None))
        name = r.get("testName") or "?"
        if cls and not name.startswith(cls + "."):
            name = cls + "." + name
        out.append((name, project, r.get("outcome")))
    return out


def find_trx(root):
    """[(имя артефакта, путь .trx)]: артефакт — подкаталог первого уровня (как раскладывает загрузка)."""
    found = []
    for entry in sorted(os.listdir(root)):
        sub = os.path.join(root, entry)
        if not os.path.isdir(sub):
            continue
        # «trx-m1@123» — несколько артефактов одного имени (разные попытки): суффикс отрезается
        name = entry.split("@", 1)[0]
        for dirpath, _, files in os.walk(sub):
            found += [(name, os.path.join(dirpath, f)) for f in sorted(files) if f.lower().endswith(".trx")]
    return found


# ---------- (а) affected-miss ----------

def classify_failures(trx_files, job_conclusions, matrix):
    """Упавшие тесты → (настоящие, флаки, разобрано TRX). trx_files — [(артефакт, путь)];
    job_conclusions — {имя job: conclusion} ПОСЛЕДНЕЙ попытки; matrix — {key: name}.
    Счётчик разобранных нужен отчёту: «TRX есть, ни один не разобран» — это не ноль падений."""
    rows, parsed = [], 0
    for artifact, path in trx_files:
        try:
            results = read_trx(path)
        except (ET.ParseError, OSError):
            continue  # битый TRX (обрыв testhost) — падения из него не видны, шард виден по job
        parsed += 1
        rows += [(artifact, name, project, outcome) for name, project, outcome in results]
    passed = {name for _, name, _, outcome in rows if outcome == "Passed"}
    real, flaky = {}, {}
    for artifact, name, project, outcome in rows:
        if outcome != "Failed":
            continue
        key = artifact_key(artifact)
        shard = matrix.get(key) if key else None
        job = TEST_JOB_PREFIX + shard + ")" if shard else None
        item = {"test": name, "project": project or UNKNOWN_PROJECT, "artifact": artifact, "job": job}
        if name in passed:
            flaky.setdefault(name, dict(item, reason="passed-elsewhere"))
        elif job and job_conclusions.get(job) == "success":
            flaky.setdefault(name, dict(item, reason="job-green-after-rerun"))
        else:
            real.setdefault(name, item)
    # Тест, упавший в одном TRX и записанный в настоящие раньше, чем нашёлся его зелёный двойник,
    # уже отсеян множеством passed выше: решение по тесту принимается по всему набору сразу
    return (sorted(real.values(), key=lambda x: x["test"]), sorted(flaky.values(), key=lambda x: x["test"]),
            parsed)


def affected_miss(real_failures, affected_paths):
    selected = {project_of(p) for p in affected_paths if p.strip()}
    failed = sorted({f["project"] for f in real_failures})
    missed = [p for p in failed if p not in selected]
    return {
        "affected_miss": len(missed),
        "missed_projects": missed,
        "failed_projects": failed,
        "selected_projects": sorted(selected),
    }


# ---------- (б) полные прогоны ----------

def read_full_runs(path):
    """(строки, пропущено): битые строки — и неполная последняя, которую сервер ещё дописывает, —
    пропускаются без исключения. Нет файла — (None, 0)."""
    try:
        with open(path, "rb") as f:
            data = f.read()
    except FileNotFoundError:
        return None, 0
    entries, skipped = [], 0
    for raw in data.decode("utf-8", errors="replace").split("\n"):
        line = raw.strip()
        if not line:
            continue
        try:
            value = json.loads(line)
        except ValueError:
            skipped += 1
            continue
        if isinstance(value, dict):
            entries.append(value)
        else:
            skipped += 1
    return entries, skipped


def count_full_runs(entries, branch, shas):
    mine = [e for e in entries
            if (branch and e.get("branch") == branch) or (not e.get("branch") and e.get("headSha") in shas)]
    by_outcome = {}
    for e in mine:
        by_outcome[e.get("outcome") or "?"] = by_outcome.get(e.get("outcome") or "?", 0) + 1
    runs = [e for e in mine if e.get("outcome") != "refused"]
    return {
        "count": len(runs),
        "refused": by_outcome.get("refused", 0),
        "by_outcome": by_outcome,
        "runs": [{"at": e.get("at"), "headSha": e.get("headSha"), "outcome": e.get("outcome")} for e in runs],
    }


# ---------- (в) стена L2 ----------

def l2_block(summary):
    if summary is None:
        return None
    wall = (summary.get("wall") or {}).get("seconds")
    return {
        "run_id": summary.get("run_id"),
        "attempt": summary.get("attempt"),
        "rerun": summary.get("rerun"),
        "conclusion": summary.get("conclusion"),
        "head_sha": summary.get("head_sha"),
        "wall_seconds": wall,
        "baseline_p50_seconds": BASELINE_P50_L2,
        "baseline_source": BASELINE_SOURCE,
        "delta_seconds": wall - BASELINE_P50_L2 if wall is not None else None,
    }


# ---------- отчёт ----------

def build_report(branch, head, base, run_summary, trx_files, matrix, affected_paths, full_runs, notes):
    report = {"branch": branch, "head_sha": head, "base_sha": base, "notes": list(notes)}
    jobs = (run_summary or {}).get("jobs") or []
    conclusions = {j.get("name"): j.get("conclusion") for j in jobs}
    test_jobs = [j for j in jobs if (j.get("name") or "").startswith(TEST_JOB_PREFIX)]
    if run_summary is None:
        report["affected"] = None
        report["notes"].append("нет завершённого CI-прогона на head ветки — affected-miss не считается")
    else:
        real, flaky, parsed = classify_failures(trx_files, conclusions, matrix)
        any_red = any(j.get("conclusion") == "failure" for j in test_jobs) or bool(run_summary.get("rerun"))
        block = affected_miss(real, affected_paths) if affected_paths is not None else None
        if affected_paths is None:
            report["notes"].append("набор tests-affected.sh не получен — affected-miss не считается")
        elif not trx_files and any_red:
            # Шарды падали, а TRX нет (истёк срок артефактов, 7 дней): промах не виден — не ноль
            block = None
            report["notes"].append("шарды падали, а TRX прогона нет (истёк срок?) — affected-miss неизвестен")
        elif not parsed and any_red:
            # TRX скачаны, но все битые (hang-таймаут оборвал XML, артефакт грузится if: always) —
            # падений не видно, и ноль был бы фиктивным
            block = None
            report["notes"].append("шарды падали, TRX есть (%d), ни один не разобран (обрыв testhost?) — "
                                   "affected-miss неизвестен" % len(trx_files))
        if block is not None:
            block["failed_tests"] = real
            block["flaky_tests"] = flaky
        report["affected"] = block
    report["full_runs"] = full_runs
    report["l2"] = l2_block(run_summary)
    return report


def summary_line(report):
    head = (report.get("head_sha") or "?")[:9]
    a = report.get("affected")
    miss = "н/д" if a is None else "%d%s (упало проектов %d, флаков %d)" % (
        a["affected_miss"], " — " + ", ".join(a["missed_projects"]) if a["missed_projects"] else "",
        len(a["failed_projects"]), len(a.get("flaky_tests") or []))
    fr = report.get("full_runs")
    full = "н/д" if not fr or fr.get("count") is None else str(fr["count"])
    l2 = report.get("l2")
    if not l2 or l2.get("wall_seconds") is None:
        wall = "н/д"
    else:
        wall = "%d с%s (p50 базы %d с)" % (l2["wall_seconds"], ", с паузой перезапуска" if l2.get("rerun") else "",
                                          l2["baseline_p50_seconds"])
    return "gate-metrics: %s @ %s — affected-miss %s; полных прогонов до L2: %s; стена L2: %s" % (
        report.get("branch") or "?", head, miss, full, wall)


# ---------- git и gh (только чтение) ----------

def run(cmd, cwd=None, stdin=None, binary=False):
    p = subprocess.run(cmd, cwd=cwd, input=stdin, capture_output=True, text=not binary, check=True)
    return p.stdout


def git(*args, cwd=None):
    return run(["git", *args], cwd=cwd).strip()


def gh_json(*args):
    return json.loads(run(["gh", *args]))


def default_full_runs(repo_root):
    data = os.environ.get("CCS_DATA_DIR")
    if data:
        return os.path.join(data, "test-runs", "full-runs.jsonl")
    return os.path.join(repo_root, "data", "test-runs", "full-runs.jsonl")


def find_run(branch, head, repo):
    runs = gh_json("run", "list", "-R", repo, "--workflow", "ci.yml", "--branch", branch, "--limit", "50",
                   "--json", "databaseId,headSha,status,conclusion") if repo else \
        gh_json("run", "list", "--workflow", "ci.yml", "--branch", branch, "--limit", "50",
                "--json", "databaseId,headSha,status,conclusion")
    for r in runs:  # gh отдаёт от свежих к старым
        if r.get("headSha") == head and r.get("status") == "completed":
            return r.get("databaseId")
    return None


def download_trx(run_id, repo, dest):
    """Скачивает TRX из артефактов trx-*/test-hang-artifacts-* в dest/<имя>@<id>/; только .trx."""
    listing = json.loads(run(["gh", "api", f"repos/{repo}/actions/runs/{run_id}/artifacts?per_page=100"]))
    expired = 0
    for art in listing.get("artifacts") or []:
        name = art.get("name") or ""
        if artifact_key(name) is None:
            continue
        if art.get("expired"):
            expired += 1
            continue
        blob = run(["gh", "api", f"repos/{repo}/actions/artifacts/{art['id']}/zip"], binary=True)
        target = os.path.join(dest, f"{name}@{art['id']}")
        os.makedirs(target, exist_ok=True)
        with zipfile.ZipFile(io.BytesIO(blob)) as z:
            for i, member in enumerate(m for m in z.namelist() if m.lower().endswith(".trx")):
                # Плоские имена: путь из архива в файловую систему не переносим
                with open(os.path.join(target, f"{i:03d}-{os.path.basename(member)}"), "wb") as out:
                    out.write(z.read(member))
    return expired


def affected_set(base, head, tree):
    diff = git("diff", "--name-status", base, head, cwd=tree)
    out = run(["bash", os.path.join(tree, "scripts", "tests-affected.sh"), "-"], cwd=tree, stdin=diff + "\n")
    return [line.strip() for line in out.splitlines() if line.strip()]


def main(argv=None):
    p = argparse.ArgumentParser(description="Метрики гейта по ветке: affected-miss, полные прогоны, стена L2")
    p.add_argument("--branch", help="ветка (по умолчанию — текущая)")
    p.add_argument("--pr", type=int, help="номер PR вместо ветки: head/base берутся из PR")
    p.add_argument("--head-sha", help="head ветки (по умолчанию git rev-parse <branch>)")
    p.add_argument("--base", help="база диффа отбора (по умолчанию merge-base с master)")
    p.add_argument("--run-id", help="id CI-прогона (по умолчанию — последний завершённый ci.yml на head)")
    p.add_argument("--repo", default="{owner}/{repo}", help="owner/name; по умолчанию — репозиторий каталога")
    p.add_argument("--full-runs", help="путь к full-runs.jsonl")
    p.add_argument("--selector-tree", help="дерево, из которого звать tests-affected.sh (по умолчанию — это)")
    # Режим без сети: всё нужное — файлами
    p.add_argument("--run-json", help="образец {run, jobs} прогона вместо gh (формат ci-phase-timing --from-file)")
    p.add_argument("--trx-dir", help="каталог TRX: подкаталог на артефакт (trx-m1/…, test-hang-artifacts-r3/…)")
    p.add_argument("--affected-file", help="готовый вывод tests-affected.sh (по csproj в строке)")
    p.add_argument("--ci-yml", help="ci.yml для матрицы key→name (по умолчанию — из head или из дерева)")
    p.add_argument("--json-only", action="store_true", help="без строки-сводки")
    args = p.parse_args(argv)

    root = os.path.dirname(_here)
    tree = os.path.abspath(args.selector_tree or root)
    offline = bool(args.run_json)
    notes = []
    branch, head, base = args.branch, args.head_sha, args.base

    if args.pr:
        pr = gh_json("pr", "view", str(args.pr), "--json", "headRefName,headRefOid,baseRefOid")
        branch, head = branch or pr["headRefName"], head or pr["headRefOid"]
        base = base or git("merge-base", pr["baseRefOid"], head, cwd=root)
    if not branch:
        branch = git("branch", "--show-current", cwd=root) or None
    if not head and not offline:
        head = git("rev-parse", branch, cwd=root)
    if not base and not offline and not args.affected_file:
        base = git("merge-base", "master", head, cwd=root)

    # Прогон CI (L2)
    summary = None
    if args.run_json:
        with open(args.run_json, encoding="utf-8") as f:
            sample = json.load(f)
        summary = cpt.summarize(sample["run"], sample["jobs"])
    else:
        run_id = args.run_id or (find_run(branch, head, None if args.repo == "{owner}/{repo}" else args.repo)
                                 if branch and head else None)
        if run_id:
            r, jobs = cpt.fetch(run_id, None, args.repo)
            summary = cpt.summarize(r, jobs)
            if head and summary.get("head_sha") != head:
                notes.append("прогон %s собран на %s, а head ветки — %s" % (run_id, summary.get("head_sha"), head))

    # Матрица key → name
    ci_text = None
    if args.ci_yml:
        with open(args.ci_yml, encoding="utf-8") as f:
            ci_text = f.read()
    else:
        try:
            ci_text = git("show", f"{head}:.github/workflows/ci.yml", cwd=root) if head else None
        except subprocess.CalledProcessError:
            ci_text = None
        if ci_text is None:
            with open(os.path.join(root, ".github", "workflows", "ci.yml"), encoding="utf-8") as f:
                ci_text = f.read()
    matrix = matrix_keys(ci_text)

    # TRX
    trx_files, tmp = [], None
    if args.trx_dir:
        trx_files = find_trx(args.trx_dir)
    elif summary is not None:
        tmp = tempfile.TemporaryDirectory(prefix="gate-metrics-")
        expired = download_trx(summary["run_id"], args.repo, tmp.name)
        if expired:
            notes.append("артефактов с истёкшим сроком: %d (trx-* живут 7 дней)" % expired)
        trx_files = find_trx(tmp.name)

    # Набор отбора
    affected = None
    if args.affected_file:
        with open(args.affected_file, encoding="utf-8") as f:
            affected = [line.strip() for line in f if line.strip()]
    elif base and head:
        try:
            tree_head = git("rev-parse", "HEAD", cwd=tree)
            if tree_head != head:
                notes.append("tests-affected.sh взят из дерева на %s, не на head ветки — карта может отличаться"
                             % tree_head[:9])
            affected = affected_set(base, head, tree)
        except subprocess.CalledProcessError as e:
            notes.append("tests-affected.sh не отработал: %s" % (e.stderr or e).strip()[:200])

    # Полные прогоны
    path = args.full_runs or default_full_runs(root)
    entries, skipped = read_full_runs(path)
    if entries is None:
        full = {"count": None, "path": path, "note": "журнал не найден"}
    else:
        shas = set()
        if base and head and not offline:
            try:
                shas = set(git("rev-list", f"{base}..{head}", cwd=root).split())
            except subprocess.CalledProcessError:
                shas = set()
        elif head:
            shas = {head}
        full = dict(count_full_runs(entries, branch, shas), path=path, skipped_lines=skipped)

    report = build_report(branch, head, base, summary, trx_files, matrix, affected, full, notes)
    if tmp is not None:
        tmp.cleanup()
    json.dump(report, sys.stdout, ensure_ascii=False, indent=2)
    sys.stdout.write("\n")
    if not args.json_only:
        print(summary_line(report))
    return 0


if __name__ == "__main__":
    sys.exit(main())

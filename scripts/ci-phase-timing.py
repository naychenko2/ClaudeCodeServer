#!/usr/bin/env python3
# coding: utf-8
"""ci-phase-timing.py — длительность фаз прогона GitHub Actions (CI) в JSON.

Зачем: базовая линия скорости гейта (docs/research/gate-speed-baseline-2026-12.md). Шаги
второй волны меняют параллелизм предгейта и число шардов CI — «до/после» меряется этим
скриптом по одним и тем же правилам.

Запуск (python3 -I, только stdlib + gh CLI):
    python3 -I scripts/ci-phase-timing.py <run_id> [--attempt N] [--repo owner/name]
    python3 -I scripts/ci-phase-timing.py --from-file <образец.json>   # без сети (самотест)

Источник — `gh api repos/<repo>/actions/runs/<id>` и `.../attempts/<n>/jobs`, а не
`gh run view --json jobs`: в выдаче run view у шагов нет времени, а без него не разделить
проходы FAST и NOT_FAST внутри шарда. Образец для --from-file — {"run": <runs/<id>>,
"jobs": [<jobs[] из attempts/<n>/jobs>]}.

Фазы (по имени job, .github/workflows/ci.yml):
    build         — «Backend (build)»: полная сборка, её bin едет артефактом в шарды;
    backend-test  — матрица «Backend (test …)»: максимум по шардам (он и стоит на пути) и
                    каждый шард отдельно с шагами fast («Test (Fast)») и not_fast («Test (Host, …)»);
    device-agent  — «DeviceAgent (windows)»;
    frontend      — «Frontend (…)»;
    прочие job (checks, profile) — только в списке jobs, фазой не считаются.

Стена прогона — от старта первой job до конца последней у выбранной попытки. У перезапуска
(attempt > 1) GitHub переносит в попытку неперезапущенные job прошлой: стена тогда включает
паузу до ручного перезапуска — флаг rerun=true, медиану стены по таким прогонам не считать.
"""
import argparse
import json
import subprocess
import sys
from datetime import datetime

PHASE_BUILD = "build"
PHASE_TEST = "backend-test"
PHASE_DEVICE = "device-agent"
PHASE_FRONTEND = "frontend"
PHASES = (PHASE_BUILD, PHASE_TEST, PHASE_DEVICE, PHASE_FRONTEND)


def parse_ts(value):
    if not value:
        return None
    return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ")


def seconds(start, end):
    a, b = parse_ts(start), parse_ts(end)
    if a is None or b is None or b < a:
        return None
    return int((b - a).total_seconds())


def phase_of(job_name):
    if job_name == "Backend (build)":
        return PHASE_BUILD
    # «Backend (test ${{ matrix.name }})» — заглушка пропущенной матрицы (сборка упала): не шард
    if job_name.startswith("Backend (test ") and "${{" not in job_name:
        return PHASE_TEST
    if job_name.startswith("DeviceAgent"):
        return PHASE_DEVICE
    if job_name.startswith("Frontend"):
        return PHASE_FRONTEND
    return None


def ran(job):
    # Пропущенная или отменённая job не отработала: длительности у неё нет
    return job.get("conclusion") in ("success", "failure")


def step_seconds(job, prefix):
    for step in job.get("steps") or []:
        if (step.get("name") or "").startswith(prefix) and step.get("conclusion") in ("success", "failure"):
            return seconds(step.get("started_at"), step.get("completed_at"))
    return None


def job_row(job):
    return {
        "name": job.get("name"),
        "phase": phase_of(job.get("name") or ""),
        "conclusion": job.get("conclusion"),
        "attempt": job.get("run_attempt"),
        "start": job.get("started_at"),
        "end": job.get("completed_at"),
        "seconds": seconds(job.get("started_at"), job.get("completed_at")) if ran(job) else None,
    }


def single_phase(jobs, phase):
    found = [j for j in jobs if phase_of(j.get("name") or "") == phase]
    if not found:
        return None
    job = found[0]
    return {"job": job.get("name"), "conclusion": job.get("conclusion"),
            "seconds": seconds(job.get("started_at"), job.get("completed_at")) if ran(job) else None}


def test_phase(jobs):
    shards = []
    for job in jobs:
        if phase_of(job.get("name") or "") != PHASE_TEST:
            continue
        shards.append({
            "name": job.get("name")[len("Backend (test "):].rstrip(")"),
            "conclusion": job.get("conclusion"),
            "attempt": job.get("run_attempt"),
            "seconds": seconds(job.get("started_at"), job.get("completed_at")) if ran(job) else None,
            "fast_seconds": step_seconds(job, "Test (Fast"),
            "not_fast_seconds": step_seconds(job, "Test (Host"),
        })
    if not shards:
        return None
    shards.sort(key=lambda s: s["name"])
    measured = [s for s in shards if s["seconds"] is not None]
    top = max(measured, key=lambda s: s["seconds"]) if measured else None
    return {
        "max_seconds": top["seconds"] if top else None,
        "max_shard": top["name"] if top else None,
        "complete": len(measured) == len(shards),
        "shards": shards,
    }


def summarize(run, jobs):
    worked = [j for j in jobs if ran(j)]
    starts = [parse_ts(j.get("started_at")) for j in worked if j.get("started_at")]
    ends = [parse_ts(j.get("completed_at")) for j in worked if j.get("completed_at")]
    wall = None
    if starts and ends:
        a, b = min(starts), max(ends)
        wall = {"start": a.strftime("%Y-%m-%dT%H:%M:%SZ"), "end": b.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "seconds": int((b - a).total_seconds())}
    attempt = max([j.get("run_attempt") or 1 for j in jobs] + [1])
    return {
        "run_id": run.get("id"),
        "attempt": attempt,
        "rerun": attempt > 1,
        "branch": run.get("head_branch"),
        "head_sha": run.get("head_sha"),
        "event": run.get("event"),
        "conclusion": run.get("conclusion"),
        "created_at": run.get("created_at"),
        "wall": wall,
        "phases": {
            PHASE_BUILD: single_phase(jobs, PHASE_BUILD),
            PHASE_TEST: test_phase(jobs),
            PHASE_DEVICE: single_phase(jobs, PHASE_DEVICE),
            PHASE_FRONTEND: single_phase(jobs, PHASE_FRONTEND),
        },
        "jobs": [job_row(j) for j in jobs],
    }


def gh_api(path):
    out = subprocess.run(["gh", "api", path], check=True, capture_output=True, text=True).stdout
    return json.loads(out)


def fetch(run_id, attempt, repo):
    base = f"repos/{repo}/actions/runs/{run_id}"
    run = gh_api(base)
    attempt = attempt or run.get("run_attempt") or 1
    jobs = gh_api(f"{base}/attempts/{attempt}/jobs?per_page=100").get("jobs") or []
    return run, jobs


def main(argv=None):
    p = argparse.ArgumentParser(description="Длительность фаз прогона CI (GitHub Actions) в JSON")
    p.add_argument("run_id", nargs="?", help="id прогона GitHub Actions")
    p.add_argument("--attempt", type=int, help="номер попытки (по умолчанию — последняя)")
    # {owner}/{repo} gh подставляет сам по репозиторию текущего каталога
    p.add_argument("--repo", default="{owner}/{repo}", help="owner/name; по умолчанию — репозиторий каталога")
    p.add_argument("--from-file", help="образец {run, jobs} вместо обращения к gh (без сети)")
    args = p.parse_args(argv)
    if args.from_file:
        with open(args.from_file, encoding="utf-8") as f:
            sample = json.load(f)
        run, jobs = sample["run"], sample["jobs"]
    elif args.run_id:
        run, jobs = fetch(args.run_id, args.attempt, args.repo)
    else:
        p.error("нужен run_id или --from-file")
    json.dump(summarize(run, jobs), sys.stdout, ensure_ascii=False, indent=2)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())

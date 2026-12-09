#!/usr/bin/env python3
# coding: utf-8
"""Замер фаз предгейта прямым вызовом того же набора проверок (базовая линия В2-A).

Набор, порядок (Order), рабочие каталоги, полосы (Lane) и Env проверок читаются из
backend/ClaudeHomeServer/appsettings.json дерева — как у PregateService; служебные ключи
окружения (DOTNET_CLI_UI_LANGUAGE=en, DOTNET_NOLOGO=1) — поверх, как в PregateService.ProcessEnv.
Фильтр WhenChanged НЕ применяется: базовая линия меряет все проверки набора.
Kind=ui-probe пропускается (в набор по умолчанию не входит).

Полосы: проверки одной полосы — последовательно по Order, разные полосы — одновременно
(как RunAsync предгейта после В2-B). Отличие от штатного предгейта: нет очереди сборок
(BuildConcurrencyGate) и замка дерева — поэтому замер идёт в отдельном чистом worktree,
а загрузка машины пишется до и после.

Запуск: python3 -I run-pregate-checks.py <дерево> <выход.json> [--label текст]
"""
import json
import os
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone

SLICE = "/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/ccs.slice/ccs-agents.slice"


def read(path):
    try:
        with open(path, encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return None


def machine():
    mem = {}
    for line in (read("/proc/meminfo") or "").splitlines():
        key, _, value = line.partition(":")
        if key in ("MemTotal", "MemAvailable"):
            mem[key] = int(value.split()[0]) * 1024
    current = read(os.path.join(SLICE, "memory.current"))
    return {
        "at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "load1": float((read("/proc/loadavg") or "0").split()[0]),
        "nproc": os.cpu_count(),
        "mem_total_bytes": mem.get("MemTotal"),
        "mem_available_bytes": mem.get("MemAvailable"),
        "slice_memory_current_bytes": int(current) if current and current.isdigit() else None,
    }


def checks(tree):
    with open(os.path.join(tree, "backend", "ClaudeHomeServer", "appsettings.json"), encoding="utf-8") as f:
        section = json.load(f)["Pregate"]["Checks"]
    items = []
    for key, c in section.items():
        if c.get("Kind", "process") != "process":
            continue
        items.append({"key": key, "name": c.get("Name") or key, "order": c.get("Order", 10 ** 6),
                      "lane": c.get("Lane") or "back",
                      "command": c["Command"], "args": c.get("Args") or [],
                      "workdir": c.get("WorkingDirectory") or "", "env": c.get("Env") or {}})
    return sorted(items, key=lambda c: c["order"])


def run_check(tree, c):
    env = dict(os.environ)
    env.update(c["env"])
    env["DOTNET_CLI_UI_LANGUAGE"] = "en"
    env["DOTNET_NOLOGO"] = "1"
    started = time.monotonic()
    proc = subprocess.run([c["command"], *c["args"]], cwd=os.path.join(tree, c["workdir"]), env=env,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
    elapsed = round(time.monotonic() - started, 1)
    tail = proc.stdout.strip().splitlines()[-5:]
    return {"name": c["name"], "order": c["order"], "lane": c["lane"], "exit_code": proc.returncode,
            "status": "Green" if proc.returncode == 0 else "Red",
            "seconds": elapsed, "tail": tail if proc.returncode else []}


def main(argv):
    tree, out = os.path.abspath(argv[1]), argv[2]
    label = argv[argv.index("--label") + 1] if "--label" in argv else ""
    head = subprocess.run(["git", "-C", tree, "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    dirty = subprocess.run(["git", "-C", tree, "status", "--porcelain"], capture_output=True, text=True).stdout.strip()
    result = {"label": label, "tree": tree, "head": head, "clean_tree": dirty == "",
              "machine_before": machine(), "checks": []}
    by_lane = {}
    for c in checks(tree):
        by_lane.setdefault(c["lane"], []).append(c)

    # Полосы параллельно, внутри полосы — последовательно (как RunAsync предгейта после В2-B)
    outputs = {lane: [] for lane in by_lane}
    def run_lane(lane, items):
        for c in items:
            rec = run_check(tree, c)
            outputs[lane].append(rec)
            print(f"[{lane}] {c['name']}: {rec['seconds']} с, код {rec['exit_code']}", flush=True)

    threads = [threading.Thread(target=run_lane, args=(lane, items)) for lane, items in by_lane.items()]
    wall = time.monotonic()
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    result["checks"] = sorted((r for rs in outputs.values() for r in rs), key=lambda r: r["order"])
    result["wall_seconds"] = round(time.monotonic() - wall, 1)
    result["machine_after"] = machine()
    with open(out, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(f"стена: {result['wall_seconds']} с", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

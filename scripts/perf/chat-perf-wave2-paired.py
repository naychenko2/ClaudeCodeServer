#!/usr/bin/env python3
"""Парный замер списков задач REST/MCP: две точки, один корпус, одно окно.

Зачем этот инструмент. Прежние точки волны 2 снимались в РАЗНЫХ окнах и на
разном корпусе (база §5 — master 214,3 МиБ; «до»-точка — master 236,7 МиБ), и
поэтому их нельзя было сравнивать ни по бюджетам, ни между собой: разница
окон и корпуса не отделялась от разницы кода. Здесь обе точки живут на ОДНОМ
наборе задач (16 121 задача), а запросы ЧЕРЕДУЮТСЯ: на каждом шаге сначала
«после», потом «до» (или наоборот — порядок задаётся флагом). Нагрузка машины
и дрейф окна бьют по обеим точкам одинаково, и разница между ними — разница
кода на одном корпусе.

Корпус задач общий; различается только упаковка стора:
  «до»  — один master-файл (tasks.json), код 064517fe6;
  «после» — hot/cold (tasks.json + tasks-cold.json), код HEAD.

Вход:  CPW2_URL_AFTER, CPW2_URL_BEFORE, CPW2_TOKEN, CPW2_SESSION_ID (чат
       владельца — хвост маршрута MCP), CPW2_OUT (каталог артефакта),
       CPW2_HTTP_N (число шагов пары, по умолчанию 25), CPW2_ORDER
       ("after-first" | "before-first").
Выход: <out>/tasks-lists-paired.json
"""
import json
import os
import subprocess
import sys
import time
from urllib.parse import quote

URL_AFTER = os.environ.get("CPW2_URL_AFTER", "").rstrip("/")
URL_BEFORE = os.environ.get("CPW2_URL_BEFORE", "").rstrip("/")
TOKEN = os.environ.get("CPW2_TOKEN", "").strip()
SESSION_ID = os.environ.get("CPW2_SESSION_ID", "").strip()
OUT = os.environ.get("CPW2_OUT", ".")
N = int(os.environ.get("CPW2_HTTP_N", "25"))
ORDER = os.environ.get("CPW2_ORDER", "after-first")
AUTH = ["-H", "Authorization: Bearer " + TOKEN]
PROJECT_ID = os.environ.get("CPW2_PROJECT_ID", "")

REST = {
    # «все» в REST = без параметра doneDays (все закрытые); «all» — только MCP
    "default-14d": "/api/tasks?doneDays=14",
    "all": "/api/tasks",
    "doneDays-0": "/api/tasks?doneDays=0",
    "from-to": "/api/tasks?from=2026-11-01&to=2026-12-31",
}

MCP = {
    "default-14d": ("tasks_list", {}),
    "doneDays-0": ("tasks_list", {"doneDays": "0"}),
    "doneDays-all": ("tasks_list", {"doneDays": "all"}),
    "from-to": ("tasks_list", {"from": "2026-11-01", "to": "2026-12-31"}),
}


def rest_once(base, path):
    t0 = time.perf_counter()
    p = subprocess.run(
        ["curl", "-s", "-m", "120", "-o", "/dev/null", "-w", "%{http_code} %{size_download}",
         *AUTH, base + path],
        capture_output=True, text=True)
    ms = (time.perf_counter() - t0) * 1000
    parts = (p.stdout or "").split()
    code = int(parts[0]) if parts and parts[0].isdigit() else 0
    size = int(parts[1]) if len(parts) > 1 else 0
    return {"ms": round(ms, 1), "code": code, "bytes": size}


def mcp_once(base, tool, args):
    payload = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
               "params": {"name": tool, "arguments": args}}
    t0 = time.perf_counter()
    p = subprocess.run(
        ["curl", "-s", "-m", "120", "-o", "-", "-w", "\n%{http_code}",
         "-X", "POST", f"{base}/mcp/tasks/{SESSION_ID}",
         "-H", "Authorization: Bearer " + TOKEN,
         "-H", "X-Caller-Session-Id: " + SESSION_ID,
         "-H", "Content-Type: application/json",
         "-d", json.dumps(payload)],
        capture_output=True, text=True)
    ms = (time.perf_counter() - t0) * 1000
    raw = p.stdout or ""
    body, _, meta = raw.rpartition("\n")
    code = int(meta.strip()) if meta.strip().isdigit() else 0
    try:
        data = json.loads(body) if body.strip() else None
    except json.JSONDecodeError:
        data = None
    return {"ms": round(ms, 1), "code": code, "bytes": len(json.dumps(data)) if data else 0}


def stat(vals, missing):
    vals = sorted(v for v in vals if isinstance(v, (int, float)))
    if not vals:
        return {"n": 0, "missing": missing}
    return {"n": len(vals), "missing": missing,
            "p50": vals[len(vals) // 2],
            "p90": vals[min(len(vals) - 1, round(len(vals) * 0.9))],
            "max": vals[-1]}


def main():
    if not TOKEN or not URL_AFTER or not URL_BEFORE:
        print("CPW2: нужны CPW2_TOKEN, CPW2_URL_AFTER, CPW2_URL_BEFORE", file=sys.stderr)
        sys.exit(2)
    os.makedirs(OUT, exist_ok=True)
    samples = {"after": {}, "before": {}}
    for side in ("after", "before"):
        for name in REST:
            samples[side][("rest", name)] = []
        for name in MCP:
            samples[side][("mcp", name)] = []

    def record(side, key, r):
        # Неуспешный ответ не попадает в выборку: он не «медленный», он сломан.
        if r["code"] == 200:
            samples[side][key].append(r)

    order = ["after", "before"] if ORDER == "after-first" else ["before", "after"]
    for i in range(N):
        for side in order:
            base = URL_AFTER if side == "after" else URL_BEFORE
            for name, path in REST.items():
                record(side, ("rest", name), rest_once(base, path))
            for name, (tool, args) in MCP.items():
                record(side, ("mcp", name), mcp_once(base, tool, args))
        print(f"шаг {i + 1}/{N}", flush=True)

    report = {"nSteps": N, "order": ORDER, "rest": {}, "mcp": {}}
    for kind, names in (("rest", REST), ("mcp", MCP)):
        for name in names:
            key = (kind, name)
            a = samples["after"][key]
            b = samples["before"][key]
            sa, sb = stat([r["ms"] for r in a], N - len(a)), stat([r["ms"] for r in b], N - len(b))
            entry = {"after": sa, "before": sb,
                     "bytes_after": stat([r["bytes"] for r in a], 0)["p50"],
                     "bytes_before": stat([r["bytes"] for r in b], 0)["p50"]}
            # дельта «после» к «до» по той же выборке (парная точка)
            if sa["n"] and sb["n"]:
                entry["delta_p50_pct"] = round((sa["p50"] - sb["p50"]) / sb["p50"] * 100, 1)
                entry["delta_p90_pct"] = round((sa["p90"] - sb["p90"]) / sb["p90"] * 100, 1)
            report[kind][name] = entry

    out = os.path.join(OUT, "tasks-lists-paired.json")
    json.dump(report, open(out, "w"), ensure_ascii=False, indent=1)
    print(json.dumps(report, ensure_ascii=False, indent=1))
    print("PAIRED: записано", out)


if __name__ == "__main__":
    main()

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

ПОПАРНЫЕ ДЕЛЬТЫ (правка по вердикту дельта-ревью bf1d7f8f). Прежняя редакция
писала только агрегаты p50/p90/max, поэтому «разброс пары» не существовал как
посчитанная величина, а формулировка «в пределах разброса» была ничем не
подкреплена. Теперь на каждом шаге пара пишется ПОПАРНО (после и до — один и
тот же шаг, одна и та же ручка), и по этим парам считаются:
  — медиана и среднее попарной дельты (мс и %);
  — двусторонний ТОЧНЫЙ знаковый тест (биномиальный) по знакам ненулевых дельт;
  — 95% доверительный интервал для медианы попарной дельты (бутстрэп, seed
    фиксирован — интервал воспроизводим).
Знак дельты систематический — это уже видно по агрегатам, но величина разброса
должна быть посчитана, а не названа.

РУЧКИ (правка по тому же вердикту). Прежние пять ручек мерили ПУСТОЙ ответ:
  — REST from-to → 2 Б («[]»): фильтр по сроку (DueDate), а у задач корпуса
    DueDate нет ВООБЩЕ (0 из 16 121) — такая ручка на этом корпусе всегда пуста;
    снята из измерения, причина названа в отчёте;
  — MCP ×4 → 84 Б: без scope сессии MCP отдаёт scope=context, а у чата-владельца
    ProjectId = null → ветка «личные задачи вне проекта» пуста. Правильный
    аргумент — scope=all (или projectId): список на 301 элемент, ~260 КБ.
Поэтому MCP-ручки ходят с scope=all; REST-ручка status-Done добавлена вместо
from-to, чтобы в измерении осталась ручка с фильтром и непустым ответом.

Вход:  CPW2_URL_AFTER, CPW2_URL_BEFORE, CPW2_TOKEN, CPW2_SESSION_ID (чат
       владельца — хвост маршрута MCP), CPW2_OUT (каталог артефакта),
       CPW2_HTTP_N (число шагов пары, по умолчанию 25), CPW2_ORDER
       ("after-first" | "before-first"), CPW2_PROJECT_ID (проект корпуса).
Выход: <out>/tasks-lists-paired.json
"""
import json
import math
import os
import random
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
    "status-Done": "/api/tasks?status=Done",
}

# MCP: scope=all обязателен — у чата-владельца ProjectId = null, и scope=context
# (дефолт) тогда отдаёт пустой список. doneDays: 14 — дефолт инструмента,
# 0 — «без закрытых», all — «все закрытые».
MCP = {
    "default-14d": ("tasks_list", {"scope": "all"}),
    "doneDays-0": ("tasks_list", {"scope": "all", "doneDays": "0"}),
    "doneDays-all": ("tasks_list", {"scope": "all", "doneDays": "all"}),
    "status-Done": ("tasks_list", {"scope": "all", "status": "Done"}),
}

BOOTSTRAP_SEED = 20261130
BOOTSTRAP_SAMPLES = 10000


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
    # размер — длина ТЕЛА ответа (как пришло по проводу), а не длина
    # пере-сериализованного JSON: иначе пустой и непустой ответ нельзя было бы
    # отличить по байтам из-за экранирования.
    return {"ms": round(ms, 1), "code": code, "bytes": len(body.encode("utf-8"))}


def stat(vals, missing):
    vals = sorted(v for v in vals if isinstance(v, (int, float)))
    if not vals:
        return {"n": 0, "missing": missing}
    return {"n": len(vals), "missing": missing,
            "p50": vals[len(vals) // 2],
            "p90": vals[min(len(vals) - 1, round(len(vals) * 0.9))],
            "max": vals[-1]}


def median(vals):
    s = sorted(vals)
    n = len(s)
    if n == 0:
        return None
    mid = n // 2
    return s[mid] if n % 2 else (s[mid - 1] + s[mid]) / 2


def sign_test(deltas):
    """Двусторонний ТОЧНЫЙ знаковый тест (биномиальный, p=0.5).

    Нули (дельта ровно 0) в выборку знака не идут. p-value — сумма вероятностей
    исходов не эколее наблюдённого (точный тест, без нормального приближения).
    """
    pos = sum(1 for d in deltas if d > 0)
    neg = sum(1 for d in deltas if d < 0)
    n = pos + neg
    if n == 0:
        return {"pos": pos, "neg": neg, "n": 0, "p": None,
                "note": "все дельты нулевые — знак не определён"}
    k = min(pos, neg)
    tail = sum(math.comb(n, i) for i in range(0, k + 1)) / (2 ** n)
    p = min(1.0, 2 * tail)
    return {"pos": pos, "neg": neg, "n": n, "p": round(p, 6),
            "note": "двусторонний точный знаковый тест, H0: медиана дельты = 0"}


def bootstrap_ci(deltas, samples=BOOTSTRAP_SAMPLES, seed=BOOTSTRAP_SEED):
    """95% ДКИ для медианы попарной дельты (бутстрэп, seed фиксирован)."""
    n = len(deltas)
    if n < 2:
        return None
    rng = random.Random(seed)
    meds = []
    for _ in range(samples):
        meds.append(median([deltas[rng.randrange(n)] for _ in range(n)]))
    meds.sort()
    lo = meds[int(0.025 * (samples - 1))]
    hi = meds[int(0.975 * (samples - 1))]
    return {"lo": round(lo, 1), "hi": round(hi, 1), "samples": samples, "seed": seed}


def main():
    if not TOKEN or not URL_AFTER or not URL_BEFORE:
        print("CPW2: нужны CPW2_TOKEN, CPW2_URL_AFTER, CPW2_URL_BEFORE", file=sys.stderr)
        sys.exit(2)
    os.makedirs(OUT, exist_ok=True)
    # pairs[kind][name] — список пар (after_ms, before_ms) по шагам
    pairs = {"rest": {}, "mcp": {}}
    for kind, names in (("rest", REST), ("mcp", MCP)):
        for name in names:
            pairs[kind][name] = []
    # bytes снимаются отдельно: размер ответа не зависит от шага
    bytes_seen = {"after": {}, "before": {}}
    for side in ("after", "before"):
        for kind, names in (("rest", REST), ("mcp", MCP)):
            for name in names:
                bytes_seen[side][(kind, name)] = []

    order = ["after", "before"] if ORDER == "after-first" else ["before", "after"]
    for i in range(N):
        step = {"after": {}, "before": {}}
        for side in order:
            base = URL_AFTER if side == "after" else URL_BEFORE
            for name, path in REST.items():
                r = rest_once(base, path)
                step[side][("rest", name)] = r
            for name, (tool, args) in MCP.items():
                r = mcp_once(base, tool, args)
                step[side][("mcp", name)] = r
        for kind, names in (("rest", REST), ("mcp", MCP)):
            for name in names:
                key = (kind, name)
                a = step["after"][key]
                b = step["before"][key]
                # Неуспешный ответ не попадает в выборку: он не «медленный», он сломан.
                if a["code"] == 200:
                    bytes_seen["after"][key].append(a["bytes"])
                if b["code"] == 200:
                    bytes_seen["before"][key].append(b["bytes"])
                if a["code"] == 200 and b["code"] == 200:
                    pairs[kind][name].append([a["ms"], b["ms"]])
        print(f"шаг {i + 1}/{N}", flush=True)

    report = {"nSteps": N, "order": ORDER, "rest": {}, "mcp": {}}
    for kind, names in (("rest", REST), ("mcp", MCP)):
        for name in names:
            key = (kind, name)
            pr = pairs[kind][name]
            a = [p[0] for p in pr]
            b = [p[1] for p in pr]
            sa = stat(a, N - len(a))
            sb = stat(b, N - len(b))
            entry = {"after": sa, "before": sb,
                     "bytes_after": stat(bytes_seen["after"][key], 0).get("p50"),
                     "bytes_before": stat(bytes_seen["before"][key], 0).get("p50"),
                     "paired_n": len(pr)}
            if sa["n"] and sb["n"]:
                entry["delta_p50_pct"] = round((sa["p50"] - sb["p50"]) / sb["p50"] * 100, 1)
                entry["delta_p90_pct"] = round((sa["p90"] - sb["p90"]) / sb["p90"] * 100, 1)
            # Попарные величины: дельта на шаге, её медиана, разброс, знаковый тест.
            if pr:
                deltas = [round(x - y, 1) for x, y in pr]
                base_med = median([p[1] for p in pr])
                entry["paired"] = {
                    "deltas_ms": deltas,
                    "median_delta_ms": round(median(deltas), 1),
                    "mean_delta_ms": round(sum(deltas) / len(deltas), 1),
                    "median_delta_pct": round((median(deltas) / base_med) * 100, 1) if base_med else None,
                    "ci95_median_delta_ms": bootstrap_ci(deltas),
                    "sign_test": sign_test(deltas),
                }
            report[kind][name] = entry

    out = os.path.join(OUT, "tasks-lists-paired.json")
    json.dump(report, open(out, "w"), ensure_ascii=False, indent=1)
    for kind in ("rest", "mcp"):
        for name, e in report[kind].items():
            pr = e.get("paired")
            if not pr:
                print(f"{kind}/{name}: пар нет", flush=True)
                continue
            st = pr["sign_test"]
            ci = pr["ci95_median_delta_ms"]
            print(f"{kind}/{name}: медиана дельты {pr['median_delta_ms']} мс "
                  f"({pr['median_delta_pct']} %), ДКИ95 [{ci['lo']}, {ci['hi']}], "
                  f"знак +{st['pos']}/−{st['neg']}, p={st['p']}", flush=True)
    print("PAIRED: записано", out)


if __name__ == "__main__":
    main()

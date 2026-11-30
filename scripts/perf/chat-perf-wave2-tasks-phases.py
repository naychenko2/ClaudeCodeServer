#!/usr/bin/env python3
"""M2: фазы хранения задач (T1 hot/cold) и списки REST/MCP.

Отдельный инструмент от chat-perf-wave2-baseline.sh: тот меряет чтение списков
(фаза tasks), а здесь нужны ФАЗЫ ЗАПИСИ стора — startup hot+cold, обычный hot
flush, cold update, hot↔cold moves, mixed bidirectional flush — и списки MCP.

Внешнего счётчика фаз в сторе нет (TaskManager не пишет ни таймингов, ни логов
о фазах), поэтому доказательство «обычная запись содержит hot, а не весь корпус»
даётся РАЗМЕРОМ ФАЙЛОВ на диске: data/tasks.json (hot) и data/tasks-cold.json
(cold). Правка фикстуры идёт через REST владельца; файлы стенда — свои, прод не
трогается.

Вход:  CPW2_BASE_URL, CPW2_DATA_DIR, CPW2_TOKEN (JWT владельца),
       CPW2_SESSION_ID (чат владельца — хвост маршрута MCP), CPW2_OUT (каталог).
Выход: <out>/tasks-phases.json, <out>/tasks-lists.json.
"""
import json
import os
from urllib.parse import quote
import subprocess
import sys
import time

BASE = os.environ.get("CPW2_BASE_URL", "http://127.0.0.1:5698").rstrip("/")
DATA_DIR = os.environ.get("CPW2_DATA_DIR", "/home/an/cpw2-perf-data")
TOKEN = os.environ.get("CPW2_TOKEN", "").strip()
SESSION_ID = os.environ.get("CPW2_SESSION_ID", "").strip()
OUT = os.environ.get("CPW2_OUT", ".")
HOT = os.path.join(DATA_DIR, "tasks.json")
COLD = os.path.join(DATA_DIR, "tasks-cold.json")

AUTH = ["-H", "Authorization: Bearer " + TOKEN]


def curl(method, path, body=None, extra=None):
    cmd = ["curl", "-s", "-m", "120", "-o", "-", "-w", "\n%{http_code} %{time_total} %{size_download}",
           "-X", method, BASE + path, *AUTH]
    if body is not None:
        cmd += ["-H", "Content-Type: application/json", "-d", json.dumps(body)]
    if extra:
        cmd += extra
    out = subprocess.run(cmd, capture_output=True, text=True).stdout
    text, _, meta = out.rpartition("\n")
    parts = meta.split()
    code = int(parts[0]) if parts and parts[0].isdigit() else 0
    secs = float(parts[1]) if len(parts) > 1 else 0.0
    size = int(parts[2]) if len(parts) > 2 else 0
    try:
        data = json.loads(text) if text.strip() else None
    except json.JSONDecodeError:
        data = None
    return {"status": code, "ms": round(secs * 1000, 1), "bytes": size, "data": data}


def stat(path):
    try:
        st = os.stat(path)
        return {"size": st.st_size, "mtime": st.st_mtime}
    except OSError:
        return {"size": None, "mtime": None}


def task_title(path, task_id):
    """Заголовок задачи из файла стора (None — задачи в этом файле нет)."""
    try:
        data = json.load(open(path))
    except (OSError, json.JSONDecodeError):
        return None
    for t in data:
        if t.get("Id") == task_id:
            return t.get("Title")
    return None


def wait_flush(task_id, before, timeout=30.0):
    """Ждёт flush и определяет, В КАКОЙ файл попала правка задачи.

    Детектор по mtime файла давал ложные выводы: flush трогает обе половины
    (страховочная фаза cold + hot + окончательная cold), поэтому «изменился
    хоть один файл» ≠ «запись легла в hot». Признак места — сама задача:
    её заголовок с новым текстом ищется в обоих файлах.
    """
    deadline = time.time() + timeout
    landed = None
    last_hot = last_cold = None
    stable_since = None
    while time.time() < deadline:
        hot, cold = stat(HOT), stat(COLD)
        if landed is None:
            if task_title(HOT, task_id) != before.get("title_hot"):
                landed = "hot"
            elif task_title(COLD, task_id) != before.get("title_cold"):
                landed = "cold"
        # тишина: файлы не менялись stable секунд — flush завершён
        if hot["mtime"] == last_hot and cold["mtime"] == last_cold:
            if stable_since is None:
                stable_since = time.time()
            elif time.time() - stable_since >= 1.5 and landed is not None:
                return {"hot": hot, "cold": cold, "landed": landed}
        else:
            stable_since = None
        last_hot, last_cold = hot["mtime"], cold["mtime"]
        time.sleep(0.2)
    return {"hot": stat(HOT), "cold": stat(COLD), "landed": landed, "timeout": True}


def pick_tasks():
    """Из фикстуры: одна горячая (Status != Done) и одна холодная (Done старше окна)."""
    hot_ids, cold_ids = [], []
    for path, bucket in ((HOT, hot_ids), (COLD, cold_ids)):
        try:
            data = json.load(open(path))
        except (OSError, json.JSONDecodeError):
            continue
        for t in data:
            if t.get("Status") == 2 and t.get("CompletedAt") and bucket is cold_ids:
                cold_ids.append(t["Id"])
            elif t.get("Status") != 2:
                bucket.append(t["Id"])
    return hot_ids[:1], cold_ids[:1]


def phases():
    out = {"startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    out["filesBefore"] = {"hot": stat(HOT), "cold": stat(COLD)}

    hot_ids, cold_ids = pick_tasks()
    out["fixture"] = {"hotTask": hot_ids[0] if hot_ids else None,
                      "coldTask": cold_ids[0] if cold_ids else None,
                      "hotSizeMiB": round((out["filesBefore"]["hot"]["size"] or 0) / 1048576, 2),
                      "coldSizeMiB": round((out["filesBefore"]["cold"]["size"] or 0) / 1048576, 2)}

    # ── Фаза «обычная запись» (hot flush) ──────────────────────────────────────
    # Правка горячей задачи: обычная запись обязана трогать ТОЛЬКО hot-файл.
    if hot_ids:
        before = {"hot": stat(HOT), "cold": stat(COLD),
                  "title_hot": task_title(HOT, hot_ids[0]),
                  "title_cold": task_title(COLD, hot_ids[0])}
        t0 = time.time()
        r = curl("PUT", "/api/tasks/" + hot_ids[0], {"title": "M2 обычная запись горячей задачи"})
        after = wait_flush(hot_ids[0], before)
        out["hotFlush"] = {
            "request": {"status": r["status"], "ms": r["ms"]},
            "flushLatencyMs": round((time.time() - t0) * 1000, 1),
            "hotSizeBefore": before["hot"]["size"], "hotSizeAfter": after["hot"]["size"],
            "coldSizeBefore": before["cold"]["size"], "coldSizeAfter": after["cold"]["size"],
            "landed": after.get("landed"),
            "hotChanged": before["hot"]["mtime"] != after["hot"]["mtime"],
            "coldChanged": before["cold"]["mtime"] != after["cold"]["mtime"],
            "timeout": after.get("timeout", False),
        }

    # ── Фаза «cold update» ─────────────────────────────────────────────────────
    # Правка закрытой старой задачи: она остаётся cold — трогается cold-файл.
    if cold_ids:
        before = {"hot": stat(HOT), "cold": stat(COLD),
                  "title_hot": task_title(HOT, cold_ids[0]),
                  "title_cold": task_title(COLD, cold_ids[0])}
        t0 = time.time()
        r = curl("PUT", "/api/tasks/" + cold_ids[0], {"title": "M2 правка холодной задачи"})
        after = wait_flush(cold_ids[0], before)
        out["coldUpdate"] = {
            "request": {"status": r["status"], "ms": r["ms"]},
            "flushLatencyMs": round((time.time() - t0) * 1000, 1),
            "hotSizeBefore": before["hot"]["size"], "hotSizeAfter": after["hot"]["size"],
            "coldSizeBefore": before["cold"]["size"], "coldSizeAfter": after["cold"]["size"],
            "landed": after.get("landed"),
            "hotChanged": before["hot"]["mtime"] != after["hot"]["mtime"],
            "coldChanged": before["cold"]["mtime"] != after["cold"]["mtime"],
            "timeout": after.get("timeout", False),
        }

    # ── Фаза «hot↔cold moves» ──────────────────────────────────────────────────
    # Переоткрытие холодной задачи (Status != Done) уводит её в hot при flush;
    # обратный ход (закрытие) возвращает её в cold. Обе правки — в одной партии.
    if cold_ids:
        before = {"hot": stat(HOT), "cold": stat(COLD),
                  "title_hot": task_title(HOT, cold_ids[0]),
                  "title_cold": task_title(COLD, cold_ids[0])}
        t0 = time.time()
        r1 = curl("PUT", "/api/tasks/" + cold_ids[0], {"status": "todo"})
        after1 = wait_flush(cold_ids[0], before)
        moved = {"open": {"request": r1["status"], "ms": r1["ms"],
                          "landed": after1.get("landed"),
                          "hotChanged": before["hot"]["mtime"] != after1["hot"]["mtime"],
                          "coldChanged": before["cold"]["mtime"] != after1["cold"]["mtime"],
                          "hotSizeAfter": after1["hot"]["size"], "coldSizeAfter": after1["cold"]["size"]},
                 "flushLatencyMs": round((time.time() - t0) * 1000, 1)}
        # Обратный ход: закрыть задачу снова (CompletedAt = now → она hot по окну 14 дней,
        # поэтому физического переезда в cold не будет — это фиксируется честно).
        before2 = {"hot": stat(HOT), "cold": stat(COLD),
                   "title_hot": task_title(HOT, cold_ids[0]),
                   "title_cold": task_title(COLD, cold_ids[0])}
        t1 = time.time()
        r2 = curl("PUT", "/api/tasks/" + cold_ids[0], {"status": "done"})
        after2 = wait_flush(cold_ids[0], before2)
        moved["close"] = {"request": r2["status"], "ms": r2["ms"],
                          "landed": after2.get("landed"),
                          "hotChanged": before2["hot"]["mtime"] != after2["hot"]["mtime"],
                          "coldChanged": before2["cold"]["mtime"] != after2["cold"]["mtime"],
                          "hotSizeAfter": after2["hot"]["size"], "coldSizeAfter": after2["cold"]["size"]}
        moved["flushLatencyMsClose"] = round((time.time() - t1) * 1000, 1)
        out["moves"] = moved

    # ── Фаза «mixed bidirectional flush» ────────────────────────────────────────
    # В одной партии: правка горячей задачи И правка закрытой старой — обе
    # половины корпуса в одном flush.
    if hot_ids and cold_ids:
        before = {"hot": stat(HOT), "cold": stat(COLD),
                  "title_hot": task_title(HOT, hot_ids[0]),
                  "title_cold": task_title(COLD, hot_ids[0]),
                  "title_cold_hot": task_title(HOT, cold_ids[0]),
                  "title_cold_cold": task_title(COLD, cold_ids[0])}
        t0 = time.time()
        ra = curl("PUT", "/api/tasks/" + hot_ids[0], {"title": "M2 mixed: горячая"})
        rb = curl("PUT", "/api/tasks/" + cold_ids[0], {"title": "M2 mixed: холодная"})
        after = wait_flush(hot_ids[0], before)
        # вторая задача партии — где она: заголовок ищется в обоих файлах
        landed_cold = ("hot" if task_title(HOT, cold_ids[0]) != before.get("title_cold_hot")
                       else ("cold" if task_title(COLD, cold_ids[0]) != before.get("title_cold_cold") else None))
        out["mixedFlush"] = {
            "landedHot": after.get("landed"),
            "landedCold": landed_cold,
            "requests": [{"status": ra["status"], "ms": ra["ms"]}, {"status": rb["status"], "ms": rb["ms"]}],
            "flushLatencyMs": round((time.time() - t0) * 1000, 1),
            "landed": after.get("landed"),
            "hotChanged": before["hot"]["mtime"] != after["hot"]["mtime"],
            "coldChanged": before["cold"]["mtime"] != after["cold"]["mtime"],
            "hotSizeBefore": before["hot"]["size"], "hotSizeAfter": after["hot"]["size"],
            "coldSizeBefore": before["cold"]["size"], "coldSizeAfter": after["cold"]["size"],
            "timeout": after.get("timeout", False),
        }

    out["filesAfter"] = {"hot": stat(HOT), "cold": stat(COLD)}
    out["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    return out


def lists():
    """Списки задач: REST (default/0/all/done/project/from-to/search) и MCP."""
    rest = {
        "default-14d": "/api/tasks?doneDays=14",
        "doneDays-0": "/api/tasks?doneDays=0",
        "all": "/api/tasks",
        "status-done": "/api/tasks?status=done",
        "project": "/api/tasks?projectId=" + os.environ.get("CPW2_PROJECT_ID", ""),
        "from-to": "/api/tasks?from=2026-11-01&to=2026-12-31",
        "search": "/api/tasks?q=" + quote(os.environ.get("CPW2_SEARCH", "замер")),
    }
    out = {"rest": {}, "mcp": {}}
    for name, path in rest.items():
        if "projectId=" in path and not path.split("projectId=")[1]:
            continue
        samples = []
        for _ in range(int(os.environ.get("CPW2_HTTP_N", "20"))):
            r = curl("GET", path)
            if r["status"] != 200:
                samples.append(None)
                continue
            samples.append({"ms": r["ms"], "bytes": r["bytes"]})
        vals = sorted(s["ms"] for s in samples if s)
        missing = sum(1 for s in samples if not s)
        if vals:
            out["rest"][name] = {"n": len(vals), "missing": missing,
                                 "p50": vals[len(vals) // 2], "p90": vals[min(len(vals) - 1, round(len(vals) * 0.9))],
                                 "max": vals[-1],
                                 "bytes_p50": sorted(s["bytes"] for s in samples if s)[len(vals) // 2]}
        else:
            out["rest"][name] = {"n": 0, "missing": missing, "error": "все запросы неуспешны"}

    # MCP: JSON-RPC tools/call по маршруту /mcp/tasks/{sessionId}
    def mcp_call(tool, args):
        payload = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                   "params": {"name": tool, "arguments": args}}
        cmd = ["curl", "-s", "-m", "120", "-o", "-", "-w", "\n%{http_code} %{time_total}",
               "-X", "POST", f"{BASE}/mcp/tasks/{SESSION_ID}",
               "-H", "Authorization: Bearer " + TOKEN,
               "-H", "X-Caller-Session-Id: " + SESSION_ID,
               "-H", "Content-Type: application/json",
               "-d", json.dumps(payload)]
        raw = subprocess.run(cmd, capture_output=True, text=True).stdout
        text, _, meta = raw.rpartition("\n")
        parts = meta.split()
        code = int(parts[0]) if parts and parts[0].isdigit() else 0
        secs = float(parts[1]) if len(parts) > 1 else 0.0
        try:
            data = json.loads(text) if text.strip() else None
        except json.JSONDecodeError:
            data = None
        return {"status": code, "ms": round(secs * 1000, 1), "data": data}

    mcp_cases = [
        ("default-14d", "tasks_list", {}),
        ("doneDays-0", "tasks_list", {"doneDays": "0"}),
        ("doneDays-all", "tasks_list", {"doneDays": "all"}),
        ("search", "tasks_search", {"query": os.environ.get("CPW2_SEARCH", "замер")}),
    ]
    for name, tool, args in mcp_cases:
        samples = []
        for _ in range(int(os.environ.get("CPW2_HTTP_N", "20"))):
            r = mcp_call(tool, args)
            if r["status"] != 200 or not r["data"]:
                samples.append(None)
                continue
            samples.append({"ms": r["ms"], "bytes": len(json.dumps(r["data"]))})
        vals = sorted(s["ms"] for s in samples if s)
        missing = sum(1 for s in samples if not s)
        if vals:
            out["mcp"][name] = {"n": len(vals), "missing": missing,
                                "p50": vals[len(vals) // 2],
                                "p90": vals[min(len(vals) - 1, round(len(vals) * 0.9))],
                                "max": vals[-1],
                                "bytes_p50": sorted(s["bytes"] for s in samples if s)[len(vals) // 2]}
        else:
            out["mcp"][name] = {"n": 0, "missing": missing, "error": "все вызовы неуспешны"}
    return out


if __name__ == "__main__":
    if not TOKEN:
        print("CPW2: нет CPW2_TOKEN", file=sys.stderr)
        sys.exit(2)
    os.makedirs(OUT, exist_ok=True)
    ph = phases()
    json.dump(ph, open(os.path.join(OUT, "tasks-phases.json"), "w"), ensure_ascii=False, indent=1)
    print("PHASES:", json.dumps({k: v for k, v in ph.items() if k != "fixture"}, ensure_ascii=False)[:1500])
    ls = lists()
    json.dump(ls, open(os.path.join(OUT, "tasks-lists.json"), "w"), ensure_ascii=False, indent=1)
    print("LISTS:", json.dumps(ls, ensure_ascii=False)[:2500])

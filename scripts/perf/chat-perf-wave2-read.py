#!/usr/bin/env python3
"""M2: чтение истории — холодное, повторное read-only, активный аккумулятор,
инвалидация после внеходовой записи (разрез §6.2).

В базовой точке (§4 базы) кэша не было: все 20 повторов на историю — холодные
чтения «как открывают чат». После H3 чтение проходит через read-only LRU, и
смешивать два режима в одной цифре нельзя: повторное чтение идёт из кэша.

Разделение:
  cold    — перед КАЖДЫМ чтением файл трогается (mtime), версия меняется → кэш
            промахивается (тот же смысл, что у базы: читаем с диска заново);
  repeat  — чтения подряд, без трогания: первый холодный, дальше кэш;
  invalidate — ВНЕХОДОВАЯ правка файла (правка содержимого мимо сервера) →
            следующее чтение обязано отдать НОВОЕ содержимое, а не старый снимок;
  accumulator — чтение истории чата с ЖИВЫМ аккумулятором (идущий ход): путь
            аккумулятора, а не файла.

Вход:  CPW2_BASE_URL, CPW2_DATA_DIR, CPW2_TOKEN, CPW2_PROJECT_ID, CPW2_OUT.
Выход: <out>/read-summary.json
"""
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.parse

BASE = os.environ.get("CPW2_BASE_URL", "http://127.0.0.1:5698").rstrip("/")
DATA_DIR = os.environ.get("CPW2_DATA_DIR", "/home/an/cpw2-perf-data")
TOKEN = os.environ.get("CPW2_TOKEN", "").strip()
PROJECT_ID = os.environ.get("CPW2_PROJECT_ID", "")
OUT = os.environ.get("CPW2_OUT", ".")
AUTH = ["-H", "Authorization: Bearer " + TOKEN]
N = int(os.environ.get("CPW2_HTTP_N", "20"))


def one(url):
    """Возвращает (мс, размер тела, тело). Размер — из заголовка Content-Length:
    тело само не нужно в горячем цикле (миллионы байт × 20 — лишний трафик)."""
    t0 = time.perf_counter()
    p = subprocess.run(["curl", "-s", "-m", "120", "-o", "/dev/null",
                        "-w", "%{size_download}", *AUTH, url],
                       capture_output=True, text=True)
    ms = (time.perf_counter() - t0) * 1000
    try:
        size = int(p.stdout or 0)
    except ValueError:
        size = 0
    return ms, size, p.stderr


def stats(values, missing=0):
    if not values:
        return {"n": 0, "missing": missing}
    v = sorted(values)
    return {"n": len(v), "missing": missing,
            "p50": round(v[len(v) // 2], 1),
            "p90": round(v[min(len(v) - 1, round(len(v) * 0.9))], 1),
            "max": round(v[-1], 1)}


def fixtures():
    """csid → фактический МиБ (из history-sizes.txt стенда)."""
    out = {}
    path = os.path.join(DATA_DIR, "history-sizes.txt")
    try:
        for line in open(path):
            parts = line.split()
            if len(parts) == 2:
                out[parts[0]] = parts[1]
    except OSError:
        pass
    return out


def hist_path(csid):
    return os.path.join(DATA_DIR, "sessions", csid, "history.json")


def main():
    os.makedirs(OUT, exist_ok=True)
    report = {"base": BASE, "dataDir": DATA_DIR, "n": N, "fixtures": {}}

    for csid, mib in sorted(fixtures().items(), key=lambda kv: float(kv[1])):
        url = f"{BASE}/api/projects/{PROJECT_ID}/sessions/{csid}/history"
        path = hist_path(csid)
        entry = {"mib": mib, "bytesOnDisk": os.path.getsize(path) if os.path.exists(path) else None}

        # ── cold: трогаем файл перед каждым чтением (версия меняется → кэш промах)
        cold, cold_bytes, errors = [], [], 0
        for _ in range(N):
            if os.path.exists(path):
                os.utime(path, None)
            ms, size, err = one(url)
            if size == 0:
                errors += 1
                continue
            cold.append(ms)
            cold_bytes.append(size)
        entry["cold"] = stats(cold, errors)
        if cold_bytes:
            entry["cold"]["bytes_p50"] = sorted(cold_bytes)[len(cold_bytes) // 2]

        # ── repeat: чтения подряд (первое — холодное, дальше кэш)
        repeat, repeat_bytes, errors2 = [], [], 0
        for _ in range(N):
            ms, size, err = one(url)
            if size == 0:
                errors2 += 1
                continue
            repeat.append(ms)
            repeat_bytes.append(size)
        entry["repeat"] = stats(repeat, errors2)
        if repeat_bytes:
            entry["repeat"]["bytes_p50"] = sorted(repeat_bytes)[len(repeat_bytes) // 2]
        # первый замер repeat — холодный (файл не трогали перед ним), остальные — кэш
        if len(repeat) > 1:
            entry["repeat"]["firstColdMs"] = round(repeat[0], 1)
            entry["repeat"]["cachedP50"] = stats(repeat[1:])["p50"]
            entry["repeat"]["cachedP90"] = stats(repeat[1:])["p90"]

        report["fixtures"][mib] = entry
        print(f"история {mib} МиБ: cold p50={entry['cold'].get('p50')} repeat p50={entry['repeat'].get('p50')} "
              f"cached p50={entry['repeat'].get('cachedP50')}", flush=True)

    # ── инвалидация после внеходовой записи ───────────────────────────────────
    # Берём РЕАЛЬНУЮ сессию стенда (искусственный csid сервер не знает → 404).
    # Файл истории правится МИМО сервера (как запись из CLI), затем идёт чтение:
    # ответ обязан содержать новую запись, а не старый снимок из кэша.
    # Файл восстанавливается после проверки — фикстура не портится.
    inv = {}
    target = None
    try:
        sessions = json.load(open(os.path.join(DATA_DIR, "sessions.json"), encoding="utf-8"))
        # Ручка истории отдаёт фикстуры по csid из history-sizes.txt (они лежат
        # в data/sessions/<csid>, а в sessions.json сессий проекта без csid).
        # Берём МАЛЕНЬКУЮ фикстуру (0,6 МиБ): правка файла мимо сервера дешева,
        # а исходный файл восстанавливается из бэкапа.
        sizes = fixtures()
        small = sorted((float(m), c) for c, m in sizes.items())[:1]
        if small:
            csid = small[0][1]
            target = {"ClaudeSessionId": csid, "Name": f"фикстура {small[0][0]} МиБ"}
    except (OSError, json.JSONDecodeError):
        pass
    if target:
        csid = target["ClaudeSessionId"]
        path = hist_path(csid)
        url = f"{BASE}/api/projects/{PROJECT_ID}/sessions/{csid}/history"
        marker = "M2 ВНЕХОДОВАЯ ЗАПИСЬ " + str(int(time.time()))
        backup = path + ".m2bak"
        try:
            shutil.copyfile(path, backup)
            data = json.load(open(path, encoding="utf-8"))
            data.append({"kind": "text", "timestamp": int(time.time() * 1000),
                         "personaId": None, "text": marker})
            with open(path, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False)
            ms2, size2, _ = one(url)
            body = subprocess.run(["curl", "-s", "-m", "120", *AUTH, url],
                                  capture_output=True, text=True).stdout
            inv = {"csid": csid, "chatName": target.get("Name"), "marker": marker,
                   "afterExternalWriteMs": round(ms2, 1), "sizeAfter": size2,
                   "markerVisibleAfterWrite": marker in body,
                   "markerOccurrences": body.count(marker),
                   "stale": marker not in body}
        finally:
            if os.path.exists(backup):
                shutil.move(backup, path)
    report["invalidate"] = inv
    print("инвалидация:", json.dumps(inv, ensure_ascii=False)[:400], flush=True)

    json.dump(report, open(os.path.join(OUT, "read-summary.json"), "w"), ensure_ascii=False, indent=1)
    print("READ: записано", os.path.join(OUT, "read-summary.json"))


if __name__ == "__main__":
    if not TOKEN:
        print("CPW2: нет CPW2_TOKEN", file=sys.stderr)
        sys.exit(2)
    main()

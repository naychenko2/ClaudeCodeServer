#!/usr/bin/env python3
"""Парный замер холодного чтения истории: «после» (HEAD) и «до» (064517fe6).

Дефект-кандидат c9f5543b: холодное чтение истории 3,7 МиБ выросло на 11 % к
собственной «до»-точке; подозрение — повторная сериализация EstimateSize на
промахе кэша. В Х-2 (a7ee1a52b) EstimateSize снят (бюджет по длине версии),
и замер на 10 МиБ дал медиану −22 мс. Этот инструмент перепроверяет на 3,7 МиБ
на HEAD, сравнивая с «до»-кодом.

Почему пара, а не одна точка: прежние точки снимались в разных окна��, и рост
нельзя было отличить от нагрузки машины. Здесь запросы ЧЕРЕДУЮТСЯ между двумя
точками в одном окне, на ОДНИХ И ТЕХ ЖЕ файлах-фикстурах (копии корпуса), так
что разница — разница кода.

Cold = файл трогается (mtime) перед каждым чтением: версия меняется → кэш
промахивается. Точка «до» кэша не имеет вовсе, точка «после» — на холодном
пути кэш не должен участвовать (иначе это не cold).

Вход:  CPW2_URL_AFTER, CPW2_URL_BEFORE, CPW2_TOKEN, CPW2_PROJECT_ID,
       CPW2_DIR_AFTER, CPW2_DIR_BEFORE (каталоги данных сто��ков), CPW2_OUT,
       CPW2_HTTP_N (число шагов пары, по умолчанию 25),
       CPW2_HISTORY_FIXTURES (файл «csid МиБ», по умолчанию — history-sizes.txt
       в каталоге данных «после»).
Выход: <out>/read-paired.json
"""
import json
import os
import subprocess
import sys
import time

URL_AFTER = os.environ.get("CPW2_URL_AFTER", "").rstrip("/")
URL_BEFORE = os.environ.get("CPW2_URL_BEFORE", "").rstrip("/")
DIR_AFTER = os.environ.get("CPW2_DIR_AFTER", "").rstrip("/")
DIR_BEFORE = os.environ.get("CPW2_DIR_BEFORE", "").rstrip("/")
TOKEN = os.environ.get("CPW2_TOKEN", "").strip()
PROJECT_ID = os.environ.get("CPW2_PROJECT_ID", "")
OUT = os.environ.get("CPW2_OUT", ".")
N = int(os.environ.get("CPW2_HTTP_N", "25"))
AUTH = ["-H", "Authorization: Bearer " + TOKEN]


def fixtures():
    path = os.environ.get("CPW2_HISTORY_FIXTURES") or os.path.join(DIR_AFTER, "history-sizes.txt")
    out = {}
    try:
        for line in open(path):
            parts = line.split()
            if len(parts) == 2:
                out[parts[0]] = float(parts[1])
    except OSError:
        pass
    return out


def read_once(base, csid):
    t0 = time.perf_counter()
    p = subprocess.run(
        ["curl", "-s", "-m", "120", "-o", "/dev/null", "-w", "%{http_code} %{size_download}",
         *AUTH, f"{base}/api/projects/{PROJECT_ID}/sessions/{csid}/history"],
        capture_output=True, text=True)
    ms = (time.perf_counter() - t0) * 1000
    parts = (p.stdout or "").split()
    code = int(parts[0]) if parts and parts[0].isdigit() else 0
    size = int(parts[1]) if len(parts) > 1 else 0
    return {"ms": round(ms, 1), "code": code, "bytes": size}


def stat(values, missing):
    values = sorted(v for v in values if isinstance(v, (int, float)))
    if not values:
        return {"n": 0, "missing": missing}
    return {"n": len(values), "missing": missing,
            "p50": values[len(values) // 2],
            "p90": values[min(len(values) - 1, round(len(values) * 0.9))],
            "max": values[-1]}


def main():
    if not (URL_AFTER and URL_BEFORE and TOKEN and DIR_AFTER and DIR_BEFORE):
        print("CPW2: нужны CPW2_URL_AFTER, CPW2_URL_BEFORE, CPW2_TOKEN, CPW2_DIR_AFTER, CPW2_DIR_BEFORE",
              file=sys.stderr)
        sys.exit(2)
    os.makedirs(OUT, exist_ok=True)
    sizes = fixtures()
    report = {"nSteps": N, "fixtures": {}}
    for csid, mib in sorted(sizes.items(), key=lambda kv: kv[1]):
        path_after = os.path.join(DIR_AFTER, "sessions", csid, "history.json")
        path_before = os.path.join(DIR_BEFORE, "sessions", csid, "history.json")
        entry = {"mib": mib,
                 "bytesOnDisk_after": os.path.getsize(path_after) if os.path.exists(path_after) else None,
                 "bytesOnDisk_before": os.path.getsize(path_before) if os.path.exists(path_before) else None}
        after, before = [], []
        for _ in range(N):
            # холодный путь: трогаем файл своей точки перед чтением
            if os.path.exists(path_after):
                os.utime(path_after, None)
            r = read_once(URL_AFTER, csid)
            if r["code"] == 200:
                after.append(r)
            if os.path.exists(path_before):
                os.utime(path_before, None)
            r = read_once(URL_BEFORE, csid)
            if r["code"] == 200:
                before.append(r)
        sa = stat([r["ms"] for r in after], N - len(after))
        sb = stat([r["ms"] for r in before], N - len(before))
        item = {"after": sa, "before": sb,
                "bytes_after": stat([r["bytes"] for r in after], 0)["p50"],
                "bytes_before": stat([r["bytes"] for r in before], 0)["p50"]}
        if sa["n"] and sb["n"]:
            item["delta_p50_pct"] = round((sa["p50"] - sb["p50"]) / sb["p50"] * 100, 1)
            item["delta_p90_pct"] = round((sa["p90"] - sb["p90"]) / sb["p90"] * 100, 1)
        report["fixtures"][f"{mib}"] = item
        print(f"история {mib} МиБ: после cold p50={sa.get('p50')} / до cold p50={sb.get('p50')} "
              f"(delta {item.get('delta_p50_pct')} %)", flush=True)

    out = os.path.join(OUT, "read-paired.json")
    json.dump(report, open(out, "w"), ensure_ascii=False, indent=1)
    print(json.dumps(report, ensure_ascii=False, indent=1))
    print("READ-PAIRED: записано", out)


if __name__ == "__main__":
    main()

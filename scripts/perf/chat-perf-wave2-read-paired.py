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
import math
import os
import random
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
ORDER = os.environ.get("CPW2_ORDER", "after-first")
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


def median(vals):
    s = sorted(vals)
    n = len(s)
    if n == 0:
        return None
    mid = n // 2
    return s[mid] if n % 2 else (s[mid - 1] + s[mid]) / 2


def sign_test(deltas):
    """Двусторонний ТОЧНЫЙ знаковый тест (биномиальный, p=0.5).

    Нули в выборку знака не идут; p-value — точная сумма не более вероятных исходов.
    """
    pos = sum(1 for d in deltas if d > 0)
    neg = sum(1 for d in deltas if d < 0)
    n = pos + neg
    if n == 0:
        return {"pos": pos, "neg": neg, "n": 0, "p": None,
                "note": "все дельты нулевые — знак не определён"}
    k = min(pos, neg)
    tail = sum(math.comb(n, i) for i in range(0, k + 1)) / (2 ** n)
    return {"pos": pos, "neg": neg, "n": n, "p": round(min(1.0, 2 * tail), 6),
            "note": "двусторонний точный знаковый тест, H0: медиана дельты = 0"}


def bootstrap_ci(deltas, samples=10000, seed=20261130):
    """95% ДКИ для медианы попарной дельты (бутстрэп, seed фиксирован)."""
    n = len(deltas)
    if n < 2:
        return None
    rng = random.Random(seed)
    meds = []
    for _ in range(samples):
        meds.append(median([deltas[rng.randrange(n)] for _ in range(n)]))
    meds.sort()
    return {"lo": round(meds[int(0.025 * (samples - 1))], 1),
            "hi": round(meds[int(0.975 * (samples - 1))], 1),
            "samples": samples, "seed": seed}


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
        after, before = [], []
        pairs = []
        for _ in range(N):
            # Порядок внутри пары задаётся флагом: «после» всегда первым —
            # это смещает эффект «первый/второй» на одну точку и не отделяется
            # от разницы кода. С CPW2_ORDER=before-first порядок обратный.
            sides = ["after", "before"] if ORDER == "after-first" else ["before", "after"]
            got = {}
            for side in sides:
                path = path_after if side == "after" else path_before
                url = URL_AFTER if side == "after" else URL_BEFORE
                # холодный путь: трогаем файл своей точки перед чтением
                if os.path.exists(path):
                    os.utime(path, None)
                r = read_once(url, csid)
                got[side] = r
                if r["code"] == 200:
                    (after if side == "after" else before).append(r)
            # Пара шага: обе точки читают один и тот же файл-фикстуру подряд
            if after and before and len(after) == len(before):
                pairs.append([after[-1]["ms"], before[-1]["ms"]])
        sa = stat([r["ms"] for r in after], N - len(after))
        sb = stat([r["ms"] for r in before], N - len(before))
        item = {"after": sa, "before": sb,
                "bytes_after": stat([r["bytes"] for r in after], 0)["p50"],
                "bytes_before": stat([r["bytes"] for r in before], 0)["p50"],
                # размер ФИКСТУРЫ на диске у обеих точек — доказательство, что
                # читается один и тот же файл (прежняя редакция это поле считала,
                # но в артефакт не писала).
                "bytesOnDisk_after": os.path.getsize(path_after) if os.path.exists(path_after) else None,
                "bytesOnDisk_before": os.path.getsize(path_before) if os.path.exists(path_before) else None,
                "paired_n": len(pairs)}
        if sa["n"] and sb["n"]:
            item["delta_p50_pct"] = round((sa["p50"] - sb["p50"]) / sb["p50"] * 100, 1)
            item["delta_p90_pct"] = round((sa["p90"] - sb["p90"]) / sb["p90"] * 100, 1)
        # Попарные величины: разброс пары посчитан, а не назван (правка по
        # вердикту дельта-ревью bf1d7f8f — «разброса нигде нет»).
        if pairs:
            deltas = [round(x - y, 1) for x, y in pairs]
            base_med = median([p[1] for p in pairs])
            item["paired"] = {
                "deltas_ms": deltas,
                "median_delta_ms": round(median(deltas), 1),
                "mean_delta_ms": round(sum(deltas) / len(deltas), 1),
                "median_delta_pct": round((median(deltas) / base_med) * 100, 1) if base_med else None,
                "ci95_median_delta_ms": bootstrap_ci(deltas),
                "sign_test": sign_test(deltas),
            }
        report["fixtures"][f"{mib}"] = item
        pr = item.get("paired")
        if pr:
            st = pr["sign_test"]
            ci = pr["ci95_median_delta_ms"]
            print(f"история {mib} МиБ: после cold p50={sa.get('p50')} / до cold p50={sb.get('p50')} "
                  f"(delta {item.get('delta_p50_pct')} %); медиана попарной дельты "
                  f"{pr['median_delta_ms']} мс, ДКИ95 [{ci['lo']}, {ci['hi']}], "
                  f"знак +{st['pos']}/−{st['neg']}, p={st['p']}", flush=True)
        else:
            print(f"история {mib} МиБ: после cold p50={sa.get('p50')} / до cold p50={sb.get('p50')} "
                  f"(delta {item.get('delta_p50_pct')} %)", flush=True)

    out = os.path.join(OUT, "read-paired.json")
    json.dump(report, open(out, "w"), ensure_ascii=False, indent=1)
    print(json.dumps(report, ensure_ascii=False, indent=1))
    print("READ-PAIRED: записано", out)


if __name__ == "__main__":
    main()

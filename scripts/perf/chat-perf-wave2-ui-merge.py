#!/usr/bin/env python3
"""Слияние разборов UI-прогонов: зелёные, красные записи и обрывы — раздельно.

Зачем отдельный инструмент. Отчёт ссылается на СВОДНЫЕ артефакты по всем
прогонам UI-теста; сводку прежние редакции собирали руками, и в неё попадало
смешанное: красные записи и обрывы прогонов сводились в одно число, а обрывы
не отличались от записей (правка по вердикту дельта-ревью bf1d7f8f, п. 3).
Здесь сводка машинная и по правилам разбора chat-perf-wave2-ui-parse.py:
  ui-summary-merged.json  — зелёные прогоны по сценариям (n, p50/p90/max);
  ui-rejected-merged.json — записи, оставившие след и не прошедшие инварианты;
  ui-aborted-merged.json  — обрывы прогонов (без записи), СПИСКОМ с местом.

Вход:  argv[1] — каталог с логами ui-*.log; argv[2] — каталог артефакта.
Выход: <out>/ui-summary-merged.json, <out>/ui-rejected-merged.json,
       <out>/ui-aborted-merged.json
"""
import importlib.util
import json
import os
import sys

# Разбор лежит в файле с дефисом в имени — обычный import не годится, грузим
# модуль по пути (правила разбора должны быть одни и те же в обоих инструментах).
_spec = importlib.util.spec_from_file_location(
    "cpw2_ui_parse", os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                  "chat-perf-wave2-ui-parse.py"))
parser = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(parser)


def agg(values):
    values = sorted(v for v in values if isinstance(v, (int, float)))
    if not values:
        return {"n": 0}
    def pct(p):
        i = max(0, min(len(values) - 1, round(p / 100 * (len(values) - 1))))
        return round(values[i], 1)
    return {"n": len(values), "p50": pct(50), "p90": pct(90), "max": round(values[-1], 1)}


COLUMNS = {
    "firstGoodMs": ["firstGoodMs"],
    "navMs": ["navMs"],
    "cachedFirstMs": ["cachedFirstMs"],
    "freshCorrectMs": ["freshCorrectMs"],
    "listServerMs": ["list", "serverMs"],
    "listTtfbMs": ["list", "ttfbMs"],
    "listBytes": ["list", "bytes"],
    "listDecodedBytes": ["list", "decodedBytes"],
    "fidxServerMs": ["featureIndex", "serverMs"],
    "fidxBytes": ["featureIndex", "bytes"],
    "sessionsFresh": ["measures", "cpw2:sessions-fresh"],
    "fidxFresh": ["measures", "cpw2:fidx-fresh"],
    "cachedAppliedMs": ["marks", "cpw2:sessions-cached-applied"],
    "firstCommitMs": ["firstCommit", "actualMs"],
}


def main():
    log_dir, out = sys.argv[1], sys.argv[2]
    os.makedirs(out, exist_ok=True)
    logs = sorted(f for f in os.listdir(log_dir) if f.startswith("ui-") and f.endswith(".log"))

    green = {}
    rejected = []
    aborted = []
    for name in logs:
        path = os.path.join(log_dir, name)
        text = open(path, encoding="utf-8", errors="replace").read()
        entries = []
        for line in text.splitlines():
            marker = "CPW2-REPORT-ENTRY: "
            if marker not in line:
                continue
            try:
                entries.append(json.loads(line.split(marker, 1)[1].strip()))
            except json.JSONDecodeError:
                pass
        for entry in entries:
            reasons = parser.check(entry)
            if reasons:
                rejected.append({"file": name, "scenario": entry.get("scenario"),
                                 "reasons": reasons, "firstGoodMs": entry.get("firstGoodMs")})
            else:
                green.setdefault(entry["scenario"], []).append(entry)
        for a in parser.aborts(text, entries):
            aborted.append({"file": name, **a})

    summary = {}
    for scenario, items in sorted(green.items()):
        def col(path):
            vals = []
            for entry in items:
                value = entry
                for key in path:
                    value = value.get(key) if isinstance(value, dict) else None
                    if value is None:
                        break
                if value is not None:
                    vals.append(value)
            return agg(vals)
        summary[scenario] = {"n": len(items),
                             **{c: col(p) for c, p in COLUMNS.items()}}

    json.dump(summary, open(os.path.join(out, "ui-summary-merged.json"), "w"), ensure_ascii=False, indent=1)
    json.dump(rejected, open(os.path.join(out, "ui-rejected-merged.json"), "w"), ensure_ascii=False, indent=1)
    json.dump(aborted, open(os.path.join(out, "ui-aborted-merged.json"), "w"), ensure_ascii=False, indent=1)
    print("сценарии:", ", ".join(f"{k} (n={v['n']})" for k, v in summary.items()))
    print("красных записей:", len(rejected), "| обрывов прогонов:", len(aborted))


if __name__ == "__main__":
    main()

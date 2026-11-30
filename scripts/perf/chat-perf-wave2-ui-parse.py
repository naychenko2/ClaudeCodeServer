#!/usr/bin/env python3
"""Разбор лога UI-прогона списка чатов: зелёные прогоны в таблицы, красные — отдельно.

Запись CPW2-REPORT-ENTRY печатается ДО проверок ассертов спеки, поэтому в логе
есть и записи прогонов, чей ассерт затем упал. Такие записи в таблицы не
попадают: метрика «зелёного» прогона — та, что прошла все проверки точки
(см. assertEntry спеки chat-perf-wave2.qa.spec.ts). Красные перечисляются
отдельно с причиной (какой именно инвариант не сошёлся).

Вход:  argv[1] — путь к логу прогона; argv[2] — каталог артефакта (куда пишем
       ui-summary.json и ui-rejected.json).
Выход: <out>/ui-summary.json, <out>/ui-rejected.json
"""
import json
import os
import sys


def check(entry):
    """Причины отклонения записи: пустой список — запись зелёная."""
    reasons = []
    if entry.get("error"):
        reasons.append(f"error={entry['error']}")
    if entry.get("firstGoodMs") is None:
        reasons.append("firstGood не измерен")
    elif entry["firstGoodMs"] <= 0:
        reasons.append("firstGoog <= 0")
    if not entry.get("atGood"):
        reasons.append("кадр firstGood не прошёл DOM-контроль")
    if not entry.get("list"):
        reasons.append("запрос списка не попал в Resource Timing")
    if entry.get("measures", {}).get("cpw2:sessions-fresh") is None:
        reasons.append("нет меры применения списка")
    scenario = entry.get("scenario", "")
    if scenario.startswith("features"):
        if not entry.get("featureIndex"):
            reasons.append("запрос индекса фич не попал в Resource Timing")
        if entry.get("measures", {}).get("cpw2:fidx-fresh") is None:
            reasons.append("нет меры применения индекса фич")
        if entry.get("measures", {}).get("cpw2:group-features") is None:
            reasons.append("нет меры группировки по фичам")
        if entry.get("dom", {}).get("groups", 0) <= 0:
            reasons.append("первая корректная точка без группы фич")
    return reasons


def agg(values):
    values = sorted(v for v in values if isinstance(v, (int, float)))
    if not values:
        return {"n": 0}
    def pct(p):
        i = max(0, min(len(values) - 1, round(p / 100 * (len(values) - 1))))
        return round(values[i], 1)
    return {"n": len(values), "p50": pct(50), "p90": pct(90), "max": round(values[-1], 1)}


def main():
    log, out = sys.argv[1], sys.argv[2]
    os.makedirs(out, exist_ok=True)
    entries = []
    for line in open(log, encoding="utf-8", errors="replace"):
        marker = "CPW2-REPORT-ENTRY: "
        if marker not in line:
            continue
        try:
            entries.append(json.loads(line.split(marker, 1)[1].strip()))
        except json.JSONDecodeError:
            pass

    green = {}
    rejected = []
    for entry in entries:
        reasons = check(entry)
        if reasons:
            rejected.append({"scenario": entry.get("scenario"), "reasons": reasons,
                             "firstGoodMs": entry.get("firstGoodMs")})
        else:
            green.setdefault(entry["scenario"], []).append(entry)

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
        summary[scenario] = {
            "n": len(items),
            "firstGoodMs": col(["firstGoodMs"]),
            "navMs": col(["navMs"]),
            # cached-first и fresh-correct — раздельно (критерий задачи)
            "cachedFirstMs": col(["cachedFirstMs"]),
            "freshCorrectMs": col(["freshCorrectMs"]),
            "listServerMs": col(["list", "serverMs"]),
            "listTtfbMs": col(["list", "ttfbMs"]),
            "listBytes": col(["list", "bytes"]),
            "listDecodedBytes": col(["list", "decodedBytes"]),
            "fidxServerMs": col(["featureIndex", "serverMs"]),
            "fidxBytes": col(["featureIndex", "bytes"]),
            "sessionsFresh": col(["measures", "cpw2:sessions-fresh"]),
            "fidxFresh": col(["measures", "cpw2:fidx-fresh"]),
            "cachedAppliedMs": col(["marks", "cpw2:sessions-cached-applied"]),
            "firstCommitMs": col(["firstCommit", "actualMs"]),
        }

    json.dump(summary, open(os.path.join(out, "ui-summary.json"), "w"), ensure_ascii=False, indent=1)
    json.dump(rejected, open(os.path.join(out, "ui-rejected.json"), "w"), ensure_ascii=False, indent=1)
    print("сценарии:", ", ".join(f"{k} (n={v['n']})" for k, v in summary.items()))
    print("красных прогонов:", len(rejected))


if __name__ == "__main__":
    main()

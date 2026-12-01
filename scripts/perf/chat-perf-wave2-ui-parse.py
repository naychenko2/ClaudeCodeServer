#!/usr/bin/env python3
"""Разбор лога UI-прогона списка чатов: зелёные прогоны в таблицы, красные — отдельно.

Запись CPW2-REPORT-ENTRY печатается ДО проверок ассертов спеки, поэтому в логе
есть и записи прогонов, чей ассерт затем упал. Такие записи в таблицы не
попадают: метрика «зелёного» прогона — та, что прошла все проверки точки
(см. assertEntry спеки chat-perf-wave2.qa.spec.ts). Красные перечисляются
отдельно с причиной (какой именно инвариант не сошёлся).

КРАСНЫЕ И ОБРЫВЫ — РАЗДЕЛЬНО (правка по вердикту дельта-ревью bf1d7f8f).
Прежняя редакция сводила в одно число и «красные записи», и прогоны, упавшие
ДО всякой записи (таймаут ожидания первого кадра на очередной итерации), и
утверждала, что все три «красных» пришлись на первую итерацию. Артефакт этого
не содержал: записей с ошибкой — одна, а остальные были обрывами, причём
не на первой итерации. Поэтому разбор даёт ДВА списка:
  rejected — записи, оставившие след в логе и не прошедшие инварианты точки;
  aborted  — прогоны, оборвавшиеся ДО записи (или без вердикта Playwright):
             в логе нет строки «N passed», есть таймаут ожидания первого кадра
             или «did not run». Такие прогоны не имеют метрики и в числа не
             попадают — они считаются ОТДЕЛЬНО и не сводятся с записями.
Итог: «красных записей — N, обрывов прогонов — M», а не одно число.

Вход:  argv[1] — путь к логу прогона; argv[2] — каталог артефакта (куда пишем
       ui-summary.json, ui-rejected.json, ui-aborted.json).
Выход: <out>/ui-summary.json, <out>/ui-rejected.json, <out>/ui-aborted.json
"""
import json
import os
import re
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


def aborts(log_text, entries):
    """Обрывы прогонов: то, что НЕ оставило зелёной записи.

    Отличаем три случая:
      — падение ожидания первого кадра (TimeoutError в стектрейсе): итерация
        оборвалась, записи нет;
      — «N did not run» — тесты, не дошедшие до конца;
      — лог без вердикта Playwright («N passed»): процесс завершился, не
        отработав сценарий до конца.
    Все они возвращаются СПИСКОМ с местом (файл, сценарий, итерация), а не
    склеиваются в одно число с записями.
    """
    out = []
    timeouts = re.findall(r"TimeoutError: page\.waitForFunction: Timeout (\d+)ms", log_text)
    did_not_run = re.findall(r"(\d+) did not run", log_text)
    failed = re.findall(r"(\d+) failed", log_text)
    passed = re.findall(r"(\d+) passed", log_text)
    scenarios = sorted({e.get("scenario") for e in entries if e.get("scenario")})
    if timeouts and not passed:
        out.append({"kind": "timeout без вердикта",
                    "reason": f"TimeoutError page.waitForFunction ({', '.join(timeouts)} мс)",
                    "recordsLeft": len(entries), "scenarios": scenarios})
    elif timeouts:
        out.append({"kind": "таймаут ожидания первого кадра",
                    "reason": f"TimeoutError page.waitForFunction ({', '.join(timeouts)} мс)",
                    "recordsLeft": len(entries), "scenarios": scenarios})
    if did_not_run:
        out.append({"kind": "тесты не дошли до конца",
                    "reason": f"{', '.join(did_not_run)} did not run",
                    "recordsLeft": len(entries), "scenarios": scenarios})
    if failed and not timeouts:
        out.append({"kind": "падение теста без таймаута ожидания",
                    "reason": f"{', '.join(failed)} failed",
                    "recordsLeft": len(entries), "scenarios": scenarios})
    # Обрыв без вердикта: Playwright не дописал ни «passed», ни «failed» —
    # процесс/лог закончились, сценарий не отработан до конца.
    if not passed and not failed and not did_not_run and entries:
        out.append({"kind": "обрыв без вердикта Playwright",
                    "reason": "лог закончился без строки «N passed»/«N failed» — сценарий не отработан до конца",
                    "recordsLeft": len(entries), "scenarios": scenarios})
    return out


def main():
    log, out = sys.argv[1], sys.argv[2]
    os.makedirs(out, exist_ok=True)
    log_text = open(log, encoding="utf-8", errors="replace").read()
    entries = []
    for line in log_text.splitlines():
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

    aborted = aborts(log_text, entries)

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
    json.dump(aborted, open(os.path.join(out, "ui-aborted.json"), "w"), ensure_ascii=False, indent=1)
    print("сценарии:", ", ".join(f"{k} (n={v['n']})" for k, v in summary.items()))
    print("красных записей:", len(rejected), "| обрывов прогонов:", len(aborted))


if __name__ == "__main__":
    main()

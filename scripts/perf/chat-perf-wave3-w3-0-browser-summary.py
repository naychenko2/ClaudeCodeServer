#!/usr/bin/env python3
"""Сведение браузерных замеров W3-0b в таблицы отчёта.

Вход:  scripts/perf/artifacts/w3-0b-20261201/*.jsonl (списки и тяжёлые чаты).
Выход: JSON на stdout — те же числа, что в отчёте (должен сходиться с отчётом).

Правила разбора:
  — отказы (error, отсутствие кадра/карточек) в числа НЕ идут, но считаются отдельно;
  — процентиль — по отсортированному ряду (индекс round(p/100*(n-1))), как в волне 2;
  — доли 200/304 считаются по статусам ответов, а не по итерациям.
"""
import glob
import json
import os
import sys

ART = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                   'artifacts', 'w3-0b-20261201')


def pct(values, p):
    values = sorted(v for v in values if isinstance(v, (int, float)))
    if not values:
        return None
    i = max(0, min(len(values) - 1, round(p / 100 * (len(values) - 1))))
    return round(values[i], 1)


def stat(values):
    values = [v for v in values if isinstance(v, (int, float))]
    if not values:
        return {'n': 0}
    return {'n': len(values), 'p50': pct(values, 50), 'p95': pct(values, 95),
            'min': round(min(values), 1), 'max': round(max(values), 1)}


def load(pattern):
    rows = []
    for path in sorted(glob.glob(os.path.join(ART, pattern))):
        for line in open(path, encoding='utf-8'):
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def good(rows):
    """Зелёные итерации: кадр дождан, карточки есть, обе ручки попали в Resource Timing."""
    return [r for r in rows
            if not r.get('error') and r.get('firstGoodMs') is not None
            and r.get('list') and r.get('fidx') and r.get('dom', {}).get('cards', 0) > 0]


def statuses(rows, key):
    out = {}
    for r in rows:
        for s in r.get('statuses', {}).get(key, []):
            out[str(s)] = out.get(str(s), 0) + 1
    total = sum(out.values())
    share = {k: round(100 * v / total, 1) for k, v in sorted(out.items())} if total else {}
    return {'counts': out, 'total': total, 'share_pct': share}


def list_scenario(rows, name):
    green = good(rows)
    res = {
        'scenario': name,
        'n_total': len(rows),
        'n_green': len(green),
        'n_failed': len(rows) - len(green),
        'firstGoodMs': stat([r['firstGoodMs'] for r in green]),
        'sessionsFreshMs': stat([r['measures'].get('cpw2:sessions-fresh') for r in green]),
        'fidxFreshMs': stat([r['measures'].get('cpw2:fidx-fresh') for r in green]),
        'applyToFirstGoodMs': stat([r.get('applyToFirstGoodMs') for r in green]),
        'fidxApplyToFirstGoodMs': stat([r.get('fidxApplyToFirstGoodMs') for r in green]),
        'listTtfbMs': stat([r['list'].get('ttfbMs') for r in green]),
        'listTotalMs': stat([r['list'].get('totalMs') for r in green]),
        'listWireBytes': stat([r['list'].get('wireBytes') for r in green]),
        'listDecodedBytes': stat([r['list'].get('decodedBytes') for r in green]),
        'fidxTtfbMs': stat([r['fidx'].get('ttfbMs') for r in green]),
        'fidxTotalMs': stat([r['fidx'].get('totalMs') for r in green]),
        'fidxWireBytes': stat([r['fidx'].get('wireBytes') for r in green]),
        'fidxDecodedBytes': stat([r['fidx'].get('decodedBytes') for r in green]),
        'cardsFirstGood': stat([r['dom']['cards'] for r in green]),
        'statusSessions': statuses(rows, 'sessions'),
        'statusFidx': statuses(rows, 'fidx'),
    }
    return res


def heavy(rows):
    out = []
    resp = [r for r in rows if r.get('scenario') == 'heavy-response']
    ui = [r for r in rows if r.get('scenario') == 'heavy-open-ui']
    for chat in sorted({r['chat'] for r in resp}):
        for mode in ('full', 'page'):
            sel = [r for r in resp if r['chat'] == chat and r['mode'] == mode]
            if not sel:
                continue
            out.append({
                'chat': chat, 'mode': mode, 'n': len(sel),
                'ttfbMs': stat([r['parsed']['ttfbMs'] for r in sel]),
                'bodyMs': stat([r['parsed']['bodyMs'] for r in sel]),
                'parseMs': stat([r['parsed']['parseMs'] for r in sel]),
                'textBytes': sel[0]['parsed']['textBytes'],
                'messages': sel[0]['parsed']['messages'],
                'wireBytes': stat([(r['resource'] or {}).get('wireBytes') for r in sel]),
                'decodedBytes': stat([(r['resource'] or {}).get('decodedBytes') for r in sel]),
                'heapBeforeMiB': sel[0]['heapBeforeMiB'],
                'heapAfterMiB': stat([r['heapAfterMiB'] for r in sel]),
            })
    for r in ui:
        own = [h for h in r.get('historyRequests', []) if h.get('own')]
        out.append({
            'chat': r['chat'], 'mode': 'ui-open', 'n': 1,
            'firstGoodMs': r.get('firstGoodMs'),
            'ownHistory': own,
            'heapBeforeMiB': r.get('heapBeforeMiB'),
            'heapAfterMiB': r.get('heapAfterMiB'),
            'longTasks': r.get('longTasks', []),
            'panelText': r.get('panelText'),
        })
    return out


def main():
    summary = {
        'lists': [
            list_scenario(load('list-1280-cold*.jsonl'), 'list-1280-cold'),
            list_scenario(load('list-1280-repeat*.jsonl'), 'list-1280-repeat'),
            list_scenario(load('list-360-cold*.jsonl'), 'list-360-cold'),
            list_scenario(load('list-360-repeat*.jsonl'), 'list-360-repeat'),
        ],
        'heavy': heavy(load('heavy.jsonl')),
    }
    json.dump(summary, sys.stdout, ensure_ascii=False, indent=1)
    print()


if __name__ == '__main__':
    main()

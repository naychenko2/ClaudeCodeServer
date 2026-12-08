#!/usr/bin/env python3
# coding: utf-8
"""Замер шага В2-F: монолит при фиксированном N шардов и память ccs-agents.slice рядом.

Запуск: python3 -I measure-shards.py <дерево> <N> <выход.json>
Гоняет `scripts/test-shards.py --run backend/ClaudeHomeServer.Tests -n N --no-rerun` в дереве
(раскладка по классам, N параллельных `dotnet test --no-build` — тот же принцип, что у run_tests)
и раз в секунду снимает: memory.current slice (memory.peak slice на ядре 6.8 не сбрасывается и
несёт исторический максимум — потому свой пик), load1, RSS дерева каждого шарда (процесс
`dotnet test` — ребёнок скрипта — со всеми потомками) и число чужих тяжёлых процессов
(testhost/dotnet test вне дерева замера) — признак «окно не тихое».
"""
import json
import os
import subprocess
import sys
import threading
import time

SLICE = "/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/ccs.slice/ccs-agents.slice"
GIB = 1024 ** 3


def read(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return ""


def children_map():
    kids = {}
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        stat = read(f"/proc/{pid}/stat")
        if not stat:
            continue
        ppid = int(stat.rsplit(")", 1)[1].split()[1])
        kids.setdefault(ppid, []).append(int(pid))
    return kids


def rss_kb(pid):
    for line in read(f"/proc/{pid}/status").splitlines():
        if line.startswith("VmRSS:"):
            return int(line.split()[1])
    return 0


def tree(pid, kids):
    out, stack = [], [pid]
    while stack:
        p = stack.pop()
        out.append(p)
        stack.extend(kids.get(p, []))
    return out


def foreign_heavy(own):
    n = 0
    for pid in os.listdir("/proc"):
        if not pid.isdigit() or int(pid) in own:
            continue
        cmd = read(f"/proc/{pid}/cmdline").replace("\0", " ")
        if "testhost.dll" in cmd or " test " in cmd and "dotnet" in cmd:
            n += 1
    return n


def main():
    root, n, out = sys.argv[1], int(sys.argv[2]), sys.argv[3]
    results = os.path.join(root, ".cc-attachments", f"shards-n{n}")
    cmd = ["python3", "-I", "scripts/test-shards.py", "--run", "backend/ClaudeHomeServer.Tests",
           "-n", str(n), "--no-rerun", "--results", results]
    load_before = float(read("/proc/loadavg").split()[0])
    slice_before = int(read(f"{SLICE}/memory.current") or 0)
    foreign_before = foreign_heavy(set())
    start = time.monotonic()
    proc = subprocess.Popen(cmd, cwd=root, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    lines = []
    threading.Thread(target=lambda: lines.extend(proc.stdout), daemon=True).start()
    slice_peak, load_max, foreign_max = slice_before, load_before, foreign_before
    shard_peak, total_peak = {}, 0
    while proc.poll() is None:
        kids = children_map()
        shards = [p for p in kids.get(proc.pid, [])]
        own = set(tree(proc.pid, kids))
        total = 0
        for s in shards:
            r = sum(rss_kb(p) for p in tree(s, kids)) * 1024
            shard_peak[s] = max(shard_peak.get(s, 0), r)
            total += r
        total_peak = max(total_peak, total)
        slice_peak = max(slice_peak, int(read(f"{SLICE}/memory.current") or 0))
        load_max = max(load_max, float(read("/proc/loadavg").split()[0]))
        foreign_max = max(foreign_max, foreign_heavy(own))
        time.sleep(1)
    wall = time.monotonic() - start
    time.sleep(0.5)
    tail = [l.rstrip() for l in lines if l.strip()][-15:]
    peaks = sorted(shard_peak.values(), reverse=True)
    doc = {
        "n": n, "exit": proc.returncode, "wall_s": round(wall, 1),
        "rss_total_peak_gib": round(total_peak / GIB, 2),
        "rss_shard_peaks_gib": [round(p / GIB, 2) for p in peaks],
        "slice_current_before_gib": round(slice_before / GIB, 2),
        "slice_current_peak_gib": round(slice_peak / GIB, 2),
        "slice_max_gib": round(int(read(f"{SLICE}/memory.max").strip() or 0) / GIB, 2),
        "load1_before": load_before, "load1_max": load_max,
        "load1_after": float(read("/proc/loadavg").split()[0]),
        "foreign_heavy_before": foreign_before, "foreign_heavy_max": foreign_max,
        "shard_peak_json": json.loads(read(os.path.join(results, "shard-peak.json")) or "null"),
        "tail": tail,
        "utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    with open(out, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, indent=1)
    print(json.dumps({k: v for k, v in doc.items() if k != "tail"}, ensure_ascii=False))
    print("\n".join(tail[-6:]))


if __name__ == "__main__":
    main()

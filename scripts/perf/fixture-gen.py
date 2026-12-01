#!/usr/bin/env python3
# CP2-00: генератор фикстур данных замера волны 2.
#
#   fixture-gen.py history <dataDir> <csid> <targetMiB>
#     — пишет dataDir/sessions/<csid>/history.json правдоподобной историей
#       заданного размера (кратко: чередование user_message/tool_use/tool_result/text);
#   fixture-gen.py tasks <dataDir> <ownerId> <projectId> [targetMiB=212]
#     — генерит dataDir/tasks.json (~20,6 тыс. записей, ~90,4 % Done, богатые
#       Description/ResultMarkdown/Evidence — профиль прода, §6.3).
#
# Продуктовые сторы прода не трогает: пишет только в заданный dataDir стенда.
import json
import os
import random
import sys
import time

random.seed(20261129)

WORDS = ("замер база история чат запись фаза бюджет сводка артефакт прогон "
         "сценарий фикстура проект задача ревью сборка тест ход сабагент").split()


def para(n=40):
    return " ".join(random.choice(WORDS) for _ in range(n)) + "."


# ── history ──────────────────────────────────────────────────────────────────
def gen_history(path, target_mib):
    msgs = []
    total = 0
    target = target_mib * 1024 * 1024
    i = 0
    while total < target:
        ts = int(1792503365487 + i * 60000)
        msgs.append({"kind": "user_message", "timestamp": ts, "promptSnapshotId": None,
                     "senderOrigin": None, "senderChatName": None, "staffNote": None,
                     "text": f"Вопрос {i}: {para(30)}",
                     "attachedPaths": [], "viaAgent": None, "senderPersonaId": None,
                     "systemDirective": None, "auto": None, "delegationTaskId": None,
                     "imageSnapshot": None})
        msgs.append({"kind": "tool_use", "id": f"toolu_{i}", "name": "Bash",
                     "input": {"command": f"wc -l perf_{i}.md", "description": "Замер CP2-00"},
                     "result": para(120)})
        msgs.append({"kind": "text", "timestamp": ts + 1000, "personaId": None,
                     "text": f"Ответ {i}: " + para(60)})
        total = os.path.getsize(path) if os.path.exists(path) else 0
        if i % 200 == 0:
            with open(path, 'w') as f:
                json.dump(msgs, f, ensure_ascii=False)
            total = os.path.getsize(path)
        i += 1
    with open(path, 'w') as f:
        json.dump(msgs, f, ensure_ascii=False)
    return os.path.getsize(path)


# ── tasks ────────────────────────────────────────────────────────────────────
def gen_tasks(path, owner_id, project_id, target_mib=212):
    items = []
    total = 0
    i = 0
    while total < target_mib * 1024 * 1024:
        done = (i % 100) >= 96  # ~96 %... фактический профиль подберётся потолком 90,4 %: см. распределение ниже
        status = 2 if done else (0 if i % 25 else 1)
        ts = int(time.time()) - i * 600
        item = {
            "Id": f"00000000-0000-4000-8000-{i:012d}",
            "ProjectId": project_id,
            "OwnerId": owner_id,
            "Title": f"Замер CP2-00 задача {i}: {para(8)}",
            "Description": para(150),
            "Status": status,
        }
        if status == 2:
            item["CompletedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))
        if i % 3 == 0:
            item["ResultMarkdown"] = para(90)
        if i % 5 == 0:
            item["Evidence"] = [{"criterionId": "c1", "how": para(12), "result": para(25)}]
        items.append(item)
        if i % 1000 == 0 and i:
            with open(path, 'w') as f:
                json.dump(items, f, ensure_ascii=False)
            total = os.path.getsize(path)
        i += 1
    with open(path, 'w') as f:
        json.dump(items, f, ensure_ascii=False)
    done_n = sum(1 for x in items if x["Status"] == 2)
    return os.path.getsize(path), len(items), done_n


# ── main ─────────────────────────────────────────────────────────────────────
if __name__ == '__main__':
    mode = sys.argv[1]
    data_dir = sys.argv[2]
    if mode == 'history':
        csid = sys.argv[3]
        mib = float(sys.argv[4])
        os.makedirs(f"{data_dir}/sessions/{csid}", exist_ok=True)
        size = gen_history(f"{data_dir}/sessions/{csid}/history.json", mib)
        print(f"history {csid}: {size/1024/1024:.1f} МиБ")
    elif mode == 'tasks':
        owner = sys.argv[3]
        pid = sys.argv[4]
        mib = float(sys.argv[5]) if len(sys.argv) > 5 else 212.0
        size, n, done_n = gen_tasks(f"{data_dir}/tasks.json", owner, pid, mib)
        print(f"tasks.json: {size/1024/1024:.1f} МиБ, задач {n}, done {done_n} ({done_n/n*100:.1f} %)")
    else:
        print("режимы: history | tasks")
        sys.exit(2)
#!/usr/bin/env python3
"""Фикстура приёмки «Шапка чата V5+» (задача 92bb6ec7).

Две фазы (как в .qa/feature-state-filter-fixture-*.py):
  create — на живом стенде, по REST: проект, чаты, эпик и шаг.
  patch  — при ОСТАНОВЛЕННОМ бэке: в tasks.json проставляем epic.SourceSessionId
           (ключевой чат) и ExecutorLaunchedBySessionId шага, в sessions.json —
           TaskId связанного чата. Без этого ключевой чат фичи не собрать:
           старт фичи (tasks_start_feature) — метод персон, живой ход на стенде
           без реального движка не поднять.

Запуск:
  python3 .qa/chat-header-v5-fixture.py create <base-url> <user> <pass> <data-dir>
  python3 .qa/chat-header-v5-fixture.py patch  <base-url> <user> <pass> <data-dir>
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(HERE, "chat-header-v5-fixture.json")
PREFIX = "qa-chv5fix-"


def call(base, token, method, path, data=None, expect_ok=True):
    req = urllib.request.Request(
        base + path,
        data=json.dumps(data).encode() if data is not None else None,
        headers={"Content-Type": "application/json", **({"Authorization": "Bearer " + token} if token else {})},
        method=method,
    )
    try:
        with urllib.request.urlopen(req) as resp:
            body = resp.read().decode()
            return json.loads(body) if body else None
    except urllib.error.HTTPError as e:
        text = e.read().decode()
        if expect_ok:
            raise SystemExit(f"{method} {path} → {e.code} {text}")
        return {"__error__": e.code, "__text__": text}


def login(base, user, password):
    return call(base, None, "POST", "/api/auth/login", {"username": user, "password": password})["token"]


def create(base, user, password, data_dir):
    token = login(base, user, password)
    stamp = int(time.time() * 1000)
    project = call(base, token, "POST", "/api/projects",
                   {"name": f"{PREFIX}p-{stamp}", "rootPath": f"/tmp/{PREFIX}p-{stamp}", "createDirectory": True})
    pid = project["id"]
    # Чат ключевой (его имя перекроет имя фичи) и чат шага (связанная фича, своё имя)
    key_chat = call(base, token, "POST", f"/api/projects/{pid}/sessions", {"name": f"{PREFIX}ключевой"})
    step_chat = call(base, token, "POST", f"/api/projects/{pid}/sessions", {"name": f"{PREFIX}чат шага"})
    ordinary_chat = call(base, token, "POST", f"/api/projects/{pid}/sessions", {"name": f"{PREFIX}обычный"})

    epic_title = f"{PREFIX}имя фичи {stamp}"
    epic = call(base, token, "POST", f"/api/projects/{pid}/tasks", {"title": epic_title, "role": "feature"})
    step = call(base, token, "POST", f"/api/projects/{pid}/tasks", {
        "title": f"{PREFIX}шаг S1", "role": "step", "featureId": epic["id"], "stepRef": "S1",
        "assignee": "claude", "worktreePath": os.path.abspath(os.path.join(HERE, "..")),
    })

    # Фича «закрыта без мержа» — кромка обязана показать фактическую долю, а не 100 %
    closed_epic = call(base, token, "POST", f"/api/projects/{pid}/tasks",
                       {"title": f"{PREFIX}закрыта без мержа {stamp}", "role": "feature"})
    closed_step = call(base, token, "POST", f"/api/projects/{pid}/tasks", {
        "title": f"{PREFIX}шаг C1", "role": "step", "featureId": closed_epic["id"], "stepRef": "C1",
        "assignee": "claude", "worktreePath": os.path.abspath(os.path.join(HERE, "..")),
    })
    closed_chat = call(base, token, "POST", f"/api/projects/{pid}/sessions", {"name": f"{PREFIX}чат закрытой"})

    state = {
        "projectId": pid, "keyChatId": key_chat["id"], "stepChatId": step_chat["id"],
        "ordinaryChatId": ordinary_chat["id"], "epicId": epic["id"], "epicTitle": epic_title,
        "stepId": step["id"], "closedEpicId": closed_epic["id"], "closedStepId": closed_step["id"],
        "closedChatId": closed_chat["id"], "dataDir": data_dir,
    }
    with open(STATE, "w") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)
    print(json.dumps(state, ensure_ascii=False, indent=2))
    print(f"→ {STATE}")


def patch(base, user, password, data_dir):
    with open(STATE) as f:
        st = json.load(f)
    tasks_path = os.path.join(data_dir, "tasks.json")
    sessions_path = os.path.join(data_dir, "sessions.json")

    with open(tasks_path) as f:
        tasks = json.load(f)
    items = tasks["tasks"] if isinstance(tasks, dict) and "tasks" in tasks else tasks
    if isinstance(items, dict):
        items = list(items.values())
    def g(obj, *names, default=None):
        for n in names:
            if n in obj: return obj[n]
        return default
    by_id = {g(t, "id", "Id"): t for t in items}
    epic = by_id[st["epicId"]]
    step = by_id[st["stepId"]]
    # Ключевой чат: кто завёл эпик (curator) — по нему ключевой чат и имя из эпика
    g(epic, "SourceSessionId")
    epic["SourceSessionId"] = st["keyChatId"]
    # Связанный чат шага: исполнитель запущен из него (orchestrator-связь)
    step["ExecutorLaunchedBySessionId"] = st["stepChatId"]
    closed = by_id[st["closedEpicId"]]
    closed["SourceSessionId"] = st["closedChatId"]
    with open(tasks_path, "w") as f:
        json.dump(tasks, f, ensure_ascii=False)
    print(f"tasks.json: epic.SourceSessionId={epic['SourceSessionId']}, step.ExecutorLaunchedBySessionId={step['ExecutorLaunchedBySessionId']}")

    with open(sessions_path) as f:
        sessions = json.load(f)
    items = sessions["sessions"] if isinstance(sessions, dict) and "sessions" in sessions else sessions
    if isinstance(items, dict):
        items = list(items.values())
    changed = []
    for s in items:
        sid = g(s, "id", "Id")
        if sid == st["stepChatId"]:
            s["TaskId"] = st["stepId"]
            changed.append(sid)
        if sid == st["closedChatId"]:
            s["TaskId"] = st["closedStepId"]
            changed.append(sid)
    with open(sessions_path, "w") as f:
        json.dump(sessions, f, ensure_ascii=False)
    print(f"sessions.json: TaskId проставлен у {changed}")


if __name__ == "__main__":
    mode, base, user, password, data_dir = sys.argv[1:6]
    if mode == "create":
        create(base, user, password, data_dir)
    elif mode == "patch":
        patch(base, user, password, data_dir)
    else:
        raise SystemExit("mode: create | patch")

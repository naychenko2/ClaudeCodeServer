#!/usr/bin/env python3
"""Фикстура повторной приёмки «Шапка чата V5+» (задача 3a536185, QA-2).

Две фазы (как .qa/chat-header-v5-fixture.py):
  create — на живом стенде, по REST: проект, чаты (ключевой чат каждого состояния фичи,
           чат шага с ДВУМЯ фичами для переключателя, обычный, с персоной, групповой),
           вторая персона, эпика состояний и их шаги/ревью/финалы/мержи.
  patch  — при ОСТАНОВЛЕННОМ бэке: поля состояний в tasks.json (Status/CompletedAt,
           Verification.Verdict, Hold, AwaitingHumanSince), привязка ключевого чата
           (epic.SourceSessionId) и связь чата шага (step.ExecutorLaunchedBySessionId).
           Состояния «ждёт вас / на паузе / ждёт согласия на мерж / смержена / закрыта
           без мержа (50 %, 0 %, без шагов)» обычной фикстурой не собираются — это
           контролируемые данные тестового стенда: состояние выводится из полей задач
           (FeatureStates, FeatureProjector.ComputeState), поэтому правка JSON их задаёт.

Запуск:
  python3 .qa/chat-header-v5-qa2-fixture.py create <base-url> <user> <pass> <data-dir>
  python3 .qa/chat-header-v5-qa2-fixture.py patch  <base-url> <user> <pass> <data-dir>
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(HERE, "chat-header-v5-qa2-fixture.json")
PREFIX = "qa-chv5q2-"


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

    def chat(name):
        return call(base, token, "POST", f"/api/projects/{pid}/sessions", {"name": f"{name}"})["id"]

    # Ключевые чаты — по одному на каждую фичу состояния (привязка keyChat требует, чтобы
    # чат состоял ровно в одной фиче: FeatureProjector.KeyChatBindingOf, защитный случай).
    key = {s: chat(f"{PREFIX}ключевой {s}") for s in
           ["run", "closed_part", "closed_zero", "closed_none", "merged", "merge_pending", "paused", "wait"]}
    # rel_chat — чат ИСПОЛНИТЕЛЯ шага (связанный чат: TaskId задачи → executor-членство,
    # FeatureChatMembership), в нём своё имя + тихая ссылка на фичу.
    rel_chat = chat(f"{PREFIX}чат исполнителя")
    # switch_chat — чат, из которого запущены шаги ДВУХ фичей (orchestrator-членство ×2):
    # защитный случай keyChat (|M|≠1) даёт обычное имя и переключатель «1/N ›».
    switch_chat = chat(f"{PREFIX}чат двух фичей")
    ordinary = chat(f"{PREFIX}обычный")
    persona_chat = chat(f"{PREFIX}с персоной")

    # Вторая персона (для стека группы) и назначение персоны обычному чату (слот аватара).
    persona_ids = [p["id"] for p in call(base, token, "GET", "/api/personas")]
    extra = call(base, token, "POST", "/api/personas",
                 {"name": f"{PREFIX}вторая персона", "specialty": "analyst", "scope": "global"})
    persona_ids.append(extra["id"])
    # Групповой чат — состав из двух персон (CreateGroupChatAsync сам валидирует состав)
    group_chat = call(base, token, "POST", "/api/chats/group",
                     {"personaIds": persona_ids[:2], "name": f"{PREFIX}группа"})
    call(base, token, "POST", f"/api/projects/{pid}/sessions/{persona_chat}/persona", {"personaId": persona_ids[0]})

    def epic(name):
        return call(base, token, "POST", f"/api/projects/{pid}/tasks",
                    {"title": f"{PREFIX}{name} {stamp}", "role": "feature"})["id"]

    def step(feature, ref, **over):
        return call(base, token, "POST", f"/api/projects/{pid}/tasks",
                    {"title": f"{PREFIX}шаг {ref}", "role": "step", "featureId": feature,
                     "stepRef": ref, "assignee": "claude", **over})["id"]

    def verdict(feature, ref, role):
        return call(base, token, "POST", f"/api/projects/{pid}/tasks",
                    {"title": f"{PREFIX}{role} {ref}", "role": role,
                     "featureId": feature, "stepRef": ref})["id"]

    ids = {}
    # run — «не начата» (тон run): шага никто не начинал
    ids["run"] = epic("фича идёт")
    ids["run_s1"] = step(ids["run"], "S1")
    # две фичи, чьи шаги запущены из одного чата, — переключатель «1/N ›» в этом чате
    ids["sw1"] = epic("фича первая для переключателя")
    ids["sw1_s1"] = step(ids["sw1"], "S1")
    ids["sw2"] = epic("фича вторая для переключателя")
    ids["sw2_s1"] = step(ids["sw2"], "S1")
    # closed_part — закрыта без мержа, принято 1 из 2 (доля 50 %)
    ids["closed_part"] = epic("фича закрыта частично")
    ids["closed_part_s1"] = step(ids["closed_part"], "S1")
    ids["closed_part_r1"] = verdict(ids["closed_part"], "S1", "review")
    ids["closed_part_s2"] = step(ids["closed_part"], "S2")
    # closed_zero — закрыта без мержа, 0 из 1 (известная 0 %)
    ids["closed_zero"] = epic("фича закрыта ноль")
    ids["closed_zero_s1"] = step(ids["closed_zero"], "S1")
    # closed_none — закрыта без шагов: знаменателя нет, доля неизвестна (однотонная кромка)
    ids["closed_none"] = epic("фича закрыта без шагов")
    # merged — смержена (merge Done + финал принят): кромка полная, цвет success
    ids["merged"] = epic("фича смержена")
    ids["merged_s1"] = step(ids["merged"], "S1")
    ids["merged_r1"] = verdict(ids["merged"], "S1", "review")
    ids["merged_f"] = verdict(ids["merged"], "F", "final")
    # мерж заводится обычной задачей: role=merge API не принимает, пока финал не принят
    # (FeatureMergeGuard), а роль нужна только проектору — она ставится в patch.
    ids["merged_m"] = call(base, token, "POST", f"/api/projects/{pid}/tasks",
                          {"title": f"{PREFIX}мерж", "featureId": ids["merged"]})["id"]
    # merge_pending — финал принят, мержа нет: «ждёт согласия на мерж»
    ids["merge_pending"] = epic("фича ждёт мержа")
    ids["merge_pending_s1"] = step(ids["merge_pending"], "S1")
    ids["merge_pending_r1"] = verdict(ids["merge_pending"], "S1", "review")
    ids["merge_pending_f"] = verdict(ids["merge_pending"], "F", "final")
    # paused — удержание человека (Hold reason manual)
    ids["paused"] = epic("фича на паузе")
    ids["paused_s1"] = step(ids["paused"], "S1")
    # wait — явное ожидание человека (AwaitingHumanSince задачи фичи)
    ids["wait"] = epic("фича ждёт вас")
    ids["wait_s1"] = step(ids["wait"], "S1")

    state = {
        "projectId": pid, "keyChats": key, "relChatId": rel_chat, "switchChatId": switch_chat,
        "ordinaryChatId": ordinary,
        "personaChatId": persona_chat, "groupChatId": group_chat["id"], "personaIds": persona_ids[:2],
        "extraPersonaId": extra["id"], "ids": ids, "dataDir": data_dir,
    }
    with open(STATE, "w") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)
    print(json.dumps(state, ensure_ascii=False, indent=2))
    print(f"→ {STATE}")


def patch(base, user, password, data_dir):
    with open(STATE) as f:
        st = json.load(f)
    ids, key = st["ids"], st["keyChats"]
    now = time.strftime("%Y-%m-%dT%H:%M:%S.0000000Z", time.gmtime())

    tasks_path = os.path.join(data_dir, "tasks.json")
    with open(tasks_path) as f:
        tasks = json.load(f)
    items = tasks["tasks"] if isinstance(tasks, dict) and "tasks" in tasks else tasks
    if isinstance(items, dict):
        items = list(items.values())
    by_id = {t.get("id") or t.get("Id"): t for t in items}

    def g(obj, *names, default=None):
        for n in names:
            if n in obj:
                return obj[n]
        return default

    # Status в tasks.json сериализуется числом (TaskItemStatus: Todo=0, InProgress=1, Done=2) —
    # строку читатель файла не принимает, писать надо то же, что пишет сам магазин.
    DONE = 2

    earlier = time.strftime("%Y-%m-%dT%H:%M:%S.0000000Z", time.gmtime(time.time() - 120))

    def done(tid, at=None):
        t = by_id[tid]
        t["Status"] = DONE
        t["CompletedAt"] = at or now
        return t

    def accepted(tid, of=None):
        t = done(tid)
        t["Verification"] = {"VerifiedAt": now, "Verdict": "accepted"}
        # Привязка витка к шагу — ReviewOf (FeatureStepAccounting.IndexChains): без неё ревью
        # в цепочку не входит и шаг не считается принятым.
        if of:
            t["ReviewOf"] = of
        return t

    # Привязка ключевого чата каждого состояния (тот же путь, что прежняя фикстура)
    for s in ["run", "closed_part", "closed_zero", "closed_none", "merged", "merge_pending", "paused", "wait"]:
        by_id[ids[s]]["SourceSessionId"] = key[s]
    # Чат двух фичей: шаги обеих запущены из него → оркестратор-членство ×2 → переключатель
    # «1/N ›» (keyChat здесь не ставится: |M[chat]| ≠ 1 — защитный случай KeyChatBindingOf).
    by_id[ids["sw1_s1"]]["ExecutorLaunchedBySessionId"] = st["switchChatId"]
    by_id[ids["sw2_s1"]]["ExecutorLaunchedBySessionId"] = st["switchChatId"]
    # Чат исполнителя шага «run» — executor-членство по TaskId задачи (связанный чат: своё
    # имя + тихая ссылка). Просталяется в sessions.json: TaskId — поле сессии.
    sessions_path = os.path.join(data_dir, "sessions.json")
    with open(sessions_path) as f:
        sessions = json.load(f)
    sitems = sessions["sessions"] if isinstance(sessions, dict) and "sessions" in sessions else sessions
    if isinstance(sitems, dict):
        sitems = list(sitems.values())
    hit = 0
    for s in sitems:
        if (s.get("id") or s.get("Id")) == st["relChatId"]:
            s["TaskId"] = ids["run_s1"]
            hit += 1
    if hit != 1:
        raise SystemExit(f"sessions.json: чат исполнителя {st['relChatId']} не найден")
    with open(sessions_path, "w") as f:
        json.dump(sessions, f, ensure_ascii=False)
    print(f"sessions.json: TaskId={ids['run_s1']} проставлен чату {st['relChatId']}")
    # closed_none — закрыта БЕЗ шагов: знаменателя нет → доля неизвестна
    by_id[ids["closed_none"]]["Status"] = DONE
    by_id[ids["closed_none"]]["CompletedAt"] = now

    # closed_part: 1 принято из 2 (шаг сдан раньше ревью — порядок витков по CompletedAt)
    by_id[ids["closed_part"]]["Status"] = DONE
    by_id[ids["closed_part"]]["CompletedAt"] = now
    done(ids["closed_part_s1"], earlier)
    accepted(ids["closed_part_r1"], [ids["closed_part_s1"]])
    # closed_zero: единственный шаг не сделан → 0 %
    by_id[ids["closed_zero"]]["Status"] = DONE
    by_id[ids["closed_zero"]]["CompletedAt"] = now
    # merged: ревью + финал приняты, мерж закрыт
    done(ids["merged_s1"], earlier)
    accepted(ids["merged_r1"], [ids["merged_s1"]])
    accepted(ids["merged_f"], [ids["merged_r1"]])
    m = done(ids["merged_m"])
    m["Role"] = "merge"  # роль ставится здесь: при создании её гейт не пропускает
    m["Verification"] = {"VerifiedAt": now, "Verdict": "accepted"}
    # merge_pending: финал принят, мержа нет
    done(ids["merge_pending_s1"], earlier)
    accepted(ids["merge_pending_r1"], [ids["merge_pending_s1"]])
    accepted(ids["merge_pending_f"], [ids["merge_pending_r1"]])
    # paused: удержание человека
    by_id[ids["paused"]]["Hold"] = {"Reason": "manual", "Since": now, "BySessionId": None, "ByUser": True}
    # wait: явное ожидание человека
    by_id[ids["wait_s1"]]["AwaitingHumanSince"] = now
    by_id[ids["wait_s1"]]["AwaitingHumanReason"] = "Повторная приёмка шапки: жду ответа"

    with open(tasks_path, "w") as f:
        json.dump(tasks, f, ensure_ascii=False)
    print(f"tasks.json: состояния проставлены для {len(key)} фичей")


if __name__ == "__main__":
    mode, base, user, password, data_dir = sys.argv[1:6]
    if mode == "create":
        create(base, user, password, data_dir)
    elif mode == "patch":
        patch(base, user, password, data_dir)
    else:
        raise SystemExit("mode: create | patch")

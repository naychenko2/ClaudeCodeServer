#!/usr/bin/env python3
"""Генератор снимка реальных данных для ide-minimal.html (шаг CLI-TUI-2).

Читает прод-стор этого инстанса (projects.json, sessions.json) и пишет
ide-minimal-data.js — только имена, даты последней активности и структура
«проект → чаты». Текстов переписки, идентификаторов и персональных полей
здесь нет и быть не должно: макету нужны объёмы и названия.

Запуск из каталога макета:
    python3 generate-minimal-data.py [путь-к-data]

По умолчанию стор ищется в /srv/ccs/data. Сортировка: чаты внутри проекта —
по последней активности (свежие сверху), проекты — по активности свежего чата.
Стор живой: чтобы счётчики соответствовали постановке задачи
(69 проектов, 2108 чатов, AI Home 671, Личное 484), снимок фиксируется на
момент постановки — чаты, созданные позже CUTOFF, в макет не попадают,
как и чат самой задачи.
"""
import json
import sys
import time
from pathlib import Path

TASK_CHAT_ID = "f56f3ddf-fca6-4cb2-82c2-a46c63365483"
CUTOFF = "2026-11-29T20:36:42"  # момент постановки CLI-TUI-2
DEFAULT_STORE = Path("/srv/ccs/data")


def activity(session: dict) -> str:
    """Дата последней активности чата: UpdatedAt, иначе CreatedAt."""
    return session.get("UpdatedAt") or session.get("CreatedAt") or ""


def chat_name(session: dict) -> str:
    name = (session.get("Name") or "").strip()
    return name or "Без названия"


def main() -> None:
    store = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_STORE
    projects = json.loads((store / "projects.json").read_text(encoding="utf-8"))
    sessions = json.loads((store / "sessions.json").read_text(encoding="utf-8"))
    sessions = [
        s for s in sessions
        if s.get("Id") != TASK_CHAT_ID and (s.get("CreatedAt") or "") <= CUTOFF
    ]

    by_project: dict = {}
    for session in sessions:
        by_project.setdefault(session.get("ProjectId"), []).append(session)

    personal = sorted(by_project.get(None, []), key=activity, reverse=True)
    named = []
    for project in projects:
        chats = sorted(by_project.get(project.get("Id"), []), key=activity, reverse=True)
        named.append((project.get("Name") or "Без названия", chats))
    named.sort(key=lambda item: activity(item[1][0]) if item[1] else "", reverse=True)

    def encode(chats):
        return [[chat_name(s), activity(s)] for s in chats]

    data = {
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "personal": {"name": "Личное", "chats": encode(personal)},
        "projects": [[name, encode(chats)] for name, chats in named],
    }

    target = Path(__file__).with_name("ide-minimal-data.js")
    payload = "window.CLI_TUI_DATA = " + json.dumps(data, ensure_ascii=False, separators=(",", ":")) + ";\n"
    target.write_text(payload, encoding="utf-8")

    ai_home = next((chats for name, chats in named if name == "AI Home"), [])
    encoded_ai = encode(ai_home)
    print(f"проектов: {len(named)}, чатов: {len(sessions)}, личное: {len(personal)}, AI Home: {len(ai_home)}")
    empty = [name for name, chats in named if not chats]
    print("проекты без чатов:", ", ".join(empty))
    if len(encoded_ai) > 599:
        print("цель прокрутки (позиция 600):", encoded_ai[599][0])
    if len(encoded_ai) > 300:
        print("цель фильтра (позиция 301):", encoded_ai[300][0])
    print("файл:", target)


if __name__ == "__main__":
    main()

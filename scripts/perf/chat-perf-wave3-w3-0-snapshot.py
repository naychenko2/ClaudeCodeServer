#!/usr/bin/env python3
r"""W3-0a · Генератор СИНТЕТИЧЕСКОГО снимка данных для стенда замера.

Правило владельца (01.12): боевые данные не читать, не копировать и не пересобирать
из них стенд. Этот скрипт собирает снимок с нуля — из текста, придуманного здесь.
К боевым данным (/srv/ccs/data) скрипт не ходит вообще.

Состав снимка (задача W3-0a):
  * 215 чатов проекта;
  * четыре тяжёлых чата: 68 / 57 / 43 / 26 МиБ history.json;
  * суммарно ≈581 МиБ историй;
  * 17 эпиков (задачи с Role="feature"), 2665 задач проекта, 21191 задача владельца;
  * tasks.json ≈222 МиБ;
  * кириллица в тексте обязательна.

Формат файлов — как ждёт сервер:
  projects.json — массив проектов (PascalCase);
  sessions.json — массив сессий (PascalCase, enum'ы строкой);
  sessions/{ClaudeSessionId}/history.json — массив сообщений (camelCase, дискриминатор
    «kind», как в StoredMessage);
  tasks.json — массив TaskItem (PascalCase, enum'ы числом);
  users.json — {"Version":1,"users":[…]}.

Кириллица в history.json пишется JSON-escape'ом (\uXXXX — 6 байт на символ), как в
боевых файлах: это и есть тот признак, из-за которого волна 3 занимается UTF-8.
В tasks.json кириллица пишется литералом (UTF-8), как пишет сам сервер.

Вход (env): CPW3_SNAP_DIR (каталог снимка), CPW3_SNAP_OUT (куда положить отчёт о составе).
"""
import json
import os
import random
import time
import uuid

SNAP_DIR = os.environ.get("CPW3_SNAP_DIR", "/srv/ccs/w3-synth")
OUT = os.environ.get("CPW3_SNAP_OUT", ".")

MIB = 1024 * 1024
CHATS = 215
HEAVY_MIB = [68, 57, 43, 26]
TOTAL_HISTORY_MIB = 581
EPICS = 17
PROJECT_TASKS = 2665
OWNER_TASKS = 21191
TASKS_JSON_MIB = 222

USER_ID = "b1f2c3d4-0001-4a5b-8c9d-0e1f2a3b4c5d"
PROJECT_ID = "c2e3d4f5-0002-4b6c-9d0e-1f2a3b4c5d6e"
USER_NAME = "andrey"

WORDS = [
    "разбор", "профилирование", "история", "разбор", "ответ", "кэш", "файл", "чат",
    "замер", "память", "куча", "страница", "окно", "карточка", "первый", "кадр",
    "сервер", "клиент", "запрос", "задержка", "корпус", "волна", "снимок", "стенд",
    "порог", "размер", "сравнение", "методика", "результат", "вывод", "решение",
    "проверка", "критерий", "изменение", "состав", "объём", "нагрузка", "окно",
    "код", "состояние", "прогрев", "повтор", "холодный", "замер", "поведение",
    "фронтенд", "бэкенд", "контракт", "эндпоинт", "тайминг", "доля", "миллисекунда",
]

SENTENCES = [
    "Разбор профилирования показал, что время уходит на разбор истории, а не на отрисовку.",
    "Проверил на тяжёлом чате: полный ответ заметно больше страницы по времени.",
    "Предлагаю вынести чтение истории в отдельный кэш с порогом по размеру файла.",
    "Если файл не помещается в кэш, каждый ход платит полный разбор заново.",
    "Клиентская часть показывает карточки только после того, как пришёл первый байт.",
    "Замер нужно делать на одном и том же корпусе, иначе сравнение бессмысленно.",
    "Порог в двадцать мегабайт приводит к тому, что самые тяжёлые чаты не кэшируются.",
    "Предлагаю зафиксировать состав снимка числами, чтобы результат можно было повторить.",
    "Кириллица в истории хранится экранированной, это и раздувает файл втрое.",
    "Сначала дёшево отдать первый кадр, потом докачивать хвост постранично.",
    "Задача разбита на шаги, каждый шаг проверяется отдельно, иначе стык теряется.",
    "Память сервера растёт непропорционально объёму ответа, это надо померить.",
    "Проверил на четырёх тяжёлых чатах, картина одинаковая на всех.",
    "Тайминг зависит от состояния JIT, поэтому холодный и повторный замеры идут раздельно.",
    "Сравнивать числа разных волн напрямую нельзя, корпус менялся.",
    "Если после сорока мегабайт файл всё ещё велик, нужен сегментный кэш.",
    "Тут важна не абсолютная величина, а порядок: полный ответ против страницы.",
    "Синтетический снимок должен повторять форму боевого, иначе замер ничего не значит.",
    "Проверяю, что сервер отдаёт историю одним ответом, а не постранично.",
    "Дальше меряем память: рабочий набор и куча сборщика после прогрева.",
    "Порядок шагов зафиксирован, каждый шаг закрывается отдельным замером.",
    "В отчёте фиксирую и то, что не удалось измерить, — это тоже результат.",
]

TITLES = [
    "Разбор профилирования чатов",
    "Оптимизация кэша ленты",
    "Релиз и полноэкранная карта",
    "План по ускорению первого кадра",
    "Разбор тренировки и групповые челленджи",
    "Улучшение визуального отображения",
    "Рефакторинг истории чатов",
    "Нагрузочное тестирование API",
    "Память сервера под большой историей",
    "Постраничная выдача сообщений",
    "Сторож лимитов и кэша",
    "Измерение задержки ответа",
]


def ru_words(rnd, chars):
    """Русский текст примерно из chars символов (слова через пробел)."""
    out = []
    n = 0
    while n < chars:
        w = rnd.choice(WORDS)
        out.append(w)
        n += len(w) + 1
    return " ".join(out)


def fit_text(rnd, target_bytes, ascii_escaped):
    """Текст, сериализованный в JSON, занимает РОВНО target_bytes байт (без кавычек).

    ascii_escaped=True — как в history.json (кириллица как \\uXXXX, 6 байт на символ);
    False — как в tasks.json (литерал UTF-8, 2 байта на символ).
    Добивка — пробелами: они в обоих видах стоят один байт.
    """
    unit = 6 if ascii_escaped else 2
    chars = max(1, target_bytes // unit)
    text = ru_words(rnd, chars)
    enc = (lambda s: json.dumps(s, ensure_ascii=True)[1:-1]) if ascii_escaped else \
          (lambda s: json.dumps(s, ensure_ascii=False)[1:-1])
    while len(enc(text).encode("utf-8")) > target_bytes:
        # отрезаем последнее слово целиком — режем по границе символов, не escape'ов
        cut = text.rfind(" ")
        if cut <= 0:
            text = text[:1]
            break
        text = text[:cut]
    pad = target_bytes - len(enc(text).encode("utf-8"))
    return text + " " * max(0, pad)


def dumps_ascii(obj):
    return json.dumps(obj, ensure_ascii=True, separators=(",", ":"))


def dumps_utf8(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def message(rnd, exact_size=None):
    """Запись истории в формате StoredMessage (camelCase + дискриминатор kind)."""
    kind = rnd.choice(["user_message", "text", "tool_use", "result", "thinking",
                       "file_changed", "error"])
    obj = {"kind": kind, "timestamp": 1764000000000 + rnd.randrange(10 ** 9)}
    if kind == "tool_use":
        obj.update({"id": "toolu_" + uuid.UUID(int=rnd.getrandbits(128)).hex[:16],
                    "name": rnd.choice(["Bash", "Read", "Edit", "Grep"]),
                    "input": {"command": "dotnet test --filter X"},
                    "isError": False})
    elif kind == "result":
        obj.update({"subtype": "success", "durationMs": 1200, "numTurns": 3})
    elif kind == "file_changed":
        obj.update({"path": "src/Feature/Index.cs", "added": 12, "removed": 4})
    if exact_size is not None:
        obj["text"] = ""
        overhead = len(dumps_ascii(obj).encode("utf-8"))
        need = exact_size - overhead
        if need <= 0:
            return None
        obj["text"] = fit_text(rnd, need, ascii_escaped=True)
    else:
        obj["text"] = fit_text(rnd, rnd.randrange(600, 4000), ascii_escaped=True)
    return obj


def write_history(path, target_bytes, rnd):
    """history.json ровно target_bytes байт: массив сообщений, кириллица escape'ом."""
    count = 0
    with open(path, "w", encoding="utf-8") as f:
        f.write("[")
        written = 1
        while True:
            remaining = target_bytes - written - 1  # без закрывающей ']'
            if remaining <= 64:
                break
            if remaining <= 8000:
                obj = message(rnd, exact_size=remaining)
                if obj is None:
                    break
                s = dumps_ascii(obj)
            else:
                obj = message(rnd)
                s = dumps_ascii(obj)
            if count:
                f.write(",")
                written += 1
            f.write(s)
            written += len(s.encode("utf-8"))
            count += 1
        f.write("]")
    return written, count


def main():
    rnd = random.Random(20261201)
    os.makedirs(SNAP_DIR, exist_ok=True)
    os.makedirs(os.path.join(SNAP_DIR, "sessions"), exist_ok=True)
    proj_root = os.path.join(SNAP_DIR, "project-root")
    os.makedirs(proj_root, exist_ok=True)

    # ── пользователь и проект ─────────────────────────────────────────────
    users = {"Version": 1, "users": [{
        "Id": USER_ID, "Username": USER_NAME, "DisplayName": "Владелец стенда",
        "PasswordHash": "", "TokenVersion": 1, "Role": "admin",
        "CreatedAt": "2026-01-01T00:00:00Z", "TimeZone": "Europe/Moscow",
        "ExecutionEnvironment": "local",
    }]}
    with open(os.path.join(SNAP_DIR, "users.json"), "w", encoding="utf-8") as f:
        json.dump(users, f, ensure_ascii=False, indent=1)

    projects = [{
        "Id": PROJECT_ID, "Name": "Русская Strava", "RootPath": proj_root,
        "OwnerId": USER_ID, "CreatedAt": "2026-01-01T00:00:00Z",
        "UpdatedAt": "2026-12-01T00:00:00Z", "DeviceId": None,
    }]
    with open(os.path.join(SNAP_DIR, "projects.json"), "w", encoding="utf-8") as f:
        json.dump(projects, f, ensure_ascii=False)

    # ── чаты и их истории ─────────────────────────────────────────────────
    heavy_total = sum(HEAVY_MIB)
    rest_total = TOTAL_HISTORY_MIB - heavy_total
    light = CHATS - len(HEAVY_MIB)

    chat_specs = [(m, i) for i, m in enumerate(HEAVY_MIB)]
    base = rest_total // light
    for j in range(light):
        m = base + (1 if j < rest_total - base * light else 0)
        chat_specs.append((m, len(HEAVY_MIB) + j))

    t0 = time.time()
    sessions = []
    history_total = 0
    for mib, idx in chat_specs:
        csid = str(uuid.UUID(int=rnd.getrandbits(128)))
        sid = str(uuid.UUID(int=rnd.getrandbits(128)))
        d = os.path.join(SNAP_DIR, "sessions", csid)
        os.makedirs(d, exist_ok=True)
        size, count = write_history(os.path.join(d, "history.json"), mib * MIB, rnd)
        history_total += size
        sessions.append({
            "Id": sid, "ProjectId": PROJECT_ID, "OwnerId": USER_ID,
            "ClaudeSessionId": csid, "Name": TITLES[idx % len(TITLES)],
            "MessageCount": count, "Status": "Finished", "Mode": "AcceptEdits",
            "CreatedAt": "2026-11-01T00:00:00Z", "UpdatedAt": "2026-12-01T00:00:00Z",
        })
        print(f"  чат {idx + 1}/{CHATS}: {mib} МиБ, сообщений {count}", flush=True)

    with open(os.path.join(SNAP_DIR, "sessions.json"), "w", encoding="utf-8") as f:
        json.dump(sessions, f, ensure_ascii=False)

    # ── задачи: 17 эпиков, 2665 задач проекта, 21191 задача владельца ───
    step_roles = ["step", "review", "qa", "final", "plan", "cut", "design", "rework"]
    epics = []
    for i in range(EPICS):
        epics.append({
            "Id": str(uuid.UUID(int=rnd.getrandbits(128))), "ProjectId": PROJECT_ID,
            "OwnerId": USER_ID, "Title": f"Фича {i + 1}: " + TITLES[i % len(TITLES)],
            "Description": fit_text(rnd, 4000, ascii_escaped=False), "Status": 2,
            "Priority": 2, "Assignee": 1, "Role": "feature", "Labels": ["performance"],
            "CreatedAt": "2026-10-01T00:00:00Z", "UpdatedAt": "2026-12-01T00:00:00Z",
        })
    project_children = PROJECT_TASKS - EPICS
    per_epic = [project_children // EPICS + (1 if i < project_children % EPICS else 0)
                for i in range(EPICS)]

    tasks = list(epics)
    for i, epic in enumerate(epics):
        for k in range(per_epic[i]):
            tasks.append({
                "Id": str(uuid.UUID(int=rnd.getrandbits(128))), "ProjectId": PROJECT_ID,
                "OwnerId": USER_ID, "FeatureId": epic["Id"],
                "Title": f"Шаг {k + 1}: " + TITLES[(i + k) % len(TITLES)],
                "Description": fit_text(rnd, 6000, ascii_escaped=False),
                "Status": k % 3, "Priority": k % 4, "Assignee": 1,
                "Role": step_roles[k % len(step_roles)], "Labels": ["performance"],
                "StepRef": f"W3-{k}", "CreatedAt": "2026-10-05T00:00:00Z",
                "UpdatedAt": "2026-12-01T00:00:00Z",
                "ResultMarkdown": fit_text(rnd, 4000, ascii_escaped=False),
            })
    personal = OWNER_TASKS - len(tasks)
    for k in range(personal):
        tasks.append({
            "Id": str(uuid.UUID(int=rnd.getrandbits(128))), "OwnerId": USER_ID,
            "Title": TITLES[k % len(TITLES)] + f" ({k + 1})",
            "Description": fit_text(rnd, 6000, ascii_escaped=False),
            "Status": k % 3, "Priority": k % 4, "Assignee": 1,
            "CreatedAt": "2026-09-01T00:00:00Z", "UpdatedAt": "2026-12-01T00:00:00Z",
            "ResultMarkdown": fit_text(rnd, 4000, ascii_escaped=False),
        })

    # ── tasks.json — потоковая запись до точного размера ≈222 МиБ ─────────
    target = TASKS_JSON_MIB * MIB
    written = 0
    with open(os.path.join(SNAP_DIR, "tasks.json"), "w", encoding="utf-8") as f:
        f.write("[")
        written = 1
        for i, t in enumerate(tasks):
            s = dumps_utf8(t)
            if i == len(tasks) - 1:
                remaining = target - written - 1  # без закрывающей ']'
                cur = len(s.encode("utf-8"))
                if cur < remaining:
                    t["Description"] = t["Description"] + " " * (remaining - cur)
                    s = dumps_utf8(t)
            if i:
                f.write(",")
                written += 1
            f.write(s)
            written += len(s.encode("utf-8"))
        f.write("]")
    tasks_size = written

    # ── отчёт о составе ──────────────────────────────────────────────────
    top = sorted((os.path.getsize(os.path.join(SNAP_DIR, "sessions", s["ClaudeSessionId"],
                                               "history.json")) for s in sessions), reverse=True)[:4]
    with open(os.path.join(SNAP_DIR, "sessions", sessions[0]["ClaudeSessionId"],
                           "history.json"), encoding="utf-8") as f:
        head = f.read(400000)
    # кириллица в history.json хранится escape'ом (\\u04xx) — ищем именно его
    cyrillic = "\\u04" in head
    if not cyrillic:
        raise SystemExit("В снимке нет кириллицы — стенд негоден")

    summary = {
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "source": "синтетика (chat-perf-wave3-w3-0-snapshot.py); боевые данные не использовались",
        "snapDir": SNAP_DIR, "projectId": PROJECT_ID, "ownerId": USER_ID,
        "chats": len(sessions),
        "historyTotalMiB": round(history_total / MIB, 1),
        "historyTotalBytes": history_total,
        "top4MiB": [round(t / MIB, 1) for t in top],
        "tasksJsonMiB": round(tasks_size / MIB, 1),
        "epics": sum(1 for t in tasks if t.get("Role") == "feature"),
        "projectTasks": sum(1 for t in tasks if t.get("ProjectId")),
        "ownerTasks": len(tasks),
        "cyrillicPresent": cyrillic,
        "buildSeconds": round(time.time() - t0, 1),
    }
    os.makedirs(OUT, exist_ok=True)
    path = os.path.join(OUT, "w3-0a-snapshot.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=1)
    print(json.dumps(summary, ensure_ascii=False, indent=1))
    print("Записано:", path)


if __name__ == "__main__":
    main()

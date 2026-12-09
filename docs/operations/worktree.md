# Свежий worktree: подготовка к работе

Фичи и задачи исполнителей идут в отдельных `git worktree` (ветка + каталог
`<репо>-<имя>`). Дерево чистое: `frontend/node_modules` в .gitignore, npm-зависимости
и собранный `frontend/dist` — только в основном (primary) checkout.

## node_modules: frontend — symlink, cli — свои зависимости

Способ зависит от пакета, и это не симметрия ради симметрии.

**frontend — symlink на node_modules основного дерева.** Node-экстрактор кодеграфа
(`frontend/scripts/codegraph-extractor.mjs`) грузит `typescript` через
`createRequire` и резолвит пакет вверх по дереву. Без `frontend/node_modules` в
worktree он его не находит, TS-снапшот пуст, и `CodeGraph.Tests` падает
(`Frontend_AvatarMenu_References_SegmentedControl_…`). `npm ci` в worktree —
медленный путь, быстрый — symlink.

**cli — свои зависимости (`npm ci` в самом worktree).** Общий каталог здесь опасен:
симлинк на `node_modules` соседнего дерева, где параллельно идёт `npm ci`, роняет
прогон с `ERR_MODULE_NOT_FOUND` на `@microsoft/signalr` (инцидент 26.11.2026).
Пакетов со своими зависимостями немного, поэтому список явный —
`LOCAL_NPM_PACKAGES` в скрипте; новая запись добавляется осознанно.

```bash
scripts/worktree-setup.sh [путь к worktree]   # без аргумента — текущий каталог
```

Скрипт идемпотентен: корректный symlink frontend и реальную папку `node_modules`
не трогает; чужой symlink у пакета из `LOCAL_NPM_PACKAGES` заменяет локальной
установкой. Путь основного дерева берёт из `git worktree list` (первая запись —
primary checkout), хардкода нет.

## Чек-лист нового worktree

1. `git worktree add <каталог> <ветка>` (или задача трекера с `worktreePath`).
2. `scripts/worktree-setup.sh <каталог>` — symlink `frontend/node_modules` и
   `npm ci` для `cli` (если пакет есть в этой ветке).
3. Бэкенд: `cd backend && dotnet build ClaudeHomeServer.slnx`.
4. Фронт (только если трогается): `cd frontend && npm ci` — либо полагаться на
   symlink из п. 2, если достаточно `typescript`/экстрактора.

## Когда symlink не нужен

- Тесты, не поднимающие TS-граф (большинство `*.Tests`) — node_modules не нужен.
- `CodeGraph.Tests` — symlink обязателен (тест `…Through_Index_Reexport` —
  «Node», в CI Linux без npm-зависимостей он исключён фильтром `Category!=Node`).
- Тестам `cli` нужен свой `cli/node_modules` — его ставит скрипт (п. 2 чек-листа).

## Диск: артефакты worktree, уборка и тревога

Инцидент 25–26.10.2026: корень дошёл до 99 %. 69–120 worktree × ~15 ГБ `bin/obj` (352 ГБ) плюс
~45 ГБ временных каталогов тестов в `/tmp`. Страховок три, в порядке силы:

1. **Вынос артефактов (opt-in).** `CCS_BUILD_ROOT=/home/an/.cache/ccs-build` в окружении
   сборки → `backend/Directory.Build.props` кладёт `bin`/`obj` каждого проекта в
   `$CCS_BUILD_ROOT/<имя-каталога-worktree>/<проект>/{bin,obj}`, раскладка внутри прежняя.
   Дерево остаётся лёгким, артефакты удаляются одним `rm -rf` по имени. Каталог должен быть
   на отдельном диске: `/home/an/llm/kvdisk` принадлежит root, поэтому один раз руками
   `sudo mkdir /home/an/llm/kvdisk/ccs-build && sudo chown an: /home/an/llm/kvdisk/ccs-build &&
   ln -s /home/an/llm/kvdisk/ccs-build /home/an/.cache/ccs-build`.
   **По умолчанию выключен**: ~49 тестов и код сервера (`Program.cs`, `ModuleLoader`,
   `DockerPathMapper`…) ищут корень репозитория подъёмом от `AppContext.BaseDirectory`
   (`bin/Debug/net10.0` → `.git`), а при вынесенном `bin` подъём корня не найдёт. Включать
   глобально можно только после отвязки этого поиска; стенды `ccs-qa-*` с путём
   `…/bin/Debug/net10.0/ClaudeHomeServer.dll` при включении надо переписать на новый путь.
   Прогрев свежего worktree (`WorktreeBuildWarmup`) проверяет `obj/` в дереве — при выносе
   он будет считать дерево «не собиравшимся» и греть повторно.
2. **Снос при закрытии.** `GitService.WorktreeRemoveAsync` после `git worktree remove` стирает
   и вынесенный каталог `$CCS_BUILD_ROOT/<имя>` (`WorktreeBuildArtifacts.CleanExternal`).
3. **Ночная уборка** (`HygieneService`, секция `WorktreeCleanup`, `Services/Hygiene`).
   Режимы: `Off` — только тревога о диске; `DryRun` — проход с решениями в журнал, без
   удаления; `On` — удаление через `HygieneExecutor` (единственная точка сноса:
   перепроверка гейтов на каждом объекте, `git worktree remove` только без `--force`).
   `Enabled=false` побеждает `Mode` (боевой конфиг остаётся Off без правки);
   `Enabled=true` без `Mode` → `DryRun` (fail-safe). Поверх конфига — оверрайды
   админки (режим и пауза, `PUT api/admin/hygiene/settings`): с S12 переживают
   рестарт — PUT сначала атомарно пишет `data/hygiene/settings.json`, потом обновляет
   память (сбой записи — 500 `settings_not_saved`, память не меняется);
   `DELETE api/admin/hygiene/settings` сбрасывает на конфиг. Пауза: берётся большая
   из конфиг- и файловой — панель может продлить, но не отменить паузу из конфига.
   Раз в сутки в ночном окне (02–06): для worktree без процессов (скан `/proc`: cwd или путь
   в командной строке) и без держателей (задачи, сессии, аренды ревью, docker-монтирования),
   простаивающих 24 ч (последняя запись reflog (время из строки), mtime `gitdir/HEAD` и `gitdir/index`, корень дерева и каталоги артефактов; время коммитов репозитория в расчёт не входит) чистятся `backend/*/{bin,obj}`, `frontend/dist`, свой `frontend/node_modules`
   (симлинк на основное дерево не трогается) и вынесенный каталог. Дерево, у которого ветка
   влита в **кончик main/master** (не в HEAD основного — там может быть чекаут фичи; локальной
   main/master нет → «не знаем» → не сносим), статус чистый, нет открытых задач и блокировки,
   снимается. **Ignored-гейт**: перед сносом дерево проверяется на игнорируемые файлы вне
   белого списка (`bin`, `obj`, `node_modules`, `dist`, `TestResults`, `.vs`) — `git worktree
   remove` уносит их молча, поэтому дерево с локальными конфигами не сносится; гейт блокирует
   только снос, очистку артефактов — нет. Сбой проверки ignored (или перепроверка перед
   сносом) — сноса нет (fail-closed). Основное дерево не трогается никогда. Затем
   `git worktree prune` и чистка `/tmp` по префиксам старше 2 ч (сокеты
   `clr-debug-pipe-*`/`dotnet-diagnostic-*` — только осиротевшие). Итог — строка в
   `data/worktree-cleanup.log` и `data/hygiene/passes.jsonl`. `PauseUntil` — «не удалять до…»
   (после миграции/восстановления). **Ранбук миграции/восстановления: до первого старта
   выставить `WorktreeCleanup:PauseUntil` на +3 дня** — режим и пауза админки лежат в
   `data/hygiene/settings.json` и переживают рестарт, поэтому восстановленный файл
   настроек поднимет старый режим сам; пауза из конфига при этом действует (панель её
   не отменяет), а `DELETE api/admin/hygiene/settings` убирает только файловую.
   Потолки `MaxRemovalsPerPass`/`PassBudgetMinutes` —
   курсор продолжает следующей ночи. **Дневной лёгкий проход** (раз в час, окно 09–22,
   только `Mode=On`): только очистка артефактов деревьев, простаивающих ≥ 2 ч, без сносов.
   **Событийные проходы** (закрытие шага/фичи/задачи): скоуп-проход одного проекта с задержкой
   2 ч; закрытие шага понижает снос до очистки артефактов. Каждые 30 мин проверяется свободное
   место корня: меньше `MinFreeGb` (100) — уведомление админам с кулдауном 12 ч и срочный
   дисковый проход; тревога не зависит от режима. Устройство, REST и файлы —
   [docs/features/project-hygiene.md](../features/project-hygiene.md).

Остаточный риск: процесс другого пользователя с нечитаемым cwd виден только по командной строке
(число таких процессов пишется в журнал). Ретенция бэкапов: не больше 3 файлов — по одному (самому
свежему) архиву на каждый из последних 3 дней, а не 3 последних файла (6 архивов в сутки от
выкаток вытеснили бы из окна всю историю глубже вчерашнего). Бэкапы на старте сервер не делает: лишние снимки дают `deploy80.ps1`
и трей (`exe --backup`). Перенос старых архивов на `/mnt/users/ccs-backups` — задаётся
`Backup:Path` в `appsettings.Local.json`.

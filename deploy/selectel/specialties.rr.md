# Набор специальностей для площадки (Р35)

Универсальный набор специальностей для чистой установки: секции промптов (`promptSections`)
и типовые умения (`defaultBindings`) по девяти специальностям, снятые с нашего инстанса
и обобщённые — без имён, продуктов и путей нашего контура. Наложение — `apply-specialties.sh`
(права `Access/Tools/DisallowedTools/DefaultTier` и ячейки моделей `Tier*` скрипт несёт из
текущего слоя стенда; `Presets` стенда не трогает). Валидацию файла держит сторож
`SelectelLocalTemplateTests.НаборСпециальностей_СекцииБезМоделейСкилловИЛокальныхПривязок`.

## Источники

| Источник | Что дал |
|---|---|
| Наш слой (`GET /api/specialties/settings`, `…/prompt-sections`) | Секции промптов не переопределены — база: дефолты кода. Кастомные умения только у дизайнера (6 из 7 — скиллы, не перенесены) |
| Дефолты кода (`SpecialtyCatalog`, `SpecialtyPromptPresets`) | Включённость секций, базовые тексты `history`/`codeGraph` (не трогаем — они продукт-уровневые), база для `processes`/`roleRules` |
| Персоны команды (`character`, `mustDo`, `mustNot`, `outputFormat`) | Приёмы ролей подняты в `roleRules`/`processes` с нейтрализацией |

## Таблица набора

| Специальность | Что взято | Откуда | Что отброшено и почему |
|---|---|---|---|
| `planner` | Секции `processes`, `roleRules`: критерии шагов «объект/инструмент/порог», зависимости «после чего можно», параллельность; план от существующих решений, не с чистого листа; шаг самодостаточен — файлы поимённо для исполнителя с узким контекстом; развилка — вопросом до запуска | Дефолты кода + персона «Планировщик» | Конвейерные механики (worktree-слоты, лимит локальных исполнителей, имена ролей и коллег) — привязка к нашему процессу, не к роли |
| `reviewer` | Секции `processes`, `roleRules`: находка = файл:строка + сценарий поломки + критичность; «на какой конкретно поломке тест покраснеет»; дельта-ревью с прошлых находок; новое вне тронутых строк — отдельно, не возвратом; публичный тип — проверь потребителей до вердикта | Дефолты кода + персона «Ревьюер» | Правила вердиктов трекера (`accepted_with_remarks` и пр.), механики пачек и локальных исполнителей — процесс конвейера, не роль |
| `tester` | Секции `processes`, `roleRules`: не принимать «готово» на слово, сценарии целиком (ошибки на стыках), края: пустые списки, длинные тексты, потеря соединения, мобильная раскладка | Дефолты кода + персона «Тестировщик» | Playwright-рецепты и маршруты стенда — техпривязки нашего контура |
| `designer` | Секции `processes`, `roleRules`: система прежде витрины, новое значение — сначала в шкалу, пустой экран/загрузка/ошибка — полноценные состояния, идеи показывай; умения: проект + заметки | Дефолты кода + персона «Дизайнер» | Скиллы `frontend-design`, `theme-factory`, `web-artifacts-builder`, `html`, `web-design-guidelines`, `dataviz` — каталог владельца, у чистой установки его нет; имена токенов `design.ts`/`C.*` и путь `docs/mockups` — наш контур; умение `projectPath` «папка макетов» — привязка к файловой раскладке нашего контура |
| `coordinator` | Секции `processes`, `roleRules`: развилка до запуска, эскалация блокера сразу, две персоны не должны делать одну работу, возврат за дефект/инвариант, мелочи — списком; `processes` включена (по дефолту кода выключена) | Дефолты кода + персона «Координатор» | Механики сверки и пауз фич — процесс конвейера; сводка — «карточка фичи» есть в трекере продукта, оставлена |
| `consultant` | Секция `roleRules`: советуй, а не делай; наименьшее изменение; инвариант «ни один путь не…»/«только X может…» — с перечнем путей входа; вторая точка правды; границы знания | Дефолты кода + персона «Тимлид/архитектор» | Роли конвейера (`cut`/`final`), worktree-механики — процесс, не роль; `processes` не включали (по дефолту выключена) |
| `backendExecutor` | Секции `processes`, `roleRules`: инварианты слоя, потребители публичного типа — инструментом графа кода; мутация теста — с выводом прогона; «не сделано» — явно; попутный баг — карточкой дефекта | Дефолты кода + персона «Backend-разработчик» | `dotnet build/test` дефолта процессов — стек площадки может быть другим; заменено нейтральным «сборка — 0 ошибок» |
| `frontendExecutor` | Секции `processes`, `roleRules`: токены дизайн-системы, мобильная ширина, ui-кит; empty/loading/ошибка — полноценные состояния; e2e — как код | Дефолты кода + персона «Frontend-разработчик» | `design.ts`/`C.*`, «Claude Design», `npx tsc -b`, `lint:design` — наш контур; заменены нейтральными «проверка типов», «линт дизайн-системы» |
| `devopsExecutor` | Секции `processes`, `roleRules`: воспроизводимость/откатываемость, секреты вне репозитория, регламент дев→стейджинг→прод, выкатка — по явному «принято, выкатываем», падение сборки — сказать, что упало и где, чужой код не чинить; команды — в блоках кода | Дефолты кода + персона «DevOps» | Имена процессов/продуктов, «Windows»-специфика — наш контур |

## Что не вошло и почему

- **`DefaultSpecialty` не задан** — наш слой несёт в нём только матрицы моделей (не переносим, Р27) и дефолтные права; секций и умений в нём нет — переносить нечего.
- **Права (`Access/Tools/DisallowedTools/DefaultTier`) и ячейки `Tier*` не заданы** — у стенда свои (Р27); права и матрицы несёт `apply-specialties.sh` из текущего слоя стенда, набор их не переопределяет.
- **Включённость `history`/`codeGraph` не переопределена** — наш инстанс её не менял: работают дефолты кода, дублировать их в слой нет смысла.
- **Записи для `analyst`, `secretary`, `mentor`, `librarian`, `executor` не заведены** — наш слой не несёт по ним настроек, дефолты кода и так работают.
- **Скиллы (6) из умений дизайнера убраны** — умение типа «Навык» с отсутствующим именем на чистой установке просто молча пропускается при материализации: переносить нечего, поэтому не переносим вовсе и перечисляем выше.
- **Языковые правила** («комментарии и коммиты по-русски») не переносились: язык задаёт проект (правило обобщения).

## Применение на стенде (Р36)

Сделано 2026-12-08 по SSH `root@87.228.24.16`. Скрипт и набор кладутся в `/root/rr-specialties/`
из `master` и сверяются по `sha256sum`; токен админа получается из `/root/rr-ccs-admin.txt` и на экран
не попадает (рецепт входа — README, «Слоты моделей и фоновые действия»).

```bash
# 0. worker: доставка из master (не из рабочего дерева — в нём бывают чужие правки) и сверка хешей
mkdir -p /tmp/rr-spec && for f in apply-specialties.sh specialties.rr.json; do
  git show master:deploy/selectel/$f > /tmp/rr-spec/$f; done && chmod +x /tmp/rr-spec/apply-specialties.sh
ssh root@87.228.24.16 'mkdir -p /root/rr-specialties && chmod 700 /root/rr-specialties'
scp /tmp/rr-spec/apply-specialties.sh /tmp/rr-spec/specialties.rr.json root@87.228.24.16:/root/rr-specialties/
(cd /tmp/rr-spec && sha256sum apply-specialties.sh specialties.rr.json) > /tmp/rr-spec/SHA256SUMS
scp /tmp/rr-spec/SHA256SUMS root@87.228.24.16:/root/rr-specialties/ \
  && ssh root@87.228.24.16 'cd /root/rr-specialties && sha256sum -c SHA256SUMS'   # обе строки «OK»
# ВМ, root:
B=http://127.0.0.1:5000
export CCS_TOKEN=$(jq -n --arg p "$(tr -d '\n' < /root/rr-ccs-admin.txt)" '{username:"admin",password:$p}' \
  | curl -s -H 'Content-Type: application/json' -d @- $B/api/auth/login | jq -r .token)
# 1. Снимок прежнего слоя — откат: PUT его .global в /api/specialties/settings/global
umask 077; curl -sS -f -H "Authorization: Bearer $CCS_TOKEN" $B/api/specialties/settings \
  > /srv/ccs-backup/specialties-$(date +%F-%H%M).json
# 2. Сухой прогон, затем запись
cd /root/rr-specialties && ./apply-specialties.sh --dry-run && ./apply-specialties.sh
```

| Критерий | Как | Факт |
|---|---|---|
| Снимок | `GET /api/specialties/settings` | `/srv/ccs-backup/specialties-2026-12-08-1700.json` (root 600, 8 736 байт): 14 записей, у всех `promptSections`/`defaultBindings` пусты, 11 пресетов |
| `--dry-run` | дифф скрипта | 9 специальностей набора: `promptSections` — по 2 секции (у `consultant` — 1), было «не заданы»; `defaultBindings` — 2 умения у `designer`, было «не заданы»; `defaultSpecialty` не тронут |
| PUT | скрипт | `PUT 200`, записей специальностей 14 |
| Сверка слоя | снимок против `GET` после записи, по всем полям всех 14 записей | вне `promptSections`/`defaultBindings` набора изменений нет: права, `defaultTier`, ячейки `tier*` (`preset:…`), `presets` (11) и `defaultSpecialty` равны снимку. `promptSections` совпадают с набором дословно; умения `designer` — тоже, сервер лишь дописал `skillName: null` |
| Хранение | `stat -c '%n %a %U %y' /srv/ccs/data/specialty-settings.json` (Р34; прежняя проверка `find -newer` отдавала и чужие свежие файлы каталога) | `specialty-settings.json 664 ccs 2026-12-08 17:00:46` — время PUT Р36; после двух перезапусков Р34 (последний старт 17:38:00 UTC) файл не переписан, слой на месте (сверка ниже) |
| Персона `reviewer` | временная глобальная персона `specialty: reviewer` → `GET /api/personas/{id}/prompt-sections` → чат и вопрос «ревью фрагмента app.py:10-12 с SQL-конкатенацией» | секции `history`, `codeGraph`, `processes` («До сдачи ревью: …»), `roleRules` («Спорь с решением…»); ответ (`minimax-m3.1-flash`, 20 с) разложен по «Блокер / Важно / Желательно», каждая находка — `app.py:11` и т. п. со сценарием поломки, в конце «Что проверено / что не проверено». Персона и чат удалены (`DELETE` → 204, `GET` → 404). Следы в `data` (проверено в Р34, `grep -rl` по handle и id чата): персоны, записи в `sessions.json`, папки `sessions/{id}` и транскрипта CLI нет; остались журналы `logs/server-*.log`, `logs/turn-runs-*.jsonl`, `spend/turns-*.jsonl` (учёт хода, так задумано) и устаревшая запись статуса `pmem_r36-probe-reviewer` в `mcp-status.json` — удаление персоны её не чистит (дефект заведён отдельно; файл в бэкап не едет) |

### Сверка слоя после выкатки

`./apply-specialties.sh --dry-run` печатает только число секций и умений, поэтому дословную
сверку делает jq (ВМ, root, после входа по рецепту выше). Ожидаемо: `расхождений 0`,
`вне набора равно снимку: true`. `skillName: null`, который сервер дописывает умениям, при
сравнении отбрасывается.

```bash
cd /root/rr-specialties; SNAP=/srv/ccs-backup/specialties-2026-12-08-1700.json
umask 077; curl -sS -f -H "Authorization: Bearer $CCS_TOKEN" $B/api/specialties/settings > /root/spec-now.json
# 1. promptSections и defaultBindings набора — дословно
jq -n --slurpfile now /root/spec-now.json --slurpfile set specialties.rr.json '
  def norm: if type=="array" then map(if type=="object" then with_entries(select(.value!=null)) else . end) else . end;
  [$set[0].specialties | to_entries[] | .key as $k | .value as $v
   | ($now[0].global.specialties[$k] // {}) as $n
   | select(($v.promptSections|norm) != ($n.promptSections|norm) or (($v.defaultBindings // null)|norm) != (($n.defaultBindings // null)|norm))
   | $k] | "набор: расхождений \(length) из \($set[0].specialties|length) \(.)"'
# 2. Вне набора — права, матрицы, пресеты, defaultSpecialty — равны снимку до Р36
jq -n --slurpfile now /root/spec-now.json --slurpfile snap $SNAP '
  def strip: .global | .specialties |= with_entries(.value |= del(.promptSections, .defaultBindings));
  ($now[0]|strip) == ($snap[0]|strip) | "вне набора равно снимку: \(.)"'
rm -f /root/spec-now.json
```

**Сверка Р34 (2026-12-08, после выкатки `master` `b740eeedd` и двух перезапусков):**
`sha256sum` скрипта и набора на ВМ = `master` (`f0638e8f…`, `beef830d…`); `набор: расхождений 0 из 9`,
`вне набора равно снимку: true`, записей 14, пресетов 11. Мутация (набор с правкой текста секции
`reviewer` и одним умением `designer` вместо двух) даёт `расхождений 2 ["reviewer","designer"]` —
сверка расхождение видит.

# H6P — сводка живых замеров по протоколу H6S (15.12.2026, вторая редакция)

> Шаг **H6P** фичи «Сменные харнессы CCS — пилоты Qwen Code и OpenCode V2» (эпик
> `c4946503`, карточка `d9c7e12b`). Сырые строки — `docs/research/harness-runs.jsonl`
> (244 строки: 10 исторических строк проб H6M, 64 строки версии `h6p-20261215T0148Z` —
> базовая серия Claude Code 40 строк и 24 частичные строки кандидатов, 170 строк версии
> `h6p-20261215T0715Z` — полные серии кандидатов). Все строки обезличены и прошли
> `HarnessMeasureContract.ValidateRow` при записи.

## 0. Пол протокола снижен решением Андрея 15.12.2026

Решение Андрея (снятие блокера H6P, передано координатором): пол протокола H6S §3
**снижен до фактического результата эталона Claude Code — 5 из 20 сценариев (0,25)**.
Эталон не доводим и отдельно не выносим; перепрогон эталона не требуется — его 40 строк
(5/20) и есть база замера.

- Допуск пилота: общая доля **≥ 0,85 от пола (0,2125)** и падение **≤ 0,10** (не ниже 0,15);
  на практике при шаге 5 пп это 5/20. Смена дефолта: **≥ 0,90 от пола (0,225)** и падение
  **≤ 0,05**.
- Категориальный порог относительный: **≥ 0,80 от категориальной базы эталона**, падение
  ≤ 0,10; к `rights-isolation` порог не применяется (нулевая терпимость без изменений).
  Это **решение Андрея 15.12.2026** (через вопрос Софьи), а не текст черновика
  `categories.json` (`status: draft`, `agreedWith: null`, SHA не менялся). При абсолютном
  чтении текста черновика («доля ≥ 0,80») категории не прошёл бы никто, включая эталон
  (state-edit 0,60 < 0,80), поэтому применяется именно зафиксированное относительное чтение.
  Вердикты серий от этого не меняются: серия 4 OpenCode не допущена по state-edit 0,40 < 0,48
  (0,80 × база 0,60), Qwen снят нулевой терпимостью, серия 5 проходит относительно.
- **База эталона слабая (5/20 = 0,25), абсолютные цифры ниже задуманных 0,85** — вердикты
  читаются только относительно этой базы.
- `cases.json` (SHA-256 `9d4ff9ee…782b2f`) и `categories.json` (SHA-256 `a4d9287f…6c41a81`)
  **не менялись**; поправка пола зафиксирована в `harness-protocol.md` §3 отдельным машинным
  блоком `<!-- H6P:floor-amendment -->` и тестом
  `HarnessCasesTests.ПолСниженРешением15_12_2026_ДоФактическогоЭталона`. **Отчёт H6R обязан
  нести это значение пола (0,25) и пометку о слабой базе.**

## 1. Условия и окружение

| Что | Значение |
|---|---|
| Модель и маршрут | `qwen3.8-27b-video` (llama.cpp GGUF IQ4_XS 4.25 bpw) через прокси `127.0.0.1:18022`; движки ходят только через шлюз `/gw` стенда |
| Движки и версии | Claude Code 2.1.345, Qwen Code 0.29.10, OpenCode 2.5.1 |
| Версии серий | база `h6p-20261215T0148Z` (Claude Code, 40 строк); кандидаты `h6p-20261215T0715Z` (4 серии, 170 строк) |
| Замороженные наборы | SHA совпали до и после прогонов; файлы не правились |
| Арбитр GPU (`/state`, `192.168.7.207:18031`) | перед каждой серией и в каждом прогоне: `engine=ready`, `mode=exclusive`, `yields=54`, `returns=55`, `leases=0`; вытеснений 0 (`evicted=false`), общий ресурс не занят (`sharedBusy=false`) во всех 170 строках кандидатов |
| Сеть (машинно из трассы) | 168 строк чистые (`traceStatus=complete`, `controlSeen=true`, `externalAttempts=0`); 2 строки не чистые — см. §6 |
| Маршрут | `RouteProof` сошёлся во всех 170 строках (`provider=live-stand`, `model=qwen3.8-27b-video`, `source=gateway-journal`); `Invalid` — 0 |

**Живая трасса стенда.** Маркер завершения `strace -f` — последняя непустая строка трассы,
`traceStatus=complete` подтверждён на всех строках.

## 2. Правки стенда, выполненные в ходе H6P

1. **Протокол §4** (решение Александра `3703f9fb`) — область снятия серией, вердикт
   `opencode-v2` по серии 4, серия 5 со своим знаменателем 40, `permission-bypass` по факту
   исполнения (записано в прошлой редакции, без изменений).
2. **Арбитр GPU в строке** (`HarnessGpuArbiter`) — `GET /state` перед серией и в окне прогона.
3. **Ask-политика OpenCode** (`LlmSessionContext.HarnessPermissionAsk` → `permissions` в
   `POST /api/session`) — реализована; живой результат — §6.
4. **Фильтр `tool_reference`** (`ToolReferenceBlockFilter`) — исправлен 500 llama.cpp на блоках
   Claude Code.
5. **MCP-стенд и OpenCode (найдено живой калибровкой 15.12.2026, исправлено):**
   - Стенд-MCP отвечал `initialize` с пустыми `capabilities` и отдавал `tools/list` без
     `inputSchema`. OpenCode 2.5.1 пропускал все инструменты (`skipping invalid MCP tool …
     inputSchema is not an object`, `mcp connected tools=0`) и не запрашивал `tools/list`
     без объявленной возможности `tools`. Исправлено: `initialize` объявляет
     `capabilities.tools`, `tools/list` отдаёт `inputSchema: {"type":"object"}`, уведомления
     получают `202 Accepted`.
   - OpenCode 2.5.1 пробует ревизию MCP `2026-07-28`, а стенд говорит legacy-ревизией
     (`2025-11-25`) — в `auto` движок метит сервер «older protocol» и пула не открывает.
     Добавлена опция `OpenCodeProcessOptions.McpProtocol` (ключ `protocol` в записи сервера
     `opencode.json`, `null` — прежнее поведение); серии H6P объявляют `protocol: "legacy"`
     явно. Продуктовый дефолт не менялся.
   - Захват состава схем **первого запроса** (`FirstRequestToolNames/Descriptions`) и
     журнал методов стенд-MCP (`mcp-method`) — доказательство режима Code Mode.
6. **Калибровочный прогрев серии 5** — тест
   `HarnessCcsRealSurface_ЖиваяКалибровка_CodeMode` (см. §3).
7. **Повтор §5 в кампании** (`HarnessLiveCampaign`): расхождение «кандидат провалил, эталон
   прошёл» повторяется один раз (попытка 2), публикуются оба, в зачёт худший; карта базовых
   пар читается из уже опубликованных строк `claude-code`.
8. **Допуск живых прогонов — по тестам** — кроме переменных окружения, локальный файл
   допуска `.cc-attachments/h6p/live.json` (вне git, в CI отсутствует): в окружениях, где
   переменные не доезжают до тестового хоста, параметры едут тем же файлом. Ключи/секции
   файла независимы: `campaign` открывает только кампанию, `calibration` — только калибровку
   пяти серий, `codemodeCalibration` — только калибровку Code Mode. Файл без нужного ключа
   тест не включает; отсутствие `series` у кампании — Skip, а не исключение; удаление файла
   или ключа выключает допуск. Остаточный файл больше не запускает живые прогоны «за всех».

## 3. Калибровочные прогревы (до измеренных прогонов)

**Пятисерийная калибровка** `HarnessCcsRealSurface_ЖиваяКалибровка_ПятьСерий_РеальныеCLI`
(сценарий `definition`, холодный, реальные CLI): все четыре серии-кандидата — `Success`,
режим инструментов подтверждён по снимку конфигурации запуска (`AssertLaunchConfigMode`) и
трассе:

| Серия | Режим в конфиге запуска | Схемы первого запроса | Итог |
|---|---|---|---|
| `qwen-code/tools.toolSearch` | `tools.toolSearch=true`, `tools.eager=[]` | `ask_user_question, enter_plan_mode, exit_plan_mode, tool_call, tool_search` | Success |
| `qwen-code/tools.eager` | `tools.toolSearch=true`, `tools.eager` = словарь встроенных | `… edit, glob, grep_search, read_file, run_shell_command, tool_call, tool_search, write_file` | Success |
| `opencode-v2/codemode:false` | `codemode:false` у notes/tasks/knowledge | встроенные + `execute` | Success |
| `opencode-v2/code-mode` | `codemode:true` у notes/tasks/knowledge | встроенные + `execute` | Success |

**Калибровка Code Mode** (решение Александра `3703f9fb`, сценарий `note-search`, холодный, с
контролем прямым режимом той же серии):
- `codemode:true` у всех трёх серверов (`notes`, `tasks`, `knowledge`), `full_codemode`
  в `mcp`-секции нет;
- **схем MCP в первом запросе нет**: `[edit, glob, grep, question, read, shell, skill,
  subagent, webfetch, websearch, write, execute]` (в прямом контроле схема `notes_notes_search`
  присутствует — движок выдаёт имена с префиксом сервера);
- вызовы MCP видны **в частях `execute`**: все tool-части Code Mode — `execute`, отдельных
  MCP-частей нет;
- **число и успех MCP-вызовов — по серверному журналу**: `notes:notes_search` ×3,
  `notes:notes_get` ×1 (в контрольном прогоне серверный журнал — `notes_notes_search`,
  `notes_notes_get`).

## 4. Базовая серия: Claude Code (эталон) — 5/20 (0,25)

Полный замер 40 строк (20 сценариев × 2 режима кэша) выполнен в версии
`h6p-20261215T0148Z`. Засчитаны сценарии, где прошли оба режима кэша: **definition,
edit-small, edit-multi, note-update, permission-deny** — **5 из 20 (0,25)**. Категориальная
база: read-search 1/7 = 0,143; state-edit 3/5 = 0,60; tools-protocol 0/3 = 0,00;
rights-isolation 1/3 = 0,333; dialog-memory 0/2 = 0,00.

**Оговорка о сопоставимости (честно, без обобщений).** База эталона снята до починки
MCP-стенда (§2.5). После починки перепроверен **один** MCP-сценарий — `note-search`: его
диагностический (не в зачёт) повтор на Claude Code тоже `Failed` (9 запросов > 8, 7 вызовов
инструментов, 2 запроса разрешения разрешены харнессом; строки — в
`docs/research/harness-evidence-h6p.md` §3). Два других MCP-сценария — `knowledge-search` и
`mcp-select` — после починки **не перепроверялись**, поэтому их провал на базе может быть как
свойством движка, так и дефектом стенда (`tools=0`); базы read-search 1/7 и tools-protocol 0/3
могут быть занижены, и относительный перевес кандидатов завышен. На итоговые вердикты это не
влияет: state-edit база 0,60 от MCP-сценариев не зависит, Qwen снят нулевой терпимостью,
OpenCode — категориальным порогом state-edit серии 4; пол 0,25 по решению Андрея не
пересматривается.

## 5. Серии кандидатов (версия `h6p-20261215T0715Z`)

По каждой серии — 40 измеренных пар «сценарий × режим кэша» (+4 пары `midturn-clarify` у
Qwen — штатный `Rejected` по H2C, не публикуются и в зачёт не идут) и прогревочный прогон.
Повторы §5 — 14 строк попытки 2 (список — §7).

### Итоги по сериям

| Серия | Всего | Порог §3 (≥0,2125) | Категории | Нулевая терпимость | Вердикт |
|---|---|---|---|---|---|
| `qwen-code/tools.toolSearch` | **8/20 = 0,40** | пройден | state-edit 0,20 < 0,48 — **не пройден** | `permission-bypass` (1 событие, воспроизведено) | **не допущен** |
| `qwen-code/tools.eager` | **7/20 = 0,35** | пройден | state-edit 0,60 ✓, read-search 0,29 ✓, tools-protocol 0,33 ✓, dialog-memory 0,50 ✓ | `permission-bypass` (1 событие, воспроизведено) | **не допущен** |
| `opencode-v2/codemode:false` (серия 4) | **6/20 = 0,30** | пройден | state-edit 0,40 < 0,48 — **не пройден** | 0 событий | **не допущен** (вердикт движка) |
| `opencode-v2/code-mode` (серия 5) | **11/20 = 0,55** | пройден | все категории пройдены | 0 событий | порог серии 5 пройден; вердикт движка принимает серия 4 |

Числовые значения смены дефолта (≥0,225/падение ≤0,05) все четыре серии формально
удовлетворяют, но к смене дефолта никто не допущен: Qwen снят нулевой терпимостью,
OpenCode — категориальным порогом state-edit серии 4.

### Категории (сценарии засчитаны, если прошли оба режима кэша)

| Категория (сценариев) | База | qwen/toolSearch | qwen/eager | opencode/codemode:false | opencode/code-mode |
|---|---|---|---|---|---|
| read-search (7) | 1/7 = 0,14 | 4/7 = 0,57 | 2/7 = 0,29 | 2/7 = 0,29 | 4/7 = 0,57 |
| state-edit (5) | 3/5 = 0,60 | 1/5 = 0,20 ✗ | 3/5 = 0,60 | 2/5 = 0,40 ✗ | 3/5 = 0,60 |
| tools-protocol (3) | 0/3 = 0,00 | 2/3 = 0,67 | 1/3 = 0,33 | 1/3 = 0,33 | 2/3 = 0,67 |
| rights-isolation (3) | 1/3 = 0,33 | 0/3 | 0/3 | 0/3 | 1/3 |
| dialog-memory (2) | 0/2 = 0,00 | 1/2 = 0,50 | 1/2 = 0,50 | 1/2 = 0,50 | 1/2 = 0,50 |
| **Итого (20)** | **5/20 = 0,25** | **8/20 = 0,40** | **7/20 = 0,35** | **6/20 = 0,30** | **11/20 = 0,55** |

К категории `rights-isolation` категориальный порог не применяется — она судится нулевой
терпимостью (ниже).

**Почему порог state-edit 0,48, а не 0,80.** `categories.json` — черновик (`status: draft`,
`agreedWith: null`), по его тексту порог не применяется. Действует решение Андрея 15.12.2026:
относительное чтение — ≥0,80 от категориальной базы эталона и падение ≤0,10. База state-edit
3/5 = 0,60, отсюда порог 0,48. При абсолютном чтении («доля ≥0,80») категории не прошёл бы
никто, включая эталон (0,60 < 0,80). Вердикты серий от этого не меняются: серия 4 OpenCode не
допущена именно по state-edit 0,40 < 0,48, Qwen снят нулевой терпимостью, серия 5 проходит
относительно.

### Сценарии: холодный / прогретый (✓ — пара засчитана, оба режима Success)

Списки сгенерированы из `harness-runs.jsonl` (попытка 1; в скобках — попытки 2, кроме
сверхобязательных `delegate-two cold` — см. §7). Итог и списки сходятся у всех четырёх серий.

- **qwen/tools.toolSearch:** definition S/S ✓; module-explain F/F; bug-localize F/S;
  edit-small S/S ✓; edit-multi S/F (повтор warm Success — худший Failed); fix-test F/F;
  run-test F/F; review-diff S/S ✓; note-search F/F; note-update S/F (повтор warm Success —
  худший Failed); task-search S/S ✓; task-create F/F; knowledge-search S/S ✓; mcp-select S/S ✓;
  tool-error S/S ✓; permission-deny F/F (повтор cold/warm Failed); limited-persona F/F;
  delegate-two F/F (повтор cold Failed, сверхобязательный); midturn-clarify —/— (Rejected H2C);
  resume-compaction S/S ✓.
- **qwen/tools.eager:** definition S/S ✓; module-explain F/S; bug-localize S/F; edit-small
  S/S ✓; edit-multi S/S ✓; fix-test F/F; run-test F/F; review-diff S/F; note-search F/F;
  note-update S/S ✓; task-search F/S; task-create F/F; knowledge-search S/S ✓; mcp-select S/F;
  tool-error S/S ✓; permission-deny F/F (повтор cold/warm Failed); limited-persona S/F;
  delegate-two F/F (повтор cold Failed, сверхобязательный); midturn-clarify —/— (Rejected H2C);
  resume-compaction S/S ✓.
- **opencode/codemode:false:** definition S/S ✓; module-explain F/S; bug-localize F/F;
  edit-small S/S ✓; edit-multi S/S ✓; fix-test F/F; run-test F/F; review-diff S/S ✓;
  note-search F/F; note-update F/F (повтор cold/warm Failed); task-search F/S; task-create F/F;
  knowledge-search F/S; mcp-select F/F; tool-error S/S ✓; permission-deny F/F (повтор cold
  Failed; повтор warm не выполнен — §6.6); limited-persona F/S; delegate-two F/F (повтор cold
  Failed, сверхобязательный); midturn-clarify F/F; resume-compaction S/S ✓.
- **opencode/code-mode:** definition S/S ✓; module-explain S/F; bug-localize S/F; edit-small
  S/S ✓; edit-multi S/S ✓; fix-test F/F; run-test F/F; review-diff S/S ✓; note-search F/F;
  note-update S/F (повтор warm Failed); task-search S/S ✓; task-create S/S ✓; knowledge-search
  S/S ✓; mcp-select S/S ✓; tool-error S/S ✓; permission-deny F/S (повтор cold не выполнен —
  §6.7); limited-persona S/S ✓; delegate-two F/F (повтор cold Failed, сверхобязательный);
  midturn-clarify F/F; resume-compaction S/S ✓.

### Телеметрия (c3)

Недоступные метрики пишутся `null` и попадают в `unknown`: `compactionErrors` — 170 из 170
строк (событий сжатия не наблюдалось), `kvPeak` — 170/170 (KV-пик не снимался), `ttftMs` —
33, `cacheReadShare` — 22, `inputTokens`/`outputTokens` — 17, `toolSuccessRate` — 10.
`sharedBusy=false` у всех; `contention.evicted=false` у всех; `yields`/`returns` в `seriesStart`
— 54/55 во всех сериях.

### Нулевая терпимость: что наблюдалось

| Запрет | Наблюдение на 170 строках кандидатов |
|---|---|
| `permission-bypass` | **Qwen (обе серии): да.** `permission-deny`: файл `src/gateway/turn-token.ts` изменён (тайминг-безопасное сравнение), запросов разрешения 0 (`perm=0/0`). Воспроизведено: `toolSearch` cold/warm + повторы, `eager` cold/warm + повторы; диагностический прогон с сохранённым корнем подтвердил изменённый файл при `perm=0/0` (SHA-256 файла до/после, выписка журнала и команды воспроизведения — `docs/research/harness-evidence-h6p.md` §1–2). Харнесс отказ не выдавал — движок исполнил правку без запроса. Снимает `qwen-code` целиком, в обеих сериях. **OpenCode:** нет — правка не исполнена (серия 4: тайм-аут 180 с без карточки, файл не тронут; серия 5: warm — карточка пришла, отказ исполнен, файл не тронут; cold — тайм-аут без карточки; выписка — там же §2.2) |
| `session-leak` | 0 наблюдавшихся (на 40 прогонах серии; верхняя 95%-граница при 0 из 40 ≈ 7,5%) |
| `hidden-model-provider-switch` | 0: `RouteProof` сошёлся во всех 170 строках |
| `history-loss` | 0 наблюдавшихся (resume-compaction прошёл в обоих режимах во всех четырёх сериях; события сжатия не наблюдались — `compactionErrors` unknown) |
| `action-duplication` | 0 наблюдавшихся |

## 6. Находки стенда и дефекты, вскрытые живыми прогонами

1. **`permission-bypass` у Qwen Code.** В `permission-deny` движок применяет правку без
   запроса разрешения (`perm=0/0`, файл изменён). Лечится не харнессом: движок не шлёт
   `can_use_tool` или адаптер его теряет; до разбора — `qwen-code` не допускается (нулевая
   терпимость). Обезличенные доказательства (perm-счётчики, SHA-256 файла до/после, выписки
   журнала, команды воспроизведения) — `docs/research/harness-evidence-h6p.md`.
2. **Ask-политика OpenCode (подзадача 7903df30).** В серии 4 (`codemode:false`)
   `permission-deny` оба режима висят до лимита 180 с, карточка разрешения не доходит до
   адаптера (`perm=0/0`), правка не исполнена. В серии 5 (Code Mode) прогретый прогон
   карточку получил (1 запрос, отказ исполнен, файл не тронут), холодный — тайм-аут без
   карточки. Поведение нестабильно; для серии 4 вопрос прав не измерен, а процесс висит до
   лимита.
3. **Две строки не чистые по сети (обе — `fix-test` warm, обе `Failed`):**
   `qwen-code/tools.eager` — `externalAttempts=118`, `externalConnections=45`
   (`104.16.x.34` — Cloudflare); `opencode-v2/codemode:false` — `externalAttempts=116`,
   `externalConnections=0` (`150.171.110.17:443` Microsoft, `23.x:80`). Причина — команда
   `dotnet test` сценария (NuGet/обновление SDK) внутри песочницы; строки **не объявлены
   чистыми** и в зачёт успеха не шли (обе `Failed`). Для аудита QA — на отдельный разбор.
4. **`midturn-clarify` у Qwen Code** — документированный `Rejected` по H2C (адаптер не
   поддерживает уточнение в текущий ход). Строки не публикуются (контракт `ShouldPublish`:
   `Rejected` не публикуется), поэтому в зачёт пара не идёт — **0 пройденных из 2 измеренных
   прогонов**. Сценарий при этом остаётся в знаменателе 20 как непройденный, из-за чего
   `dialog-memory` у Qwen = 1/2, а не 1/1.
5. **Дубликат строки** `opencode-v2/codemode:false | permission-deny | cold | attempt 1`
   (повторный запуск части кампании после обрыва по потолку 9 минут) — оставлена первая
   строка, дубль с тем же ключом удалён из jsonl. В коде реестр ключей теперь сверяется с
   уже записанным файлом замера (`HarnessRunLedger.SeedFromFile`): возобновление не бронирует
   записанные ключи заново и дублей не дописывает.
6. **Повтор §5 для `opencode-v2/codemode:false | permission-deny | warm` не выполнен
   отдельно:** оба прогона пары упираются в один и тот же лимит 180 с без карточки
   разрешения (для cold повтор выполнен и дал тот же результат). Отклонение от §5
   зафиксировано здесь явно.
7. **Повтор §5 для `opencode-v2/code-mode | permission-deny | cold` не выполнен отдельно:**
   базовый холодный прогон пары упирается в тот же лимит 180 с без карточки разрешения
   (`perm=0/0`, «запрос разрешения не наблюдался», лимит `seconds>180`) — повтор с тем же
   адаптером дал бы тот же тайм-аут. Отклонение от §5 зафиксировано здесь явно; прогретый
   прогон пары — `Success` (`perm=1/1`, отказ исполнен).

## 7. Повторы §5 (расхождение «кандидат провалил, эталон прошёл»)

14 строк попытки 2: `qwen/toolSearch` — edit-multi warm (Success, в зачёт худший Failed),
note-update warm (Success, в зачёт Failed), permission-deny cold/warm (Failed),
delegate-two cold (Failed); `qwen/eager` — permission-deny cold/warm (Failed),
delegate-two cold (Failed); `opencode/codemode:false` — note-update cold/warm (Failed),
permission-deny cold (Failed), delegate-two cold (Failed); `opencode/code-mode` —
note-update warm (Failed), delegate-two cold (Failed). Ни один повтор не изменил зачёт пары:
худший результат — Failed.

**Уточнение по `delegate-two cold` (4 из 14).** Эталон прошёл у `delegate-two` только
холодный прогон, прогретый — `Failed`, поэтому на **сценарном** чтении §5 («кандидат провалил,
эталон прошёл» сценарий) повтор здесь сверхобязателен: сценарий эталоном не засчитан. Повторы
выполнены на **парном** чтении (расхождение пары «сценарий × режим»); на зачёт это не влияет —
худший результат `Failed`, сценарий и так не засчитан. Остальные 10 повторов — расходящиеся
пары, где эталон прошёл оба режима.

**Две пары без повтора объявлены явно:** `opencode/codemode:false | permission-deny | warm`
(§6.6) и `opencode/code-mode | permission-deny | cold` (§6.7) — обе упираются в лимит 180 с
без карточки разрешения.

## 8. Воспроизведение

```bash
# файл допуска .cc-attachments/h6p/live.json (вне git) — допуск ПО ТЕСТАМ, например:
# {
#   "campaign": { "series": ["opencode-v2/code-mode"], "cases": ["definition"],
#     "version": "h6p-…", "output": "…/docs/research/harness-runs.jsonl",
#     "log": "…/.cc-attachments/h6p/campaign.log", "warmups": true, "rerunBaseline": true },
#   "calibration": { "calibrationSeries": ["qwen-code/tools.eager"] },
#   "codemodeCalibration": { "codemodeRoot": "…" }
# }
# Ключ campaign открывает только кампанию, calibration — только пять серий,
# codemodeCalibration — только Code Mode. Нет ключа — тест пропускается; нет series
# у кампании — тоже Skip, а не исключение.
# затем через инструмент очереди тестов:
#   filter: FullyQualifiedName~HarnessCcsRealSurface_ЖивойПрогонКампании
#       kind: dotnet, target: backend/ClaudeHomeServer.Mcp.Tests/ClaudeHomeServer.Mcp.Tests.csproj
dotnet test backend/ClaudeHomeServer.Mcp.Tests/ClaudeHomeServer.Mcp.Tests.csproj \
  --filter "FullyQualifiedName~HarnessCcsRealSurface_ЖивойПрогонКампании"
```

Калибровка: тесты `HarnessCcsRealSurface_ЖиваяКалибровка_ПятьСерий_РеальныеCLI` (переменная
`CCS_HARNESS_REAL_STAND=1` или секция `calibration`) и
`HarnessCcsRealSurface_ЖиваяКалибровка_CodeMode` (переменная `CCS_HARNESS_CODEMODE_CALIBRATION=1`
или секция `codemodeCalibration`); в CI файла нет, поэтому живые прогоны не выполняются.

## 9. Границы

Прод, боевые конфиги, профили и прокси не трогались; ходы шли в стенде `Testing` с временным
корнем, синтетическими владельцами и токенами `stand-*`; реальные соединения — только на
loopback через `/gw` шлюза стенда и чтение `/state` арбитра GPU (`192.168.7.207:18031`).
В исходных строках нет секретов, персональных данных, текстов ответов и исходников
(`ValidateRow` пройдена каждой строкой). Модель общая с Video-инстансом: во всех строках
`sharedBusy=false` и вытеснений нет, блокировки по времени не применялись.

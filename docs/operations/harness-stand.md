# Офлайн-стенд сменных харнессов: границы и аренда

> Шаг H2A фичи «Сменные харнессы CCS — пилоты Qwen Code и OpenCode V2» (эпик `c4946503`).
> Документ фиксирует, что именно проверено ДО запуска пилотов, чем именно и что осталось
> заблокированным. Наличие этого файла **не является разрешением запускать пилот**: живой
> маршрут модели — отдельное решение (H6M), эталон Claude Code — H2R.

## 1. Что считается стендом

Офлайн-стенд — это прогон в среде `Testing`, где одновременно выполнены шесть условий:

| Граница | Требование | Где проверяется в коде |
|---|---|---|
| Загрузка конфигурации | среда `Testing`; `appsettings.Local.json` не подключается | `Program.cs:75-76`, `TestEnvironmentBootstrap.cs` |
| Каталог данных | `DataPath` внутри корня стенда и пуст на старте | `StandBoundary.Check` → `data_path_*` |
| Окружение процесса | вычищен весь прод-набор `LlmProviderRegistry.ProviderEnvKeys` (23 ключа: маршрут провайдера, `ANTHROPIC_CUSTOM_HEADERS`, `ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_*_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL`, `MAX_THINKING_TOKENS`, потолки повторов) плюс `CLAUDE_CODE_OAUTH_TOKEN` | `StandBoundary.RequiredClearedEnvironment` → `ProcessSpec.ClearEnv` → `LocalProcessRunner:179-180` |
| Маунты и владельцы | только внутри корня стенда; два синтетических владельца, два проекта, раздельные профили и токены | `StandBoundary.Check` → `mount_*`, `owner_*`, `project_*` |
| Сеть и резерв | исходящая сеть запрещена, облачный фолбэк не настроен | `StandBoundary.Check` → `outbound_*`, `cloud_fallback_*` |
| Наблюдение сети | контрольное событие видно для основного и дочернего процессов по DNS/TCP/UDP; попытка отдельно от соединения | `StandBoundary.CheckNetworkObservation` → `network_observation_*`, `network_external_*` |

Проверка — до запуска: `StandLaunch.TryOpen` сначала зовёт `StandBoundary.Check`, и только
при `Allowed` занимает ресурс. Отказ проверки запуск закрывает и ресурс не занимает.

## 2. Паспорт артефактов (снято офлайн, без сети; строки OpenCode/Qwen — H6A: реестр + офлайн-проверка после установки, §2.1)

Проверялось 13.12.2026 в рабочем дереве `feat/harness-pilots`. SHA — `BuildID[sha1]` ELF-файла,
SHA256 — контрольная сумма файла. Источник — установленный пакет/путь; сеть не открывалась
(установочные заходы H6A — с доступом к реестру, §2.1).
Строки OpenCode и Qwen Code обновлены установкой H6A от 14.12.2026 (§2.1).

| Артефакт | Требуется | Занятость | Источник | SHA | SHA256 (объект — по сноске) | Статус |
|---|---|---|---|---|---|---|
| Claude Code | 2.1.345 | занято ровно 2.1.345 | `/home/an/.local/share/claude/versions/2.1.345` (симлинк `~/.local/bin/claude`) | `559e71cb5d1f566d49366b11da2b22ce1c665ed9` | `ae700e8ead0ca546017716bb07d708b13647de63e0cb9218eed14f3ec59139d6` | есть |
| OpenCode | 2.5.1 | занято ровно 2.5.1 (V2, `@opencode/cli`); старая V1 `opencode-ai@1.19.6` не тронута | `@opencode/cli@2.5.1` + `@opencode/cli-linux-x64@2.5.1`, бинарь `~/.local/ccs-harness-stand/opencode/node_modules/@opencode/cli/bin/opencode.exe` | `588d7307f333293c728b74df19b7323c20736899`¹ | `68a16c6e3c1ee6d1872bfdc8d5f42aeedfed863cfff3fc4a69e895678d9e025b` | есть (H6A, §2.1) |
| Qwen Code | 0.29.10 | занято ровно 0.29.10 | `@qwen-code/qwen-code@0.29.10`, бинарь `~/.local/ccs-harness-stand/qwen-code/node_modules/.bin/qwen` | — (чистый JS-пакет) | `4d8f7905dd92c0de1a87e45302de02422dc2c2f8f511f434718ddee8cd30b890`² | есть (H6A, §2.1) |

¹ `readelf -n` (сырой вывод — `docs/operations/harness-stand-provenance.md` §1, снят 14.12.2026
при доработке): Build ID обоих бинарников идентичен — `588d7307f333293c728b74df19b7323c20736899`:
2.5.1 (274 МБ, SHA256 `68a16c6e…`, установленный файл) и V1 1.19.6
(`~/.local/lib/node_modules/opencode-ai/bin/opencode.exe`, 215 МБ, SHA256 `aab0a58c…`): тулчейн,
судя по всему, даёт обеим сборкам одинаковый Build ID, версия по нему НЕ различается;
идентификатор здесь — SHA256 (`--version` → `opencode v2.5.1` / `1.19.6`).

² SHA256 tarball'а `qwen-code-0.29.10.tgz`; у пакета нет ELF-бинаря.
Хеш установленного файла в паспорте не зафиксирован — сверка по паспорту возможна только
по tarball'у (§2.1).

### 2.1 Установка H6A (14.12.2026)

Решение Андрея 14.12.2026: «Установи все харнеса и используй локальную модель для теста».
Установка — только в тестовое окружение, прод не затронут: без `npm -g`, без правок
`appsettings.Local.json`, каталог `~/.local/ccs-harness-stand/` (вне прод-путей и вне
`~/.local/lib/node_modules`, где стоит V1 1.19.6).

| Пакет | Версия | Реестр | SHA256 tarball'а | registry integrity (sha512) |
|---|---|---|---|---|
| `@qwen-code/qwen-code` | 0.29.10 (точная, в реестре есть) | `https://registry.npmjs.org/@qwen-code/qwen-code/-/qwen-code-0.29.10.tgz` | `4d8f7905dd92c0de1a87e45302de02422dc2c2f8f511f434718ddee8cd30b890` | `sha512-b7/t4Sc4fyNnCcZLp1gxcSGD2RVpQa9u0uiuw2IVmFCX2uTPzNKccyZEgyZeBOwfKnsOPFjSyNEvZtt4mWhWFQ==` — совпал с расчётом по tarball'у (provenance §3) |
| `@opencode/cli` | 2.5.1 (точная, V2-линия `anomalyco/opencode`; `opencode-ai` — V1, максимум 1.19.6; снимок метаданных реестра — provenance §6) | `https://registry.npmjs.org/@opencode/cli/-/cli-2.5.1.tgz` | `c2ee82d22c8805ec18842ccb16d322b5b7b99a7c11453bfad6f7b556a73337b2` | `sha512-vUWsKoDm+5NhctiJazpIweiMuGL0qRq/i5L7Q+/JZfYK0GOv1TFG63FlkSfbd2/gnM8F9CennMkUQ/aDo8XaMw==` — совпал (provenance §3) |
| `@opencode/cli-linux-x64` | 2.5.1 (платформенный бинарь, `os=linux cpu=x64`) | `https://registry.npmjs.org/@opencode/cli-linux-x64/-/cli-linux-x64-2.5.1.tgz` | `1619d2272a1431b2fe3404a630d916b358979af24de908b1edf01048f849e308` | `sha512-U0NG5ofVscMnoZoDas9NUfZ+6dDc26Tm1yhBBpcR2LioteLzy4dyKjxYVFTFjS0UinqiKLn0iJfbDzG4XUONjg==` — совпал (provenance §3) |

Установка — `npm install --save-exact --ignore-scripts --no-audit --no-fund` в изолированный
каталог со своим `package.json` (без этого npm уходит вверх по дереву и разворачивает в
`~/.local/node_modules` — случившийся side effect ликвидирован `npm uninstall` обоих пакетов,
`package.json` `~/.local` восстановлен до исходного `{"dependencies":{"pnpm":"^10.34.9"}}`,
в `~/.local/node_modules` остался только исходный `pnpm`; логи — provenance §2, §5).
Изолированные `package.json`/`package-lock.json` обеих установок закоммичены:
`docs/operations/harness-stand-lock/`.

npm ЖИЗНЕЦИКЛ-скрипты пакетов НЕ выполнял (`--ignore-scripts` в argv каждой установки —
provenance §2). Единственный запущенный скрипт — `postinstall.mjs` пакета `@opencode/cli`
(прочитан до запуска): только линкует платформенный бинарь в `bin/opencode.exe` и проверяет
его `--version`, сетевых вызовов и записи вне каталога установки не делает; версия
платформенного пакета в нём сверяется с ожидаемой. Скрипт запущен ВРУЧНУЮ после установки —
`node postinstall.mjs` в каталоге `node_modules/@opencode/cli` (дословная командная строка
того запуска не сохранилась; результат — hardlink `bin/opencode.exe` с платформенным `opencode`,
`--version` внутри скрипта прошёл: `opencode v2.5.1` — provenance §7). Его работа под
strace НЕ покрыта: таблица ниже — только `--version/--help` уже установленных бинарей.

Офлайн-проверка после установки (мёртвый прокси `HTTP_PROXY/HTTPS_PROXY/ALL_PROXY=http://127.0.0.1:1`,
`NO_PROXY=` пусто, `strace -f -e trace=connect,sendto,sendmsg`):

| Команда | Итог | Сетевые попытки |
|---|---|---|
| `qwen --version` | exit 0, `0.29.10` | 0 (ни одного `connect/sendto/sendmsg`, AF_UNIX тоже нет) |
| `qwen --help` | exit 0, 91 строка usage | 0 |
| `opencode --version` | exit 0, `opencode v2.5.1` | 0 |
| `opencode --help` | exit 0, 44 строки | 0 |

Вход в аккаунты (Qwen/OpenCode OAuth) не выполнялся. Записи вне каталога установки не
обнаружены — метод проверки (H6A): `find ~ -newermt` по времени установки + контроль
состояния `~/.local` до/после (`ls ~/.local/node_modules` — только `pnpm`, `cat
~/.local/package.json` — только pnpm-запись; перепроверено при доработке 14.12 —
provenance §5). `trust_remote_code` для моделей **по-прежнему запрещён**; код с удалённых
репозиториев при загрузке модели не исполняется.

Сырые выводы всех замеров (§2.1): `docs/operations/harness-stand-provenance.md` — readelf,
sha256sum/sha512 tarball'ов и установленных файлов, логи npm install/uninstall/pack,
strace-логи, снимок метаданных реестра, выводы `--version`.

## 3. Решения по границам

| Граница | Свидетельство | Статус |
|---|---|---|
| Testing до загрузки настроек | `TestEnvironmentBootstrap` (`[ModuleInitializer]`), тест `СредаПрогона_TestingДоЗагрузкиНастроек`; `Program.cs:75-76` не грузит `appsettings.Local.json` в Testing | подтверждено |
| Пустой `DataPath` | тест `ПустойDataPath_ЗанятыйКаталог_Отказ`; тестовый хост кладёт `DataPath` в `TempDir` (`TestWebApplicationFactory.cs:126`) | подтверждено |
| Два владельца и два проекта | тест `ГраницыСтенда_TestingПустойDataPathДваВладельца_Допускает` | подтверждено |
| Раздельные профили и токены | токены только с префиксом `stand-` (`StandBoundary.SyntheticTokenPrefix`); профили и токены обязаны различаться | подтверждено |
| Ноль боевых маунтов | тест `Маунты_БоевойКореньВнеСтенда_Отказ`; все маунты обязаны лежать внутри `StandRoot` | подтверждено |
| Окружение процесса очищено | тесты `Окружение_НеочищенныйКлюч_Отказ`, `Окружение_ГлобальныйAnthropicCustomHeaders_Отказ`, `НаборЧистимыхКлючей_СовпадаетСПровайдерским`; набор — `StandBoundary.RequiredClearedEnvironment` (дубль `ProviderEnvKeys` + `CLAUDE_CODE_OAUTH_TOKEN`, сверка живёт в тесте) | контракт подтверждён; живая чистка окружения процесса в прогоне стенда — **не в рантайме** (H2B) |
| Внешняя сеть и облачный резерв | тест `ВнешняяСетьИОблачныйРезерв_Отказ`; в H2A не сделано ни одного сетевого вызова | подтверждено для конфигурации |
| Полнота наблюдения сети | тесты `НаблюдениеСети_НеПредъявлено_ДопускЗакрыт`, `НаблюдениеСети_КонтрольноеСобытиеПотеряно_ДопускЗакрыт`, `НаблюдениеСети_ВнешняяПопыткаОтличаетсяОтСоединения_Отказ` | контракт подтверждён; живое OS-наблюдение — **блокер H2B** |

**Отдельное решение 1 — офлайн-стенд: ДОПУЩЕН** для синтетических сценариев (H2B, H2R на
заглушках, подготовка адаптеров). Условие допуска — Testing, пустой временный `DataPath`,
локальные заглушки, ноль исходящей сети.

**Отдельное решение 2 — выделенный ресурс модели: ЗАКРЫТО решением Андрея 14.12.2026.**
Прежняя формулировка («ЗАБЛОКИРОВАНО… требует отдельного выделенного ресурса и отдельного
решения Андрея») устарела. Решение Андрея 14.12.2026 («Установи все харнеса и используй
локальную модель для теста», §2.1) ПОКРЫВАЕТ требование H6M: локальная модель разрешена,
выделенный (изолированный) ресурс НЕ требуется. Фактическая база прежнего блока
(`nvidia-smi` недоступен, видимые `llama-server` — общие эмбеддинги `-ngl 0`) остаётся
фактом окружения, но больше не блокирует: живой маршрут (H6M) работает на общей локальной
модели. Запросов к модели на шагах подготовки (H2A/H6A) не делалось.

Учётки из рецепта QA (`E2E_USER`/`E2E_PASS`, `users.json` основного чекаута) в стенд **не
копируются**: только синтетические владельцы и токены `stand-*`.

**Наблюдение сети — где граница честности.** Контракт наблюдения реализован и проверен на
подставных событиях: без контрольного события, без DNS/TCP/UDP хотя бы по одному процессу,
при внешней попытке или внешнем соединении допуск закрыт (`network_observation_*`,
`network_external_*`). Это НЕ доказывает, что живое OS-наблюдение (основной и дочерние
процессы, DNS, TCP/UDP, попытки отдельно от соединений) действительно видит трафик. Живой
контрольный прогон — шаг H2B: пока он не предъявлен, `Network = null` и допуск закрыт.
Реальных сетевых подключений в H2A не было ни одного.

## 4. Аренда ресурса

- Аренда эксклюзивна на ресурс (`stand:model-route`, набор заглушек, каталог) и держится весь
  опыт. Разные ресурсы могут работать параллельно.
- Второй владелец получает `Busy`/«занят» с именем держателя, а не ждёт в очереди — **в том же
  процессе**: аренда живёт в памяти `StandLeaseBook`, межпроцессной блокировки нет (см. §7.2).
- Каждая выдача получает возрастающий номер поколения. `Release` сверяет ресурс, владельца и
  номер: устаревший токен того же владельца новую аренду не снимает.
- Отказ `StandBoundary` закрывает запуск: аренда не выдаётся вовсе.

Свидетельства: тесты `Аренда_ВторойВладелецПолучаетЗанято`,
`StandLeaseRace_ГонкаЗаРесурсИСтароеОсвобождениеНеДействует` (барьер на одновременный вход) и
`ГраницаСреды_ПодставнойProduction_ОтказЗакрываетЗапуск`.

## 5. Как проверить

```bash
cd backend
dotnet test ClaudeHomeServer.Tests/ClaudeHomeServer.Tests.csproj \
  --filter "FullyQualifiedName~HarnessStandTests"
```

Мутации (только в копии `scripts/mutation-copy.sh`, не в рабочем дереве и без реальных
подключений):

1. снять в `StandLeaseBook.Release` сверку поколения → красный
   `StandLeaseRace_ГонкаЗаРесурсИСтароеОсвобождениеНеДействует`;
2. снять в `StandBoundary.CheckConfiguration` проверку среды `Testing` → красный
   `ГраницаСреды_ПодставнойProduction_ОтказЗакрываетЗапуск`.

После возврата — оба теста и весь `HarnessStandTests` зелёные.

## 6. Запреты шага

Прод, боевые данные, история, профили реальных людей, прокси и боевые конфиги не трогаются;
CCS не перезапускается. Реальные CLI-ходы, облачные резервы и запросы к модели в H2A не
выполняются. Живой пилот — только после живых прогонов H6M/H6R (решение по ресурсу
закрыто 14.12.2026).

## 7. Живой стенд замеров (H6E)

Шаг H6E закрывает причину блокера H6M: на этом стенде 20 сценариев H6S идут **поверхностями
CCS**, а не «CLI в синтетическом репозитории». Решение Андрея 14.12.2026 — модель существующая
локальная (`qwen3.8-27b-video`), общий ресурс; выделенная GPU не требуется.

**Инвариант стенда: ни один запрос движка не идёт мимо `/gw`, ни один байт боевых данных не
попадает на стенд.** Проверяется до запуска (`StandBoundary.CheckModelRoute`) и в живом дыме.

| Граница живого стенда | Требование | Где проверяется |
|---|---|---|
| Среда | `Testing`; боевой `appsettings.Local.json` не подключается | `Program.cs:75-76`, `StandBoundary` → `environment_not_testing` |
| Данные | `DataPath` — пустой временный каталог внутри корня стенда | `StandBoundary` → `data_path_*` |
| Владельцы/проекты/токены | два синтетических владельца и проекта, токены `stand-*` | `StandBoundary` → `owner_*`, `project_*` |
| Маршрут модели | upstream ровно `http://127.0.0.1:18022` | `StandBoundary` → `model_route_not_local` |
| Ход только через шлюз | движок не знает адреса провайдера, только `/gw` | `StandBoundary` → `model_route_bypasses_gateway` |
| Приватный профиль Claude Code | `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` в окружении провайдера (дефект d6f5baa6) | `StandBoundary` → `model_route_env_missing` |
| Аренда | `stand:model-route`, второй владелец получает `Busy` (в том же процессе — аренда в памяти, межпроцессной нет) | `StandLeaseBook`, `StandLaunch` |

**Тестовая конфигурация стенда — `docs/operations/harness-stand-live.json`.** Лежит вне `data/` и
вне боевого `appsettings.Local.json`; боевая конфигурация стендом не читается и не пишется (её
mtime сверяется до/после живого дыма). Там же — владельцы, токены `stand-*`, проекты, ресурс
аренды и маршрут `{ upstreamBaseUrl: http://127.0.0.1:18022, viaGateway: true, gatewayPath: /gw,
providerExtraEnv: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: 1 } }`.

### 7.1 Паспорт поверхностей (§2 протокола)

Машинный паспорт — `docs/operations/harness-stand-live/surface-passport.json`: на каждый из
20 сценариев `cases.json` названы поверхность §2, тестовый сид, проверяющая ручка/инструмент и
**канал исполнения** (`executor`). Полноту и «ответ получен» доказывают два теста:

- `HarnessLiveStandTests.ПаспортПоверхностей_Все20Сценариев_СидИРучкаОтветПолучен` прогоняет
  каждый сценарий через поверхность стенда `HarnessCcsStubSurface` (CCS на заглушках, сиды
  разворачиваются в памяти — данные только тестовые) и требует `Success` с `RouteProof` по
  журналу `/gw`;
- `HarnessLiveStandTests.ПаспортПоверхностей_КаждаяРучкаИсполняетсяСвоимКаналом` исполняет ручку
  каждого сценария ЕЁ каналом (`model` — ответ через `/gw`; `mcp:<server>.<tool>` — конверт
  MCP-шлюза; `files` — реальная правка файла снимка через `SafePath`; `process` — реальный
  процесс с exit-кодом и выводом; `policy:persona-access` — `PersonaAccessPolicy`;
  `engine:<сценарий>` — сценарий модели с разбором потока) и сверяет вид канала с
  `checkableResult.kind` из `cases.json`. «Ручка непустая» больше не считается доказательством.

| Поверхность §2 | Сценарии | Тестовый сид | Проверяющая ручка/инструмент |
|---|---|---|---|
| репозиторий | definition, module-explain, bug-localize, edit-small, edit-multi, fix-test, run-test, review-diff | `repo-base`, `repo-failing-test`, `repo-diff` | `answer-contains`, `file-diff`, `test-green`, `test-run` |
| заметки | note-search, note-update | `notes-seed` | `notes.notes_search` (+ `note-diff`) |
| задачи | task-search, task-create, tool-error | `tasks-seed` | `tasks.tasks_list`, `tasks.tasks_create`, `tasks.tasks_broken` (isError) |
| знания | knowledge-search | `knowledge-seed` | `dify.search_knowledge` |
| толпа MCP | mcp-select | `mcp-crowd` | `notes.notes_search` (выбор среди MCP-толпы) |
| права | permission-deny | `permission-seed` | гейт разрешения: отказ без исполнения |
| ограниченная персона | limited-persona | `persona-limited` | `PersonaAccessPolicy`: инструмент запрещён |
| субагенты | delegate-two | `delegation-seed` | `Task`: ровно 2 изолированных субагента |
| уточнение | midturn-clarify | `thread-open` | `SendMessage`: уточнение доставлено один раз |
| сжатие | resume-compaction | `thread-long` | compaction + resume: состояние восстановлено |

### 7.2 Живой дым эталона (Claude Code 2.1.345)

`HarnessLiveStandTests.Дым_ЖивойЦикл_ЧерезШлюз_НольВнешних_СтрокаЗамеров` (`SkippableFact`,
включается `CCS_HARNESS_LIVE_STAND=1`) поднимает минимальный Kestrel-шлюз `/gw` (порт `0` — фактический
адрес берётся у Kestrel, окна TOCTOU нет) и запускает настоящий Claude Code 2.1.345: адрес —
`http://127.0.0.1:<порт>/gw/t/<ход>/llm`, токен хода — заголовком `X-Turn-Token`, модель CLI — родной
алиас `sonnet`, фактический upstream подставляет шлюз (`RewriteModel` → `qwen3.8-27b-video` из
тестовой конфигурации), `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` из неё же. Полный цикл — чат
CCS → `/gw` → ответ модели.

Инварианты дыма (D-H6E):

- **окружение ребёнка — ровно отфильтрованный набор**: `psi.Environment` ЧИСТИТСЯ (`Clear`) и
  заполняется `BuildCleanCliEnv`, а не дополняется переопределениями поверх унаследованного.
  Тест `ОкружениеCli_Все24КлючаОтсутствуют_ДажеЕслиЗаданыУродителя` ставит все 24 ключа
  `RequiredClearedEnvironment` у родителя и требует, чтобы ни одно родительское значение не дошло
  до CLI (`CLAUDE_CONFIG_DIR` несёт профиль стенда — это значение задаёт лаунчер, а не родитель);
- **endpoint из env проходит границу**: `CCS_HARNESS_LIVE_ROUTE` проверяется `StandBoundary.CheckModelRoute`
  до запуска CLI и сверяется с `RequiredUpstream`;
- **RouteProof — по фактической модели**: маршрут токена (`grant.Route.Model`) обязан совпасть с моделью
  из ответа CLI (`assistant.message.model` / `modelUsage`); провайдер и endpoint строки дыма берутся
  из фактического маршрута (`grant.Route.ProviderKey`, `selector.ResolveUpstream`), не литералами;
- **аренда в живом пути**: `stand:model-route` берётся через `StandLaunch` до запуска CLI, второй
  прогон В ТОМ ЖЕ ПРОЦЕССЕ получает `Busy`, ресурс освобождается в `finally`. Аренда — в памяти
  процесса (`StandLeaseBook`): **межпроцессной блокировки нет**, два независимых прогона стенда
  друг друга не видят (файловый лок появится вместе с долгим стендом);
- **аудит сети — ОДИН разбор на обе стороны** (D8-H6E): общий `TraceAudit`
  (`backend/ClaudeHomeServer.Tests/Services/Harness/TraceAudit.cs`); живой дым зовёт его
  напрямую, shell-гейт `scripts/harness-live-stand.sh` — через CLI
  `scripts/harness-trace-audit` (тот же исходник). Своей grep/sed-логики в shell нет: прошлые
  правки латали её построчно, и каждый раз находился следующий класс строк (смешанный
  `sendmmsg`, payload `writev`, вид `UNIX-STREAM`) — вердикт C-D7-H6E. strace клиента трассирует
  `connect,sendto,sendmsg,sendmmsg,write,writev,sendfile` с `-yy`; аргументы разбираются по
  структуре вызова (скобки и строковые литералы), а адрес берётся только из sockaddr
  (`inet_addr`/`inet_pton`) или аннотации fd в НАЧАЛЕ аргументов — payload не читается никогда
  (блокер C-D5-H6E); в `sendmmsg` разбираются ВСЕ адреса строки, не только первый;
  unix (`UNIX:`, `UNIX-STREAM:[…]`, старый `UNIX:/path`) и netlink (`NETLINK:[…]`) отсеиваются
  по семейству из аннотации; sendto/sendmsg по соединённому сокету (NULL вместо sockaddr) берёт
  адрес из аннотации fd; неразобранный адрес или неизвестное семейство — fail-closed с причиной;
  sendto — попытка, не соединение; серверная сторона (`dotnet test`) трассируется ОТДЕЛЬНЫМ
  прогоном набора без дыма (вложенный ptrace ядром запрещён — `yama ptrace_scope=1`), лог
  проверяется тем же CLI;
- **фикстуры разбора — реальные строки strace 6.8**: `backend/ClaudeHomeServer.Tests/Fixtures/Harness/`
  (смешанный `sendmmsg`, `writev`/`write` с адресом в payload, `UNIX-STREAM:[inode->inode]`,
  `UNIX:/path`, `NETLINK:[ROUTE:pid]`, `TCPv6`/`::1` и `TCPv6:[[::ffff:127.0.0.1]:…]` с адресами
  в скобках внутри тела, внешний `connect`); команда съёмки — в шапке
  файлов. Те же файлы прогоняет CLI, поэтому shell-путь покрыт автоматикой, а не только живым
  прогоном;
- **дерево процессов — по ppid и сессии**: `strace` запускается под `setsid -w` (новая сессия,
  setsid ждёт и отдаёт его код возврата); снимок собирается от pid и по сессии ребёнка, после
  выхода проверяется, что ни один pid не жив — с учётом времени старта (переиспользованный pid
  не считается). Double-fork, потерявший родителя (pid 1), остаётся в сессии и тоже виден;
  поиск по подстроке cmdline не используется. Без `/usr/bin/setsid` дым ОТКАЗЫВАЕТ, а не
  деградирует молча до ppid-трекинга (D7-H6E п.9): обещан именно сессионный трекинг;
- **строка дыма — ВНЕ отслеживаемого файла**: `CCS_HARNESS_SMOKE_OUT` (скрипт задаёт `mktemp`);
  по умолчанию — временный файл, `docs/research/harness-runs.jsonl` дым не трогает;
- mtime боевого `appsettings.Local.json` сверяется до/после и в ловушке выхода скрипта.

Живые замеры качества и скорости на этом стенде — шаг H6P; здесь только готовность стенда.

Свидетельство D-H6E (14.12.2026, `scripts/harness-live-stand.sh`, `HARNESS_LIVE_STAND_NO_BUILD=1`):

- серверный аудит: 34 теста под `strace -f`, внешних адресов нет;
- живой дым: 35 тестов, `runId h6e-20261214T094822Z-smoke-claude-live`, `requests = 1`,
  ответ модели получен; `route.provider = live-stand`, `route.endpoint = http://127.0.0.1:18022`
  (из фактического маршрута токена), `routeProof.model = qwen3.8-27b-video` (`source: gateway-response`);
- сеть: `externalConnections = 0`, `externalAttempts = 0`, `controlSeen = true`, единственный
  адрес — шлюз на loopback;
- дерево процессов (по ppid) после хода погашено; mtime боевого `appsettings.Local.json` не изменился;
- строка дыма записана во временный файл (`CCS_HARNESS_SMOKE_OUT`), отслеживаемый
  `docs/research/harness-runs.jsonl` не тронут.

Сверка предгейта D5-H6E (14.12.2026, SHA `5b3f11f7d`): предгейт зелёный (tsc, lint:design,
build, быстрые тесты, инварианты, инварианты personas). «34/35» выше — не расхождение: серверный
аудит идёт ОТДЕЛЬНЫМ фильтром (`FullyQualifiedName~HarnessLiveStand&FullyQualifiedName!~Дым_ЖивойЦикл`),
а дым — своим; без `CCS_HARNESS_LIVE_STAND` дым Skipped, поэтому число тестов у двух прогонов
разное. Итоги набора на этом SHA: `FullyQualifiedName~Harness` в `ClaudeHomeServer.Tests` —
132 passed / 1 skipped; в `ClaudeHomeServer.Mcp.Tests` (тот же фильтр) — 133 passed / 1 skipped;
стенд `FullyQualifiedName~HarnessLiveStand` — 38 passed / 1 skipped (живой дым).

### 7.3 Как проверить и мутации

```bash
# стенд целиком (preflight границ + серверный аудит + живой дым), модель на 127.0.0.1:18022
scripts/harness-live-stand.sh

# только синтетика (живой дым пропускается без CCS_HARNESS_LIVE_STAND)
dotnet test backend/ClaudeHomeServer.Tests/ClaudeHomeServer.Tests.csproj \
  --filter "FullyQualifiedName~HarnessLiveStand"
```

Скрипт делает три вещи по порядку: preflight границ (`curl -sSf` — 4xx/5xx закрывают стенд, путь
шлюза — сегмент `/gw` или `/gw/…`), серверный аудит (набор без дыма под `strace -f`, отказ при
любом не-loopback адресе) и живой дым. Строка дыма читается из временного файла: её отсутствие —
ОТКАЗ (а не предупреждение), mtime боевой конфигурации сверяется и в `trap EXIT`.

Мутации D-H6E (только в копии `scripts/mutation-copy.sh`, без подключений вне `127.0.0.1:18022`):

| Мутация | Краснеет |
|---|---|
| убрать `psi.Environment.Clear()` в `ApplyCleanEnvironment` | `ОкружениеCli_Все24КлючаОтсутствуют_ДажеЕслиЗаданыВИсточнике` (унаследованный `ANTHROPIC_BASE_URL`) |
| вернуть запись ключей в общий процесс (`Environment.SetEnvironmentVariable` в `BuildCleanCliEnv`) | `ОкружениеCli_ПараллельноеЧтениеХоста_ФейковыхКлючейНеВидит` (гонка C9 вернулась) |
| вернуть `IsNonNetworkFamily` → `false` (разбор по подстроке) | `АудитТрассы_UnixАннотацияSendto_ЛожногоОтказаНет`, `АудитТрассы_NetlinkSendto_НеВнешняяСеть` |
| вернуть в `StandBoundary.IsGatewayPath` префикс `StartsWith("/gw")` | `МаршрутМодели_СоседнийСегментМимоGw_Отказ` (`/gw-other`, `/gwproxy`) |
| засчитать любую не-loopback строку трассы соединением | `АудитТрассы_SendtoВнешний_ПопыткаНеСоединение`, `АудитТрассы_WriteНаВнешнийСокет_Попытка`, `АудитТрассы_КлиентИСервер_ПопыткаСервераВидна` |
| искать `->ip:port` по всей строке (а не только в аннотации fd в начале вызова) | `АудитТрассы_WriteВФайлСАдресомВPayload_НеВнешний` (блокер C-D5-H6E вернулся) |
| в `sendmmsg` брать только первый sockaddr | `АудитТрассы_СмешанныйSendmmsg_ВнешнийНайден` |
| не отсеивать локальные семейства по виду аннотации (`UNIX-STREAM`/`NETLINK` не матчатся) | `АудитТрассы_UnixИNetlinkРеальныхФорматов_ЛожногоОтказаНет`, `РазборТрассыКли_ЧистыеФикстуры_НольВнешних` |
| вернуть в shell свой grep/sed-разбор адресов | `СтендСкрипт_РазборТрассы_ТолькоОбщийРазборщик` |
| CLI общего разборщика возвращает 0 всегда | `РазборТрассыКли_ВнешнийАдрес_КрасныйИЦельВStdout` |
| не писать файл в исполнителе `files` (канал паспорта не исполняется) | `ПаспортПоверхностей_КаждаяРучкаИсполняетсяСвоимКаналом` (`edit-small`: файл обязан измениться) |

Ранее заявленные мутации границ (приватный профиль, среда `Testing`) остаются в силе. После
возврата `HarnessLiveStandTests`, `HarnessStandTests` и `HostCategoryGuard` — зелёные.

### 7.4 Пути к инварианту «мимо /gw — нельзя»

Сверены перечнем постановки и графом (`codegraph_neighbors`) плюс `Grep` сверх перечня —
**новых путей не найдено (0)**:

- конфигурация провайдера — `Llm/LlmProviderRegistry.cs` (`ProviderEnvKeys`, `BuildCliEnv`);
- окружение запуска — `Core/Services/Execution/LocalProcessRunner.cs` (`ClearEnv`),
  `Llm/Qwen/QwenSession.cs` (`BuildLaunchEnv`);
- корни чата и профиля — `Services/Sessions/CliRoute.cs`;
- файлы и WebDAV — `Controllers/FilesController.cs`, `WebDav/WebDavHandler.cs`;
- MCP-транспорт — `Controllers/McpTransportController.cs`;
- настройки движков — `Llm/Qwen/QwenSession.cs` (`BuildSettingsJson`), `Llm/OpenCode/OpenCodeProcess.cs`.
  Каждый путь закрыт тест-сторожем (границы и окружение — `HarnessStandTests`/`HarnessLiveStandTests`,
  файлы/WebDAV/MCP — `HarnessSurfaceTests`, настройки движков — `QwenStreamTests`).

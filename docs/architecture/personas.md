# Персоны

> Подробная документация подсистемы. Выжимка и инварианты — в [CLAUDE.md](../../CLAUDE.md),
> раздел «Персоны». Читать перед правками в `PersonaManager`, `PersonaPromptBuilder`,
> памяти персон, групповых чатах, `features/personas/` и MCP-серверах personas/memory.

Концепция **«Персоны = контакты, Чаты = разговоры»** (фич-флаг `personas`): глобальный раздел
«Персоны» (хаб-таб) и вкладка «Команда» внутри проекта — **только настройка** (профиль + память);
разговор с агентом живёт среди обычных чатов и везде помечен его лицом (аватар/роль/цвет).
Персона — **отдельная сущность** (JSON-стор, не .md-агент): роль (главная в отображении:
«Роль (Имя)»), имя, характер, аватар, модель/усилие, зона, приветствие, долгая память.
Изоляция per-owner (как задачи/заметки).

- **Модель**: [Persona.cs](../../backend/ClaudeHomeServer/Models/Persona.cs) — `Persona`
  (Name, Role, Handle, Description, SystemPrompt, Model/Effort, Scope `Global|Project`, ProjectId,
  Avatar `{Kind initials|image, Color, ImageFile}`, Voice `{Voice, Role, Speed}`, Greeting,
  MemoryEnabled) +
  `PersonaMemoryEntry` (Type `Semantic|Episodic|Procedural`, Text, Tags, Salience). Хранилище —
  `data/personas.json`, ассеты (аватары) — `data/personas/{id}/`.
- **CRUD**: [PersonaManager.cs](../../backend/ClaudeHomeServer/Services/PersonaManager.cs) — per-owner
  (`Get(id, userId)` проверяет OwnerId), генерация уникального slug-`Handle`.
  [PersonasController.cs](../../backend/ClaudeHomeServer/Controllers/PersonasController.cs) —
  `/api/personas/*` (CRUD с фильтрами `?scope=context|project|global&projectId=`, `{id}/chats`,
  `{id}/memory*`, `{id}/avatar*`, `ai/character` — LLM-генерация/улучшение характера с
  уточняющим промптом); realtime — `PersonasChangedMessage` (created/updated/deleted/memory).
- **Выбор голоса в форме**: блок «Голос» в секции «Идентичность»
  ([PersonaVoicePicker.tsx](../../frontend/src/features/personas/PersonaVoicePicker.tsx)) — список
  голосов с описанием на слух и прослушиванием у каждой строки, амплуа (строка прячется у
  голосов без ролей), темп тремя ступенями. Каталог для списка — `GET /api/tts/voices`
  (канонические имена + признак `configured`), запрашивается мимо офлайн-кеша: иначе после
  настройки ключа форма врала бы «синтез не настроен» из IndexedDB. Прослушивание идёт
  ОТДЕЛЬНЫМ путём (`previewVoice`), а не общей озвучкой: фолбэк на голос браузера в форме
  выбора голоса — прямая ложь, поэтому отказ показывается текстом. Кнопка гаснет, пока
  озвучивается ответ в чате: общий `stopSpeaking` оборвал бы ход и подсунул петле разговора
  ложное «озвучка закончилась». Образцы кешируются в пределах вкладки — запрос синтеза
  тарифицируется целиком, и повторное нажатие не должно стоить денег.
  **Голоса LiveTTS** (sofia, vera, irina, denis, sergey, vasily) стоят в каталоге в конце своей группы
  по полу, с меткой «LiveTTS · дороже» (`voiceLabels.ts`); `GET /api/tts/voices` отдаёт у каждого
  голоса `model` (`general`/`livetts`) и `speedSupported`. У LiveTTS темпа нет: строка «Скорость»
  показывает «темп у этого голоса не настраивается», сохранённый темп остаётся в персоне и не
  отвергается (вернётся голос general — вернётся и темп), а в запрос он не уходит никогда. LiveTTS
  доступна всегда, тумблера нет.
- **Подбор голоса моделью** (место `persona-voice` в `LocalActionCatalog`): модель получает
  характер персоны и каталог с описаниями, отвечает ключом (и амплуа); ответ разбирается по
  границам слова, амплуа не от этого голоса отбрасывается. Автоподбор при создании —
  `PersonasCrudService.PickVoiceAsync` (раздел «MCP персон»). Прежняя ручка одного голоса
  `POST /api/personas/ai/voice` удалена 2026-10-24: потребителей у неё не осталось.
- **Кандидаты для кнопки «Подобрать под персону»**: `POST /api/personas/ai/voice/candidates`
  — БЕЗ id (характер в момент подбора ещё не сохранён), `PickVoiceCandidatesAsync`, тот же
  маршрут модели. Отдаёт до трёх обычных голосов `{voice, role,
  why}` плюс отдельный `live` (LiveTTS, форма показывает его с ценой ≈0,25 ₽ за фразу) и
  `exhausted`. `exclude` — уже показанные голоса: их нет ни в промпте, ни в разборе («Подобрать
  ещё»); всё показано — модель не зовётся. `none` → `200` с пустым списком, мусор и сбой → `502`
  (человек нажал кнопку — молчать нельзя). Голос ищется только в части строки до `|`, а строка
  без разделителя (преамбула «Голоса для Vera:») кандидатом не считается — иначе имя персоны
  стало бы живым голосом. **Автоподбор при создании живой голос не подставляет
  никогда** — он ходит через `PickVoiceAsync` с фильтром general.
  Подбор берёт только голоса general (`AutoPickable`): LiveTTS дороже в ~1,5 раза и выбирается
  лишь явно. Фильтр стоит и в промпте, и в разборе ответа — слово `vera` или `sergey` из
  пояснения модели (так зовут персону и handle проекта) иначе тихо выдало бы дорогую модель.
- **Голос**: `PUT /api/personas/{id}/voice` — `{voice, role?, speed?}`; пустой объект снимает
  голос, и персона снова говорит голосом инстанса. Отдельным эндпоинтом, а не полем в
  `Update`: там уже больше двадцати позиционных параметров. Валидация строгая (400 на
  незнакомый голос, на амплуа, которого у голоса нет, и на темп вне 0.1–3.0) — в отличие от
  пути озвучки, где всё кривое молча вырождается в дефолт (`VoiceResolver`, см.
  [features.md](features.md), раздел «Голосовой режим чата»). Белый список голосов и их
  амплуа — `TtsVoiceCatalog`, замерено прямыми запросами к SpeechKit.
- **Чат с персоной**: `Session.PersonaId`; `SessionManager.CreatePersonaChatAsync` маршрутизирует
  по зоне — **глобальная** персона → чат вне проекта (scope = все данные владельца, `ProjectId=null`
  в tasks/notes MCP), **проектная** → сессия в её проекте (scope = только проект). Характер персоны
  инжектится в системный промпт как персональный слой ([ClaudeSession.cs](../../backend/ClaudeHomeServer/Services/Llm/Claude/ClaudeSession.cs),
  приоритет над .md-агентом); персона-слой (промпт+память) восстанавливается и после рестарта
  (`BuildPersonaLayer` в `EnsureProcessAsync`). Назначение/смена собеседника —
  `SessionManager.SetPersona` (`POST /chats/{id}/persona`, `POST .../sessions/{sid}/persona`),
  разрешена и ПО ХОДУ разговора: слой пересобирается каждый ход, транскрипт продолжается
  через `--resume`; модель персоны применяется только при том же провайдере;
  `Session.PersonaSwitched` добавляет в промпт оговорку про чужие прошлые ответы, на фронте
  локальный разделитель «Теперь отвечает: …». Scope НЕ требует спец-логики — он
  предопределён типом сессии.
- **Шаблоны ролей** ([personaTemplates.ts](../../frontend/src/features/personas/personaTemplates.ts)):
  6 готовых ролей с промптами-контрактами (Ревьюер, Планировщик, Аналитик, Ментор, Секретарь,
  Дизайнер) — сетка карточек на экране создания (PersonaQuickCreate), выбор предзаполняет
  PersonaForm (`initial`), включая дефолтные возможности, модель и усилие.
- **Пантеон OmO — подключаемая команда** (built-in-подход, как у самих OmO): каталог —
  [OmoPantheonCatalog.cs](../../backend/ClaudeHomeServer/Services/Prompts/OmoPantheonCatalog.cs)
  (8 ролей с ПОЛНЫМИ переведёнными промптами, по договорённости с авторами —
  [omo-adoption.md](../omo/adoption.md)): Оркестратор (Сизиф), Мастер (Гефест),
  Планировщик (Прометей), Координатор (Атлант), Аналитик (Метида), Ревьюер (Мом),
  Консультант (Оракул), Библиотекарь (Клио); регламенты — сгенерированный partial
  `OmoPantheonCatalog.Instructions.cs` (docs/omo/gen-omo-prompts.ps1 из переводов).
  Модель роль задаёт **уровнем** (`PantheonTemplate.ModelTier` → `Persona.ModelTier`), а не
  конкретной моделью: зашитый Claude-алиас уводил персону и её исполнителя задач на Claude
  даже на инстансе, целиком переведённом на стороннего провайдера (B3 приёмки «Командной
  реализации»). Пины старых подключений переносятся на уровень при загрузке
  (`PersonaManager.MigratePantheonModelPins`, только персоны с `TemplateKey`).
  `GET /api/personas/pantheon` — карточки + connectedPersonaId по `Persona.TemplateKey`;
  `POST /api/personas/pantheon/connect` {keys?} — идемпотентно создаёт ГЛОБАЛЬНЫЕ персоны
  с готовыми именами (советники — readOnly). **Роли видны всегда**: в селекторах собеседника,
  групповых чатах и диалоге «Обсудить с командой» отдельная группа «Пантеон OmO»
  (роли пантеона — персоны с непустым `templateKey`, см. [PersonaList.tsx](../../frontend/src/features/personas/PersonaList.tsx));
  при выборе роль тихо материализуется (`materializePantheon` → connect по ключу) — явной
  кнопки подключения нет. **Авто-обновление регламентов**: `Persona.TemplateInstructionsHash` —
  SHA-256 поставленной из каталога инструкции; при старте (`RefreshPantheonInstructions`)
  нетронутые (hash совпадает) подтягиваются из каталога, правленные пользователем — «пришпилены».
  Карточки-шаблоны в PersonaQuickCreate остаются вторым путём (кастомная копия с
  предзаполненным именем). Отключение роли = обычное удаление персоны.
- **Возможности per-persona** (`Persona.Tools`: ключи `tasks`/`notes`/`web`; null = без
  ограничений, полный набор нормализуется в null): гейт tasks/notes MCP при сборке
  LlmSessionContext; выключенный `web` добавляет WebSearch/WebFetch в
  `ExtraDisallowedTools` (поверх `Claude:DisallowedTools`). UI — секция «Возможности»
  (3 тумблера) в PersonaForm.
- **Рубильники MCP-серверов персоны** (`PersonaBindingsService.ServerKeys`: `personas`,
  `consultants`, `codegraph`, `widgets`; `notifications` — там же, но с дефолтом по роли,
  см. ниже): выключаются Off-привязкой
  (`type: tool`, `target: <ключ>`) и только ею — фолбэка на `Persona.Tools` у этих ключей нет
  (`ServerToolEnabled`, в отличие от `EffectiveToolEnabled`), иначе персона с суженным списком
  возможностей разом лишилась бы серверов, которые сегодня получает безусловно. Гейты стоят при
  сборке `LlmSessionContext`: `personas` снимает personas-server целиком (вместе с `persona_ask`),
  `consultants` — pmem-серверы консультантов, per-run `--agents`-файл (CLI ≥ 2.1.281;
  в откатном файловом синке — `--add-dir` с их .md-агентами) и подсказку
  со списком коллег, `codegraph` — сервер графа и его выжимку в промпте, `notifications`
  и `widgets` — свои серверы. Подсказки в промпте условны от наличия сервера, отдельно
  их гейтить не нужно. Два инварианта: решение зависит ТОЛЬКО от персоны (состав `tools/list`
  не смеет мерцать между ходами — сторож `McpToolsetStabilityTests`), а в **групповом чате**
  ключи `consultants` и `personas` игнорируются (`ConsultantsEnabled`/`PersonasEnabled`) —
  спикер обязан уметь спросить коллег по чату, а `BuildGroupChatHint` безусловно отсылает
  к блоку о консультациях из personas-server.
- **Секции-надстройки с пресетом по роли** (`PersonaBindingsService.PresetKeys`: `git`, `kb`,
  `personas-manage`, `personas-automation`, `notes-annotations`, `browser`; решение —
  `SectionEnabled`): наборы инструментов,
  которые раньше ехали пакетом со своей базовой секцией и стоили контекста всем персонам
  подряд. `git` (wsp `git_*`) — надстройка над секцией `files`, `kb` (wsp `kb_*`) — над
  `knowledge`: без базовой секции не монтируются вовсе. `notes-annotations` (env
  `NOTES_ANNOTATIONS`) — модуль notes-server: комментарии к markdown-документам плюс редкие
  операции заметок (дневник, граф, обратные ссылки, удаление, промоут чекбокса, резолв
  `[[ссылки]]`, подсказка заголовка); ядро заметок остаётся у всех. Дефолт — выключен
  (0 вызовов за 14 дней наблюдений, см. «Диета состава» в [mcp-servers.md](mcp-servers.md)).
  `personas-manage`
  (`personas_create/update/delete/bindings_set/generate_avatar/ai_team`, env `PERSONAS_MANAGE`)
  и `personas-automation` (`personas_automation_*`, env `PERSONAS_AUTOMATION`, самые тяжёлые
  схемы `triggerArgs`) — модули personas-server поверх его ядра (`personas_list`/`personas_get`,
  привязки, `persona_ask`), которое остаётся у всех, у кого сервер включён. Порядок решения:
  явная Tool-привязка → `Persona.Tools`, **если он знает хоть один из этих ключей** (тогда
  остаётся белым списком; легаси-список из `tasks`/`notes`/`web` о них не подозревал и пресет
  не убивает) → **пресет по `Persona.Specialty`** (`SpecialtySections`):
  `Executor`/`Reviewer`/`Tester` → `git` (у ревьюера и тестировщика `Access=ReadOnly` отбирает
  ещё и `Bash`, так что wsp-git — единственный оставшийся канал к диффу),
  `Tester` вдобавок → `browser`,
  `Librarian` → `kb`, `Coordinator`/`Secretary` → `personas-manage` + `personas-automation`,
  остальные — только ядро. Не персонная сессия пресетов не знает — обычный чат получает всё.
  **Источник решения различим** (`SectionOrigin`: `Off`/`Preset`/`Explicit`): пресет по роли
  даёт wsp-git только на ЧТЕНИЕ (`git_status`/`git_diff`/`git_log`), а запись истории
  (`git_stage`/`git_commit`, секция `git_write`) добавляет лишь явно включённый ключ `git` —
  коммитят обычно через Bash, а ролям `ReadOnly` запись не нужна по определению.
  **Сервер уведомлений** (`NotificationsEnabled`) устроен так же: Off-привязка → `Persona.Tools`
  → модуль автоматизации по роли; персоне без роли его даёт только явная привязка. Секции `chats`
  в пресете намеренно нет: в ней живёт `chats_report_up` — канал отчёта исполнителя вверх
  по делегированию. Тот же инвариант, что у рубильников: решение зависит ТОЛЬКО от персоны
  (сторож — `McpToolsetStabilityTests`).
  Ключ `browser` — особый: инструменты браузера приходят не из нашего MCP-конфига, а двумя
  внешними каналами — плагином CLI `playwright@claude-plugins-official`
  (`mcp__plugin_playwright_playwright__*`; в профили провайдеров он разъехался синком
  `LlmProviderRegistry.SyncUserProfile`, копирующим `~/.claude/plugins`) и коннектором аккаунта
  claude.ai `microsoft/playwright-mcp`. Поэтому выключение закрывает оба: плагин гасится
  `enabledPlugins` в файле `--settings` хода (`ClaudeRuntimeSettings`), инструменты обоих —
  масками в `--disallowedTools` (`ClaudeSession.BrowserTools`). В песочнице `--settings`
  не передаётся вовсе, там работают только маски. Оба рычага действуют на ВЕСЬ процесс хода,
  поэтому решение берётся по персоне главной сессии: вызванный из неё файловый сабагент-консультант
  наследует её режим браузера, а не свой (то же ограничение, что у pmem-серверов).
- **@упоминания (флаг `persona-mentions`)**: надстройка над MCP персон — при включённом
  флаге и наличии других персон в контексте personas-server получает env `PERSONAS_MENTIONS=1`
  (регистрирует инструмент `persona_ask`) и `PERSONAS_SELF_ID`, а в промпт добавляется
  подсказка со списком «@handle — Роль (Имя)» (`BuildPersonasContext.MentionsHint`).
  `POST /api/personas/ask` — one-shot
  ответ персоны от её лица (слой `BuildPersonaPrompt` + recall памяти + выжимки
  Always-привязок + модель и effort персоны, `OneShotClaudeRunner`; таймаут
  `Persona:AskTimeoutMs`, дефолт 120с; после ответа консультация уходит в память
  персоны — `PersonaMemoryAutolearnService.LearnFromConsultation`, фокус не трогается).
  Анти-рекурсия по построению: one-shot без MCP, глубина делегирования 1. Фронт: автокомплит `@` в Composer
  ([MentionsDropdown.tsx](../../frontend/src/components/MentionsDropdown.tsx)). Handle персон
  транслитерируется из кириллицы (PersonaManager.Slugify).
- **Механики «Обсудить с командой»** (поверх @упоминаний): реестр и сборка текста хода —
  [teamMechanics.ts](../../frontend/src/features/team/teamMechanics.ts) (`buildTeamTurnText`),
  бэкенд и протокол не участвуют. Механики: дискуссия через @упоминания, workflow-скрипты
  с персонами в ролях (`/panel-of-experts`, `/review-consilium`, `/red-team`,
  `/team-implement` — participants/executors = handle персон) и `/oh-my-claudecode:*`
  (персоны туда подставляются хинтом OmcPersonaRouting); доступность механики гейтится
  наличием скилла (`requiredSkill`) и, если задан, фич-флагом (`featureFlag`).
  **Исключение — «Командная реализация»** (`implementMode`, флаг `team-implement-mode`):
  единственная механика без workflow-хода — она включает режим чата-штаба REST-вызовом
  (`PUT /chats/{id}/team-implement`), дальше работа идёт задачами на персон-исполнителей
  (см. [features.md](features.md#командная-реализация--режим-чата-флаг-team-implement-mode)).
  Прежний быстрый ход `/team-implement` остался под именем **«Командный спринт»** (id
  механики `implement` не менялся — по нему детектятся старые ходы в лентах). Старые серверные механики «Совещание» (P7) и
  «Конвейер пантеона» УДАЛЕНЫ вместе с DiscussTeamDialog/MeetingView/PipelineView;
  legacy `meeting_phase`/`pipeline_phase` в старых историях молча пропускаются
  (ChatHistoryService).
- **Контракт характера (P1) + дисциплина (P2)**: `Persona.Contract` (character/tone/mustDo/
  mustNot/outputFormat/speechExamples/instructions — слоты вместо единого текста; legacy
  `SystemPrompt` остаётся у персон без контракта; `instructions` — длинный регламент роли
  отдельной секцией «## Инструкция», в PersonaForm свёрнут при пустом). Единый сборщик
  промпта — [PersonaPromptBuilder.cs](../../backend/ClaudeHomeServer/Services/PersonaPromptBuilder.cs):
  идентичность + секции контракта + дисциплинарная обвязка по провайдеру модели секциями
  из model-веток OmO (Claude — краткость + прагматизм наименьшего изменения; DeepSeek —
  полный набор + самопроверка и намерение хода; GLM — калибровка пяти сбоев + outcome-first,
  без секции достоверности).
- **Память v2 (P3)**: скоринг взвешенной суммой ([PersonaMemoryScorer.cs](../../backend/ClaudeHomeServer/Services/PersonaMemoryScorer.cs)),
  reinforcement (Touch при recall) и **рабочий фокус** «что я сейчас делаю» (одна ячейка,
  в recall первым блоком; `GET/DELETE {id}/focus`). Autolearn выставляет salience и фокус;
  фоновая консолидация (LLM-merge дублей + вытеснение) — за флагом `persona-memory-consolidation`
  ([PersonaMemoryConsolidationService.cs](../../backend/ClaudeHomeServer/Services/PersonaMemoryConsolidationService.cs)).
- **Профили доступа (P6)**: `Persona.Access` — `full` | `readOnly` (смотрит и советует, ничего
  не меняет) | `custom` (свой список `DisallowedTools`); в disallowed-инструменты сессии их
  превращает [PersonaAccessPolicy.cs](../../backend/ClaudeHomeServer/Services/PersonaAccessPolicy.cs)
  (`BuildExtraDisallowed`, поверх ограничений `Tools`).
- **CLI-флаги по сессии (2.1.300)**: `--restricted` (CLI ≥ 2.1.248) для персон `readOnly` —
  fail-closed на стороне CLI: убирает встроенные инструменты запуска команд и `WebFetch`,
  держит файловые инструменты внутри рабочего каталога, отказывает `bypassPermissions`
  (встроенный `WebSearch` и ридер ссылок `web_read` не затронуты). Флаг входит в сигнатуру
  запуска (решение по сессии, не по ходу) и ставится в `ClaudeSession.RunTurnAsync`.
  `--permission-prompts none` **не ставим никому**, включая ходы без человека: их права решает
  сервер через `--permission-prompt-tool stdio` (`DecidePermissionAsync` разрешает исполнителям
  задач и автоматике), а этот флаг перекрывает канал — CLI сам отказывает во всём подтверждаемом,
  и исполнитель не может вызвать даже `tasks_complete`. Сторож — `ClaudeSessionRestrictedArgsTests`.
- **Персона-исполнитель задач**: `TaskItem.PersonaId` — задача выполняется силами Claude «от лица»
  персоны (её характер/модель/память). Инвариант `PersonaId != null ⇒ Assignee = Claude`
  (`TaskManager.NormalizePersonaAssignee` в Create/Update); `SpawnNextOccurrence` переносит
  `PersonaId` (регулярная задача не теряет исполнителя). Запуск — `TaskExecutionService` (сессия
  AcceptEdits с `personaId`, 6-секционный контракт `BuildPersonaPrompt`, уведомления от лица;
  деградация без персоны). Валидация — `TaskPersonaValidator` (персона владельца; проектная — только
  свой проект). **Три канала назначения** вокруг одного поля `personaId`: (1) UI — единый пикер
  «Исполнитель» ([ExecutorPicker.tsx](../../frontend/src/features/tasks/ExecutorPicker.tsx)) в форме и
  диалоге создания; (2) REST — `personaId` в POST/PUT задач + фильтр `GET /api/tasks?personaId=`;
  (3) MCP — `personaId` в `tasks_create`/`tasks_update` + `personas_list` для id (подсказка в
  промпте tasks-server при подключённом personas-server). Вкладка **«Задачи»** в студии персоны
  ([PersonaTasksPanel.tsx](../../frontend/src/features/personas/PersonaTasksPanel.tsx)) — отфильтрованный
  вид реальных задач (те же `TaskCard`), клик открывает задачу в её разделе (`openTaskInSection` →
  событие `cc-open-url`), кнопка «Поручить задачу» = `NewTaskDialog` с предзаполненным исполнителем;
  факт-чип «Задачи» на Обзоре. **Проактивность («пишет первой» по расписанию) удалена** — сценарий
  утреннего брифа покрывается регулярной задачей с персоной-исполнителем.
- **Групповой чат (флаг `persona-group-chats`)**: `Session.Participants` (2-4 id персон,
  первая — ведущая), `Session.PersonaId` = активный спикер. Создание —
  `SessionManager.CreateGroupChatAsync` (`POST /api/chats/group`; зона — по ведущей, как у
  CreatePersonaChatAsync), состав — `PUT /api/chats/{id}/participants` (спикер сохраняется,
  если остался, иначе ведущая). Роутинг хода — [GroupChatRouter.cs](../../backend/ClaudeHomeServer/Services/GroupChatRouter.cs)
  (первый @handle участника в тексте → спикер, остальные → AlsoMentioned; без упоминаний —
  текущий/ведущая) в `SendMessageAsync` до пересоздания процесса: `SwitchSpeaker` (общее ядро
  с SetPersona) + `speaker_changed` клиентам (разделитель «Теперь отвечает: …», рендер общий
  с companion_switched; в истории derive по смене personaId — `normalizeHistory`).
  Промпт спикера получает групповую надстройку (`BuildGroupChatHint`: участники + «говори
  только за себя, остальных спрашивай persona_ask»), mentions-режим MCP персон в группе
  включён всегда (независимо от `persona-mentions`), MentionsHint — по участникам.
  UI: мультивыбор «Групповой чат…» в CompanionSelector (чекбоксы 2-4, метка «ведущая»,
  предупреждение про разных провайдеров), стек аватаров в ChatHeaderBar (активный — с
  цветным кольцом), участники первыми в @автокомплите.
- **Долгая память** (типизация 2026 semantic/episodic/procedural):
  [PersonaMemoryService.cs](../../backend/ClaudeHomeServer/Services/PersonaMemoryService.cs) — записи в
  `data/persona-memory.json` (источник правды) + семантический слой в Dify-датасет
  `{username}:persona:{handle}` (дифф по хешам, дебаунс 15с; без Dify — полнотекст-fallback).
  Retrieval со скорингом `relevance × recency(полураспад 30д) × typeWeight(0.6/0.3/0.1) × salience`.
  Auto-recall в системный промпт каждого хода (`BuildPersonaRecallProvider`, независим от заметок).
- **MCP**: [mcp/memory-server/index.js](../../mcp/memory-server/index.js) (без зависимостей) —
  memory_remember/search/list/forget; подключение как tasks/notes (env `MEMORY_API_URL/TOKEN/PERSONA_ID`
  в `BuildTurnMcpConfig` + подсказка в промпт). Явный write-path: персона сама решает, что запомнить.
- **MCP персон**: [mcp/personas-server/index.js](../../mcp/personas-server/index.js) (без зависимостей) —
  personas_list/get/create/update/delete/generate_avatar (CRUD персон из любого чата; создание
  глобальных и проектных — дефолтный projectId из сессии). Подключение как tasks/notes
  (env `PERSONAS_API_URL/TOKEN/PROJECT_ID` в `BuildTurnMcpConfig` + подсказка в промпт), но только
  при включённом у владельца флаге `personas` (`SessionManager.BuildPersonasContext`).
  generate_avatar = avatar/generate `{count:1}` + select первого кандидата.
  personas_automation_list/create/update/delete/test — CRUD правил проактивности (тонкая
  обёртка над `/api/personas/{id}/automation*`, без доп. флага и без самоограничений: персона
  может настраивать проактивность любой персоне, включая себя); значения enum триггера/веса
  действия — camelCase (`gitCommit`/`taskStatus`/`gate`/`work`, см. `JsonStringEnumConverter` в Program.cs).
  Живая ветка — http-тулсет `PersonasToolset` поверх `PersonasCrudService` (index.js заморожен).
  **Голос персоны агентом**: `voice` + `voiceRole` у `personas_create`/`personas_update`. Ключи голосов
  с их амплуа перечислены прямо в описании параметра `voice` (из `TtsVoiceCatalog`, статично —
  `tools/list` от хода не зависит; голоса LiveTTS — с пометкой `livetts:` и оговоркой «дороже и без
  темпа, сам их не предлагай»). Валидация — одна копия `PersonasCrudService.VoiceError`, общая с
  `PUT /voice`; отказ называет допустимые голоса/амплуа и проверяется ДО любых правок персоны.
  `voice: ""` — сброс; один `voiceRole` в update — амплуа текущего голоса; темп человека сохраняется.
  **Автоподбор при создании**: `CreatePersonaRequest.Voice` не передан → после создания (последним
  шагом) `TryAutoVoiceAsync` → `PickVoiceAsync` (только голоса general); best-effort: сбой или `none`
  оставляют персону без голоса. MCP дописывает в ответ отметку ТОЛЬКО когда подбор запускался, и
  различает исходы: сбой/мусор — «подобрать не удалось», честный `none` — «подходящего не нашлось».
  Пустой объект `Voice` (в MCP — `voice: ""` или один `voiceRole`) — без подбора и без отметки.
  Форма персоны при создании различает три состояния пикера (`voicePayload.ts`): голос выбран — едет
  в `create`; явно выбран пункт «Голос по умолчанию» (или «Сбросить») — пустой объект, подбора нет;
  пикер не трогали — поле не шлётся, подбирает сервер (правка по-прежнему через `PUT /voice`).
  stdio-ветка отката (`mcp/personas-server/index.js`) несёт те же `voice`/`voiceRole` и текст
  `personas_set_default`, но исход автоподбора модели не сообщает (REST его не отдаёт), а голос в
  update пишет `PUT /voice` до остальных полей; наличие параметров в обеих ветках сторожит
  `PersonasToolsetParityTests`.
  **`personas_set_default` вне онбординга**: обычный чат назначает только руководителя СВОЕГО проекта
  (`PersonaZone.IsProjectTeam(persona, session.ProjectId)`); личный дефолт владельца и руководитель
  чужого проекта — отказ (личный дефолт меняется в онбординге или настройках: он решает, кто отвечает
  во всех чатах вне проектов). Делегированный ход (исполнитель задачи) отсекает `DelegatedTurnGate`.
- **Аватар**: инициалы+цвет (палитра `AGENT_COLORS`) базой; фото-генерация через fal.ai —
  [FalImageService.cs](../../backend/ClaudeHomeServer/Services/FalImageService.cs) (`Fal:ApiKey`, модель
  `Fal:ImageModel`, дефолт `fal-ai/flux/schnell`; для фото-аватаров задают `flux/dev`). Генерация
  возвращает 1-4 **кандидата** (`POST {id}/avatar/generate` {prompt?,count?} → candidates во временную
  папку, аватар НЕ меняется), пользователь выбирает (`POST {id}/avatar/select`), отдача — `GET {id}/avatar`
  (access_token в query для `<img>`). Плюс **загрузка своего фото** с кропом и зумом
  (`POST {id}/avatar/upload` — original + cropped + параметры кропа; валидация по magic bytes)
  и перекроп сохранённого оригинала без перезагрузки файла (`POST {id}/avatar/recrop`,
  `GET {id}/avatar/original`).
- **Авто-память** (флаг `persona-memory-autolearn`): [PersonaMemoryAutolearnService.cs](../../backend/ClaudeHomeServer/Services/PersonaMemoryAutolearnService.cs) —
  IHostedService на `SessionManager.OnSessionMessage`; по завершении хода персонной сессии one-shot
  извлекает факты (semantic) и итог (episodic) из транскрипта и сохраняет в память (дедуп в `Remember`).
- **Фронт**: [features/personas/](../../frontend/src/features/personas/) — PersonasPage (глобальный раздел,
  только `scope=global`): сайдбар PersonaList | центр «Студия-профиль»; редактор
  [PersonaForm.tsx](../../frontend/src/features/personas/PersonaForm.tsx) — одна колонка 680 в стиле
  TaskEditForm: hero-аватар 80 (инлайн-генерация 4 кандидатов + цвет), безрамочная serif-«Роль»,
  Характер во всю ширину (липкая панель пресетов + ✨Сгенерировать/✨Улучшить с уточняющим
  промптом-поповером, autoGrow без скролла), Поведение (модель/усилие/зона/приветствие),
  Память-summary (счётчики + «Открыть память»); действия — в [PersonaToolbar.tsx](../../frontend/src/features/personas/PersonaToolbar.tsx)
  (общий Toolbar: Профиль|Память, Поговорить, ⋯-меню с Удалить, Сохранить + dirty-индикатор).
  В проекте — вкладка «Команда» (`leftTab='agents'` WorkspacePage): список в сайдбаре
  ([ProjectPersonasPanel.tsx](../../frontend/src/features/personas/ProjectPersonasPanel.tsx)), форма — в
  контентной зоне. Идентификация в чатах: плашки ChatList/SessionList (аватар+«Роль (Имя)»+цвет),
  агент в тулбаре чата (ChatHeaderBar: аватар+роль/имя+зона+полоса цвета), аватар у реплик
  (PersonaContext→ChatItemView), приветствие (PersonaGreeting). Запуск чата: «Поговорить» из
  студии, [CompanionSelector](../../frontend/src/components/CompanionSelector.tsx) в композере пустого чата
  (группы «Команда проекта»/«Глобальные»), пилюли «Поговорить с…» в empty state (в проекте
  команда сразу, глобальные за «+N ещё»). Стор [lib/personas.ts](../../frontend/src/lib/personas.ts)
  (realtime personas_changed; `personaLabel`/`personaTitleLines` — единый формат «Роль (Имя)»).
- **Ассистент по умолчанию и знакомство** (работает у всех, флага нет): при первом
  входе система сама заводит человеку обычную персону «Ассистент» (роль «Личный помощник»,
  Coordinator + Full + `personas-manage` + автопривязки, аватар-инициалы) и делает её
  дефолтной — правило «новый чат человека всегда с персоной» не нарушается ни на секунду.
  Полноэкранных гейтов первого входа и открытия проекта нет; вместо них тихое приглашение
  в трёх местах (карточка в разделе «Персоны», точка `ui/IntroDot` у аватара ассистента,
  строка в настройках проекта), которое гаснет, когда человек законно обзавёлся своим
  ассистентом — прошёл знакомство, доработал заготовку руками, назначил дефолтом другую
  персону или удалил её. Знакомство — та же сессия `OnboardingKind`, но она **дорабатывает**
  заготовку (`personas_update` + `personas_generate_avatar`, финал `personas_set_default`),
  а не создаёт вторую персону. Инвариант: провижн (`DefaultAssistantProvisioner.EnsureAsync`)
  вызывается только на записях и **никогда** в `GET /api/auth/me`. Подробности —
  [onboarding-intro.md](onboarding-intro.md).
- **Флаги**: `personas` (раздел + чат + память + аватар + персона-исполнитель задач + вкладка
  «Задачи»), `persona-memory-autolearn` (авто-извлечение фактов из диалога),
  `persona-memory-consolidation` (фоновая уборка памяти), `persona-mentions`
  (@упоминания + persona_ask + «Обсудить с командой»), `persona-group-chats` (групповые чаты).

- **Режим прав нового чата** — по умолчанию `acceptEdits` для ЛЮБОГО нового чата (с персоной и без), а не `auto`: единственная точка — `ClaudeModeExtensions.ForNewChat` (Core), её зовут REST создания чата/группы/чата персоны и MCP `chats_create`; явно переданный режим уважается, а стандартные кнопки нового чата в UI (`SessionList`, `WorkspacePage`) режим не передают — применяется серверное умолчание AcceptEdits. Причина отказа от `auto`: «Авто» отправляет каждый вызов инструмента на серверный классификатор CLI (10–120 с), а встроенные MCP наш обработчик разрешений и так пропускает (замер 20–22.10: `tasks_create` 35 с против 0 с). Такие чаты работают автономно: `DecidePermissionAsync` авто-разрешает инструменты без карточек согласия, кроме deny-правил проекта, `ExtraDisallowedTools` и ограничений персоны (`Persona.Tools`, `Access`); карточка остаётся у `Default`/`Plan`. Существующие чаты не мигрируют — режим выбирает человек переключателем у поля ввода.

## Персоны в общем проекте (волна 3, 2026-11)

Разрез — [shared-projects-personas-cut-2026-11.md](../research/shared-projects-personas-cut-2026-11.md)
(матрица §2, инварианты И-1…И-8). Проектные персоны едины: видны всем участникам, права решает
право на проект, а не владение. Личные (глобальные, сферные) персоны — только владельца,
участнику не видны нигде, 404 как несуществующие.

- **Одна точка «персона → область».** `IProjectAccess.ResolvePersona(caller, personaId, right)`
  ([IProjectAccess.cs](../../backend/ClaudeHomeServer.Core/Services/Access/IProjectAccess.cs):29, реализация
  [ProjectAccessService.cs](../../backend/ClaudeHomeServer/Services/ProjectAccessService.cs):49): проектная
  персона — через доступ к её проекту, личная — только по владению (fail-closed). REST-действия
  с `{id}` размечены `[ProjectScope(From = Persona, Right = …)]`
  ([ProjectScopeAttribute.cs](../../backend/ClaudeHomeServer.Core/Services/Access/ProjectScopeAttribute.cs):23, :92);
  инлайновый `Get(id, UserId)` в контроллерах запрещён сторожем `PersonaScopeGuardTests`
  (его слепые места — разрез §5 п.2).
- **Матрица прав** — разрез §2; держится существующим `ProjectRight` и матрицей ролей
  `ProjectAccess.RoleHasRight` ([ProjectAccess.cs](../../backend/ClaudeHomeServer.Core/Services/Access/ProjectAccess.cs):91-98):
  видеть персону, её аватар, привязки, память, чаты — `Read` (все роли); новый чат с персоной —
  `RunTurn` (владелец и редактор; `POST {id}/chats` гейтится этим правом,
  [PersonasController.cs](../../backend/ClaudeHomeServer/Controllers/PersonasController.cs):463-465, `CreateChat`);
  правка карточки, память, привязки, создание проектной персоны — `Configure` (только владелец, решение Андрея 12.11:
  редактор персону только смотрит и разговаривает с ней; автоматическая память из его чатов пополняется);
  удаление, руководитель проекта, поля модели/зоны/доступа, автоматика, MCP- и плагин-привязки,
  `to-note`/`from-note` — `Configure` (только владелец). Новый чат читателю — 403: персону он видит,
  права хода нет.
- **Ключ — арендатор, автор — вызывающий.** После резолва все вызовы хранилищ (`PersonaManager`,
  память, привязки, `SessionManager`) идут с `scope.TenantOwnerId`, `CallerUserId` — только
  в автора: `POST {id}/chats` → `CreatePersonaChatAsync(T, …, createdByUserId: caller)`
  ([PersonasController.cs](../../backend/ClaudeHomeServer/Controllers/PersonasController.cs):454-455);
  допуск персоны задаче — `TaskPersonaGate`
  ([TasksController.cs](../../backend/ClaudeHomeServer/Controllers/TasksController.cs):1847-1859).
  Проектную персону создаёт только владелец (`Configure`), `OwnerId` у неё — арендатор; `Scope/ProjectId` правка не меняет (И-7).
- **Рассылка.** `personas_changed` проектной персоны идёт группе проекта и её владельцу
  ([PersonasController.cs](../../backend/ClaudeHomeServer/Controllers/PersonasController.cs):101-108,
  [PersonasCrudService.cs](../../backend/ClaudeHomeServer/Services/PersonasCrudService.cs):63-71);
  личной персоны — только владельцу, как прежде (И-8). Стор `lib/personas.ts` подписан только на
  свою группу `user_{userId}` ([personas.ts](../../frontend/src/lib/personas.ts):26-29, :49),
  поэтому событие владельцу доходит всегда; событие проектной персоны в группу проекта он слышит
  только там, где страница вступила в группу проекта, — пока открыт проект
  ([WorkspacePage.tsx](../../frontend/src/pages/WorkspacePage.tsx):1883), на стене чатов для
  проектов, чьи чаты на ней есть ([wallStore.ts](../../frontend/src/features/wall/wallStore.ts):131),
  пока жива секция состава ([MembersSection.tsx](../../frontend/src/features/projects/members/MembersSection.tsx):87);
  там он перечитывает список без перезагрузки страницы. Вне этих страниц правка проектной персоны
  другим участником не видна до следующего перечитывания списка.
- **Рамка S2a-8.** Глобальная персона не бывает собеседником чата общего проекта:
  `SessionManager.EnsurePersonasVisibleInFrame`
  ([SessionManager.cs](../../backend/ClaudeHomeServer/Services/SessionManager.cs):5315-5324), отказ —
  400 `global_persona_in_shared` (:5296-5299). Точки входа: создание чата с персоной, групповой чат,
  смена собеседника, продолжение чата, MCP `chats_create`. Участнику без руководителя проекта —
  400 `no_project_persona` ([SessionsController.cs](../../backend/ClaudeHomeServer/Controllers/SessionsController.cs):208),
  провижн личного ассистента не запускается. Хвост: исполнитель задачи и онбординг проекта
  рамку обходят (разрез §3.2, строка «хвост»).

## Четыре оси наследования настроек персоны

Настройки персоны наследуются по четырём осям, и у каждой — своя единственная точка правды
(разрез 2, [ai-fabrika-workflow-2-cut-2026-11.md](../research/ai-fabrika-workflow-2-cut-2026-11.md),
«Риск второй системы наследования»):

| Ось | Семантика | Точка правды |
|---|---|---|
| Права | группа целиком, флаг `InheritsAccess` | `PersonaManager.Hydrate` |
| Модели | пустая ячейка = как у специальности | `ModelAssignmentResolver` → `UserModelTierResolver.ModelFor` |
| Skill-умения | наследуются, гасятся привязкой `Mode=Off` | `PersonaBindingsService` |
| Секции промпта | попараметрно, `null` = как у слоя ниже | `PromptSectionOverlay.Apply` (один читатель слоя — `PromptSectionsContributor`, сторож [PersonaPromptSectionsGuardTests](../../backend/ClaudeHomeServer.Guards.Tests/Services/PersonaPromptSectionsGuardTests.cs)) |

Новая ось не заводит пятую семантику: «Секции промпта» повторяют уже существующую попараметрную
схему наследования специальности (код → админ → персона), а не изобретает свою; разные семантики
у разных осей — осознанное решение разреза 1.

## Облегчённый контекст (`Persona.LightContext`)

Опция персоны (вкл/выкл, `null` = решение не принято, читается как выкл): краткая карта вместо полного CLAUDE.md, урезанные инструменты и набор MCP, хвостовой recall. У чата с персоной вне локальной модели режим решает она: выкл → полный контекст, вкл → профиль провайдера модели, а у модели без своего (Opus/Sonnet) — общая секция `LightProfile`. **На локальной модели (`IsLocal`) со своим профилем опция не действует: профиль применяется всегда** — ход уезжает на локальную модель мимо воли человека (фолбэк, смена модели чата, слабый слот), а полный контекст в её окно не влезает и стоит 7 % времени прода (замер 19.11). Решение и потери профиля — [ADR-042](../adr/ADR-042-local-model-light-profile-always.md). Профиль резолвится единой точкой `LlmProviderRegistry.LightProfileFor` — подробности и инварианты в [llm-providers.md](llm-providers.md#bareмode-короткая-карта-вместо-полной-claudemd). Новый чат человека всегда с персоной, поэтому провайдерный профиль без персоны работает лишь у исполнителей задач без персоны. Смена опции меняет сигнатуру запуска CLI — открытые чаты персоны перезапускаются.

## Агенты (.claude/agents/)

Персоны-консультанты владельца едут в **per-run JSON-файле `--agents`** (CLI ≥ 2.1.281
принимает путь к JSON при `-p`): файл во временной папке запуска (как MCP-конфиг хода),
содержимое детерминировано по сессии (владелец + персоны + их настройки), имя файла —
хэш содержимого, поэтому путь входит в сигнатуру запуска (правка персоны → новый путь →
штатный перезапуск процесса). Для BareMode-сессий в определения ставится `omitClaudeMd`
(аналог BareMode для сабагента: CLAUDE.md проекта не грузится — в консультанта тоже).
Локальные проекты (ADR-016): файл доезжает на устройство в составе spawn
(`RemoteProcessRunner.FileArgFlags`).

**Откат** — файловый синк `.claude/agents/*.md` (`Persona:AgentFiles=true`): тогда
`PersonaAgentFileSync` пишет per-user .md-файлы в `.claude/agents/` (в .gitignore,
между машинами конфликтуют). Разовая миграция `MigrateLegacyAgentFiles` (маркер
`agents-json-migration-v1.done`) не трогает старые файлы.

**Последствие для владельца:** кто пользовался персонами-агентами в своём терминальном
Claude Code внутри проекта, после миграции на JSON их там не увидит (файлы `.claude/agents/*.md`
перестают обновляться); возврат — `Persona:AgentFiles=true`.

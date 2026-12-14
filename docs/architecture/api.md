# REST API

> Справочник эндпоинтов. Актуальный источник правды — контроллеры в
> [backend/ClaudeHomeServer/Controllers/](../../backend/ClaudeHomeServer/Controllers/);
> при расхождении верить коду и чинить этот файл.

Все эндпоинты (кроме `/api/auth/login`) и SignalR-хаб защищены `[Authorize]` —
схема **JWT Bearer**. Вход дополнительно под rate-limit (политика `auth-login`,
ключ `Auth:LoginRateLimit`, по умолчанию 10/мин, партиция по адресу клиента).
См. [remote-access.md](../operations/remote-access.md).

```
POST /api/auth/login            { username, password } → { token, expiresAt, username, displayName } | 400 | 401 | 429
GET/POST/PUT/DELETE /api/projects
GET/POST/DELETE     /api/projects/{id}/sessions       POST body: { mode, name?, resumeSessionId?, model?, private? }
    private=true — чат приватный с рождения (виден только автору); не общий проект → 409 { code: "not_shared_project" }, чат не создаётся
PUT                 /api/projects/{id}/sessions/{sid} body: { name?, model? } → обновлённая сессия
GET                 /api/projects/{id}/sessions/{sid}/history  ?limit=&before=  → [msg…] | { messages, hasMore, cursor }
    без параметров — полный плоский массив (прежний контракт); с limit и/или before — страница:
    tail (последние limit, дефолт 100) + hasMore + cursor (индекс старейшего в пачке; null на конце).
    before — индекс, ДО которого (эксклюзивно) отдать сообщения; несуществующий → 400.
POST                /api/sessions/{sid}/messages      { text, wait?, timeoutSec?, deliver?, preempt? } → { status: completed | running | queued | queue_full | busy | steered } | 400 | 404 | 409 | 429
    отправка сообщения в живой чат (канал агентов chats_send и UI; разрез 92e77822). Режим доставки —
    deliver (steer|queue|preempt) или legacy preempt (true→прерывание, false→очередь — прежняя семантика);
    оба сразу или неизвестное значение deliver → 400 до вызова сервиса, без побочных эффектов.
    Ни одного параметра: вызывающий — живой агентский ход и флаг mid-turn-steering владельца ЦЕЛИ включён
    → steer, иначе прежний preempt (дефолт резолвит SessionMessagingService, вызывающий его не дублирует).
    steered — принято в текущий ход без прерывания: отдельного ответа нет, wait=turn чужой текущий ход
    не ждёт, ретраить не нужно; result хода получателя остаётся одним у существующего ожидателя.
    steered дополняет текущий awaited-ход (запущенный этим эндпоинтом/chats_send, с живым ожидателем)
    либо, при включённом флаге mid-turn-steering владельца цели, обычный auto-ход исполнителя задачи
    (запущенный tasks_run_executor); явный deliver=steer работает в awaited-ходе и при флаге OFF
    (флаг решает дефолт и допуск auto-хода). При Waiting, ином ходе, гейте или неподдержке — queued:
    это принято, повторно не отправляй.
GET                 /api/projects/{id}/files          ?path=
GET                 /api/projects/{id}/files/search   ?q=
GET/PUT             /api/projects/{id}/files/content  ?path=  → { content, isBinary, isImage, base64?, ... }
GET                 /api/projects/{id}/files/diff     ?path=  → { diff }
POST                /api/projects/{id}/files/changed-by  { paths[] } → { files: { <path>: [{sessionId,name,external}] } }
    для присланных путей — какие ЕЩЁ чаты проекта их меняли (панель «Изменения»); ключи ответа — ровно строки paths;
    external=true — файл менялся чатом только вне заявленного хода (в бейдж не идёт, в фильтр «только файлы чата» идёт)
POST                /api/projects/{id}/files/revert   { path }
POST                /api/projects/{id}/files/create   { path }
POST                /api/projects/{id}/files/mkdir    { path }
POST                /api/projects/{id}/files/rename   { oldPath, newPath }
DELETE              /api/projects/{id}/files          ?path=
GET                 /api/projects/{id}/docs                   → индекс документации (область: файлы корня + папки, дефолт README.md + docs/**)
GET                 /api/projects/{id}/docs/doc       ?path=  → { content, links, backlinks } | 404 вне области
GET                 /api/projects/{id}/docs/search    ?q=     → совпадения с фрагментами
GET                 /api/projects/{id}/docs/scope             → { selected{folders,rootFiles,types}, folderCandidates[], rootFileCandidates[], typeGroups[], defaults{} }
PUT                 /api/projects/{id}/docs/scope     { folders, rootFiles, types } → та же форма (у каждой оси null — дефолт, [] — «ничего отсюда»)
POST                /api/projects/{id}/preset         { presetKey } → { created[], skipped[{path,reason}] } | 400 | 404 | 409  (каркас знакомства v2: ключ каталога или "none"=отказ; 400 — пустой/неизвестный ключ, 404 — чужой проект или флаг выключен, 409 — уже применён/отклонён/проект до фичи)
GET                 /api/home/summary                 ?recent=    → { active[], recent[] }  (дашборд «Домой»: сессии по всем проектам + чаты, с именами проектов)
GET                 /api/history/days                 ?sinceDays= → [{ date, commitCount, cached }]  (по всем проектам, без LLM)
GET                 /api/history/day/{date}                       → { date, items[] }  (продуктовая AI-сводка дня, кеш)
GET                 /api/history/new-count            ?since=iso  → { count } (новые коммиты во всех проектах после даты; для бейджа)
GET                 /api/feature-flags                → { definitions[], values{} }  (реестр + эффективные значения юзера)
PUT                 /api/feature-flags/{key}          { enabled } → { values{} }      (override per-user; ключ валидируется по каталогу)
PUT                 /api/users/{id}/child-mode        { enabled } → { profile, tutorPersonaId }  (галка «детский режим»; только admin; раздел «Детский режим: окно настроек»)
GET                 /api/subsystem-modules            → { items[{ id, remoteUrl, exposedModule }] }  (MF-remote подсистем; remoteUrl с ?v={хеш remoteEntry.js на диске} — меняется с каждой сборкой модуля, сам remoteEntry.js отдаётся no-cache, /{имя}-remote/assets/** — immutable)
GET                 /api/modules                      → { items[] }  (внешние YARP-модули; remoteEntry с ?v= — хеш файла из нашей статики, иначе версия манифеста)
PUT                 /api/auth/timezone                { timeZone }  (IANA-зона устройства — для напоминаний)
GET                 /api/tasks                        ?from=&to=&q=&status=&priority=&assignee=&projectId=&personal=&personaId=&doneDays=  (все задачи владельца с фильтрами; personaId — поручения персоне; doneDays=N — закрытые только за N дней по CompletedAt, 0 — без закрытых, не задан — все)
POST                /api/tasks/{id}/execute           → Task  (запуск Claude-исполнителя; personaId у задачи → от лица персоны)
POST                /api/tasks/features/{id}/merge    { tail? }  → Task  (мерж фичи: создаёт role=merge с DevopsExecutor и запускает; идемпотентен — возвращает открытую merge-задачу. 409: final_stale — финал устарел, со списком staleRequirements[]; tail_decision_required — нужно решение о закрытом хвосте (tail: "withdraw"|"keep", tailSteps); tail_withdraw_not_applied — часть шагов перестала быть закрытым хвостом, tailSteps)
GET                 /api/push/vapid-public-key        → { publicKey }
POST                /api/push/subscribe|unsubscribe   { endpoint, p256dh?, auth? }  (web-push подписки устройств)
GET/POST/PUT/DELETE /api/personas                     (CRUD персон; ?scope=context&projectId= — доступные в контексте)  [флаг personas]
GET                 /api/personas/pantheon             → { templates[] } (каталог пантеона OmO + connectedPersonaId)
POST                /api/personas/pantheon/connect     { keys? } → Persona[]  (идемпотентно подключить команду глобально)
GET/POST            /api/personas/{id}/chats          POST body { mode?, resumeSessionId?, name?, projectId?, private? } → Session (чат от лица персоны; projectId — контекст проекта: глобальная персона получает чат В нём)
    private=true — чат приватный с рождения (проектная персона — её проект, иначе projectId); не общий проект → 409 { code: "not_shared_project" }, чат не создаётся
GET/POST            /api/personas/{id}/memory         ?type=  / body { type, text, tags? } → записи памяти
GET                 /api/personas/{id}/memory/search  ?q=&topK=  → hits (relevance×recency×type)
DELETE              /api/personas/{id}/memory/{entryId}
GET                 /api/image-generation              → { providers[], places[] }
    настройка генератора картинок инстанса ПО МЕСТАМ; читает любой авторизованный.
    providers[] = { key, displayName, enabled, models[{id,displayName,description}] }
    places[] = { key (project-icon|persona-avatar), title, provider (режим auto|fal|glif),
                 activeProvider (кто пойдёт следующим запросом; null — генерация недоступна),
                 enabled, model (эффективная у активного), models{ключ провайдера: эффективная модель} }
PUT                 /api/image-generation              { places: {"<место>": { provider?, models? }} } → та же форма | 400 | 403 (не admin)
    патч-семантика: поле не прислали — оставить, "" — сброс к слою ниже; места вне places не трогаются.
    Валидация всех мест до применения (иначе запрос сохранился бы наполовину). 400 — пустой places,
    неизвестное место, неизвестный провайдер, ненастроенный провайдер при ЯВНОМ выборе
    (фолбэка у него нет), неизвестная модель провайдера
GET                 /api/projects/icon/caps            → { generate, provider, providerName, model }  (доступна ли генерация и чем нарисуют)
POST                /api/projects/{id}/icon/generate   { prompt?, count? } → { candidates: [файл…] } | 400 | 404 | 502
POST                /api/projects/icon/generate-preview { name?, prompt?, count? } → { candidates: [{ dataUrl }] } | 400 | 502
    кандидаты до создания проекта — инлайн data-url, на диск ничего не пишется (заявку ставить не на что)
GET                 /api/personas/avatar/caps          → { generate, provider, providerName, model }
POST                /api/personas/{id}/avatar/generate { prompt?, count? } → { candidates: [файл…] } | 400 | 404 | 502
    count 1..4 (дефолт 4); 400 — генерация не настроена (у {id}-ручек заодно ставится заявка догоняющей
    генерации), 502 — провайдер не вернул картинок. Провайдера и модель выбирает роутер по настройке
    /api/image-generation; аватар/иконка НЕ меняются до выбора кандидата (…/select)
GET                 /api/personas/{id}/avatar          → картинка (access_token в query для <img>)
POST                /api/personas/ask                  { handle, question, context? } → { handle, name, role, answer }
                                                       (one-shot ответ персоны от её лица; флаг persona-mentions; дёргается MCP personas-server)
POST                /api/chats/group                   { personaIds[], mode?, name? } → Session  (групповой чат, флаг persona-group-chats)
PUT                 /api/chats/{id}/participants       { personaIds[] } → Session  (состав группы; спикер сохраняется, иначе ведущая)
PUT                 /api/chats/{id}/loop               { enabled } → Session  (цикл «до готово», флаг work-loop; работает и для проектных сессий)
PUT                 /api/chats/{id}/read               → 204  (отметка прочтения: Session.lastReadAt, синк непрочитанности между устройствами; не двигает updatedAt; работает и для проектных сессий)
GET                 /api/chats/search                  ?q=&projectId=&global=&archived=exclude|include|only&limit=1..50&cursor=
    → { items[{ chat, projectName, match{ kind, messageIndex, timestamp, parts[{text,match}] } | null }],
        nextCursor, complete, indexState, contentSearched }   (поиск по названию и содержимому чатов; [Authorize],
    владелец — только JWT sub, Cache-Control: no-store; scope: projectId | global=true | личное по умолчанию;
    projectId+global → 400 invalid_query, кривой cursor → 400 cursor_mismatch, чужой projectId → 404,
    перегрузка → 429 + Retry-After, SQL недоступен/подсистема выключена → 503 search_unavailable;
    rate-limit `chat-search`: 120/мин и ≤2 одновременно на sub, таймаут 2 с)
GET                 /api/watchdogs                     → { sessions[], projects[] }  (id чатов и проектов владельца с АКТИВНЫМИ сторожами; смена состава приходит событием watchdogs_changed)
PUT/DELETE          /api/admin/local-actions/{key}     { enabled } → { key, enabled, source }  (маршрут фонового действия локаль/claude; только admin; DELETE — сброс к конфигу/дефолту)
GET                 /api/admin/backup                  → { enabled, effectivePath, secretsPath, intervalHours, lastSuccessAt, lastError, recent[3] }  (только admin; настройки правятся в конфиге, не отсюда)
POST                /api/admin/backup/run              → { file, createdAt, summary }  (ручной снимок; только admin. Восстановление — не через API: exe --restore или меню трея)
GET/POST/DELETE     /api/knowledge                     (базы знаний Dify: список релевантных + CRUD; раздел «Знания»)
GET                 /api/knowledge/{id}                → база знаний + документы
POST                /api/knowledge                     { title, description?, visibility: personal|public } → { id, title, visibility }
DELETE              /api/knowledge/{id}                → 204 (только deletable — самостоятельные/публичные; 403 для привязанных)
POST                /api/knowledge/{id}/documents      { name, text } → документ (текст)
POST                /api/knowledge/{id}/documents/file (multipart file) → документ (файл)
DELETE              /api/knowledge/{id}/documents/{docId}  → 204
GET                 /api/knowledge/{id}/search?q=&topK=&method=semantic|fulltext → { items[] }
```

Эффективные значения флагов также возвращаются в `GET /api/auth/me` (поле `featureFlags`),
чтобы фронт получал их тем же запросом, что и при старте. Подробнее — раздел «Фич-флаги»
в [CLAUDE.md](../../CLAUDE.md).

## Модели и усилие в DTO

`GET /api/models/preview?place=&personaId=&specialty=&tier=&sessionId=&taskId=` →
`{ model, source, tier, tierOrigin, preset, chain, effort, effortSource, effortApplied, frozen, subagentChip }`
(`ModelsController.Preview`):

- `effort` — сырое усилие из шкалы `low/medium/high/xhigh/max`: выигравшая ячейка по правилу
  Р1 либо `Persona.Effort` (ADR-007 §2);
- `effortSource` — откуда оно: `persona-cell` | `specialty-cell` | `persona-effort` | `null`
  (усилие не задано);
- `effortApplied` — что реально уедет в `--effort`: та же подгонка
  `LlmProviderRegistry.EffortFor` для `model` (в превью чата для замороженного
  `Session.Effort` источник `null`, значение — факт сессии).

Поля усилия в DTO персон и специальностей (те же три имени, значения по шкале выше):

- персона (`POST`/`PUT /api/personas`): `effortStrong` | `effortMedium` | `effortWeak` —
  в обновлении `null` — не менять, `""` — очистить (устаревший запрос без полей усилие
  не затирает); значение без учёта регистра, нормализуется в нижний;
- специальность (`GET`/`PUT /api/specialties/settings`, `PUT .../settings/global`): те же
  `effortStrong` | `effortMedium` | `effortWeak` в записи `SpecialtyTemplateSettings`; слой
  пишется целиком, поэтому `null`/`""` в ячейке — «ячейка не задана» (наследование вниз).

## Редактор картинок (модуль `imageeditor`)

Ручки модуля [ClaudeHomeServer.ImageEditor](../../backend/ClaudeHomeServer.ImageEditor/CLAUDE.md),
решения — [ADR-019](../adr/ADR-019-image-editor-v3-in-chat.md). Гейт у всех один: проект
чужой — `404`; модуль выключен конфигом — ручек нет (`404`).
Ошибки — `{ error, code }`.

```
GET                 /api/projects/{id}/image-editor/catalog              → поставщики, модели, caps
POST                /api/projects/{id}/image-editor/quote                → котировка (цена или время и очередь)
POST                /api/projects/{id}/image-editor/jobs                 multipart; sessionId? + threadId? [+ versionId?] — запуск в нить чата
                                                                         от версии (нет — текущая; чужая — 404 version_not_found) → 202 задача
GET/DELETE          /api/projects/{id}/image-editor/jobs/{jobId}         → задача / отмена
GET                 /api/projects/{id}/image-editor/jobs/{jobId}/variants/{n}  → картинка варианта
POST                /api/projects/{id}/image-editor/save                 { …, sessionId?, threadId? } → файл; занятое имя — 409 name_taken + suggestion
GET                 /api/projects/{id}/image-editor/save/check           → свободно ли имя
POST                /api/projects/{id}/image-editor/transform            правка без ИИ → шаг; нет растра — 503 raster_unavailable
GET                 /api/projects/{id}/image-editor/steps/{stepId}       → картинка шага
GET/POST/PUT/DELETE /api/projects/{id}/image-editor/characters[/{slug}]  персонажи проекта; фото — …/characters/{slug}/photos/{file}
GET/PUT             /api/projects/{id}/image-editor/prefs                { provider, model, count, matchSourceSize, characterSlug } —
                                                                         выбор в полосе «Картинки» проекта (нет — null, null, 2, true, null);
                                                                         удалённый персонаж читается как null; PUT → image_prefs_changed
```

**Нити чата** (`ThreadsController`, база `/api/projects/{id}/image-editor/sessions/{sid}/threads`).
Чужой, несуществующий и чат другого проекта неотличимы — `404 chat_not_found`; нить не этого чата —
`404 thread_not_found`. Каждая мутация несёт `revision`, от которой считал клиент: устарела —
`409 revision_conflict` с актуальным `state`. Ответ любой мутации — полное состояние, как у `GET`.
Смена фокуса `sessions.json` не пишет и `updatedAt` чата не двигает.

```
GET                 …/threads                          → { focus, revision, threads[] }
POST                …/threads                          { file? | draftFolder?, revision } — взять картинку в работу
                                                       (ровно одно; нить по файлу уже есть — фокус на неё)
PUT                 …/threads/focus                    { threadId | null, revision } — выбрать картинку или снять выбор
DELETE              …/threads/{threadId}?revision=     убрать нить без шагов, версий и идущих запусков; иначе — 400
PUT                 …/threads/{threadId}/current       { versionId, stepId?, revision } — «продолжить от версии»: она
                                                       текущая, нить в работе; ничего не удаляет; чужая — 404 version_not_found
POST                …/threads/{threadId}/steps         { stepId, revision } — правка без ИИ (шаг из …/transform) в текущую
                                                       версию; новой версии нет; чужой шаг — 404 step_not_found
PUT                 …/threads/{threadId}/settings      { settings, revision } — поставщик, модель, число вариантов
POST                …/threads/{threadId}/take          { jobId + variant | stepId, revision } — «Взять»   ┐ только нити
POST                …/threads/{threadId}/dismiss       { jobId, revision } — «Не брать»                   │ до 27.09 со
POST                …/threads/{threadId}/rollback      { stepId | null, revision } — откат стопки         ┘ стопками, иначе 400
```

**Версии (изменение 27.09 к ADR-019).** Каждый вариант каждого запуска ИИ — версия нити сам, «Взять»
нет. У нити: `versions[]` — `{ id, number, jobId, variant, baseVersionId, baseStepId, steps[],
currentStepId, createdAt }` по порядку, первая всегда исходник (`id: "origin"`, `number: 0`, `jobId:
null`); `currentVersionId` — версия «в работе»; `launches[]` — `{ jobId, baseVersionId, baseStepId, at,
status: running | done | failed | cancelled | interrupted, initiator: human | agent, prompt, model?, routeReason? }`.
`model` — модель, которая отработала (id каталога): при запуске — модель котировки, с первым отчётом
драйвера — фактическая (local: `LocalImageModels.Effective`, запасная Qwen вместо Krea/MOSS/Klein);
`routeReason` — причина «Авто» из котировки («Авто → MOSS: …»), у явной модели нет. Задача
(`GET …/jobs/{id}`) и событие `image_edit_progress` несут ту же фактическую модель в `actualModel`.
Картинка версии — шаг `currentStepId` (`GET …/steps/{id}`); у исходника без правок — файл нити, а у
старой нити — её текущий шаг стопки (`currentStepId` нити). Старые поля (`stacks`, `currentStackId`,
`currentStepId`, `pendingJobId`, `interruptedJobId`) остаются у нитей до 27.09.

Запуск в нить кладёт внизу ленты якорь `module_record { module: "imageeditor", recordType:
"image_launch_versions", data: { threadId, jobId, prompt, provider, model, count, estimate,
initiator, baseVersionId } }` — один на запуск; его версии — `versions[]` с этим `jobId`, они
появляются по завершении задачи вместе с `image_thread_changed` (раньше `image_edit_completed`).
Якорь нити `image_thread` несёт `{ threadId, versionId: "origin" }` (у старых — `{ threadId, stackId }`).

`save` — только человек: у агента такого MCP-инструмента нет (ADR-019, решение 1). Ручек чата
картинки v2 (`image-editor/chats*`) больше нет.

## Редактор звука (модуль `audioeditor`)

Ручки модуля [ClaudeHomeServer.AudioEditor](../../backend/ClaudeHomeServer.AudioEditor/CLAUDE.md),
решения — [ADR-021](../adr/ADR-021-audio-editor-and-generation-panel.md). Гейт один на все
(`AudioEditScopeGate`): проект или чат чужой — `404`; модуль выключен конфигом — ручек нет
(`404`). Ошибки — `{ error, code }`; коды: `invalid_request` — 400,
`provider_unavailable`, `name_taken`, `revision_conflict`, `voice_clone_stale`, `voice_clone_missing` —
409 (у протухшего клона ещё `recreate` — котировка пересоздания), `quote_not_found`, `thread_not_found`,
`version_not_found`, `file_not_found`, `voice_not_found` — 404, `too_many_jobs`, `heavy_busy` — 429,
`unavailable`, `dsp_unavailable` — 503.

Области две, тела ручек общие (`AudioEditorEndpoints`): проект — база
`/api/projects/{id}/audio-editor`, чат проекта — `…/sessions/{sid}`; личный чат вне проекта — база
`/api/audio-editor/chats/{sid}` с теми же хвостами. У личной области нет «Голосов» и файлов проектов — отказ до
диска; `POST …/threads/{tid}/save` пишет версию в «Личное» (`Personal/audio/`, ADR-040), пути входов и кусков
склейки — файлы «Личного».

```
GET                 …/catalog                          → поставщики, модели, caps, причины серых
GET                 …/prefs                            → { voice, music, process } — выбор в полосе по режимам
PUT                 …/prefs/{mode}                     { operation, provider, model, count, fields, inputs } → audio_prefs_changed
POST                …/quote                            { mode, operation?, provider?, model?, count?, voiceKind?, sessionId?, threadId?,
                                                       text?, prompt?, lyrics?, durationSec?, fields? } → котировка на 10 минут
POST                …/jobs                             multipart: quoteId, sessionId? + threadId? [+ baseVersionId?], text, prompt,
                                                       lyrics, language, durationSec, startSec, endSec, seed, params, reference |
                                                       referencePath, clips | clipPaths, voiceModelPath, voiceIndexPath, voice
                                                       (voice:<slug>) → 202 задача; тело до 500 МиБ
GET/DELETE          …/jobs/{jobId}                     → задача / отмена
GET                 /api/audio-editor/schema?provider=&model=&op=   → схема «Дополнительно» модели
```

Запуск — только по котировке и ровно на её паре «поставщик + модель». Текст, подводка, слова,
длительность и итог `params` запуска обязаны совпасть с котированными: иначе `400 invalid_request`
«Котировка не соответствует запросу — запросите цену заново», котировка при этом не сгорает.

**Нити чата** (база чата: `…/sessions/{sid}` у проекта, `/api/audio-editor/chats/{sid}` у личного).
Мутации несут `revision`: устарела — `409 revision_conflict`; ответ мутации — полное состояние.

```
GET                 …/state                            → { threads, catalog, prefs } одним запросом
GET                 …/threads                          → { focus, revision, threads[] }
POST                …/threads                          { file? | draftFolder?, mode?, revision } — взять звук в работу
PUT                 …/threads/focus                    { threadId | null, revision }
DELETE              …/threads/{threadId}?revision=     убрать нить без версий и идущих запусков
PUT                 …/threads/{threadId}/settings      { settings, revision } — режим, операция, поставщик, модель, поля, входы
PUT                 …/threads/{threadId}/current       { versionId, revision } — версия «в работе»
GET                 …/threads/{threadId}/versions/{versionId}/files/{role}[?download=true]   файл версии по роли (Range)
GET                 …/threads/{threadId}/versions/{versionId}/peaks                          пики волны
POST                …/threads/{threadId}/edit          правка без ИИ (trim | gainFade | normalize | convert) → новая версия
POST                …/threads/{threadId}/mix           { stems[], baseVersionId?, format?, revision? } — свести стемы → новая версия
POST                …/concat                           { pieces[], joint?, joints?, normalizeLoudness?, name?, format? } → новая нить
POST                …/threads/{threadId}/save          { versionId, mode?, folder?, fileName? } — только проект; занятое имя — 409 name_taken
```

**«Голоса»** — только серверный проект, база `/api/projects/{id}/audio-editor/voices`:

```
GET/POST            …/voices                           → список / создать из образцов (multipart, до 5 по 50 МБ)
POST                …/voices/rvc                       создать из пары RVC проекта
GET/PATCH/DELETE    …/voices/{slug}
POST                …/voices/{slug}/samples            добавить образцы; DELETE …/samples/{file} — убрать
POST                …/voices/{slug}/recreate?provider=minimax[&quoteId=]   две фазы: без quoteId — котировка, с ним — 202 задача
GET                 …/voices/{slug}/files/{file}       образец или файл модели из манифеста
```

События в группу владельца: `audio_edit_progress`, `audio_edit_completed`, `audio_edit_failed` (у отказа —
`retryQuote` соседа), `audio_thread_changed`, `audio_prefs_changed`. Агенту — MCP-сервер `audio-editor`:
`audio_state`, `audio_focus`, `audio_new`, `audio_voices`, `audio_suggest_prompt`, а при
`AudioEditor:AgentLaunch` ещё `audio_generate`, `audio_concat`, `audio_cancel`; сохранения у агента нет.

## Редактор видео (модуль `videoeditor`)

Ручки модуля [ClaudeHomeServer.VideoEditor](../../backend/ClaudeHomeServer.VideoEditor/CLAUDE.md), решения —
[ADR-022](../adr/ADR-022-video-editor.md), описание фичи — [video-editor.md](../features/video-editor.md). Гейт один на все
(`VideoEditScopeGate`): проект или чат чужой — `404`; модуль выключен конфигом — ручек нет
(`404`). Ошибки — `{ error, code }` (константы `VideoEditorErrors`): `invalid_request`, `outside_allowed_folders`,
`personal_scope_no_films`, `local_unavailable_personal`, `project_local_unsupported` — 400, `provider_unavailable`,
`name_taken`, `revision_conflict` — 409, `quote_not_found`, `scene_not_found`, `version_not_found`, `job_not_found`,
`file_not_found`, `chat_not_found` — 404, `film_invalid`, `film_schema_unsupported` — 422, `too_many_jobs`,
`heavy_busy` — 429, `dsp_unavailable` — 503.

Области две, тела ручек общие (`VideoEditorEndpoints`): проект — база `/api/projects/{id}/video-editor`, чат проекта —
`…/sessions/{sid}`; личный чат вне проекта — база `/api/video-editor/chats/{sid}` с теми же хвостами. У личной области
нет фильмов и файлов проектов — отказ до диска; ручки фильмов у неё отвечают `personal_scope_no_films`;
`POST …/scenes/{id}/save` пишет клип в «Личное» (`Personal/video/`, ADR-040), кадр A/B — файл «Личного».

```
GET                 …/catalog                          → поставщики, модели, caps, причины серых, порядок «Авто»
GET/PUT             …/prefs                            ↔ { provider, model, durationSec, aspect, sound, count }
POST                …/quote                            { sessionId, sceneId, provider?, model?, count?, durationSec?, aspect?, sound? } → котировка на 10 минут
POST                …/jobs                             { quoteId, sessionId, sceneId, params?, seed? } → 202 { jobId }; initiator всегда human
GET/DELETE          …/jobs/{jobId}                     → задача / отмена
```

**Сцены чата** (база чата: `…/sessions/{sid}` у проекта, `/api/video-editor/chats/{sid}` у личного). Мутации несут
`revision`: устарела — `409 revision_conflict` со свежим состоянием; ответ мутации — полное состояние. Тело
операций — `VideoSceneService`, общий с тулсетом агента.

```
GET                 …/state                            → { threads, catalog, prefs } одним запросом
GET/POST            …/scenes                           → { focus, revision, scenes[] } / новая сцена { folder?, settings?, name?, revision }
PUT                 …/scenes/focus                     { focus: { sceneId, filmPath }, revision }
DELETE              …/scenes/{sceneId}?revision=       убрать сцену без версий и идущих запусков
PUT                 …/scenes/{sceneId}/settings        { settings, revision }
PUT                 …/scenes/{sceneId}/current         { versionId, revision } — «продолжить от версии»
GET                 …/scenes/{sceneId}/versions/{versionId}/file[?download=true]   клип версии (Range)
```

**Фильмы и сохранение** — только проект (`[ProjectCapability(FileBound)]`: локальный проект отказывает до тела):

```
POST                …/sessions/{sid}/scenes/{sceneId}/save   { versionId?, folder?, fileName? } → { path, framePaths, addedToFilm }
GET                 …/films                            → фильмы video/**/*.film кратко
GET                 …/films/state?path=                → { path, revision, document, spent, marks, build }
PATCH               …/films?path=[&sessionId=]         { expectedRevision, ops[] } — атомарно, всё или ничего
POST/GET/DELETE     …/films/build?path=[&sessionId=]   сборка ffmpeg: 202 заявка / статус / отмена
POST                …/films/music?path=                { sessionId } — «Сочинить под фильм…» → нить звука
```

Запись ленты — одна точка на действие для человека и агента: сохранение, правка и сборка пишут `module_record` в
сервисе, а не в контроллере; `recordType` одинаков при `initiator = human` и `agent` (`video_scene`,
`video_launch_versions`, `video_saved`, `video_film_built`, `video_note`).

События в группу владельца: `video_edit_progress`, `video_edit_completed`, `video_edit_failed` (у отказа —
`retryQuote` соседа), `video_thread_changed`, `video_film_changed`.

`video_edit_progress`: `{ jobId, scopeKey, sceneId, stage: queued|running|downloading, queuePosition?, etaSeconds?,
variant, count, initiator, percent? }`. `percent` (0..1) необязателен и честен: local даёт долю шагов сэмплера ComfyUI
(по WebSocket `/ws`, шкала монотонна и до конца задачи не доходит до 1), fal — только если статус очереди отдаёт
`progress`/`percent`, Higgsfield — не даёт. Нет данных — поля нет, клиент считает долю по `etaSeconds`.

**Агент** — MCP-сервер `video-editor` (`POST /mcp/video-editor/{sessionId}`, любой чат владельца).
Всегда: `video_state`, `video_focus`, `video_new`, `video_scene_set`, `video_suggest_prompt`; при
`VideoEditor:AgentLaunch` ещё `video_shoot`, `video_cancel`, `video_wait`, `video_save_scene`, `video_film_edit`,
`video_film_build`. Каждый инструмент зовёт тот же сервис, что ручка выше, и пишет ту же карточку в ленту с
`initiator = agent` (пометка «✦ Claude»); пять пишущих и тратящих отказывают делегированному ходу (fail-closed),
потолка трат и лимита запусков за ход нет.

## Мои файлы (личный чат) (ADR-040 §Ф2-9)

Панель «Файлы» личного чата — [PersonalFilesController.cs](../../backend/ClaudeHomeServer/Controllers/PersonalFilesController.cs).
Владение берётся из **чата** (гейт — чат без проекта, `SessionAccess.CanSee`), корень — `PersonalFolderResolver.Find(session.OwnerId)`.
Чужой чат и администратор — `404 chat_not_found`; «Личного» нет в `ProjectManager`, WebDAV для него нет. GET папку не создаёт
(без неё список пуст), создают её `mkdir`/`create`/`upload`/`save-from-url`.
Заметок в личном корне нет: путь `notes`/`notes/…` — `404 notes_unavailable`
(хранилище заметок вне файлов). Ошибки — `{ error, code }`.

```
GET                 /api/personal/chats/{sid}/files                ?path=   → [FileEntry…]
GET                 /api/personal/chats/{sid}/files/tree           ?path=   → дерево
GET                 /api/personal/chats/{sid}/files/search         ?q=      → совпадения
GET                 /api/personal/chats/{sid}/files/content        ?path=   → { content, isBinary, isImage, base64?, … }
GET                 /api/personal/chats/{sid}/files/stream         ?path=   → поток файла (Range, песочница CSP)
GET                 /api/personal/chats/{sid}/files/download       ?path=   → вложение (Range)
POST                /api/personal/chats/{sid}/files/mkdir          { path }
POST                /api/personal/chats/{sid}/files/create         { path, content }   содержимое ≤ 1 МБ (413 content_too_large)
POST                /api/personal/chats/{sid}/files/upload         ?path=   multipart поле file, ≤ 100 МБ
POST                /api/personal/chats/{sid}/files/save-from-url  { url, path }       только в images/audio/video, ≤ 200 МБ
POST                /api/personal/chats/{sid}/files/rename         { oldPath, newPath }
DELETE              /api/personal/chats/{sid}/files                ?path=
```

Отказы: `400 invalid_path` (абсолютный путь, `..`, `\`, символическая ссылка; для save-from-url — не-медиальная папка),
`409 exists` (имя занято), `413 file_too_large` (превышен объём загрузки), `409 personal_scope_folder_unavailable`,
`404 file_not_found`, `404 notes_unavailable`, `400 no_file`/`bad_url`, `502 fetch_failed`.

## Детский режим: окно настроек ребёнка (ADR-041)

Галка «детский режим» остаётся в «Управлении пользователями», всё остальное — в окне настроек
ребёнка. Полный контракт — [ADR-041](../adr/ADR-041-child-mode.md) (решение 30, «API окна
настроек ребёнка»); здесь — ручки и поля, добавленные для окна (Б4a). Все ручки окна:
`[Authorize(Roles="admin")]` + политика `AdminByStore`, без `[ChildAllowed]` — ребёнок свои
настройки не правит (сторож `ChildModeEndpointGuardTests`).

```
PUT  /api/users/{id}/child-mode    { enabled } → { profile, tutorPersonaId } | 400 not_container | 404 user_not_found | 500 profile_not_saved
GET  /api/users/{id}/child-profile               → { profile, tutorPersonaId } | 404 user_not_found
PUT  /api/users/{id}/child-profile { ChildProfileDto } → та же форма (отказы — коды таблицы ADR)
```

`PUT child-mode` — узкая ручка галки, без тела профиля:
- `enabled=true`: профиля нет — заводится «не настроен» (без предметов, маршрутов и тьютора):
  политика fail-closed, ребёнку не открывается ничего, пока админ не настроил занятия
  (`ChildModePolicy` → DenyAll). Профиль включён — идемпотентный 200 без записи: галка не стирает
  выставленное. Профиль выключен — возвращается с сохранёнными настройками (смена галки их не
  пересоздаёт). Запись — под замком стора: два одновременных запроса дают один профиль.
- `enabled=false` — как раньше: профиль остаётся с `Enabled=false`, настройки сохраняются.
- `not_container` — среда ребёнка песочница (И2/И4); среда исполнения фиксируется после
  появления чатов (`PUT /api/users/{id}`), поэтому локальный пользователь с чатами не будет
  включён никогда.

Новые поля `GET child-profile` (окно говорит прямо, сервер за человека не решает):
- `profile.routeRiskAcknowledgedBy` — автор согласия на риск маршрута (вместе с
  `routeRiskAcknowledgedAt`, решение 26);
- `profile.guardians[]` — `{ userId, sharedProjectsFlag }` по каждому опекуну профиля: включён ли
  у него флаг `shared-projects` — куратором проекта-предмета опекун становится механизмом общих
  проектов (ADR-041 ред. 6, решение 60);
- `profile.sharedProjectsInstanceEnabled` — рубильник инстанса `SharedProjects:Enabled`: без него
  флаги опекунов ничего не открывают. Окно показывает, у кого включить флаг; сам флаг включает
  человек (`PUT /api/feature-flags/{key}`), сервер — нет.

`child-routes` — только для чата правил (как есть).

## Контекст чата (ADR-023)

Основной объект и референсы чата; владелец — из `sub`, сессия — `GetOwned` (чужая — `404`), область
(проект или личный чат) вертикаль выводит сама. Запись и чтение открыты без флага (`composer-context-row` снят 2026-10-03). Локальный проект (ADR-016): чтение пустое,
запись — `400 project_local_unsupported`. Тела и примеры — [ADR-023-contracts.md](../adr/ADR-023-contracts.md).

```
GET     /api/chats/{sid}/context                       → ChatContextDto { revision, primary, refs[] }
PUT     /api/chats/{sid}/context/primary               { kind|null, ref, revision? } → ChatContextDto  (null — снять основной)
POST    /api/chats/{sid}/context/refs                  { kind, ref, role?, revision? } → ChatContextDto
DELETE  /api/chats/{sid}/context/refs/{itemId}?revision=   → ChatContextDto
DELETE  /api/chats/{sid}/context?revision=             → ChatContextDto  (очистить всё)
GET     /api/chats/{sid}/context/saved-files           → [{path, threadKind, savedAt}]  (для «Зафиксировать только этот чат»)
```

`409 context_changed` — ревизия клиента устарела, тело — свежий DTO; `400` — `kind_unknown`, `ref_invalid`,
`role_not_accepted`, `kind_not_primary`, `refs_limit`. `saved-files` склеивают `IChatSavedFiles` вертикалей
(картинки и звуки): следы сохранений лежат в самих нитях. Событие в группу владельца — `chat_context_changed`
(полный DTO). Агенту — MCP-сервер `turn-context`: [mcp-servers.md](mcp-servers.md).

## Статистика локальных моделей (флаг `local-model-stats`)

Панель «Локальные модели» и живые метрики чата ([ADR-029](../adr/ADR-029-local-model-stats.md),
[local-model-stats.md](../features/local-model-stats.md)). Источник правды —
[LocalModelStatsController.cs](../../backend/ClaudeHomeServer/Controllers/LocalModelStatsController.cs) и
[SessionLocalModelController.cs](../../backend/ClaudeHomeServer/Controllers/SessionLocalModelController.cs).
Все времена — unix-мс числом. Доли (`usagePerc`, `prefixHitPerc`, `cacheHitPerc` …) — 0..1. Поле, которого
движок не дал, — `null`. Выключенная подсистема Llm или images — `200 { configured: false }`, а не 500.
Серверный флаг пользователя ручки не проверяют: его проверяет фронт.

```
GET  /api/local-model/stats        ?window=5m|15m|1h&since=<unix ms>   (только admin; иначе 403)
     → { configured, engine?, model?, tensorParallel?, status: working|busy|down|notConnected, downSince?, running?, waiting?,
         othersCount?, cleanStepMs?,
         speed: { genPerStream?, prefillPerStream?, speculativeSpeedup? },
         kv: { usagePerc?, ramTierPerc?, prefixHitPerc?, ramTierHitPerc?, preemptions15m? },
         gpus: [{ index, name, utilPerc?, memUsedMb?, memTotalMb?, tempC?, powerW?, powerLimitW? }] | null,
         history: [{ t, genThroughput?, waiting?, running?, kvUsage?, prefixHits?, prefixQueries?, ramHits?, ramQueries?, preemptions?, genTokens?, itlSeconds?, itlCount?, cleanStepMs? (база шага ЭТОЙ точки: по уровню running у батч-движка, иначе общая, v2.6), prefillSeconds?, queueSeconds?, promptTokens? }],
         chats: [{ own, sessionId?, projectId?, title?, phase, genTps? }], unsupported: string[] }
     window по умолчанию 15m; белый список 5m/15m/1h, иное — 400; since — только хвост истории новее момента.
     history: точки не чаще 5 с при любой частоте опроса, genThroughput — среднее за шаг (ток/с).
     history серии кэша (v2.1): kvUsage — доля 0..1, МАКСИМУМ vllm:kv_cache_usage_perc по опросам с прошлой
     точки; prefixHits/prefixQueries (токены), ramHits/ramQueries (чанки), preemptions (штуки) — ПРИРАЩЕНИЕ
     счётчика с прошлой точки (не с предыдущего опроса). null — нет прошлой точки, метрика не отдана или
     счётчик упал (рестарт); отрицательных значений нет. Долю за интервал фронт считает из сумм.
     history скорость генерации на поток (главная линия графика): genTokens (vllm:generation_tokens_total),
     itlSeconds (vllm:inter_token_latency_seconds_sum, сек), itlCount (vllm:inter_token_latency_seconds_count,
     число шагов декодирования), prefillSeconds (vllm:request_prefill_time_seconds_sum, сек), queueSeconds
     (vllm:request_queue_time_seconds_sum, сек) и promptTokens (vllm:prompt_tokens_total, токены) — ПРИРАЩЕНИЕ
     счётчиков с прошлой точки, правило null то же, что у серий кэша. Фронт сводит точки в интервалы и считает
     скорость генерации на поток: ΣgenTokens/ΣitlSeconds (ток/с) — измерение vLLM, та же формула «генерации на
     поток» (ADR-029). Поле «Куда уходит время агентов» графика (v2.3, вместо «Шаг модели» и «Агентов в
     генерации»): составная полоса 100 % — генерирует (ΣitlCount×чистый шаг), читает промпт (ΔprefillSeconds),
     ждёт соседа (max(0, ΣitlSeconds−генерирует)), в очереди (ΔqueueSeconds); «чистый шаг» берётся из
     cleanStepMs (ADR-029, v2.5). genThroughput с графика убран (v2.2), но в истории
     остался (вторая линия «выдано стендом» и детект разрыва); «пик» в графике — по главной линии (скорость на
     поток), не по genThroughput. Поля busySeconds больше нет.
     cleanStepMs (v2.5) — стабильная база шага декода, мс: 10-й перцентиль времени шага
     (ΔitlSeconds/ΔitlCount) по кольцу точек за час, опубликованный с гистерезисом (не меняется, пока
     новое значение отличается меньше чем на 10 %). Одно число на ВСЕ окна (1m/5m/15m/1h) — клиент
     не выбирает базу из своего окна (раньше выбирал, и полоса «Куда уходит время агентов» прыгала:
     58 мс на окне 1 мин, 455 мс на окне 5 мин). null — данных ещё нет (клиент показывает долю
     «генерирует» без разделения на «ждёт соседа»). В history то же значение во всех точках.
     speed: genPerStream/prefillPerStream — Δсчётчика/Δсуммы времени за окно ~60 с (как чувствует чат);
     prefillPerStream — ток/с чтения промпта С ОЖИДАНИЕМ очереди шагов (знаменатель — время prefill
     запроса от старта до первого токена), поэтому величина ниже реальной скорости вычисления;
     genPerStream = Δgeneration_tokens/Δinter_token_latency (inter_token_latency пишется на каждом шаге,
     в отличие от decode_time, который растёт только при завершении запроса: «—» не бывает при идущей генерации).
     speculativeSpeedup (v2.3) — «ускорение угадыванием ×N»: Δgeneration_tokens/ΔitlCount за окно ~60 с (во сколько
     раз черновая модель DFlash/MTP ускоряет генерацию; null — шагов не было).
     (2026-10-16: avgGenTps/avgPromptTps — средняя на поток за окно графика — убраны из DTO и GetAverageSpeed:
     дубль «среднее/пик за окно» под KPI карточки «Скорость» удалён, среднее и пик теперь только в графике; ADR-029 п.11.)
     chats: у чужого чата sessionId/projectId null, title «Чат другого пользователя»; ownerId не отдаётся.
     othersCount = max(0, running + waiting − живые чаты шлюза). gpus null — нет nvidia-smi;
     иначе — ВСЕ карты хоста (ADR-029 п.7: всё, что видит nvidia-smi, — «текст»).
     tensorParallel? — из секции Stats провайдера (vLLM --tensor-parallel-size); null — фронт
     показывает число карт (gpus.length)
GET  /api/local-model/hardware     ?node=<key>&window=1m|5m|15m|1h   (node: без него worker, неизвестный — 404; только admin: роль на действии, не-админ — 403; флаг local-model-stats, без него 404); нет сервиса отчёта в контейнере — 200 с пустым отчётом
     → { at, status: ok|stale, staleSince?, level: ok|warn|danger,
         gpus: [{ index, uuid, name, roles: ["text"], utilPerc?, memUsedMb?, memTotalMb?, memBusPerc?, coreTempC?, memTempC?,
                  hotspotTempC?, fanPerc?, clockMhz?, clockMaxMhz?, memClockMhz?, powerW?, powerLimitW?,
                  throttle: { powerCap, thermal }, pstate?, pcie: { gen?, width? }, busId, level,
                  levels: { mem, core, hotspot: ok|warn|danger|none } }],
         nodes: [{ key, kind: gpu|cpu|vrm|chipset|water|disk|ram, name, tempC?, sensor: ok|none|nodata, level: ok|warn|danger|none,
                   warnC?, dangerC?, detail: { ccdC?, fanRpm?, role?: system|kv, temp2C?, critC?, usedGb?, totalGb?, usedPerc? },
                   spark15m: (number|null)[90] }],
         caseFans: [{ label, rpm }], series: [{ key, family: mem|core|hotspot|cpu|chipset|disk, gpuIndex?, label, points: (number|null)[] }],
         stepMs }
     window по умолчанию 15m, иное — 400. Шаг бакета: 1m → 2 с (30 точек), 5m → 5 с, 15m → 10 с, 1h → 30 с;
     в бакете МАКСИМУМ, шаг без данных — null (разрыв, не 0). История — кольцо 1 ч в памяти, снимок раз в 2 с.
     Узлы идут в фиксированном порядке: карты, cpu, vrm, chipset, диск кэша, системный диск, ram; нет источника
     (чужая машина) — узла нет, ответ status:"ok" с пустыми списками, не 500.
     Уровни считает бэкенд (HardwareThresholds): память карты 95/105, ядро 85/92, hotspot —/100, Tctl 85/95, VRM 90/105,
     чипсет 85/95, диск от critC (−10/−3 °C), без предела 70/80. При status:"stale" (снимок старше 10 с) всё "ok", а
     staleSince — время данных последнего снимка в кольце (Ok-срез — время получения, Stale-срез — получение − ageMs;
     на повторных тиках того же среза не сдвигается). memTempC/hotspotTempC — из файла помощника ccs-gddr6 (метка старше 10 с
     или файла нет — null); плитка карты берёт память, нет — ядро. Узел ram: tempC null, sensor "none".
     В stats и stats/media ТОЛЬКО админу добавляется hardware?: { level, gpus: [{ uuid, memTempC?, level, powerCap, thermal }], nodes: [{ key, level }] }
     (для строки-ссылки и точки на вкладке); у не-админа (scope "self") поля нет. Подробнее — ADR-029, «Решения: вкладка «Железо»».
GET  /api/local-model/hardware/farm   (только admin, не-админ — 403) → { at, level, farmNodes: [{ key, title, roles, engines, media, status: ok|stale|down|incompatible, since?, level, hottest?, gpus, uptimeS?, cpuLoadPerc?, ramUsedPerc? }], ups?: { title, status: ok|stale|down, since?, level, power: line|battery|lowBattery|null, powerLevel, loadLevel, loadPerc?, loadW?, chargePerc?, batteryV?, batteryNominalV?, inputV?, inputHz?, outputV?, tempC?, loadSpark15m, chargeSpark15m, inputVSpark15m, batteryDeciVSpark15m } }; ups — null без Ups:Host; без hardware в контейнере — пустой farmNodes; since у stale — по тому же правилу, что staleSince у /hardware
GET  /api/local-model/stats/media  ?since=<unix ms>   (аутентифицированный; ADR-030 §9)
     → { scope: "all"|"self", queueAhead: number|null,
         configured, comfy: { status: working|busy|down|disabled, downSince?, version? },
         slots: { used, limit }, gpus: [{ uuid, index, name, roles: ["media"], utilPerc?, memUsedMb?,
         memTotalMb?, tempC?, powerW?, powerLimitW?, mediaMemMb? }] | null, loadedModels: string[] | null,
         running: [{ kind, op, heavy, own, sessionId?, projectId?, title?, foreign?, steps?: { step, total, stage? },
                     percent?, percentExact, etaSeconds?, remainingSeconds?, startedAt? }],
         queue:   [{ position, kind, op, heavy, own, sessionId?, projectId?, title?, foreign?, etaSeconds?, startInSeconds? }],
         lastHour:[{ kind, op, own, outcome: completed|failed|cancelled, runSeconds?, etaSeconds?, finishedAt }],
         unsupported: string[] }
     scope: "all" — админ (все строки, gpus на месте, флаг local-model-stats как раньше);
     "self" — не-админ: running/queue/lastHour только свои (OwnerId == sub, не Foreign), gpus null,
     queueAhead — задач в ПОЛНОЙ очереди перед первой своей (нет своих — null); флаг не требуется,
     доступ даёт рубильник LocalModelStats:MediaForUsers (false → 404, как будто функции нет).
     gpus/loadedModels — с маршрута узла /ccs/stats; null — узел не сообщает. foreign — instance|transcription|external.
     Чужой прогон: sessionId/projectId null, title «Чат другого пользователя»; у своего title null — фронт берёт
     название по sessionId. since фильтрует только lastHour
     (lastHour уходит вместе с блоком «Последний час», его заменяет /history — ADR-030)
GET  /api/sessions/{id}/local-model   (владелец чата; чужая или неизвестная — 404)
     → { lastTurn: { genTps?, prefillTps?, ttftMs?, queueMsApprox?, cacheHitPerc?, outTokens? } | null }
     null — ходов на локальной модели не было или сервер перезапущен (счётчик в памяти). prefillTps пока всегда null
```

**История медиа-генераций** ([ADR-030](../adr/ADR-030-local-media-history.md)) — журнал за 7 дней с диска.
Обе ручки — `[Authorize]` (аутентифицированный, ADR-030 §9): **админ** — серверный флаг `local-model-stats`
(без него `404`), видит все записи (`scope: "all"`, логин владельца раскрывается); **не-админ** — только свои
записи (`scope: "self"`): фильтр `OwnerId == sub` на уровне запроса к индексу (не пост-фильтр), параметр
`login` игнорируется, поле логина владельца не заполняется, чужая запись → `404` (не `403`); доступ даёт
рубильник `LocalModelStats:MediaForUsers` (без него `404`), флаг не требуется.

```
GET  /api/local-model/history   ?kind=image|audio|video|train&outcome=completed|cancelled|failed|interrupted
                                &model=<имя>&owner=<логин>&period=today|24h|7d&cursor=<непрозрачная строка>&limit=50
     → { scope: "all"|"self", items: [{ id, kind, op, model?, ownerLogin, own, outcome, error?,
                   enqueuedAt, startedAt?, finishedAt?, waitSeconds?, runSeconds?, etaSeconds?,
                   count, prompt?, params?: { width?, height?, durationSec?, frames?, steps?, seed?, engine?, fast?, lora? },
                   card?: { index?, name? }, hasResult }],
         nextCursor: string | null, total, totalFiltered,
         summary: { completed, cancelled, failed, interrupted },
         facets?: { models: string[], owners: string[] } }
     scope: "all" — админ (ownerLogin раскрывается); "self" — не-админ (только свои, ownerLogin не заполнен).
     Сортировка — по времени desc (finishedAt, у прерванных — enqueuedAt), затем по id; курсор непрозрачный,
     кодирует (время, id) последней записи страницы; nextCursor null — конец ленты. limit 1..50, по умолчанию 50.
     Все фильтры необязательны, незнакомое значение kind/outcome/period — 400. period задаёт окно:
     `today` — с начала «сегодня», `24h`/`7d` — назад от текущего момента (по умолчанию 7d). «Сегодня»
     считается по локальному дню сервера: фронт группирует по дням в своём (браузерном) локальном
     поясе, который серверу неизвестен, поэтому сервер берёт свой локальный день как ближайший прокси.
     Явные `from`/`to` перекрывают окно period (явное сильнее).
     id — prompt_id записи. ownerLogin — логин владельца (у своей записи own: true); названия чата и проекта,
     sessionId и projectId НЕ отдаются ни у чужих, ни у своих записей. interrupted — есть enqueued, нет finished
     и prompt_id нет в живом реестре (рестарт). waitSeconds null — ожидание неизвестно (рестарт между событиями).
     error — недоверенный текст ComfyUI, ≤ 500 символов. card null — узел карту не сообщает.
     params.lora — имя LoRA как у владельца (ADR-026 §14). facets — уточнить после шага 3 (есть ли счётчики).
GET  /api/local-model/history/{id}/file   ?n=0&size=thumb|full
     → 200 файл: Content-Type по сигнатуре, Content-Disposition: inline, X-Content-Type-Options: nosniff,
       Range для звука и видео. thumb — webp 256 px (картинка; у видео — кадр из середины), строится лениво
       и кэшируется; у звука thumb нет — 404, фронт его не запрашивает. full — оригинал, потолок 50 МБ.
       У train n — номер фото обучения, у остальных — номер варианта (0..count−1).
     404 — нет доступа (не-админ без MediaForUsers), нет записи, чужая запись у не-админа (ADR-030 §9),
     неверный id (в т. ч. с «..») или n вне диапазона;
     410 { reason } — запись есть, файла нет:
       expired          истёк срок рабочей папки редактора или задачи стора
       missing          файла нет на месте
       project_gone     проект удалён
       local_project    проект на устройстве (ProjectCapabilities.FilesOnServer = false), диск не трогается
       source_disabled  подсистема источника выключена (нет реализации IMediaHistoryResultSource)
       no_result        исход не completed — результата не было
     Список причин открытый: незнакомую фронт показывает как «Файл недоступен». Путь с клиента не принимается
     никогда — только id записи и n; путь собирает сервер (SafePath.Join для проектов и lora-training).
```

События хаба `/hubs/session` (тип `message`, дискриминатор `type`) уходят только в группу сессии и только
при живых зрителях чата. Оба **эфемерные**: в `history.json` и ленту не пишутся.

```
local_model_live        { sessionId, phase: queued|prefill|generating, genTps?, waitingTotal? }
                        не чаще 1 Гц, пока у сессии есть запрос к локальной модели в работе;
                        waitingTotal — всего ждущих у движка (номера в очереди нет);
                        genTps — приближение: дельты SSE (≈ токен) в скользящем окне ~3 с,
                        null при отсутствии приращения (не 0)
local_model_turn_stats  { sessionId, genTps?, prefillTps?, ttftMs?, queueMsApprox?, cacheHitPerc?, outTokens? }
                        итог хода по TurnCompleted, по точному usage; та же форма, что lastTurn выше;
                        queueMsApprox — мс, округлено вверх до целой секунды
```

Ожидание хода в очереди допуска к локальной модели — отдельное событие, **вне флага** `local-model-stats`
(человек обязан видеть, что ход ждёт, а не «виснет молча»); тоже эфемерное, в `history.json` не пишется:

```
local_turn_queue        { sessionId, position, active, limit }
                        position — место в очереди (1 — следующий), «заняты active из limit»;
                        position = 0 — ожидание кончилось (допуск, отказ или «Стоп»): строку снять
```

Карточки редакторов отдельных событий не получают: снимок очереди GPU `gpu` (`LocalGpuQueueInfo`:
`ahead?, startInSeconds?, steps?: { step, total, stage? }, percent?, percentExact, remainingSeconds?,
busy?: { kind, heavy, remainingSeconds? }, downSince?, running`) едет необязательным полем в уже существующих
событиях и DTO прогресса картинки, звука и видео. `running: true` — задача идёт, `ahead` у неё `null`;
ждущая — `running: false` и `ahead` = сколько впереди. Стенд лежит — `downSince` (unix-мс) и `running: false`,
остальные поля `null`. Ошибка сборки снимка опрос задачи не роняет.

## SignalR-хаб `/hubs/session`

Вторая половина контракта с фронтом: REST отдаёт состояние, хаб — живой ход. Источник правды —
[Hubs/SessionHub.cs](../../backend/ClaudeHomeServer/Hubs/SessionHub.cs); хаб под тем же
`[Authorize]`, что и REST.

**Клиент вызывает** (основные методы; полный список — в коде):

```
JoinSession(sessionId)                      → подписка на чат; в ответ Caller получает догоняющие
                                              события (статус хода, незавершённое сообщение, recall)
LeaveSession(sessionId)                     → отписка
SendMessage(sessionId, text,                → отправить ход; возвращает id созданного сообщения
            attachedPaths?, mode?, auto?)
RespondPermission(sessionId, requestId,     → ответ на permission_request (ждёт его CLI, см. ниже)
                  behavior)
Interrupt(sessionId)                        → прервать идущий ход
```

Рядом живут подписки на другие каналы того же хаба (`JoinProject`/`LeaveProject`,
`JoinUser`/`LeaveUser`, `JoinPreviewLog`/`LeavePreviewLog`) и ходовые ответы штаба
(`RespondTeamPlan`, `RespondTeamEscalation`), плюс `CompactSession`.

**Сервер шлёт** единственное событие — `message` с объектом
[`ServerMessage`](../../backend/ClaudeHomeServer.Core/Protocol/ServerMessage.cs), где вид
события различается полем `type` (`text_delta`, `thinking_delta`, `tool_use`, `tool_result`,
`permission_request`, `result`, `exited` и т.д.). Один канал с дискриминатором, а не метод на
каждое событие: фронт разбирает поток в одном месте, а вертикаль может завести свой record и
отправить его через `IHubContext<SessionHub>`, ни от кого не завися (см.
[ADR-014](../adr/ADR-014-internal-subsystems.md), раздел про `ClaudeHomeServer.Protocol`).

Записи модулей в ленте чата идут типом `module_record` (`{ module, recordType, data, fallback }`,
та же форма лежит в `history.json`); незнакомый `recordType` или выключенный модуль — лента рисует
`fallback`. Модуль пишет их вне хода через шов `IChatFeed`; модель их не видит. Редактор картинок
шлёт владельцу `image_edit_progress` / `image_edit_completed` / `image_edit_failed` и
`image_thread_changed` (нити чата сменились; потерянное событие догоняется `GET …/threads`) и
`image_prefs_changed { projectId, prefs }` (выбор в полосе «Картинки» проекта; догоняется `GET …/prefs`).
Метода `SendImageChatMessage` и события `image_chat_state` (чат картинки v2) больше нет.

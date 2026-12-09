# ADR-043: единый контур фичи и штаба, директива оркестратора, один будильник на фичу

Статус: принято 2026-12-08 (разрез Александра, эпик `91846d44`, задача `099e8150`); код — на ветке `feat/feature-team-loop` (волна E — документы; приёмка и мерж впереди).
Предшественник: этап 0 «Оркестратор фичи» (b70cbbed1) — гейт координатора П1–П8, сторож фичи
В2-W1/W2/W2F, отложенная реакция на доклад Ф2
([team-implement-mode.md](../architecture/team-implement-mode.md), разделы «Гейт координатора
фичи», «Сторож фичи», «Отложенная реакция»).

## Контекст

Сейчас в продукте два механизма командной работы, и они не знают друг о друге:

| | Фича (конвейер) | Штаб («Командная реализация») |
|---|---|---|
| Где живёт | эпик и задачи трекера, вертикаль `ClaudeHomeServer.Tasks` | `Session.TeamImplement`, `Services/Team` в Main |
| Единица работы | задача с `FeatureId`, `Role` (cut/plan/step/review/final/merge), `StepRef` | под-задача плана; задача трекера **без `FeatureId` и без роли** (`TeamWaveService` ~стр. 316) |
| Стадия | вычисляется из задач (`FeatureBrief.CurrentStageOf`, проектор) | **хранится** `SessionTeamImplement.Stage` + `StageBeforeDecision` |
| Волны | нет понятия; порядок — строки `after:` (`FeatureWatchService.ParseAfterLine`) | хранятся: `WaveNumber`, `ClosedWave`, `PlannedWaves`, `WaveStartedAt/ActivityAt` |
| Будильник | `FeatureWatchService` (тик 5 мин, простой 30 мин, кулдаун, эскалация `FeatureStalled`) | `TeamWaveWatchdog` (тик 1 мин, таймаут волны 90, мёртвая зона 15) |
| Бюджет | нет (у сторожа — счётчик безрезультатных и потолок 4/час) | `TeamImplementBudget` на сессии: задачи, волны, запуски, перевыдачи, пробуждения |
| «Не делай сам» | гейт П1–П8 по `IsFeatureCoordinatorChat` | тот же гейт + промпт координатора `TeamImplementPrompts` (стр. ~70) + настройка `CoordinatorNoCode` |

Плюс третий будильник сбоку — `SessionManager.TickWaitingLoopsAsync` (WorkLoop, фаза `waiting`
по маркеру `<waiting>`), со своим потолком `Loop:MaxWaitingTicks`. В ключевом чате фичи с
включённым циклом «до готово» сейчас тикают два независимых будильника с двумя бюджетами.

Правило «любая работа — задачей» держится запретом инструментов, а поведением задано только
в промпте штаба; у координатора фичи (Софья в ключевом чате) его нет вовсе — модель
упирается в отказ инструмента, а не знает, что делать вместо.

## Решение

### 1. Фича — единица оркестрации; штаб — исполнительный движок фичи

1. **Источник правды о работе — трекер.** Штаб не заводит своих сущностей работы: каждая
   под-задача плана — задача фичи (`FeatureId` = эпик штаба, `Role=step`, `StepRef` = id
   под-задачи плана, `after` = зависимости). Карточка плана ≡ `planSteps` задачи `role=plan`
   этой фичи; «Запустить» закрывает plan-задачу и создаёт step-задачи.
2. **Штаб привязан к фиче.** `SessionTeamImplement.FeatureId` (новое поле). Включение режима
   или первая вводная = старт фичи **в текущем чате** (ключевой чат = штаб, а не новый чат
   руководителя, как у `tasks_start_feature`). Маршрут — встроенный шаблон `builtin-team`:
   `plan → step → final → merge` (review/qa — по желанию человека при подтверждении маршрута).
3. **Движок — свойство фичи, вычисляемое, а не поле эпика:** фича «ведётся штабом», если её
   ключевой чат несёт `TeamImplement.FeatureId == epic.Id`. На эпике флага движка нет.
4. **Ключевой чат держится правилом `FeatureKeyChain`:** в штаб-фиче step-исполнителей
   запускает только штаб (`ExecutorLaunchedBySessionId` = штаб) — иначе первое звено цепочки
   уплывёт в чужой чат, и вместе с ним доклады и гейт.
5. **Итерация = фича.** Новая вводная в открытой фиче — перепланирование той же фичи (как Э8);
   вводная после закрытия эпика (мерж) — новая фича в том же чате. Бюджет движка
   (`TeamImplementBudget`) остаётся на сессии и сбрасывается вводной человека, как раньше.
6. **«Обсудить с командой» — вход, а не исход.** Обсуждающие механики (discuss, panel,
   consensus, interview, review, redteam, trace, sci) обязаны кончиться одним из двух исходов:
   фича заведена и запущена (`<team:outcome feature="{epicId}"/>` либо факт `tasks_start_feature`
   в ходе) или явный отказ (`<team:outcome declined>причина</team:outcome>`). Нет исхода — сервер
   ставит карточку `DiscussionOutcome` («Завести фичу» / «Не пошло»), молча обсуждение не
   кончается. «Командная реализация» (`implementMode`) в меню механик становится «Запустить
   фичу командой» — тот же старт из п. 2.
7. **Рабочие механики-одноходовки** («Командный спринт», автопилот, QA-цикл) в обычном чате
   остаются как есть (обычный чат не меняем), в ключевом чате фичи/штабе скрыты: там они
   и так упираются в П4 (`Task`/`Workflow`).

### 2. Модель стадий и волн

**Стадия фичи** — только `FeatureBrief.CurrentStageOf` по задачам (как сейчас). `Note.StageAtWrite`
остаётся снимком на момент записи голоса — это не вторая правда, а метка.

**Стадия штаба** — проекция, а не поле:

```
TeamStageProjection.Of(phase, openDecisionCards, planningInFlight, featureTasks):
  есть решающая открытая карточка (не WaveAdded, не только блокер)  → AwaitingDecision
  phase == Interview                                              → Interview
  planningInFlight или plan-задача фичи InProgress                 → Planning
  phase == Confirming (карточка плана ждёт «Запустить»)            → Confirming
  есть step не Done                                               → Wave
  есть review/qa/final не Done                                    → Checking
  иначе                                                           → Idle
```

Хранимое на сессии сужается до **разговорной фазы** `Phase ∈ {None, Interview, Confirming}` плюс
`Replanning`, `InterviewRounds`, `SavedMode`, `PlanVersion/ApprovedPlanVersion` — это состояние
разговора, у которого нет задач. `Stage`, `StageBeforeDecision`, `WaveNumber`, `ClosedWave`,
`PlannedWaves`, `WaveStartedAt`, `WaveActivityAt` — производные и уходят. Wire-токены
(`ToWireToken`) не меняются: бейдж фронта читает то же.

**Волна** — вычисляемая: уровень step-задачи по графу `after` (уровень = 1 + max уровня
зависимостей), нарезанный по свободным слотам машины (`ILocalExecutorRoster.SlotsFor(...).Free`
для локальных исполнителей, ~4). «Волна N из M» = текущий минимальный незакрытый уровень / число
уровней. Активность волны — из журнала фичи (`FeatureEvents`, те же `ActivityKinds`, что у
сторожа), а не из полей сессии. Номер волны **нигде не хранится** — иначе вторая точка правды
рядом с журналом и задачами.

### 3. Директива оркестратора — в системном слое, на одном предикате с гейтом

- **Текст — одна точка:** `ClaudeHomeServer.Core/Services/Prompts/OrchestratorDirective.cs`
  (как `VoicePrompts`). Три правила плюс «что делать вместо»: любая работа — задача
  (`tasks_create` / `tasks_start_feature`, исполнитель — `tasks_run_executor`); сам проект не
  меняешь ни одним путём; субагент и механика-одноходовка — не способ сделать работу мимо
  трекера; разведка — консультацией персоны или задачей разведки.
- **Предикат — один:** `OrchestratorRole = session.PersonaId != null && (IsFeatureCoordinatorChat
  || session.TeamImplement != null)`. Считается **один раз** в `TurnLaunchContextFactory`
  (сейчас стр. 235–237 — там же, где `featureCoordinator`/`coordinatorNoCode`) и передаётся
  в `PromptSessionContext.OrchestratorRole`. Второе вычисление в контрибьюторе запрещено:
  директива без гейта — пустое слово, гейт без директивы — модель бьётся в отказы.
- **Где:** контрибьютор `OrchestratorDirectiveContributor` (Main, `Services/Prompts`), секция
  `orchestrator-directive` в **системном блоке**, не хвостом хода: признак меняется только между
  ходами и уже пересоздаёт процесс CLI через `--disallowedTools` (сигнатура запуска), prefix cache
  не страдает. Состав `tools/list` не меняется.
- **Дубли убираются:** строка «Ни одна работа не выполняется без задачи» в
  `TeamImplementPrompts` заменяется ссылкой на общий текст. Настройка `CoordinatorNoCode`
  у штаба, привязанного к фиче, теряет смысл (гейт фичи действует всегда) и снимается из UI.
- **Обычный чат не меняется:** при `OrchestratorRole == false` секции нет, `ExtraDisallowed`
  тот же — это закрепляется golden-снимком.

### 4. Один будильник на фичу с бюджетом

**Будильник — `FeatureWatchService`** (вертикаль Tasks): у него уже есть состояние на диске,
кулдаун, потолок на владельца, счётчик безрезультатных и эскалация. Третий сервис не заводим.

Порядок действий тика по фиче (после существующих гардов Hold/AwaitingHuman/живой работы/мержа/
занятого чата):

1. **Отложенная реакция.** У задач фичи есть живая `ReportReactionPendingAt`, а `Hold == null`
   (пауза снялась, а доставка потерялась) — будильник забирает их тем же
   `TaskManager.TakeReportReactionsPending` (CAS) и доставляет той же карточкой, что снятие
   паузы. Свой текст про эти доклады не пишет — дублей нет по построению.
2. **Движок.** Шов `IFeatureEngineWake` (Core, `FeatureOrchestrationSeams.cs`): реализация
   в Main (`Services/Team/TeamFeatureEngineWake.cs`). Для штаб-фичи движок проверяет только
   таймаут активной волны: «Волна не двигается» (волна молчит дольше
   `TeamImplement:WaveTimeoutMinutes` от последней активности,
   `TeamWaveService.AlarmTickAsync`); раздачу волны движок не делает. Ответ `NotMine` — шаг 3.
3. **Общее напоминание** координатору (как сейчас).

**Срок пробуждения** — минимум из порога простоя (`IdleMinutes`) и запрошенного моделью:
маркер `<waiting>` в ключевом чате фичи больше не заводит свой тик, а пишет
`WaitingSince/WaitingReason`, которые будильник читает через снимок `ISessionDirectory`.

**Бюджет — на фичу:** `FeatureWatchOwnerState` получает `WakesUsed[featureId]` и потолок
`Orchestration:FeatureWatch:MaxWakesPerIteration` (параметр, дефолт 10; общий для напоминаний,
тиков ожидания и волновых таймаутов). Сброс — только человеком: кнопка «Продолжить»
на `FeatureStalled` (вводная счётчик не сбрасывает). Исчерпание или `EscalateAfter` безрезультатных — карточка `FeatureStalled`
(как сейчас). Квота пробуждений штаба агентом (`TryConsumeTeamWakeup`: доклад-блокер,
`chats_send`) — это не будильник, а защита от обхода бюджета движка; остаётся как есть.

**Что выключается:** `SessionManager.TickWaitingLoopsAsync` пропускает чаты, для которых
`IFeatureChatLinks.IsFeatureCoordinatorChat` = true (сбой шва — старый тик: потерянное
пробуждение хуже лишнего, а лишнее отсекает гард «чат занят/в очереди»);
`TeamWaveWatchdog` больше не зовёт проверку зависших волн — метод удалён: таймаут волны
доставляет единый будильник, а мёртвая зона покрывается общим напоминанием и `FeatureStalled`
(остаётся `CheckAwaitingEscalationsAsync` — это напоминание человеку о карточке, не пробуждение агента).

## Отвергнутые варианты

1. **Штаб главный, фича — отображение штаба.** Трекер уже источник правды для докладов, ревью,
   финала, мержа, обзора фич и сторожа; штаб живёт в сессиях Main и вертикали Tasks не виден.
   Обратный разрез потребовал бы дублировать всё это для сессий.
2. **Перенести штаб кодом в вертикаль Tasks.** Штаб сидит на четырёх швах ядра сессий
   (`TeamCoreSeams.cs`), вынос дороже оставляемого — решение ADR-014 в силе.
3. **Директива в промпте персоны или в секциях специальности.** Зависит от того, какая персона
   ведёт фичу, и расходится с гейтом, который от персоны не зависит.
4. **Директива хвостом хода.** Признак стабилен между пересозданиями процесса — хвост только
   тратит токены каждого хода.
5. **Третий сервис-будильник или дедуп по времени между WorkLoop и сторожем.** Остаются два
   бюджета и два набора гардов; «дедуп по времени» ломается на рестарте.
6. **Хранить стадию/номер волны на эпике.** Вторая правда рядом с задачами и журналом — ровно то,
   от чего уходим.
7. **Убрать «Командный спринт»/автопилот вовсе.** Это поведение обычного чата, а его скоуп
   этапа 1 не трогает.

## Инварианты и кто их держит

| # | Инвариант | Держит |
|---|---|---|
| I1 | Доклад исполнителя не теряется; после паузы — ровно одна реакция | `TakeReportReactionsPending` (CAS); будильник ходит только через него; тесты Ф2 + новый «пауза снята, доставка потеряна → одна карточка» |
| I2 | Один будильник на фичу; в ключевом чате фичи WorkLoop-тик и волновой сторож молчат | тест «ключевой чат + `<waiting>` → ноль директив WorkLoop-тика, одно пробуждение сторожа»; метрика пробуждений по источнику |
| I3 | Координатор (фича и штаб) не меняет проект ни одним путём | гейт П1–П9 (таблица путей ниже), `CoordinatorNoCodeTests` |
| I4 | Директива ⇔ гейт: одно значение `OrchestratorRole` | новый `OrchestratorDirectiveParityTests` + golden обычного чата |
| I5 | Стадия и волна не хранятся — вычисляются | `TeamStageProjection` + теневой режим (лог расхождения) до переключения; тест на отсутствие записей `Stage` после волны C |
| I6 | Бюджет расширяет только человек | `АвтоСтартДобавочногоПлана_НеРасширяетПотолки`; сброс `WakesUsed` — только из `SessionHub`/кнопки, тест |
| I7 | Ровно четыре шва штаба | новых `ITeam*` не заводим; связь Tasks↔Main — только Core-швы в `FeatureOrchestrationSeams.cs`; `SubsystemBoundaryTests`, `IlBoundaryRegressionTests` |
| I8 | `tools/list` не зависит от хода | исход механики и директива — без новых инструментов; `McpToolsetStabilityTests` |
| I9 | Отключаемость: Tasks выключен → штаб и чаты живы | `IFeatureEngineWake`/`IFeatureChatLinks` с no-op-фолбэком (`NoFeatureChatLinks` уже есть) |

## Пути (для таблицы разреза в хвосте эпика)

**I3 — чем координатор может сделать работу сам** (П1–П8 закрыты этапом 0; П9–П10 новые):

| Путь | Чем | Как закрыт | Шаг |
|---|---|---|---|
| П1 | `Edit`/`Write`/`NotebookEdit` | `--disallowedTools` | этап 0 |
| П2 | shell-запись | `CoordinatorWriteGuard` (эвристика, граница названа) | этап 0 |
| П3 | режим прав | `PermissionModeGuard` | этап 0 |
| П4 | `Task`/`Agent`/`Workflow` | `FeatureCoordinatorExtraDisallowed` | этап 0 |
| П5 | wsp файлы и git | там же | этап 0 |
| П6 | заметки проекта | `NotesToolset.FeatureCoordinatorDenied` | этап 0 |
| П7 | video-editor запись | `--disallowedTools` | этап 0 |
| П8 | architecture запись | `--disallowedTools` | этап 0 |
| П9 | рабочая механика из меню «Обсудить с командой» в штабе/ключевом чате (спринт, автопилот, QA) | скрыть на фронте + П4 на сервере; тест рендера меню | D2 |
| П10 | штаб с `CoordinatorNoCode=false` (до этапа 1 гейт фичи у штаба без фичи не действовал) | штаб всегда привязан к фиче → `featureCoordinator=true`; легаси-штаб без `FeatureId` получает фичу на первой вводной | B1 |

**I2 — что будит ключевой чат фичи:**

| Путь | Где | Судьба | Шаг |
|---|---|---|---|
| напоминание о простое | `FeatureWatchService.TickEpicAsync` | **единый будильник** | — |
| эскалация `FeatureStalled` | `FeatureWatchService.EscalateEpicAsync` | в будильнике, бюджет на фичу | C2 |
| тик ожидания `<waiting>` | `SessionManager.TickWaitingLoopsAsync` | для ключевого чата — запрос срока будильнику | C2 |
| таймаут волны | `TeamWaveService.AlarmTickAsync` (через `IFeatureEngineWake`) | единый будильник; сторож зависших волн удалён — мёртвую зону покрывают общее напоминание и `FeatureStalled` | C2 |
| напоминание о карточке человеку | `TeamWaveService.CheckAwaitingEscalationsAsync` | остаётся (человек, не агент) | — |
| тихий стоп асинхронного агента | `TeamAsyncAgentStallGuard` | остаётся (реакция на событие хода, не таймер) | — |
| продолжение цикла на конце хода | `SessionManager.ContinueWorkLoopAsync` | остаётся (событие, не будильник) | — |
| доклад исполнителя → ход постановщика | `TaskExecutionService` / `DelegatorReactionSubscriber` | остаётся; будильник глушится гардом «чат занят/очередь» | — |
| реакция после снятия паузы | `TaskExecutionService` + `TakeReportReactionsPending` | будильник доставляет потерянные тем же CAS | C3 |
| доклад-блокер, `chats_send` в штаб | `SessionMessagingService` / `TryConsumeTeamWakeup` | остаётся под квотой штаба | — |
| продолжение после подтверждения маршрута | `FeatureStartContinuationService` | остаётся (одноразовое событие) | — |
| автовозобновление хода | `TurnAutoResumeService` (ADR-033) | остаётся, за скобками | — |
| серверные сторожа чата | `watch_start` | за скобками (ставит сам агент/человек) | — |

**c2 — как кончается «Обсудить с командой»:** фронт `buildTeamTurnText` (механики), маркер
исхода в ходе, факт `tasks_start_feature` в ходе (`FeatureStartService.InvokeAsync`), карточка
`DiscussionOutcome` по концу хода без исхода (подписчик `TurnEventBus`), кнопки карточки
(`TeamDecisionService`).

## Разрез по волнам

Исполнителей ~4; файлы с несколькими шагами (`TeamWaveService.cs`, `FeatureWatchService.cs`)
идут строго последовательно.

**Волна A — фундамент без смены поведения (параллельно, 3 исполнителя)**

- **A1 · Директива** (backend). `Core/Services/Prompts/OrchestratorDirective.cs`;
  `PromptSessionContext.OrchestratorRole` (`Core/Services/Turn/IPromptSectionContributor.cs`);
  вычисление в `Services/Sessions/TurnLaunchContextFactory.cs` + проброс туда, где строится
  `PromptSessionContext`; `Services/Prompts/OrchestratorDirectiveContributor.cs` + регистрация;
  `Services/Team/TeamImplementPrompts.cs` — дубль правила на ссылку. Тесты: golden обычного
  чата без секции, фича/штаб с секцией, паритет с гейтом.
- **A2 · Проекция стадии в тени** (backend). `Services/Team/TeamStageProjection.cs` (чистая
  функция) и вызов рядом с каждой записью `Stage` в `TeamWaveService`, `TeamDecisionService`,
  `TeamPlanningService`, `TeamTurnCompletionService`, `TeamEnableService` — лог и счётчик
  расхождения, поведение не меняется. Юнит-таблица проекции.
- **A3 · Шов и бюджет будильника** (backend). `IFeatureEngineWake` + `NoFeatureEngineWake` в
  `Core/Services/FeatureOrchestrationSeams.cs`; поля ожидания в `FeatureIndexSession`
  (`Tasks/Projector/FeatureIndex.cs`) и снимке `ISessionDirectory`; `WakesUsed` в
  `FeatureWatchOwnerState`, конфиг `MaxWakesPerIteration`. Регистрация в `TasksSubsystem.cs` /
  `Program.cs`. Без реализации шва — поведение то же.

**Волна B — штаб на фиче (зависит от A2)**

- **B1 · Старт штаба = старт фичи в текущем чате** (backend). `SessionTeamImplement.FeatureId`
  (`Core/Models/Session.cs`); старт в текущем чате (`Services/Composition/FeatureStartService.cs` —
  новая ветка без создания чата, либо `TeamEnableService` через `TaskManager`); шаблон
  `builtin-team`; «Запустить» в `TeamWaveService` (~стр. 316) создаёт step-задачи с `FeatureId`,
  `Role=step`, `StepRef`, `after`, plan-задачу закрывает; легаси-штаб получает фичу на первой
  вводной (`ResetTeamIterationOnUserInput`). После B1 штаб автоматически под гейтом фичи (П10).
- **B2 · Вычисляемые волны** (backend, после B1, тот же файл). `TeamWaveService.SelectWave` →
  уровни по `after` + `ILocalExecutorRoster.SlotsFor`; `WaveNumber/ClosedWave/PlannedWaves` в
  тени сравниваются с вычисленными.
- **D1 · Исход обсуждения** (backend, параллельно с B2). Маркер `<team:outcome …>` в
  `TeamProtocolMarkers`; подписчик конца хода механики; вид `DiscussionOutcome` в
  `TeamEscalationKind` + действия в `TeamEscalationActions`; обработка кнопок в
  `TeamDecisionService`. Метка механики в тексте хода — от фронта, детект на сервере.

**Волна C — переключение (зависит от A, B)**

- **C1 · Стадия только проекцией** (backend, после B2). Читатели `Stage` → проекция; поле
  сужается до `Phase`; `StageBeforeDecision` удаляется; старый `Stage` в `data/sessions.json`
  читается и игнорируется (без смены формата бэкапа).
- **C2+C3 · Единый будильник** (backend, одним шагом — один файл). `Services/Team/
  TeamFeatureEngineWake.cs`; порядок «отложенная реакция → движок → напоминание» в
  `FeatureWatchService`; срок от `<waiting>`; пропуск в `SessionManager.TickWaitingLoopsAsync`;
  `TeamWaveWatchdog` проверку зависших волн не зовёт — метод удалён (таймаут волны доставляет
  будильник, мёртвую зону покрывают общее напоминание и `FeatureStalled`).
- **B3+D2 · Фронт** (Полина, параллельно с C). Бейдж и маркер штаба — стадия с сервера (токены
  те же), ссылка на фичу из штаба; снять тумблер «Координатор не пишет код»; `buildTeamTurnText`:
  обвязка исхода для обсуждающих механик, `implementMode` → «Запустить фичу командой», рабочие
  механики скрыты в штабе/ключевом чате (`frontend/src/features/team/teamMechanics.ts`,
  `Composer.tsx`); карточка `DiscussionOutcome` — существующим компонентом эскалации.
  `TeamMechanicsPromptCatalog` + `TeamMechanicsCatalogTests` — синхронно.

**Волна E — приёмка и документы**

- Вера: сценарии c2 (обсуждение → фича/отказ), c3 (координатору «поправь файл» → задача, обычный
  чат — правит сам), c4 (`<waiting>` в ключевом чате → одно пробуждение, бюджет → `FeatureStalled`).
- Регрессии этапа 0 (c5): `CoordinatorNoCodeTests`, тесты `FeatureWatchService` (В2-W1/W2/W2F),
  Ф2 (`ReportReactionPending*`), `McpToolsetStabilityTests`, сторожа границ.
- Документы: `team-implement-mode.md` (разделы «Схема», «Непрерывный контур», «Бюджет»,
  «Правило „любая работа — через задачу"» — на этот ADR), строка в `CLAUDE.md` (без раздувания).

## За скобками

- CLI-транспорт, `--agents`, состав `tools/list`.
- Обычный чат и одиночные задачи; «Командный спринт», автопилот, QA-цикл в обычном чате.
- `tasks_start_feature` из чужого чата (создание чата руководителя) — как есть.
- Очередь и лимит параллельных фич, мерж-гейт, worktree-механика штаба.
- `Note.StageAtWrite` (снимок, не правда).
- Контракты персон (Софья, Егор) — правятся отдельно, если директива их дублирует.
- Медиа-инструменты, пишущие в `.cc-attachments` (не работа над кодом).

## Последствия

- Командная работа запускается одним механизмом — фичей; штаб виден в «Фичах», в сторожах и в
  статистике без отдельной ветки.
- Пользователи, выключившие «Координатор не пишет код», теряют эту возможность — осознанно.
- Самая рискованная часть — C1 (1421 строка `TeamWaveService` пишет `Stage`); поэтому A2 и B2
  идут в теневом режиме, и переключение делается только по нулевому расхождению на живых штабах.

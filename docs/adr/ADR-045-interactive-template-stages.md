# ADR-045: интерактивные этапы шаблона — интервью, показ и согласование результата

- **Статус:** принято 2026-12-10 (разрез Александра `d605d245`, эпик `91846d44`); код — ветка `fix/team-plan-once`, шаги P2-1…P2-6, S-RC, S-AP, S-DL, S-IV, S-IVS, F-A, F-A2, F-B.
- **Связано:** [ADR-043](ADR-043-feature-team-unified-loop.md) (единый контур фичи и штаба — здесь уточнён артефакт плана); макеты и словарь текстов — [feature-interactive-stages-proposal.md](../mockups/feature-interactive-stages/feature-interactive-stages-proposal.md); как это выглядит в штабе — [team-implement-mode.md](../architecture/team-implement-mode.md), раздел «Один план — одно согласование на версию».

## Контекст

До этой фичи у этапов маршрута был один «результат» и одна поверхность решения — карточка
плана штаба. Интервью жило только фазой разговора штаба, у нештабной фичи его не было вовсе.
Дизайн и бриф показывать было негде, кроме текста задачи. «Показать результат» и «потребовать
согласования» были одним и тем же нажатием «Запустить». А гейт зависимых шагов
(`TaskManager.FeatureRouteLaunchRefusal`) проверял предшественников только у узла слияния
(≥2 родителя): у шага «после plan» гейта не было совсем.

Отдельная беда — план штаба: одна согласованная версия могла породить несколько задач
`role=plan` (повторный клик, рестарт, вторая волна той же версии), а писать plan-задачу
штаб-фичи мог любой путь, включая MCP.

## Решение

### 1. Интервью — отдельная роль и этап, режим — `Presence`

- `TaskRoles.Interview = "interview"` — серверная роль: её нет в `TaskRoles.All`, она лежит в
  `TaskRoles.ServerOnly` / `AllInternal`. Внешние двери (MCP/REST create и update) её отклоняют
  (`ValidateFeatureFields`), в enum MCP `tasks_create` её нет.
- Режимы — существующий `WorkflowStagePresence`, нового enum нет: «Обязательно» = `on`,
  «По ситуации» = `optional`, «Выключено» = `off` (этапа в маршруте нет). `WorkflowRules`
  разрешает в шаблоне не больше одного interview-этапа.
- Артефакт — задача `role=interview`. Пишут её **только** `TaskManager.RecordInterviewStart`
  (создание при входе этапа в работу, идемпотентно по маркеру `<!-- ccs-interview:{epic}:{stage} -->`
  под замком) и `TaskManager.RecordInterviewBrief(epicId, text, outcome, reason)` (закрытие:
  `held` — бриф, `skipped` — только для `optional` и только с причиной 1–200 символов).
  `ResultVersion` растёт на каждом закрытии.
- **Кто ведёт.** Штаб — координатор в фазе `Interview`; фазу включает `TeamEnableService` по
  `Presence` этапа (`off` или этапа нет → фаза `None`, первая вводная сразу в планирование).
  Маркер работы координатора → `RecordInterviewBrief(held)`, пропуск → `RecordInterviewBrief(skipped)`.
  Нештабная фича — ключевой чат: директива оркестратора получает строку
  `OrchestratorDirective.InterviewStageLine`, пока у чата есть открытая interview-задача
  (шов `IFeatureInterviewStage`); `tasks_complete` по ней из её `LinkedSessionId`
  переадресуется в `RecordInterviewBrief`. Запуск исполнителя по роли `interview`
  `TaskExecutionService` отклоняет на обоих входах.
- **Штатный старт (S-IVS).** `RecordInterviewStart` в боевом коде зовёт одно тело —
  `FeatureInterviewStarter.TryStart(epicId)`, и у штабной, и у нештабной фичи. Его вызывают
  три пути:
  - сигнал `TaskManager.WorkflowRouteRecorded` (любое подтверждение маршрута: ручное, авто,
    обновление «до vN», с записью старта фичи и без) — обработчик
    `FeatureStartContinuationService` стартует этап синхронно, до продолжения старта;
  - восстановление и resume — `FeatureStartContinuationService.TryDeliverAsync`: сигнал потерян
    рестартом или не приходил, этап стартует перед доставкой продолжения;
  - включение штаба — `TeamEnableService`.

  Старт решает наличие interview-этапа в замороженном маршруте (`route.Stages`), а не `Approval`:
  маршрута нет или этап снят — исход `NotInRoute`. Ключ — первое живое звено цепочки ключевых
  чатов (`FeatureKeyChain.FirstLive` по живому справочнику сессий). Живого ключевого чата нет —
  `RecordInterviewStart` не зовётся и задача не создаётся (null-ключ дал бы бесхозную задачу),
  исход `NoLiveKeyChat`; исключение внутри — `Failed`, путь подтверждения оно не роняет.
  Повторы идемпотентны маркером под замком: сигнал, восстановление и включение штаба дают одну
  задачу. Текст продолжения строится по исходу: `Started` — «сначала интервью, cut до брифа не
  создавай»; `NoLiveKeyChat`/`Failed` — «интервью не начато, доложи человеку», без cut;
  `NotInRoute` — прежний текст про cut.
- **Бриф не копируется** в задачи-наследники. Единственный читатель —
  `FeatureInterviewBrief.Read` (последний Done-артефакт interview; при пропуске или отсутствии —
  вводная старта с пометкой). Исполнители cut/design/plan получают блок «Бриф интервью» в
  постановке через шов `IFeatureBriefReader`. В коде тип называется `InterviewBrief`, голого
  `Brief` нет: `brief` на странице фичи — это «Сводка состояния».
- **Причина рекомендации.** `WorkflowProposal.StageReasons` — короткая причина (≤120 символов)
  по каждому optional-этапу в том же вызове `WorkflowRecommender` (белый список — optional-этапы
  выбранного шаблона). Снятие моделью interview авто-подтверждению маршрута не мешает, снятие
  остальных optional-этапов — мешает, как раньше. Выбор человека при подтверждении сильнее и
  замораживается в `RouteStage`.

### 2. `Show` и `Approval` — независимые атрибуты этапа

- `WorkflowStage.Show/Approval` (и `Executor` у plan) — аддитивные nullable-поля, допустимы
  только у ролей `interview|plan|design` (`WorkflowRules`). При подтверждении маршрута они
  замораживаются в `RouteStage` вместе с `Presence`; правка шаблона после этого маршрут не меняет.
- `Approval=true` принудительно включает `Show`: в редакторе и диалоге подтверждения
  «Показать» заперт включённым.
- **`Show` управляет только карточкой в ленте ключевого чата.** Результат этапа доступен со
  страницы фичи всегда («Планы и макеты» строятся проектором независимо от `Show`), карточка —
  отдельная настройка.
- **`Approval` управляет ожиданием решения человека** и гейтом наследников (п. 4).

**Выбор человека при подтверждении (F-A2).** Контракт двери
`POST api/tasks/{id}/workflow/confirm` (`TaskWorkflowController.Confirm`):

- Тело `ConfirmRequest { templateId, scope, skipped, gates? }`, где
  `gates: { [stageId]: StageGateOverride { show?, approval? } }` (`null` — поле не меняли,
  `Executor` не перекрывается). Без `gates` запрос и поведение прежние — так шлют старые клиенты
  и путь «Обновить маршрут до vN».
- Оверрайды кладутся на **копии** этапов после `WorkflowGraph.Resolve` единственной функцией
  `WorkflowGraph.ApplyGates`: шаблон и стор шаблонов не меняются. Применённые оверрайды
  хранятся рядом с маршрутом в `FeatureWorkflow.Gates` (аддитивное nullable, `WhenWritingNull`;
  `null` — оверрайдов не было), сами значения заморожены в `RouteStage.Show/Approval`.
- **Отказ 400 без записи маршрута** (режим `GateApplyMode.Direct` — явные `gates` запроса):
  пустой id, этап не из построенного маршрута (в том числе снятый в `skipped`), роль не
  `interview|plan|design`, пустое значение, прямое противоречие `approval:true` + `show:false`
  и итоговая пара после наложения `Approval=true` + `Show=false` (частичный `show:false` на этапе,
  у которого `Approval=true` задан шаблоном). `approval:true` без `show` выставляет `Show=true`.
- **Заморозка при первом подтверждении.** С `gates` `TaskManager.ConfirmWorkflow` зовётся с
  `requireUnconfirmed`: проверка «маршрут уже подтверждён» идёт под замком, поэтому
  авто-подтверждение между чтением и записью гейтами человека не затирается. Маршрут уже
  есть — `409 route_gates_frozen` («показ и согласование этапов больше не меняются»), записи нет.
- **Наследование при обновлении того же шаблона.** Без `gates` и с тем же `templateId`
  прежние `FeatureWorkflow.Gates` переносятся на новый маршрут (как `Skipped`, B03): остаются
  только этапы, которые есть в новой версии и интерактивны, пропавшие отбрасываются молча, без
  400. Режим `GateApplyMode.Inherited` противоречие не отклоняет, а выравнивает (`Show=true`):
  гейт согласования запечатать нельзя, ответ 200. В шаблон наследование не пишет. Другой
  шаблон или неподтверждённый эпик — оверрайдов нет, значения шаблона.

### 3. `StageGates` — единственный резолвер дефолтов, совместимость старых маршрутов

`ClaudeHomeServer.Tasks/StageGates.cs`: `StageGates.For(workflow, stageId, staff)` разворачивает
отсутствующие поля замороженного маршрута в прежнее поведение — plan штаб-фичи `Show+Approval`,
прочие этапы `Show` без `Approval`, `Executor` — `staff` у штаб-фичи и `task` у прочих.
Штабность передаёт вызывающий (привязка `SessionTeamImplement.FeatureId`), а не id шаблона;
не знающий привязки передаёт `false` (fail-closed).

Где важно отличить «задано явно» от дефолта, читается **сырое** поле, а не резолвер — дефолт
`staff+plan=true` неотличим от явного и запер бы старые фичи:

- `StageGates.IsApprovalExplicit(stage)` — гейт наследников и правило добавочного плана;
- `TaskManager.ApplyStageResultVersion` — переход артефакта в Done: поле `Approval=true` →
  `pending`, `false` → `approved/auto`, поля нет (старый маршрут) → решения нет вовсе;
- `TeamPlanService.PlanLedByTask` — режим «план ведёт задача» только при явном `Executor=task`;
- `TaskManager.RoutePlanIsStaff` — область гейта plan-задачи штаб-фичи на публичных дверях (п. 6).
  Явный `Executor` этапа plan решает первым: `staff` — гейт есть, `task` — гейта нет, в том
  числе у `builtin-team`. Только когда поля `Executor` нет (маршруты `builtin-team` до v2),
  решает fallback по `TemplateId == builtin-team`; у прочих шаблонов без поля гейта нет —
  план там по-прежнему заводят задачей.

Пресеты v2 (`WorkflowTemplateStore`): `builtin-team` — interview `optional`, plan `on` ·
`Executor=staff` · `Show` · `Approval`; `builtin-full-cycle` и `builtin-parallel-cycle` —
interview `optional`, design и plan показываются без согласования; `builtin-fast-track` —
interview `off`, plan без показа. `EnsureBuiltIns` обновляет сохранённый пресет до v2 только
если копия совпадает с кодовой v1 (админ не правил); правленая копия остаётся как есть.
`FormatVersion` стора шаблонов и `BackupSchema.Version` не росли — все поля аддитивные.

### 4. Версия и решение живут на задаче-артефакте; писатель — `DecideStageResult`

- На задаче-артефакте этапа (interview, design, plan-задача режима `task`, артефакт плана
  штаба) аддитивно: `TaskItem.ResultVersion` и `TaskItem.StageDecision { Version, State, By,
  At, Comment }`, `State ∈ pending | approved | returned | superseded`. Второго стора
  результатов нет.
- **Единственный писатель решения человека — `TaskManager.DecideStageResult(taskId, version,
  decision, comment, actor)`** под локом задачи. `version` обязателен: несовпадение с
  `ResultVersion` или `State != pending` → `Stale` (на двери — `409 stale_version`); то же
  решение той же версии → `Unchanged` (идемпотентно, 200). `returned` требует комментарий
  1–4000 символов и открывает задачу заново (`InProgress`); следующий Done даёт `vN+1`.
- Переход в Done при `Approval=true` ставит `pending` и `SetAwaitingHuman("согласование vN")` —
  существующее «Ждёт вас»: будильник фичи видит ожидание человека, а не простой. Решение
  снимает ожидание. Правка `ResultMarkdown`/`PlanSteps` у Done-артефакта с `pending`
  отклоняется («Результат ждёт согласования; верните на доработку»).
- **Правило «одна версия — один артефакт — одно решение».** У каждой версии результата один
  артефакт и одно решение. Карточка версии одна: id `stage-result:{taskId}:v{N}`, запись
  `AppendStoredOnceAsync` с дедупом по id.
- **`superseded` в сторе ставит только `WithdrawPreviousStaffPlans`** (внутри `RecordStaffPlan`):
  при новой версии артефакта плана штаба прошлые артефакты — это отдельные задачи, и их решение
  переводится в `superseded` (только если решение было) до вердикта `withdrawn`.
- **У обычных артефактов** (interview, design, plan-задача режима `task`) новая версия — та же
  задача: `ApplyStageResultVersion` на следующем Done перезаписывает `StageDecision` записью
  новой версии (`pending` или `approved/auto`). Решение прошлой версии отдельно не хранится и в
  `superseded` не переводится; `DecideStageResult` такое состояние не пишет вовсе.
- **Пометка `superseded` у карточки старой версии в ленте — клиентская** (`chatReducer`: в ленте
  есть версия новее), серверным состоянием она не является: бэк старую карточку не переиздаёт,
  а в снимке истории остаётся состояние на момент публикации.

**Таблица путей: кто пишет `StageDecision`**

| Путь | Чем закрыт |
|---|---|
| REST `POST api/tasks/{id}/stage-decision` | сервисный токен → 403; `FeatureOwnerGate` (только владелец проекта, `feature_owner_only`) → `DecideStageResult` |
| Хаб `RespondTeamPlan` Run, режим `staff` | `DecideStageResult` не зовётся: артефакта до волны нет; волна пишет его через `RecordStaffPlan(approvedBy = человек)` уже `approved` |
| Хаб `RespondTeamPlan` Edit, режим `staff` | `DecideStageResult(returned, правка)` по артефакту версии (`FindStaffPlanArtifact`), если он `pending`; иначе только перепланирование |
| Хаб Run / Edit / текстовая правка, режим `task` | `DecideStageResult(approved / returned)` по `FindTaskModePlan` — plan-задача и карточка плана один артефакт |
| Добавочный план при `AutoWaves` старого маршрута | волна по поводу `StateCatchUp` → `RecordStaffPlan(approvedBy = "auto")` |
| Переход артефакта в Done | `ApplyStageResultVersion` внутри `TaskManager`: `pending` или `approved/auto` по сырому `Approval` |
| Новая версия артефакта плана штаба | `RecordStaffPlan` → `WithdrawPreviousStaffPlans`: прошлые — `superseded` и `withdrawn`; единственный писатель `superseded` |
| Новая версия обычного артефакта | `ApplyStageResultVersion` на Done: `StageDecision` той же задачи перезаписывается решением `vN+1`, `superseded` не пишется |
| MCP `tasks_update` / `tasks_complete` / `tasks_create`, REST-двери правки задач | полей решения в DTO нет; `Verification` на артефакте согласованием не считается |
| MCP-инструмент согласования | его нет: агент согласовать не может |

### 5. Серверный гейт зависимостей

`TaskManager.FeatureRouteLaunchRefusal` проверяет согласование **для любого числа родителей**:
если у родителя `Approval` задан явно (`StageGates.IsApprovalExplicit`) и последняя Done-версия
его артефакта не `approved`, запуск отклоняется: «этап «{title}» ждёт согласования человеком
(vN)». Rework, consult и дефекты освобождены, как у гейта слияния. Проверку проходят оба входа
`TaskExecutionService` (ручной запуск и запуск после claim). Штабной артефакт плана рождается
уже `approved`, поэтому собственную волну гейт не запирает.

### 6. Артефакт плана штаб-фичи пишет только `RecordStaffPlan`

- `TaskManager.RecordStaffPlan(featureId, planId, version, steps, …, approvedBy)` создаёт
  задачу `role=plan` (Done, `PlanSteps` из под-задач, `ResultVersion=1`, решение `approved`)
  с маркером `<!-- ccs-team-plan:{planId}:v{version} -->`. Поиск маркера и вставка идут под
  замком: повторный клик, рестарт, вторая волна той же версии возвращают тот же артефакт и
  доводят снятие прошлых. Прошлые версии — `withdrawn` с пометкой «заменено {id}».
- Зовёт его только волна (`TeamWaveService.StartWaveCoreAsync`) по перечитанному каноническому
  плану, до создания step-задач. Автор решения — человек, если волна идёт по авторизованному
  «Запустить» этой версии (`ApprovedPlanVersion == plan.Version` и повод `UserCommand`), иначе `"auto"`.
- Гейт на публичных дверях: через `Create`/`Update` plan-задачу штаб-фичи (`RoutePlanIsStaff`)
  нельзя создать, писать ей `PlanSteps`, снять вердиктом `withdrawn` или перенести в другую
  фичу — флаг `staffPlanWriter` передаёт только `RecordStaffPlan` (`CreateInternal` и
  `UpdateInternal` закрытые).
- Карточка `stage_result` у штабного артефакта не заводится (`IsStageArtifact` его исключает):
  его поверхность — существующая карточка плана `TeamPlanMessage`.

### 7. Правило добавочного плана при `AutoWaves`

Добавочный план — новая вводная человека в идущем штабе с `AutoWaves` (не перепланирование).
Раньше он утверждался без клика: вводная и была решением. Теперь (`TeamPlanService`, S-AP):

- **новый маршрут с явным `Approval=true` у plan** — авто-утверждения нет: фаза `Confirming`,
  карточка ждёт «Запустить» / «Изменить план»;
- **старый маршрут без поля `Approval`** — прежнее поведение: план утверждён, волна раздаётся
  поводом `StateCatchUp`, артефакт пишется `approved` с автором `"auto"`.

### 8. Карточка результата этапа

`StoredStageResultMessage` (wire `stage_result`): `TaskId`, `StageId`, `Role`, `Version`,
`State`, `Summary`, `MockupPaths`, `DecidedBy`, `Comment`. Публикуется в ключевой чат фичи
вместо доклада о завершении (`TaskExecutionService.PublishStageResultAsync`); сверка
`FeatureWatchService` на тике и старте дописывает пропущенную карточку для Done-артефакта с
`Show=on`. Решение, принятое до рестарта, живёт в сторе задач и не теряется. Кнопки карточки
и страницы фичи зовут один и тот же REST.

## Цена

- Закрытый набор `TaskRoles` расширен серверной ролью: сторожа ролей, проектор и фронт
  (`FeaturePlanRole`, подписи) знают про `interview`.
- В четырёх местах читается сырое поле маршрута мимо резолвера (`IsApprovalExplicit`,
  `ApplyStageResultVersion`, `PlanLedByTask`, `RoutePlanIsStaff` — п. 3) — это осознанное
  исключение из правила «только `StageGates.For`», и каждое помечено в коде.
- Штабной артефакт плана — исключение из общего перехода в Done: он рождается `approved`
  и `pending` не бывает никогда; его поверхность решения — карточка плана, а не `stage_result`.
- Согласованный результат назад не открывается: путь один — новая версия через возврат или
  перепланирование. Уже запущенные наследники не останавливаются.
- Интервью без живого ключевого чата не заводится вовсе (п. 1, исход `NoLiveKeyChat`): фича
  ждёт человека с текстом «интервью не начато», а не создаёт бесхозную задачу.
- Гейты человека меняются только в диалоге первого подтверждения маршрута: после него
  поправить показ или согласование нельзя (`409 route_gates_frozen`, п. 2), путь один —
  обновление шаблона, которое наследует прежний выбор.

## Отвергнутые варианты

- **Атрибут `plan.Interview`** (прежнее предложение P2-1/P2-2/P2-5). Интервью — отдельный вид
  работы со своим итогом, который читают cut, design и plan. Атрибут плана не дал бы ни режима
  «по ситуации», ни брифа для этапов до плана.
- **Второй стор результатов этапов.** Версия и решение рядом с задачей — одна точка правды;
  отдельный стор пришлось бы сверять с задачами после каждого возврата, рестарта и снятия.
- **MCP-инструмент согласования.** Решение по результату принимает человек-владелец; агент,
  согласующий собственный итог, обнуляет смысл гейта. Поэтому нет ни инструмента, ни полей
  решения в `tasks_update`/`tasks_complete`, а `Verification` решением не считается.
- **Читать резолвер для правила добавочного плана и гейта.** Дефолт `staff+plan=true` запер бы
  старые фичи без возможности согласовать; мутация «резолвер вместо сырого поля» красит
  тест `AddWaves_СтарыйМаршрут_Авто`.
- **Новая карточка вместо карточки плана штаба.** План штаба человеку уже знаком; режим
  `task` показывается тем же видом через адаптер `PlannedStep`.

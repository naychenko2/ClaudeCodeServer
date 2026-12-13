using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Services.Team;

// Запуск работы, закрытие интервью, реакция человека на карточку плана, эскалации
// и остановка практики (этап 4, шаги 2г-3е и 2г-3ж, волны Г и Д плана выноса штаба,
// docs/research/session-core-split-2026-09.md). Сюда переехало тело восьми блоков
// SessionManager, которые раньше жили вперемешку с ядром:
//
// Волна Г:
//   • StartTeamWorkAsync — маркер работы `<team:work/>` от координатора: готовит состояние
//     режима (стадия Interview/Planning/Idle → Planning, сброс серии пробуждений на
//     итерации Idle, погашение устаревшей карточки на Confirming) и зовёт
//     RunTeamPlanningAsync. Точка входа для классификации вводной как работы — сброс
//     серии ИМЕННО здесь, а не на приёме сообщения (разговорный ход в Idle её не трогает).
//   • CloseTeamTalkAsync — маркер разговора `<team:talk/>` от координатора: выход из
//     интервью без работы, режим человека возвращается, серия не трогается. Третья
//     дверь в мёртвую зону конвейера закрыта тем же предикатом и вызовом раздачи, что
//     у двух других точек выхода из ожидания.
//   • RespondTeamPlanAsync — реакция человека на карточку плана (Run/Reassign/Cancel/Edit):
//     подготовка к запуску волны, смена исполнителя, отмена, серверное перепланирование.
//     Содержит развилку «активный аккумулятор против диска» для неактивного чата и
//     гард устаревшей карточки (M8) с гашением через ResolveStalePlanCardAsync.
//
// Волна Д:
//   • PublishTeamEscalationAsync — публикация карточки остановки (запись в ленту +
//     стадия «ждёт решения», переживает рестарт). Единая точка публикации для штабных
//     триггеров (блокер, таймаут, отклонение плана) и кнопки «Остановить».
//   • GetOpenTeamEscalationsAsync / MarkTeamEscalationRemindedAsync — повторные напоминания
//     сторожа (TeamWaveService.CheckAwaitingEscalationsAsync). Оба прячут развилку
//     Accumulator/диск за публичными методами ядра (ListOpenEscalationsAsync и
//     MarkEscalationRemindedAsync) — вертикаль не получает ни SessionEntry, ни Accumulator.
//   • RespondTeamEscalationAsync — реакция человека по карточке остановки
//     (runNext / resume / retryPlan / finish / stop / keepFixing / skip / drop / editRest /
//     answer; неизвестное действие отклоняется ДО погашения карточки). Самый крупный блок эскалаций: карточка гаснет, состояние правится
//     транзакцией, координатору уходит ход с текстом решения.
//   • StopTeamImplementAsync — «Остановить» (кнопка человека): едет вместе с
//     RespondTeamEscalationAsync, потому что это вторая половина той же кнопки: карточку
//     возврата поднимает RespondTeamEscalationAsync, а состояние ставит Stop. Комментарий
//     в коде прямо называет их одной точкой (сбой 28.08.2026).
//
// Все восемь блоков работают с состоянием SessionTeamImplement (через шов WithTeamState) и
// публичным API ядра (BroadcastAsync/ResolveOwnerId/GetById/FindActivePlanAsync/
// ListOpenEscalationsAsync/MarkEscalationRemindedAsync/ResolveEscalationAsync/RunTeamPlanningAsync/
// EnterInterviewAsync/BroadcastTeamImplementAsync/SaveSessions). Развилки «Accumulator vs диск»
// спрятаны внутри ядра — это не пятый шов, а новые методы в существующий контракт публичного API.
//
// Собственные помощники (IsStalePlanCard/WaveStartPendingAfterDecision/RestoredPreWaveStage)
// живут private static (или internal static) внутри класса: они узкие и другому сервису
// не нужны. Обработчики WaveStarter/EscalationRaiser/SubtaskDropHandler с шага 2г-4 живут
// в TeamCoordinator и читаются через _sessions.TeamHandlers (прежде — Func-свойства ядра;
// разбор, почему это был круговой маршрут, а не разрыв цикла, —
// docs/research/team-di-migration-2026-09.md §3).
//
// Owning-паттерн (как TeamCoordinator/TeamStateService/TeamPlanService): экземпляр создаётся
// в конструкторе SessionManager, а не через DI. Так разорван цикл «SessionManager хочет
// TeamDecisionService, TeamDecisionService хочет SessionManager» без Lazy<T> и без новых
// Func-каналов. Когда придёт шаг 2г-4, регистрация переедет в Program.cs, а owning-обёртки
// в SessionManager будут сняты.
internal sealed class TeamDecisionService
{
    private readonly SessionManager _sessions;
    // Швы данных «штаб → ядро» (этап 4, шаг 2г-3б; объявления — TeamCoreSeams.cs). Пока
    // приходят upcast'ом из того же SessionManager: конструктор не меняется, чтобы шов не
    // потянул за собой правку тестов (их 116, и переезд их arrange — работа шага 2г).
    private readonly ITeamSessionDirectory _dir;
    private readonly ITeamHistoryStore _history;
    private readonly ITeamRunState _run;
    private readonly ITeamTurnIntake _intake;
    private readonly PersonaManager _personas;
    private readonly ILogger<TeamDecisionService> _log;
    // Прямые ссылки на sibling-сервисы вертикали (волна 3, шаг 2г-4): вместо owning-обёрток
    // ядра вызовы идут на TeamStateService/TeamPlanService напрямую.
    private readonly TeamStateService _state;
    private readonly TeamPlanService _plan;
    // Ф-2.48: гашение карточки блокера снимает и ожидание человека той же задачи. Стор задач
    // и вещатель доски приходят теми же штатными направлениями, что у ядра (Main → Tasks,
    // шов Ф4); null — их нет в контейнере (подсистема задач выключена), ожидание не трогается.
    private readonly TaskManager? _tasks;
    private readonly ISessionBroadcaster? _broadcaster;

    internal TeamDecisionService(SessionManager sessions, ITeamSessionDirectory dir,
        ITeamHistoryStore history, ITeamRunState run, ITeamTurnIntake intake,
        PersonaManager personas, TeamStateService state, TeamPlanService plan,
        ILogger<TeamDecisionService> log, TaskManager? tasks = null, ISessionBroadcaster? broadcaster = null)
    {
        _sessions = sessions;
        _dir = dir;
        _history = history;
        _run = run;
        _intake = intake;
        _personas = personas;
        _state = state;
        _plan = plan;
        _log = log;
        _tasks = tasks;
        _broadcaster = broadcaster;
    }

    // Новая вводная разложена планировщиком и уходит в волну (Э5). Гард по стадии: работу
    // разворачиваем только когда итерация не идёт — иначе маркер посреди волны запустил бы
    // вторую поверх первой. «Остановить» удерживает маркеры в стадиях идущей итерации, но
    // не новую вводную в ожидании: классифицированная как работа — она и есть решение
    // человека продолжить (спека «Бюджет»: «Остановить» относится к прошлой итерации).
    // feedback — правка человека к текущему плану («Изменить план»): планировщик
    // пересобирает план под неё (см. TeamPlanningService.BuildPlannerPrompt).
    public async Task StartTeamWorkAsync(string sessionId, string request, string? feedback = null)
    {
        if (_sessions.GetById(sessionId) is not { } session) return;
        if (session.TeamImplement is not { } team) return;
        // P1-1 (дефект 5b72a084 — дубль планирования): ОДИН вход в планирование на чат.
        // Захват атомарный и берётся ЗДЕСЬ — до чтения стадии и до первого await: окно
        // между чтением стадии и SetPlanningInFlight (флаг ставит только
        // RunTeamPlanningAsync, TeamPlanService.cs:337) закрыто рантайм-меткой
        // (ITeamRunState.TryClaimTeamPlanning, ключ — чат). Отклонённый вход ничего не
        // пишет (версия, Replanning) — лог и выход, без исключения и карточки. Снятие —
        // в finally при любом исходе: упал — вход снова открыт (retryPlan планирует снова).
        if (!_run.TryClaimTeamPlanning(sessionId))
        {
            _log.LogInformation("Маркер работы в чате-штабе {SessionId} пропущен: вход в планирование уже занят другим вызовом",
                sessionId);
            return;
        }
        try
        {
            // Э8: интервью — легальная точка выхода в план (маркером его и закрывает координатор).
            // Confirming (правка плана текстом, прод 2026-08-04): координатор получил правку и
            // обязан пересобрать план маркером работы (PlanEditProtocol) — до фикса маркер здесь
            // молча проглатывался, и человек оставался со старой карточкой.
            // P1-1: Planning из допустимых УБРАН — план штаб-фичи строит сервер сам, и маркер
            // в уже идущем планировании (planningInFlight или plan-задача InProgress дают
            // вычисляемую стадию Planning, TeamStageProjection.cs:41) — дубль: второй
            // планировщик и вторая карточка той же версии (репро 5b72a084).
            // C1b1: стадия — через единый читатель (штаб-фича — проекция от фазы и фактов,
            // легаси — сохранённая Stage).
            var stage = TeamStageReader.Read(sessionId, team, _history, _run, _tasks, _log);
            if ((team.Stopped && stage != TeamImplementStage.Idle)
                || stage is not (TeamImplementStage.Interview
                    or TeamImplementStage.Idle
                    or TeamImplementStage.Confirming))
            {
                _log.LogInformation("Маркер работы в чате-штабе {SessionId} пропущен: стадия {Stage}, остановка {Stopped}",
                    sessionId, stage, team.Stopped);
                // AR1 (пункт б): отказ гарда — не только лог. Один служебный ход координатору
                // на подряд идущие отказы одной стадии (метка чат+стадия в рантайме штаба,
                // сбрасывается сменой стадии): человек обязан увидеть, почему перепланирование
                // не началось, — молчаливый пропуск маркера и был вариантом (б) инцидента
                // (чат фичи 95956633). Отказ по занятому входу (TryClaimTeamPlanning выше)
                // остаётся тихим: планирование уже идёт.
                if (_run.TryNotifyMarkerRejection(sessionId, stage))
                {
                    await _intake.SendOrEnqueueAsync(sessionId,
                        TeamImplementPrompts.WorkMarkerRejectedTurn(stage, team.Stopped),
                        senderPersonaId: null, silent: true, suppressTasksExecute: true);
                }
                return;
            }

            // Интервью закончено — идёт планирование. Фазу двигаем ДО вызова планировщика:
            // он работает секунды, и всё это время бейдж обязан показывать «планирование», а не
            // «интервью», в котором человек ждал бы новых вопросов. План-режим остаётся: обе
            // стадии живут в одном непрерывном план-режиме.
            // C1c (I5): стадия не хранится — «планирование» проекции дают planningInFlight и
            // InProgress-задача плана (правило 3), которые RunTeamPlanningAsync ставит сам;
            // в хранилище уходит только фаза.
            if (stage == TeamImplementStage.Interview)
            {
                // P2-2 (пункт 6, I1): гард интервью. Presence=on — интервью обязательно:
                // маркер <team:work> до единого раунда отклоняется, координатору уходит
                // реплика (сначала интервью, потом маркер). После раунда (или при optional) —
                // пишется бриф (held): артефакт этапа закрывается текстом вводной. Этапа
                // interview нет (off/легаси) — гард молчит, планирование идёт как обычно
                // (пункт 7). Запись брифа не роняет ход штаба: артефакт вторичен работе.
                if (team.FeatureId is { } gateFeatureId && _tasks is not null
                    && ReadInterviewGate(gateFeatureId) is { } gate)
                {
                    if (gate.Presence == WorkflowStagePresence.On && team.InterviewRounds == 0)
                    {
                        _log.LogInformation(
                            "Маркер работы в чате-штабе {SessionId} отклонён: интервью обязательно, раундов ещё не было",
                            sessionId);
                        await _intake.SendOrEnqueueAsync(sessionId,
                            TeamImplementPrompts.InterviewRequiredTurn(),
                            senderPersonaId: null, silent: true, suppressTasksExecute: true);
                        return;
                    }
                    if (gate.HasTask)
                    {
                        try
                        {
                            _tasks.RecordInterviewBrief(gateFeatureId, request,
                                InterviewBriefOutcomes.Held);
                        }
                        catch (Exception ex)
                        {
                            _log.LogWarning(ex, "Бриф интервью фичи {Epic} не записан (чат {SessionId})",
                                gateFeatureId, sessionId);
                        }
                    }
                }
                _run.WithTeamState(sessionId, t =>
                {
                    t.Phase = TeamImplementPhase.None;
                    return true;
                });
                session.UpdatedAt = DateTime.UtcNow;
                _dir.Persist();
                await _state.BroadcastTeamImplementAsync(sessionId, session);
            }

            // Правка плана на подтверждении: тот же контур, что у clarify (Э8) — старая карточка
            // гаснет как заменённая, новый план публикуется версией vN+1 с обязательным
            // подтверждением. План-режим уже навязан (Confirming живёт в нём со стадии интервью).
            // P2-6 (доработка, пункт 2): в режиме task правка текстом — это возврат plan-задачи
            // (returned) + ход доработки в её LinkedSessionId; карточка гаснет ТОЛЬКО после
            // записанного решения (Applied) — при Stale/отказе действующая карточка сохраняется.
            // Встроенный планировщик в режиме task не зовётся: план ведёт plan-задача.
            if (stage == TeamImplementStage.Confirming)
            {
                if (_tasks is not null && team.FeatureId is { } textFeatureId
                    && TeamPlanService.PlanLedByTask(_tasks, textFeatureId))
                {
                    var textPlanTask = _tasks.FindTaskModePlan(textFeatureId);
                    if (textPlanTask?.ResultVersion is not int textVersion)
                    {
                        _log.LogInformation("Правка плана текстом в чате {SessionId} отклонена: " +
                            "plan-задача без pending-решения не найдена — карточка сохранена", sessionId);
                        return;
                    }
                    TaskManager.StageDecisionApply? applied;
                    try
                    {
                        applied = _tasks.DecideStageResult(textPlanTask.Id, textVersion,
                            StageDecisionStates.Returned, request.Trim(), "staff");
                    }
                    catch (Exception ex)
                    {
                        _log.LogWarning(ex, "Возврат plan-задачи {TaskId} (фича {FeatureId}) не записан",
                            textPlanTask.Id, textFeatureId);
                        applied = null;
                    }
                    if (applied?.Outcome != TaskManager.StageDecisionOutcomes.Applied)
                    {
                        _log.LogInformation("Правка плана текстом в чате {SessionId} отклонена: решение " +
                            "по plan-задаче {TaskId} не применено ({Outcome}) — карточка сохранена",
                            sessionId, textPlanTask.Id, applied?.Outcome);
                        return;
                    }
                    // Ход доработки — в LinkedSessionId plan-задачи, только после Applied:
                    // повтор того же решения (Unchanged/Stale) ход не дублирует.
                    await SendReworkTurnAsync(applied.Task, textVersion, request.Trim());
                    var textNextVersion = team.PlanVersion + 1;
                    _run.WithTeamState(sessionId, t =>
                    {
                        t.Replanning = true;
                        // C1c (I5): стадия и отсечки не хранятся — «планирование» даёт проекция
                        // (planningInFlight, правило 3), отсечки сторожа вычисляются из задач.
                        t.Phase = TeamImplementPhase.None;
                        return true;
                    });
                    await _plan.SupersedeCurrentPlanCardAsync(sessionId, session, textNextVersion);
                    session.UpdatedAt = DateTime.UtcNow;
                    _dir.Persist();
                    await _state.BroadcastTeamImplementAsync(sessionId, session);
                    return;
                }

                var nextVersion = team.PlanVersion + 1;
                _run.WithTeamState(sessionId, t =>
                {
                    t.Replanning = true;
                    // C1c (I5): стадия и отсечки не хранятся — «планирование» даёт проекция
                    // (planningInFlight, правило 3), отсечки сторожа вычисляются из задач.
                    t.Phase = TeamImplementPhase.None;
                    return true;
                });
                await _plan.SupersedeCurrentPlanCardAsync(sessionId, session, nextVersion);
                session.UpdatedAt = DateTime.UtcNow;
                _dir.Persist();
                await _state.BroadcastTeamImplementAsync(sessionId, session);
            }

            // M6: новая итерация в ожидании открывается ЗДЕСЬ — классификацией вводной как работы,
            // а не приёмом сообщения (спека «Бюджет»: сброс — по вводной, которую координатор
            // классифицировал как работу). Разговорный вопрос в Idle потолки не обнуляет,
            // план-режим не навязывает и ложной эскалации не даёт.
            if (stage == TeamImplementStage.Idle)
            {
                _run.WithTeamState(sessionId, t =>
                {
                    // Новая вводная — новая серия пробуждений без прогресса с нуля
                    // (бюджет итерации снят, фича «Снять бюджетные лимиты», 12.12.2026).
                    // Единая точка сброса под локом (доработка B1, пункт 4).
                    TeamWakeupService.ResetSeriesLocked(t);
                    // C1c (I5): счётчики и отсечки волны не хранятся — вычисляются из
                    // step-задач (TeamStageReader.ReadWave); новая итерация не требует обнуления.
                    // «Остановить» относилось к прошлой итерации — новая вводная её снимает
                    t.Stopped = false;
                    t.Phase = TeamImplementPhase.None;
                    t.InterviewRounds = 0;
                    t.Replanning = false;
                    // P2-6 (доработка, пункт 1): состояние плана — признаку ТЕКУЩЕЙ итерации.
                    // Новая итерация начинается с чистой карточки: версия плана обнуляется —
                    // CAS адаптера (PlanVersion >= 1, TeamWaveService.cs:939) и гард идущей
                    // итерации (ApprovedPlanVersion > 0, TeamWaveService.cs:920) привязаны к
                    // итерации, подтверждение прошлой итерации не авторизует волну новой.
                    // PlanCardId НЕ сбрасываем: карточка остаётся «текущей» до публикации
                    // новой (additional-ветка staff-режима опирается на PlanCardId != null;
                    // карточка прошлой итерации разрешена своим Run/Cancel и повторного Run
                    // не даёт — ApplyPlanDecisionAsync фильтрует по !Resolved).
                    t.PlanVersion = 0;
                    t.ApprovedPlanVersion = 0;
                    // Новая вводная после Idle (М6) — тоже НОВАЯ вводная в счёте IterationNumber,
                    // отдельно от ResetTeamIterationOnUserInput (та ловит только самую первую):
                    // без этого файл плана снова писался бы в тот же путь, что и у прошлой (прод
                    // 2026-08-03, находка Веры).
                    t.IterationNumber++;
                    return true;
                });
                // Новая вводная из Idle гасит карточку прошлой серии «координатор крутится
                // без прогресса» (путь погашения карточки, доработка B1, пункт 3) — тот же
                // единый путь, что у ResetTeamIterationOnUserInput. Гашение — в фон.
                FireAndForget(_sessions.TeamWakeups.AcknowledgeSpinningCardsAsync(sessionId,
                        "новая вводная человека — серия пробуждений начата заново"),
                    $"гашение карточки «координатор крутится без прогресса» ({sessionId})");
                // План-режим — с классификации, а не с приёма сообщения: разговорный ход в
                // ожидании идёт в режиме человека, селектор не лочится.
                _state.EnterPlanPhaseMode(sessionId);
                session.UpdatedAt = DateTime.UtcNow;
                _dir.Persist();
                await _state.BroadcastTeamImplementAsync(sessionId, session);
            }

            await _plan.RunTeamPlanningAsync(sessionId, request, feedback, _run.TurnStartedByHuman(sessionId));
        }
        finally
        {
            // Снятие при ЛЮБОМ исходе входа: и при отказе гарда стадии, и при успехе, и
            // при исключении планировщика — иначе метка залипнет и все последующие входы
            // в планирование чата будут отклонены (retryPlan планирует снова).
            _run.RollbackTeamPlanningClaim(sessionId);
        }
    }

    // Выход из интервью без работы (M6, маркер `<team:talk/>`): координатор честно разобрал
    // сообщение — это разговор, практику на пустом месте не разворачиваем. Свежая «итерация»
    // возвращается в ожидание первой вводной (Planning), прерванное clarify-интервью — обратно
    // в волну со свежими отсечками сторожа (как выход из «ждёт решения»). План-режим был
    // навязан на время интервью — возвращаем режим человека. Бюджет не трогаем: разговор
    // ничего не стоит (WorkClassificationProtocol).
    public async Task CloseTeamTalkAsync(string sessionId)
    {
        if (_sessions.GetById(sessionId) is not { } session) return;
        if (session.TeamImplement is not { } team) return;
        // C1b1: стадия — через единый читатель.
        var stage = TeamStageReader.Read(sessionId, team, _history, _run, _tasks, _log);
        if (stage != TeamImplementStage.Interview) return;

        // C1c (I5): волна — из снимка step-задач (тот же читатель, что везде).
        var wave = TeamStageReader.ReadWave(sessionId, team, _tasks);
        _run.WithTeamState(sessionId, t =>
        {
            if (wave.WaveNumber > 0)
            {
                // Волна продолжается — её стадия вычисляется проекцией (открытая step-задача,
                // правило 5), отсечки сторожа не хранятся.
                // Интервью закончилось без плана — следующий план снова обычный, а не «новая
                // версия с обязательным подтверждением» (признак ставил вход в clarify)
                t.Replanning = false;
            }
            else
            {
                t.InterviewRounds = 0;
            }
            // C1c (I5): в хранилище остаётся только фаза — вне разговорной фазы.
            t.Phase = TeamImplementPhase.None;
            return true;
        });
        _state.RestoreUserMode(sessionId);
        session.UpdatedAt = DateTime.UtcNow;
        _dir.Persist();
        await _state.BroadcastTeamImplementAsync(sessionId, session);

        // Третья дверь в мёртвую зону (Major, ревью 2026-08-17): интервью могло закончиться
        // ПОСЛЕ закрытия волны (clarify посреди волны → CloseWaveIfDoneAsync стоит в
        // waitsHuman и конвейер не двигает). Тогда выше стадия осталась бы Wave (все step-
        // задачи уровня закрыты, раздача следующей не позвана) — тот же стоящий конвейер,
        // который сторож ловил бы только через таймаут простоя. Тот же предикат и тот же вызов раздачи, что у двух других точек
        // выхода из ожидания; повод StateCatchUp — гейт при снятых авто-волнах решает
        // TeamWaveService, как и везде.
        if (session.TeamImplement is { } teamNow
            && teamNow.PlanCardId is { } planId
            && _sessions.TeamHandlers.WaveStarter is { } starter)
        {
            var plan = await _history.GetTeamPlanAsync(sessionId, planId);
            var waveNow = TeamStageReader.ReadWave(sessionId, teamNow, _tasks);
            if (plan is not null && WaveStartPendingAfterDecision(plan, waveNow))
            {
                try { await starter(session, plan, TeamWaveTrigger.StateCatchUp); }
                catch (Exception ex)
                {
                    _log.LogError(ex, "Раздача волны после выхода из интервью (чат {SessionId}) не удалась", sessionId);
                }
            }
        }
    }

    // Ответ человека по карточке плана (SessionHub.RespondTeamPlan).
    // Run — согласование получено, стадия уходит в «волна» (раздача — Э3);
    // Reassign — сменить исполнителя под-задачи, карточка остаётся открытой;
    // Cancel — план отклонён, режим возвращается к планированию;
    // Edit — правка плана текстом feedback: сервер сам пересобирает план (см. ветку ниже).
    public async Task<TeamImplementPlan?> RespondTeamPlanAsync(string sessionId, string planId,
        TeamPlanDecision decision, string? subtaskId = null, string? executorPersonaId = null,
        string? userId = null, string? feedback = null)
    {
        if (_sessions.GetById(sessionId) is not { } session) return null;
        var ownerId = _sessions.ResolveOwnerId(session);
        if (ownerId is null || (userId is not null && ownerId != userId)) return null;

        // Карточка живёт в аккумуляторе идущего хода, а после рестарта его ещё нет — тогда
        // читаем её с диска, как это давно делают карточки остановок. Без fallback кнопка
        // «Запустить» после перезапуска сервера молча не работала.
        var plan = await _sessions.FindActivePlanAsync(sessionId, planId);
        if (plan is null) return null;

        // M8: клик по УСТАРЕВШЕЙ карточке — в ленте висит v1, а опубликован уже v2 (либо
        // текущая карточка вообще другая). Пропускать такое решение нельзя: стадия ушла бы
        // в Wave при волне=0 («волна-призрак» — сторож не тикает), ApprovedPlanVersion
        // откатился бы на старую версию, а RestoreUserMode снял бы план-режим посреди
        // перепланирования. Волна всё равно не стартовала (гард версий в TeamWaveService),
        // то есть отказ был молчаливым, а состояние — враньём.
        if (session.TeamImplement is { } current && IsStalePlanCard(current, planId, plan))
        {
            await _plan.ResolveStalePlanCardAsync(sessionId, session, current, planId, plan);
            return null;
        }

        // Edit («Изменить план», прод 2026-08-04): серверное перепланирование. Правка —
        // решение по карточке, а не сообщение в чат: ход координатору не выдаётся, сервер
        // сам гасит текущую карточку как заменённую и запускает планировщик с правкой.
        // Итог детерминирован: либо карточка версии vN+1 на подтверждении, либо карточка
        // с причиной сбоя и кнопкой повтора — молчаливого тупика нет ни в каком исходе.
        if (decision == TeamPlanDecision.Edit)
        {
            var team = session.TeamImplement;
            if (team is null || string.IsNullOrWhiteSpace(feedback)) return null;
            // Правка жива только для плана на подтверждении: запущенный план уже раздаёт
            // волны (остаток меняется карточкой «Изменить остаток плана»), а отменённый
            // нечему править. Отклоняем тихо: кнопка в этих стадиях не рендерится.
            // P1-1: Planning из допустимых УБРАН — в уже идущем планировании править нечего
            // (пересборку уже запустил первый вход: Replanning/planningInFlight), второй вход
            // был бы дублем планировщика (репро 5b72a084).
            // C1b1: стадия — через единый читатель.
            var editStage = TeamStageReader.Read(sessionId, team, _history, _run, _tasks, _log);
            if (editStage != TeamImplementStage.Confirming)
            {
                _log.LogInformation("Правка плана {PlanId} в чате {SessionId} пропущена: стадия {Stage}",
                    planId, sessionId, editStage);
                return null;
            }

            // P1-1: захват входа в планирование — до первой записи ветки (AppendAsync) и до
            // первого await: тот же рантайм-ключ, что у StartTeamWorkAsync (чат), окно между
            // чтением стадии и SetPlanningInFlight закрыто. Отклонённая правка ничего не
            // пишет (версия, Replanning, история); снятие — в finally при любом исходе.
            if (!_run.TryClaimTeamPlanning(sessionId))
            {
                _log.LogInformation("Правка плана {PlanId} в чате {SessionId} пропущена: вход в планирование уже занят другим вызовом",
                    planId, sessionId);
                return null;
            }
            try
            {
                // Правка видна в ленте и остаётся в истории: при серверном перехвате хода
                // координатору не выдаётся, и без записи текст человека исчез бы из чата
                // (раньше кнопка слала его обычным сообщением).
                var editTs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                await _history.AppendAsync(sessionId,
                    new StoredUserMessage(feedback.Trim(), timestamp: editTs, senderUserId: userId),
                    new UserMessageMessage(feedback.Trim(), null, null, false, Timestamp: editTs, SenderUserId: userId));

                // P2-6 (доработка, пункт 2): в режиме task решение по plan-задаче ПИШЕТСЯ ДО
                // гашения карточки и хода доработки: при Stale/отказе действующая карточка
                // НЕ гаснет (перепланирование без решения по задаче — тупик). Ход доработки
                // уходит в LinkedSessionId plan-задачи только после Applied — повтор того же
                // решения (Unchanged/Stale) ход не дублирует.
                if (_tasks is not null && session.TeamImplement?.FeatureId is { } editFeatureId
                    && TeamPlanService.PlanLedByTask(_tasks, editFeatureId))
                {
                    var editPlanTask = _tasks.FindTaskModePlan(editFeatureId);
                    if (editPlanTask?.ResultVersion is not int taskVersion)
                    {
                        _log.LogInformation("Правка плана {PlanId} в чате {SessionId} отклонена: " +
                            "plan-задача без pending-решения не найдена — карточка сохранена",
                            planId, sessionId);
                        return null;
                    }
                    TaskManager.StageDecisionApply? applied;
                    try
                    {
                        applied = _tasks.DecideStageResult(editPlanTask.Id, taskVersion,
                            StageDecisionStates.Returned, feedback.Trim(), userId ?? "staff");
                    }
                    catch (Exception ex)
                    {
                        _log.LogWarning(ex, "Возврат plan-задачи {TaskId} (фича {FeatureId}) не записан — " +
                            "карточка сохранена", editPlanTask.Id, editFeatureId);
                        return null;
                    }
                    if (applied?.Outcome != TaskManager.StageDecisionOutcomes.Applied)
                    {
                        _log.LogInformation("Правка плана {PlanId} отклонена: решение по plan-задаче " +
                            "{TaskId} не применено ({Outcome}) — карточка сохранена",
                            planId, editPlanTask.Id, applied?.Outcome);
                        return null;
                    }

                    // Ход доработки в LinkedSessionId plan-задачи (образец — TasksController.DecideStage).
                    await SendReworkTurnAsync(applied.Task, taskVersion, feedback.Trim(), userId);

                    var nextVersion = team.PlanVersion + 1;
                    _run.WithTeamState(sessionId, t =>
                    {
                        // Тот же контур, что у clarify (Э8): следующий план — версия vN+1,
                        // подтверждение обязательно даже при включённых авто-волнах.
                        t.Replanning = true;
                        // C1c (I5): стадия не хранится — «планирование» даёт проекция
                        // (planningInFlight, правило 3); в хранилище остаётся фаза.
                        t.Phase = TeamImplementPhase.None;
                        return true;
                    });
                    await _plan.SupersedeCurrentPlanCardAsync(sessionId, session, nextVersion);
                    session.UpdatedAt = DateTime.UtcNow;
                    _dir.Persist();
                    await _state.BroadcastTeamImplementAsync(sessionId, session);
                    // Встроенный планировщик НЕ зовётся: план ведёт plan-задача — вердикт
                    // returned открывает её заново, адаптер опубликует новую версию
                    // (vN+1, Replanning выставлен выше) по её завершении.
                    return plan;
                }

                // Staff-путь (S-AP, пункт 5, прежний порядок): «Изменить план» — возврат
                // plan-артефакта на доработку (DecideStageResult returned, комментарий —
                // правка человека). Артефакт ищется по маркеру версии плана: волна по этой
                // версии ещё не стартовала (первый план на подтверждении) — возвращать
                // нечего, перепланирование идёт как прежде. Сбой записи решения не роняет
                // перепланирование: карточка уже погашена, планировщик уже зван — решение
                // вторично.
                var staffNextVersion = team.PlanVersion + 1;
                _run.WithTeamState(sessionId, t =>
                {
                    t.Replanning = true;
                    t.Phase = TeamImplementPhase.None;
                    return true;
                });
                await _plan.SupersedeCurrentPlanCardAsync(sessionId, session, staffNextVersion);
                session.UpdatedAt = DateTime.UtcNow;
                _dir.Persist();
                await _state.BroadcastTeamImplementAsync(sessionId, session);

                if (_tasks is not null && session.TeamImplement?.FeatureId is { } staffFeatureId)
                {
                    var editArtifact = _tasks.FindStaffPlanArtifact(staffFeatureId, plan.Id, plan.Version);
                    if (editArtifact?.ResultVersion is int editVersion
                        && editArtifact.StageDecision?.State == StageDecisionStates.Pending)
                    {
                        try
                        {
                            _tasks.DecideStageResult(editArtifact.Id, editVersion,
                                StageDecisionStates.Returned, feedback.Trim(), userId ?? "staff");
                        }
                        catch (Exception ex)
                        {
                            _log.LogWarning(ex, "Возврат plan-артефакта {ArtifactId} (план {PlanId}) не записан",
                                editArtifact.Id, plan.Id);
                        }
                    }
                }

                // Планировщик зовётся напрямую: вводная — Request самой карточки (последняя
                // накопленная постановка итерации), правка уходит отдельным блоком промпта.
                await _plan.RunTeamPlanningAsync(sessionId, plan.Request, feedback, fromHuman: true);
                return plan;
            }
            finally
            {
                _run.RollbackTeamPlanningClaim(sessionId);
            }
        }

        if (decision == TeamPlanDecision.Reassign)
        {
            if (subtaskId is null || executorPersonaId is null) return null;
            var subtask = plan.Subtasks.FirstOrDefault(s => s.Id == subtaskId);
            if (subtask is null) return null;
            // Новый исполнитель — только своя персона: чужая утекла бы в задачу Э3
            var persona = _personas.Get(executorPersonaId, ownerId);
            if (persona is null) return null;
            subtask.ExecutorPersonaId = persona.Id;
            subtask.ExecutorRationale = $"Выбран вручную: {PersonaManager.PersonaLabel(persona)}";
        }
        else
            plan.Approved = decision == TeamPlanDecision.Run;

        // SA1 (P2-6, режим task): «Запустить» на карточке — это и есть решение человека
        // по версии плана, и вся Run-ветка целиком отдаётся ОДНОЙ функции продолжения
        // (общей с REST-дверью «Согласовать», ContinueAfterPlanApprovedAsync): гашение
        // карточки, ApprovedPlanVersion, бюджет M1, решение, волна под claim'ом. Исход
        // функция переводит внутрь себя (логи); ответ штаба — прежняя карточка. Plan-задача
        // ищется в ЛЮБОМ состоянии решения: кнопка обязана работать и после записанного
        // REST-решения — повторный клик после сбоя раздачи штатный путь восстановления.
        // R-SA1 (M3, доработка 0662ef4e): адресат — plan-задача НАЖАТОЙ карточки, связь
        // подтверждает ЕДИНАЯ проверка (LinkPlanTaskToCard — она же у REST-двери):
        // SourceTaskId — прямая связь, легаси-карточка без связи — однозначное
        // сопоставление по версии. Неоднозначность (несколько задач одной версии) —
        // отказ: карточка, решение и волна не трогаются. Plan-задача не найдена
        // (NotFound: задач версии карточки нет — например, задача принадлежит другой
        // итерации) — явный отказ, как у Ambiguous (доработка SA1): общий путь хаба
        // НЕ источник адресации — FindTaskModePlan берёт ПЕРВУЮ pending plan-задачу
        // без сверки версии и мог записать решение нажатой карточки чужой задаче.
        if (decision == TeamPlanDecision.Run
            && _tasks is not null
            && session.TeamImplement?.FeatureId is { } saFeatureId
            && TeamPlanService.PlanLedByTask(_tasks, saFeatureId))
        {
            var (link, saPlanTask) = LinkPlanTaskToCard(saFeatureId, plan);
            if (link == PlanTaskLink.Ambiguous)
            {
                // Легаси-карточка, у фичи несколько plan-задач той же версии: какой задаче
                // принадлежит карточка — неизвестно, запуск отклонён. Правка памяти выше
                // откатывается: карточка не гаснет (FindActivePlanAsync отдаёт живой
                // объект аккумулятора — без откатов бродкаст показал бы approved без
                // записи на диске).
                plan.Approved = null;
                _log.LogWarning("Запуск по легаси-карточке плана {PlanId} (фича {FeatureId}, чат {SessionId}) отклонён: у фичи несколько plan-задач версии {Version} — связь карточки с задачей неоднозначна",
                    plan.Id, saFeatureId, sessionId, plan.Version);
                return null;
            }
            // Доработка SA1: NotFound (и Found без ResultVersion — версия карточки
            // не определяема) — явный отказ, как у Ambiguous: карточка не гаснет,
            // решение никуда не пишется, волна не раздаётся. Раньше такие случаи
            // падали общим путём: карточка гасла, волна раздавалась, а решение
            // адресовалось ПЕРВОЙ pending plan-задаче (FindTaskModePlan — без
            // сверки версии). В режиме «план ведёт задача» отсутствие связи не
            // может быть источником адресации.
            if (saPlanTask is null || saPlanTask.ResultVersion is not int saVersion)
            {
                plan.Approved = null;
                _log.LogWarning("Запуск по карточке плана {PlanId} (фича {FeatureId}, чат {SessionId}) отклонён: plan-задача карточки не найдена (связь: {Link}) — режим «план ведёт задача» требует plan-задачу, связанную с карточкой",
                    plan.Id, saFeatureId, sessionId, link);
                return null;
            }
            await ContinueAfterPlanApprovedAsync(sessionId, saPlanTask.Id, saVersion, userId);
            return plan;
        }

        var resolved = decision != TeamPlanDecision.Reassign;
        // Развилка «активный аккумулятор против диска» спрятана внутри ядра
        // (ApplyPlanDecisionAsync в SessionManager): вертикаль не получает ни SessionEntry,
        // ни TurnAccumulator, ни лок истории, ни SemaphoreSlim — только команду и план.
        // Метод идемпотентен: фильтр по !Resolved на диске — та же защита от повторного клика,
        // что и у FindTeamPlan у активного чата.
        if (!await _sessions.ApplyPlanDecisionAsync(sessionId, planId, plan, resolved))
            return null;

        if (resolved && session.TeamImplement is not null)
        {
            _run.WithTeamState(sessionId, t =>
            {
                // C1c (I5): стадия и номер волны не хранятся — «волна» даёт проекция
                // (розданные step-задачи, правило 5), номер считается из снимка задач
                // (TeamStageReader.ReadWave). В хранилище остаётся фаза.
                t.Phase = TeamImplementPhase.None;
                if (decision == TeamPlanDecision.Run)
                {
                    // Э8: работа разрешена именно этой версии плана — по ней и только по ней
                    // стартуют волны (гард в TeamWaveService). Расширение бюджетных потолков
                    // при подтверждении снято вместе с бюджетом (фича «Снять бюджетные
                    // лимиты», 12.12.2026): волна идёт по плану без остаточных квот.
                    t.ApprovedPlanVersion = plan.Version;
                }
                // C1c (I5): плановое число волн не хранится — считается из снимка задач.
                if (decision == TeamPlanDecision.Cancel) { t.PlanCardId = null; }
                return true;
            });
            // Э8: «Запустить» закрывает стадии интервью и планирования — человеку возвращается
            // его режим прав (селектор снова разблокирован). «Отменить» возвращает штаб в
            // планирование, поэтому план-режим там остаётся.
            if (decision == TeamPlanDecision.Run) _state.RestoreUserMode(sessionId);
            session.UpdatedAt = DateTime.UtcNow;
            _dir.Persist();
            await _state.BroadcastTeamImplementAsync(sessionId, session);
        }

        await _sessions.BroadcastAsync(sessionId, new TeamPlanMessage(planId, plan, resolved,
            resolved ? plan.Approved : null));

        // Раздача под-задач и пакетный запуск волны (Э3) — в TeamWaveService: он знает про
        // задачи и исполнителей, которых SessionManager по построению не знает; обработчик
        // берём у TeamCoordinator через TeamHandlers (шаг 2г-4). Повод UserCommand:
        // «Запустить» — явное решение человека, гейт авто-волн не нужен.
        // S-AP (пункт 5, уточнение по блокеру): «Запустить» на карточке плана штаба —
        // это и есть решение человека по версии. Отдельного DecideStageResult здесь НЕТ:
        // артефакта ещё нет до волны, поэтому решение пишет волна — RecordStaffPlan
        // создаёт plan-артефакт уже approved, автор выводится по поводу UserCommand →
        // человек (актор чата-штаба).
        // Доработка SA1: здесь раньше стоял фолбэк режима «план ведёт задача» (P2-6) —
        // утверждение ПЕРВОЙ pending plan-задачи (FindTaskModePlan, без сверки версии).
        // Ветка Run режима task выше возвращает всегда: решение пишет
        // ContinueAfterPlanApprovedAsync plan-задаче, СВЯЗАННОЙ с нажатой карточкой,
        // а без связи запуск отклоняется. Блок стал недостижимым и был источником
        // неверной адресации — удалён. Штатный путь плана штаба (PlanLedByTask=false)
        // и REST-поведение не изменились.

        // Повод UserCommand: явная кнопка человека, гейт авто-волн не нужен.
        if (decision == TeamPlanDecision.Run && _sessions.TeamHandlers.WaveStarter is { } starter)
        {
            try { await starter(session, plan, TeamWaveTrigger.UserCommand); }
            catch (Exception ex)
            {
                _log.LogError(ex, "Раздача волны по плану {PlanId} (чат {SessionId}) не удалась", planId, sessionId);
            }
        }
        return plan;
    }

    // ─── SA1: единое продолжение после согласования плана (дефект Д1) ────────────────
    //
    // «Запустить» на карточке (RespondTeamPlanAsync, Run) и «Согласовать» по plan-задаче
    // (REST-дверь POST api/tasks/{id}/stage-decision, TasksController.DecideStage) — одно
    // решение человека по той же версии плана, и продолжать реализацию они обязаны одинаково:
    // погасить карточку, поставить ApprovedPlanVersion, расширить бюджет M1, записать
    // решение и раздать волну. До SA1 REST-дверь писала только решение, и волну не звал
    // никто — чат стоял, пока человек не напишет «продолжай».
    //
    // Исход (REST-поля continuation/continuationReason — wire-контракт):
    //   started  — волна роздана ЭТИМ вызовом: волна вернула ФАКТИЧЕСКИ созданные задачи
    //              (R-SA1 M1 — «started» значит РАЗДАЧУ, не запуск исполнителей: запуск
    //              фоновый, гейт маршрута отрезает только запуск и виден человеку на задаче);
    //   already  — параллельная дверь уже начала раздачу этой пары карточка+версия
    //              (claim карточка+версия, R-SA1 B1);
    //   refused  — stopped (практика на паузе), budget (волна сама подняла карточку
    //              BudgetExhausted), failed (WaveStarter бросил, карточка/план отсутствуют,
    //              версия решения не равна версии карточки (R-SA1 M3) либо волна не вернула
    //              ни одной задачи (R-SA1 M1 — пусто/придержана); необработанное исключение
    //              наружу не выходит — лог + failed);
    //   none     — not_plan (задача не plan-артефакт штаб-фичи режима task либо не принадлежит
    //              нажатой карточке (R-SA1 M3)) или no_staff (у фичи нет штаба — ход в
    //              ключевой чат делает SA2).
    // route_gate в контракте НЕТ (решение постановщика по R-SA1): не обещаем причину,
    // которую ответ согласования не наблюдает. FeatureRouteLaunchRefusal — гейт ЗАПУСКА
    // step-задач (волна их создаёт, запуск отрезается гейтом — штатный отказ виден
    // человеку на карточке step-задачи), исход волны этот отказ не наблюдает.
    //
    // Однократность (I1): claim «раздача карточки {plan.Id} версии N начата» берётся
    // атомарно под локом состояния штаба (ITeamRunState.TryClaimTeamWave — рантайм-метка
    // по ключу КАРТОЧКА+версия на записи чата, не по экземпляру сервиса; R-SA1 B1 —
    // ключ по plan.Id, поэтому план v1 новой итерации не конфликтует с резервом прежней
    // карточки, а резервы чужих карточек снимаются при claim'е новой); проигравший
    // получает already и WaveStarter не зовёт. Успех claim держит; любой другой исход
    // снимает (finally) — решение человека сохранено, следующий клик раздачу дожимает
    // (I2: решение пишется ДО раздачи, сбой раздачи его не откатывает и не превращает
    // ответ в 500).
    // Исход единой проверки связи карточки ↔ plan-задача (R-SA1 M3, доработка 0662ef4e).
    private enum PlanTaskLink
    {
        // Кандидатов нет: у карточки нет связи и по её версии нет plan-задачи фичи
        // (патология — маркер адаптера не записан, либо задача принадлежит другой
        // итерации) либо SourceTaskId указывает на задачу, которой больше нет в роли
        // plan. Хаб запуск отклоняет (доработка SA1), REST отвечает none/not_plan.
        NotFound,
        // Связь однозначна: прямая (SourceTaskId) или единственное сопоставление по
        // версии (легаси-карточка).
        Found,
        // Легаси-карточка, у фичи несколько plan-задач одной версии: связь не
        // подтверждается — вызывающий обязан отказать (совпадение номера версии само по
        // себе связь не доказывает, ревью b6b43d8a).
        Ambiguous,
    }

    // R-SA1 (M3, доработка 0662ef4e): ЕДИНАЯ проверка связи карточки с plan-задачей —
    // через неё ходят ОБА входа: хаб «Запустить» (RespondTeamPlanAsync, Run-ветка) и
    // продолжение после согласования (ContinueAfterPlanApprovedCoreAsync).
    // SourceTaskId (адаптер пишет его при публикации карточки, TeamWaveService) — прямая
    // связь: адресация по ИДЕНТИЧНОСТИ задачи (роль + маркер адаптера), снятость НЕ
    // исключается — волна сама снимает plan-задачу при раздаче, и повтор после частичного
    // сбоя обязан находить свою задачу (см. комментарий в теле).
    // Легаси-карточка без связи — только ОДНОЗНАЧНОЕ сопоставление: ровно одна plan-задача
    // фичи с ResultVersion, равным версии карточки. Несколько задач одной версии
    // (прошлая итерация и текущая) неразличимы — Ambiguous, а не выбор «первой»:
    // прежний fallback брал первую plan-задачу фичи без сверки версии и мог записать
    // решение текущей карточки чужой задаче (ревью b6b43d8a).
    private (PlanTaskLink Link, TaskItem? Task) LinkPlanTaskToCard(string featureId, TeamImplementPlan plan)
    {
        if (_tasks is null) return (PlanTaskLink.NotFound, null);
        if (plan.SourceTaskId is { } sourceTaskId)
        {
            // Прямая связь — адресация по ИДЕНТИЧНОСТИ, не по живости: снятие (withdrawn)
            // здесь НЕ исключается, потому что волна сама снимает plan-задачу при раздаче —
            // RecordStaffPlan снимает замещённые планы (TaskManager.InsertWithPlanReplacement)
            // — и повтор раздачи после частичного сбоя обязан находить СВОЮ задачу
            // (SboidRazdachi/PovtorRazdannoyPosleRestarta: повтор — штатный путь
            // восстановления, отказ по снятости сломал бы его).
            var linked = _tasks.GetById(sourceTaskId);
            return linked is { Role: TaskRoles.Plan } t
                && t.Description?.Contains(TaskManager.PlanTaskMarkerPrefix, StringComparison.Ordinal) == true
                ? (PlanTaskLink.Found, t)
                : (PlanTaskLink.NotFound, null);
        }
        // Легаси-карточка: снятые (withdrawn) задачи КАНДИДАТАМИ не являются — снятая
        // plan-задача заменена (её снимают и замена новым планом, и раздача волны через
        // RecordStaffPlan), живой задачей карточки она быть не может.
        var candidates = _tasks.GetPlanTasksByResultVersion(featureId, plan.Version)
            .Where(t => t.Verification?.Verdict != TaskVerdicts.Withdrawn
                && t.Description?.Contains(TaskManager.PlanTaskMarkerPrefix, StringComparison.Ordinal) == true)
            .ToList();
        return candidates.Count switch
        {
            1 => (PlanTaskLink.Found, candidates[0]),
            > 1 => (PlanTaskLink.Ambiguous, null),
            _ => (PlanTaskLink.NotFound, null),
        };
    }

    public async Task<PlanContinuation> ContinueAfterPlanApprovedAsync(
        string sessionId, string planTaskId, int version, string? actorUserId)
    {
        try
        {
            return await ContinueAfterPlanApprovedCoreAsync(sessionId, planTaskId, version, actorUserId);
        }
        catch (Exception ex)
        {
            _log.LogError(ex, "Продолжение после согласования плана не удалось " +
                "(чат {SessionId}, plan-задача {TaskId}, v{Version})", sessionId, planTaskId, version);
            return new PlanContinuation(PlanContinuationOutcomes.Refused, PlanContinuationReasons.Failed);
        }
    }

    private async Task<PlanContinuation> ContinueAfterPlanApprovedCoreAsync(
        string sessionId, string planTaskId, int version, string? actorUserId)
    {
        // Предусловия: штаб фичи и plan-задача режима task. Фича без штаба (и без подсистемы
        // задач) — none/no_staff; не plan-артефакт штаб-фичи режима task — none/not_plan.
        if (_sessions.GetById(sessionId) is not { } session
            || session.TeamImplement is not { } team
            || _tasks is null)
            return new PlanContinuation(PlanContinuationOutcomes.None, PlanContinuationReasons.NoStaff);
        if (_tasks.GetById(planTaskId) is not { } planTask
            || planTask.Role != TaskRoles.Plan
            || planTask.FeatureId is not { } featureId
            || featureId != team.FeatureId
            || planTask.Description?.Contains(TaskManager.PlanTaskMarkerPrefix, StringComparison.Ordinal) != true
            || !TeamPlanService.PlanLedByTask(_tasks, featureId))
            return new PlanContinuation(PlanContinuationOutcomes.None, PlanContinuationReasons.NotPlan);

        // Устаревший вызов: решение уже записано для НОВОЙ версии (pending/approved) —
        // раздачи нет. Двери устаревшую версию не пропускают (DecideStageResult → Stale/409
        // на REST, гард устаревшей карточки на хабe); это защитный гард на гонку «решение
        // изменилось между дверью и вызовом».
        if (planTask.StageDecision is { } decided && decided.Version > version)
        {
            _log.LogInformation("Продолжение после согласования плана (чат {SessionId}, plan-задача {TaskId}, v{Version}) пропущено: уже записано более новое решение v{Current}",
                sessionId, planTaskId, version, decided.Version);
            return new PlanContinuation(PlanContinuationOutcomes.Refused, PlanContinuationReasons.Failed);
        }

        // Карточка плана читается ДО claim'а (операция только на чтение — claim по-прежнему
        // ДО первой ЗАПИСИ): ключ claim'а включает идентичность карточки (R-SA1 B1), а
        // гарды версий — саму карточку. Читается швом, ВКЛЮЧАЯ разрешённую — повторная
        // раздача после сбоя находит карточку, погашенную первым вызовом (REST-дверь
        // объект карточки не имеет, хаб передаёт только id/версию; FindActivePlanAsync
        // разрешённую не отдаёт — поэтому GetTeamPlanAsync).
        if (team.PlanCardId is not { } planCardId)
        {
            _log.LogInformation("Продолжение после согласования плана (чат {SessionId}, plan-задача {TaskId}, v{Version}) пропущено: у штаба нет карточки плана",
                sessionId, planTaskId, version);
            return new PlanContinuation(PlanContinuationOutcomes.Refused, PlanContinuationReasons.Failed);
        }
        var plan = await _history.GetTeamPlanAsync(sessionId, planCardId);
        if (plan is null)
        {
            _log.LogInformation("Продолжение после согласования плана (чат {SessionId}, plan-задача {TaskId}, v{Version}) пропущено: карточка {PlanId} не найдена",
                sessionId, planTaskId, version, planCardId);
            return new PlanContinuation(PlanContinuationOutcomes.Refused, PlanContinuationReasons.Failed);
        }

        // R-SA1 (M3): версия решения обязана совпадать с версией карточки — в режиме task
        // ResultVersion plan-задачи и версия карточки плана одна величина (обе идут от
        // итерации). Не совпала — вызов про ДРУГУЮ карточку/версию: решение, бюджет
        // и волна не трогаются (защита от «старая plan-задача + текущая карточка»).
        if (plan.Version != version)
        {
            _log.LogInformation("Продолжение после согласования плана (чат {SessionId}, plan-задача {TaskId}, v{Version}) пропущено: карточка {PlanId} — версии {CardVersion}",
                sessionId, planTaskId, version, planCardId, plan.Version);
            return new PlanContinuation(PlanContinuationOutcomes.Refused, PlanContinuationReasons.Failed);
        }

        // R-SA1 (M3, доработка 0662ef4e): plan-задача обязана быть plan-задачей НАЖАТОЙ
        // карточки, и связь подтверждается ЕДИНОЙ проверкой с хабом (LinkPlanTaskToCard):
        // SourceTaskId — прямая связь, легаси-карточка без связи — однозначное
        // сопоставление по версии. Задача вызывающего отличается от единственного
        // кандидата либо сопоставление неоднозначно (несколько задач одной версии) —
        // none/not_plan: чужую волну не продолжаем, решение и бюджет не трогаем
        // (совпадение номера версии само по себе связь не доказывает, ревью b6b43d8a).
        var (link, linkedTask) = LinkPlanTaskToCard(featureId, plan);
        if (linkedTask is null || linkedTask.Id != planTaskId)
        {
            _log.LogInformation("Продолжение после согласования плана (чат {SessionId}, plan-задача {TaskId}, v{Version}) пропущено: карточка {PlanId} — связь с plan-задачей не однозначна ({Link})",
                sessionId, planTaskId, version, planCardId, link);
            return new PlanContinuation(PlanContinuationOutcomes.None, PlanContinuationReasons.NotPlan);
        }

        // Claim «раздача карточки {plan.Id} версии N начата» — ДО первой записи:
        // проигравший из двух параллельных дверей получает already и не трогает ни
        // карточку, ни состояние, ни волну. Ключ — КАРТОЧКА+версия (рантайм-метка под
        // локом состояния штаба), не экземпляр сервиса: два разных плана v1 в одном чате
        // не конфликтуют — каждая публикация даёт карточке новый plan.Id (R-SA1 B1),
        // а повтор той же версии той же карточки (гонка хаб/REST) конфликтует, как прежде (I1).
        if (!_run.TryClaimTeamWave(sessionId, plan.Id, version))
        {
            _log.LogInformation("Волна по плану {PlanId} v{Version} (чат {SessionId}) повторно не раздаётся: раздача уже начата другим вызовом",
                plan.Id, version, sessionId);
            return new PlanContinuation(PlanContinuationOutcomes.Already, null);
        }

        var started = false;
        try
        {
            // 1. Гасим карточку тем же ApplyPlanDecisionAsync, что и хаб. Идемпотентно:
            // false — карточку уже погасил первый вызов, продолжаем (повторный клик после
            // сбоя — штатный путь восстановления).
            plan.Approved = true;
            await _sessions.ApplyPlanDecisionAsync(sessionId, planCardId, plan, resolved: true);

            // 2. Э8 (ApprovedPlanVersion — волна стартует только по этой версии) + M1
            // (расширение бюджета до недобора плана) + RestoreUserMode + персист +
            // бродкаст — те же транзакции, что и Run-ветка хаба. Дельта считается от
            // остатка (PlanShortfall — единая точка с FillAfterBudgetAsync): повторный
            // вызов потолки дважды не поднимает (недобор уже нулевой).
            _run.WithTeamState(sessionId, t =>
            {
                t.Phase = TeamImplementPhase.None;
                t.ApprovedPlanVersion = plan.Version;
                t.Budget.MaxTasks += TeamImplementBudget.PlanShortfall(
                    t.Budget.MaxTasks, t.Budget.TasksUsed, plan.Subtasks.Count);
                t.Budget.MaxWaves += TeamImplementBudget.PlanShortfall(
                    t.Budget.MaxWaves, t.Budget.WavesUsed, plan.WaveCount);
                t.Budget.MaxRuns += TeamImplementBudget.PlanShortfall(
                    t.Budget.MaxRuns, t.Budget.RunsUsed, plan.Subtasks.Count);
                return true;
            });
            _state.RestoreUserMode(sessionId);
            session.UpdatedAt = DateTime.UtcNow;
            _dir.Persist();
            await _state.BroadcastTeamImplementAsync(sessionId, session);
            await _sessions.BroadcastAsync(sessionId,
                new TeamPlanMessage(planCardId, plan, true, true));

            // 3. Решение (если ещё pending) — ДО раздачи (I2): сбой раздачи не теряет
            // решение человека. На REST-пути дверь обычно уже записала его
            // (Applied/Unchanged) — здесь это no-op.
            if (planTask.StageDecision?.State == StageDecisionStates.Pending)
            {
                try
                {
                    _tasks.DecideStageResult(planTask.Id, version,
                        StageDecisionStates.Approved, null, actorUserId ?? "staff");
                }
                catch (Exception ex)
                {
                    _log.LogWarning(ex, "Утверждение plan-задачи {TaskId} (фича {FeatureId}) не записано — раздача волны продолжается",
                        planTask.Id, featureId);
                }
            }

            // 4. Пауза: решение записано, волна не раздана. Гард внутри волны не
            // дублируется — проверка стоит здесь, чтобы WaveStarter НЕ вызывался вовсе;
            // claim снят (finally), после «Продолжить» следующий клик раздаст.
            if (team.Stopped)
            {
                _log.LogInformation("Волна по плану {PlanId} (чат {SessionId}) не раздана: практика остановлена человеком — решение сохранено",
                    planCardId, sessionId);
                return new PlanContinuation(PlanContinuationOutcomes.Refused, PlanContinuationReasons.Stopped);
            }

            if (_sessions.TeamHandlers.WaveStarter is not { } starter)
            {
                _log.LogWarning("Волна по плану {PlanId} (чат {SessionId}) не раздана: TeamWaveService не собран (WaveStarter не привязан)",
                    planCardId, sessionId);
                return new PlanContinuation(PlanContinuationOutcomes.Refused, PlanContinuationReasons.Failed);
            }

            // Снимок бюджетных карточек ДО волны: карточку BudgetExhausted поднимает сама
            // волна (свой гейт TeamWaveService) — функция проверки не дублирует, а
            // наблюдает исход волны (новая карточка = волна не влезла в бюджет).
            var budgetBefore = (await _history.GetOpenTeamEscalationsAsync(sessionId))
                .Where(e => e.Kind == TeamEscalationKind.BudgetExhausted)
                .Select(e => e.Id)
                .ToHashSet(StringComparer.Ordinal);

            // 5. Волна. Повод UserCommand: явное решение человека (кнопка/согласование) —
            // гейт авто-волн не нужен, как и у «Запустить» на карточке. Волна возвращает
            // ФАКТИЧЕСКИ созданные задачи (R-SA1 M1).
            var createdTasks = await starter(session, plan, TeamWaveTrigger.UserCommand);

            var budgetRaised = (await _history.GetOpenTeamEscalationsAsync(sessionId))
                .Any(e => e.Kind == TeamEscalationKind.BudgetExhausted && !budgetBefore.Contains(e.Id));
            if (budgetRaised)
            {
                _log.LogInformation("Волна по плану {PlanId} (чат {SessionId}) не стартовала: бюджет исчерпан (карточку подняла волна)",
                    planCardId, sessionId);
                return new PlanContinuation(PlanContinuationOutcomes.Refused, PlanContinuationReasons.Budget);
            }

            // R-SA1 (M1): started — ФАКТ раздачи этим вызовом: волна вернула созданные
            // задачи. Молчаливо-пустой возврат волны (нечего раздавать, предыдущая волна
            // не закрыта, гард придержал) — НЕ started: claim снят (finally), повтор
            // дожимает. Гонку с «Остановить» закрывает собственный гард волны.
            if (createdTasks.Count == 0)
            {
                _log.LogInformation("Волна по плану {PlanId} (чат {SessionId}) не стартовала: волна не вернула задач (нечего раздавать или уже роздано)",
                    planCardId, sessionId);
                return new PlanContinuation(PlanContinuationOutcomes.Refused, PlanContinuationReasons.Failed);
            }

            started = true;
            return new PlanContinuation(PlanContinuationOutcomes.Started, null);
        }
        finally
        {
            // Claim снимается при ЛЮБОМ исходе, кроме успешной раздачи: при сбое следующий
            // клик раздачу дожимает, при паузе/бюджете — после устранения причины. Успех
            // claim держит: повтор той же версии вторую волну не поднимет (I1).
            if (!started) _run.RollbackTeamWaveClaim(sessionId, plan.Id, version);
        }
    }

    // Ход доработки в LinkedSessionId plan-задачи (P2-6, доработка, пункт 2; образец —
    // TasksController.DecideStage: «доработочный ход» шлёт дверь, вертикаль задач не видит
    // SessionManager). Зовётся ТОЛЬКО после Applied решения по задаче — повтор того же
    // решения ход не дублирует. Чат мог быть удалён: SendOrEnqueueAsync на неизвестной
    // сессии бросает — шлём только в живую сессию; сбой отправки не роняет уже записанное
    // решение (лог).
    private async Task SendReworkTurnAsync(TaskItem task, int version, string comment, string? userId = null)
    {
        if (task.LinkedSessionId is not { } reworkSessionId) return;
        if (_sessions.GetById(reworkSessionId) is null) return;
        try
        {
            await _sessions.SendOrEnqueueAsync(reworkSessionId,
                $"Результат этапа «{task.Title}» возвращён на доработку "
                + $"(версия {version}). Комментарий: {comment}",
                senderUserId: userId);
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Ход доработки в чат {SessionId} plan-задачи {TaskId} не отправлен",
                reworkSessionId, task.Id);
        }
    }

    // Публикация карточки остановки: запись в ленту (переживает рестарт) + WS + стадия
    // «ждёт решения». Молчаливых остановок в режиме быть не должно, поэтому карточку
    // публикуем всегда, даже если человека сейчас нет в чате — уведомление и push шлёт
    // вызывающая сторона (TeamWaveService), она же знает про NotificationService.
    public async Task PublishTeamEscalationAsync(string sessionId, TeamEscalation escalation)
    {
        if (_sessions.GetById(sessionId) is not { } session)
        {
            // Чат удалён вместе с режимом — показывать карточку некуда, но след нужен:
            // «остановка без следа» и есть тот самый молчаливый провал, которого не должно быть
            _log.LogWarning("Карточка остановки «{Title}» не опубликована: чата {SessionId} больше нет",
                escalation.Title, sessionId);
            return;
        }

        // Автор карточки (Э8) — координатор НА МОМЕНТ публикации: карточка идёт от его лица,
        // а смена координатора позже историю не переписывает. Уже проставленного автора не
        // трогаем: карточку мог составить другой участник штаба (например планировщик).
        escalation.PersonaId ??= session.TeamImplement?.CoordinatorPersonaId ?? session.PersonaId;

        // Название задачи (волна 1 team-blocker-honest, дефект 1430b732): подтягиваем из
        // стора задач, если ещё не заполнено. Единая точка — карточки эскалации создаются
        // во многих местах штаба, и без этого каждая точка должна была бы резолвить имя
        // задачи отдельно. Снимок, не live-резолв — карточка остаётся про исходный момент.
        // null для удалённой задачи — фронт падает обратно на заголовок карточки.
        if (escalation.TaskTitle is null && escalation.TaskId is { } tid)
            escalation.TaskTitle = _sessions.GetTaskTitle?.Invoke(tid);

        await _history.AppendAsync(sessionId,
            new StoredTeamEscalationMessage { EscalationId = escalation.Id, Escalation = escalation },
            new TeamEscalationMessage(escalation.Id, escalation.Kind.ToWireToken(), escalation.Title,
                escalation.Details, escalation.Actions, escalation.TaskId, escalation.Wave,
                false, null, escalation.PersonaId,
                ResolutionNote: null, TaskTitle: escalation.TaskTitle));

        if (session.TeamImplement is null) return;
        // Информационная карточка (добавочная волна) практику не останавливает: стадию и
        // отсечку таймаута не трогаем — работа по ней идёт прямо сейчас
        if (escalation.Kind.IsInformational()) return;
        // Тупик в волне (Э8) ведёт не в «ждёт решения», а в интервью: стадию ставит
        // EnterInterviewAsync — вместе с план-режимом и признаком перепланирования.
        if (escalation.Kind == TeamEscalationKind.NeedsClarification) return;
        _run.WithTeamState(sessionId, t =>
        {
            // C1c (I5): стадия «ждёт решения» не пишется — её даёт проекция (правило 1:
            // открытая решающая карточка), карточка уже в истории на этом моменте.
            // C1b1 (хвост C1a, п.12 + критерий c5 + контракт C1b2, п.1): Phase НО публикация
            // карточки разговорную фазу не завершает: карточка — вопрос человеку посреди
            // интервью/подтверждения, фаза живёт до его ответа. Обнуление здесь стирало бы
            // «откуда ушли в ожидание» — возврат до первой волны обязан вернуть именно её
            // (Interview/Confirming по Phase), а не планирование по умолчанию. Терминальные
            // карточки — исключение: после «Остановить» или остановки
            // фичи разговора, к которому можно вернуться, нет, фаза закрывается вместе с
            // практикой. (BudgetExhausted — легаси-вид, снят 12.12.2026: открытые карточки
            // этого вида закрываются нормализацией при загрузке истории, в фазу не пишутся.)
            if (escalation.Kind is TeamEscalationKind.Stopped
                or TeamEscalationKind.FeatureStalled)
                t.Phase = TeamImplementPhase.None;
            // C1c (I5): отсечки сторожа не хранятся — его активность вычисляется из задач
            // и ходов (BuildWaveSnapshot), гасить нечего.
            return true;
        });
        session.UpdatedAt = DateTime.UtcNow;
        _sessions.SaveSessions();
        await _state.BroadcastTeamImplementAsync(sessionId, session);
    }

    // Открытые (не resolved) карточки остановки чата — сторожу повторных напоминаний
    // (TeamWaveService.CheckAwaitingEscalationsAsync). Развилка Accumulator/диск
    // спрятана в ListOpenEscalationsAsync ядра — вертикаль не получает ни SessionEntry,
    // ни Accumulator, ни лок истории.
    public Task<IReadOnlyList<TeamEscalation>> GetOpenTeamEscalationsAsync(string sessionId) =>
        _sessions.ListOpenEscalationsAsync(sessionId);

    // Отметить отправленное повторное напоминание по карточке остановки: счётчик и момент
    // последнего оклика пишутся на карточку в истории — переживают рестарт сервера, чтобы
    // после перезапуска не начать оклик заново. Развилка Accumulator/диск спрятана в
    // MarkEscalationRemindedAsync ядра.
    public Task<bool> MarkTeamEscalationRemindedAsync(string sessionId, string escalationId) =>
        _sessions.MarkEscalationRemindedAsync(sessionId, escalationId);

    // Белый список действий, которые диспетчер распознаёт (фича «Снять бюджетные лимиты»,
    // 12.12.2026): объединение ВСЕХ списков TeamEscalationActions.For(kind) плюс
    // «retryPlan» — кнопка «Повторить планирование», карточки которой выдают действия
    // не через For. Снят только «addBudget» (кнопка «Добавить бюджет»): лёгкое
    // легаси-действие получает штатный отказ до погашения карточки.
    internal static readonly HashSet<string> KnownTeamActions = new(StringComparer.Ordinal)
    {
        // TeamEscalationActions.For(kind), все виды
        "answer", "reassign", "drop", "skip", "finish", "allow", "keepPlan", "rebuildWave",
        "keepFixing", "finishWithIssues", "restart", "runNext", "editRest", "resume", "stop",
        "continue", "pause", "take_manual", "startFeature", "decline",
        // выдаётся вне For — карточки сбоя планирования
        "retryPlan",
    };

    // Решение человека по карточке остановки (SessionHub.RespondTeamEscalation).
    // Кнопка — это ярлык: карточка гаснет, а координатору уходит ход с текстом решения,
    // как если бы человек написал его сам. Часть действий дополнительно двигает бэкенд:
    // runNext раздаёт следующую волну, resume снимает «Стоп»,
    // retryPlan повторяет планирование по сохранённой вводной (без хода координатору).
    public async Task<bool> RespondTeamEscalationAsync(string sessionId, string escalationId,
        string? actionId, string? comment = null, string? userId = null, string? actorUserId = null)
    {
        if (_sessions.GetById(sessionId) is not { } session) return false;
        var ownerId = _sessions.ResolveOwnerId(session);
        if (ownerId is null || (userId is not null && ownerId != userId)) return false;

        // Отклонять старое действие ДО записи (фича «Снять бюджетные лимиты», 12.12.2026):
        // actionId вне белого списка диспетчера (например «addBudget» легаси-карточки
        // BudgetExhausted — кнопка «Добавить бюджет» снята вместе с бюджетом) получает
        // штатный отказ: карточка НЕ гаснет, состояние и раздача не двигаются. Проверка —
        // до ResolveEscalationAsync, иначе карточка уже погашена CAS'ом.
        // Белый список — ГЛОБАЛЬНЫЙ, не по виду карточки: диспетчер принимает перекрёстные
        // действия («retryPlan»/«finishWithIssues» по карточке WaveGate — ветка P23),
        // а кнопки части карточек (retryPlan) вообще выдаются не через TeamEscalationActions.For.
        if (actionId is not null && !KnownTeamActions.Contains(actionId))
        {
            _log.LogInformation("Действие «{Action}» по карточке {EscalationId} (чат {SessionId}) "
                + "отклонено: неизвестное действие — карточка не погашена", actionId, escalationId, sessionId);
            return false;
        }

        // Развилка «активный аккумулятор против диска» спрятана внутри ядра
        // (ResolveEscalationAsync): вертикаль не получает ни SessionEntry, ни Accumulator,
        // ни лок истории — только объект карточки и признак успеха. На неактивном чате
        // карточка уже поднята с диска до правки (та же защита от двойного клика, что
        // и у FindActivePlanAsync у активного чата).
        var escalation = await _sessions.ResolveEscalationAsync(sessionId, escalationId, actionId);
        if (escalation is null) return false;

        var label = escalation.Actions.FirstOrDefault(a => a.Id == actionId)?.Label ?? actionId;
        var kind = escalation.Kind;

        // В2-W2 (orchestrator-guard): FeatureStalled — карточка сторожа фичи в ключевом чате,
        // чат не штаб (TeamImplement не задан): координатора нет, состояние практики не трогаем.
        // CAS уже выигран ResolveEscalationAsync выше (двойное нажатие обрабатывается там —
        // второй ответ вернёт null и сюда не дойдёт); действие исполняет вертикаль Tasks через
        // хук TeamCoordinator.FeatureStallHandler (реализация — FeatureWatchService). Общий
        // хвост ниже шлёт ход-реакцию EscalationResolvedTurn координатору — для этого вида
        // её нет: действие уже сделано, ход в ключевой чат был бы просто лишним будильником.
        if (kind == TeamEscalationKind.FeatureStalled)
        {
            if (_sessions.TeamHandlers.FeatureStallHandler is { } stall)
            {
                try { await stall.HandleAsync(ownerId, escalation.TaskId ?? "", escalationId, actionId ?? ""); }
                catch (Exception ex)
                {
                    _log.LogWarning(ex, "Действие {Action} по карточке FeatureStalled (фича {FeatureId}, чат {SessionId}) не удалось",
                        actionId, escalation.TaskId, sessionId);
                }
            }
            else
            {
                _log.LogWarning("Действие {Action} по карточке FeatureStalled (чат {SessionId}): обработчик не вешан — карточка погашена без действия",
                    actionId, sessionId);
            }
            await _sessions.BroadcastAsync(sessionId, new TeamEscalationMessage(escalationId,
                kind.ToWireToken(), escalation.Title, escalation.Details, escalation.Actions,
                escalation.TaskId, escalation.Wave, Resolved: true, ChosenActionId: actionId,
                escalation.PersonaId, ResolutionNote: null, TaskTitle: escalation.TaskTitle));
            return true;
        }

        if (session.TeamImplement is not null)
        {
            // C1b1: стадия до транзакции — через единый читатель (карточка уже погашена
            // ResolveEscalationAsync выше, правило 1 проекции не срабатывает).
            var stage = TeamStageReader.Read(sessionId, session.TeamImplement, _history, _run, _tasks, _log);
            // C1c (I5): волна — из снимка step-задач (тот же читатель, что везде).
            var wave = TeamStageReader.ReadWave(sessionId, session.TeamImplement, _tasks);
            // Всё состояние решения — одной транзакцией: потолки, «Стоп» и фаза правятся
            // из разных потоков (квота хода, раздача волны, колбэки задач).
            _run.WithTeamState(sessionId, team =>
            {
                switch (actionId)
                {
                    // Ветки "addBudget" больше нет: бюджет итерации снят (12.12.2026),
                    // старое действие отсекается проверкой неизвестного действия выше —
                    // до погашения карточки.
                    case "resume":
                        team.Stopped = false;
                        break;
                    // «Остановить» с информационной карточки добавочной волны (Э5) — то же, что
                    // кнопка режима: запущенные исполнители дорабатывают, новые волны не идут
                    case "stop":
                        team.Stopped = true;
                        break;
                }
                // Практика возвращается в работу: волны идут дальше, стадию вернём в «волна»
                // (для «завершить» координатор сам подведёт итог — стадию двигать не станем;
                // для «остановить» стадия остаётся прежней — работа не возобновляется).
                // (Потолки бюджета при решениях не двигаются — бюджет снят, 12.12.2026.)
                // P23 (прод 2026-08-12): но если все плановые волны уже закрыты — возвращать в Wave
                // некуда, это вечная «волна N из N» без работы. В Idle: итерация завершена, режим
                // ждёт новой вводной. Хода координатору здесь нет, поэтому не Checking (оно зависло
                // бы без хода проверки), а сразу Idle — итог уже подведён в ходе работы волн.
                // «Чинить дальше» (m4, второй проход Глеба) — координатор чинит и перепроверяет
                // САМ, раздачи волны здесь нет (starter ниже зовётся только для
                // runNext/resume): уводить стадию в Wave означало бы, что упавший
                // следующий ход не даст checkFailed (HandleTeamTurnEndAsync требует
                // Stage == Checking), а сторож волн в Checking не смотрит — молчаливый тупик.
                // C1c (I5): restored — вычисленная стадия возврата; в хранилище пишется
                // только фаза, сама стадия вычисляется проекцией от фактов.
                var restored = actionId switch
                {
                    "finish" or "finishWithIssues" => TeamImplementStage.Checking,
                    // «stop»/«editRest» оставляют стадию прежней — читатель вернёт ту же
                    // проекцию, что и до решения.
                    "stop" => stage,
                    "keepFixing" => TeamImplementStage.Checking,
                    // Повтор планирования по сохранённой вводной: интервью уже пройдено,
                    // сразу в планирование — даже когда волна уже была (сбой перепланирования)
                    "retryPlan" => TeamImplementStage.Planning,
                    // editRest (Minor, волна 3): «Изменить остаток плана» — не «продолжай как
                    // есть» (Wave), а перепланирование. EnterInterviewAsync ниже переставит
                    // фазу сам — здесь стадию не трогаем, чтобы не мелькала «волна».
                    "editRest" => stage,
                    // До первой волны «вернуть в работу» некуда: волны ещё не стартовали,
                    // и Wave здесь — «волна-призрак» (волна=0, PlanCardId=null, сторож
                    // не тикает, статус врёт про доклады — прод 2026-07-31). C1b1:
                    // «откуда ушли в ожидание» хранит Phase (разговорная фаза, C1a):
                    // интервью возвращается в интервью, подтверждение — в подтверждение,
                    // иначе в планирование.
                    // Если волна реально стартует по этому решению (runNext/resume
                    // с планом), стадию Wave выставит сама раздача (TeamWaveService.StartWaveCore).
                    _ => wave.WaveNumber == 0
                        ? RestoredPreWaveStage(team.Phase)
                        : wave.AllClosed
                            ? TeamImplementStage.Idle
                            : TeamImplementStage.Wave,
                };
                // C1c (I5): в хранилище остаётся только фаза возврата; отсечки сторожа
                // не заводятся — его активность вычисляется из задач и ходов.
                team.Phase = restored == TeamImplementStage.Interview
                    ? TeamImplementPhase.Interview
                    : restored == TeamImplementStage.Confirming
                        ? TeamImplementPhase.Confirming
                        : TeamImplementPhase.None;
                return true;
            });
            session.UpdatedAt = DateTime.UtcNow;
            _sessions.SaveSessions();
            await _state.BroadcastTeamImplementAsync(sessionId, session);
        }

        await _sessions.BroadcastAsync(sessionId, new TeamEscalationMessage(escalationId,
            (kind).ToWireToken(),
            escalation.Title, escalation.Details,
            escalation.Actions, escalation.TaskId, escalation.Wave, true, actionId,
            escalation.PersonaId,
            ResolutionNote: null, TaskTitle: escalation.TaskTitle));

        // Исход обсуждения (D1, ADR-043 §1.6): «Не пошло» — обсуждению здесь конец, координатору
        // делать нечего. Ход-решение не отправляем (платное пробуждение без действия) и до
        // раздачи волны/стандартного хвоста не доходим: карточка уже погашена и разослана,
        // стадия возвращена транзакцией выше. «Завести фичу» идёт стандартным хвостом —
        // координатор получает ход-решение и стартует фичу через tasks_start_feature.
        if (kind == TeamEscalationKind.DiscussionOutcome && actionId == "decline")
            return true;

        // «Остановить» с информационной карточки добавочной волны (Э5) — той же точкой, что
        // кнопка режима (ChatsController): состояние уже поставлено транзакцией выше, а повторный
        // вызов идемпотентен — зато карточку возврата («Продолжить»/«Завершить итерацию»)
        // публикует ОДНО место, и продолжить практику всегда есть чем (сбой 28.08.2026).
        if (actionId == "stop" && session.TeamImplement is not null)
            await StopTeamImplementAsync(sessionId, userId);

        // C1b3 (доработка по блокеру): любое решение человека по карточке делает висящую
        // авто-гейт-карточку волны устаревшей («решил по-своему — гейт больше не висит»).
        // Гасим её штатным путём (ResolveEscalationAsync, как ответ человека) ДО раздачи:
        // открытая решающая карточка даёт проекции стадию «ждёт решения», и M2-гард раздачи
        // не пустил бы волну (гард не правим — снимаем причину, а не следствие).
        await CloseStaleWaveGatesAsync(sessionId, actionId);

        // Раздача волны по решению человека — — тем же путём, что автоволна: план лежит в
        // карточке, раздаёт TeamWaveService (хук разрывает цикл DI). Явных кнопок четыре:
        // «Запустить», «Добавить бюджет», «Продолжить» и «Перезапустить» — после них практика
        // обязана поехать сама. Без раздачи волна не стартовала и сторож молчал: человек
        // нажал кнопку, а работа встала навсегда без единого сигнала.
        // Мёртвая зона (прод 2026-08-17): тот же вызов ещё и по СОСТОЯНИЮ, а не только по
        // кнопке из белого списка — карточка могла висеть ПОСЛЕ закрытия волны (allow/
        // keepPlan/answer…), авто-раздача следующей была уже подавлена, и кроме этого
        // вызова позвать её было некому. Действия с иной стадией (finish/stop/editRest/
        // retryPlan) сюда не попадают: их стадия не Wave.
        // D1 (ревью 2026-08-17): повод вызова различает два случая — кнопки «Запустить»/
        // «Добавить бюджет»/«Продолжить»/«Перезапустить» это явное решение запускать (гейт
        // не нужен), а докрут по состоянию при снятых авто-волнах обязан показать гейт-карточку
        // вместо молчаливой раздачи. Что именно делать, решает TeamWaveService по поводу
        // вызова — второй точки истины здесь не заводим.
        // «Перезапустить» в списке с круга 3 (приёмка круга 2): до него клик по карточке
        // мёртвой зоны при снятых авто-волнах поднимал гейт, и работа ехала со второго
        // клика — подпись обещала больше, чем делала. Для обычной зависшей волны добавление
        // ничего не меняет: там открытая волна не закрыта, предикат раздачи ложен.
        // Раздавать нечего (волна уже идёт) — StartWave вернёт пустой список и не навредит.
        if (session.TeamImplement is { } teamNow
            && teamNow.PlanCardId is { } planId
            && _sessions.TeamHandlers.WaveStarter is { } starter)
        {
            var plan = await _history.GetTeamPlanAsync(sessionId, planId);
            var trigger = actionId is "runNext" or "resume" or "restart"
                ? TeamWaveTrigger.UserCommand
                : TeamWaveTrigger.StateCatchUp;
            // Действия, которые конвейер НЕ двигают: завершение, остановка, перепланирование.
            // В вычисляемой модели (C1c) их «финальную» стадию в предикате не различить —
            // решение принимается по намерению действия, которое здесь и известно.
            var movesPipeline = actionId is not ("finish" or "finishWithIssues" or "stop"
                or "retryPlan" or "editRest");
            var waveNow = TeamStageReader.ReadWave(sessionId, teamNow, _tasks);
            if (plan is not null && (trigger == TeamWaveTrigger.UserCommand
                    || (movesPipeline && WaveStartPendingAfterDecision(plan, waveNow))))
            {
                try { await starter(session, plan, trigger); }
                catch (Exception ex)
                {
                    _log.LogError(ex, "Раздача волны по решению человека (чат {SessionId}) не удалась", sessionId);
                }
            }
        }

        // skip (TaskFailed) / drop (Blocker) — Minor, волна 3: под-задача помечается Done
        // (хук SubtaskDropHandler), тем же путём закрывая волну, что и обычный доклад —
        // раньше кнопки ничего не делали, и волна не могла закрыться до ручного tasks_complete.
        if (actionId is "skip" or "drop" && escalation.TaskId is { } droppedTaskId
            && _sessions.TeamHandlers.SubtaskDropHandler is { } dropHandler)
        {
            try
            {
                await dropHandler(droppedTaskId,
                    $"Снято решением человека по карточке остановки ({label}).");
            }
            catch (Exception ex)
            {
                _log.LogError(ex, "Снятие под-задачи {TaskId} по решению человека (чат {SessionId}) не удалось",
                    droppedTaskId, sessionId);
            }
        }

        // AR1 (пункт а): кнопка «Разрешить» по карточке PlanDeviation не должна зависеть
        // от маркера <team:work> координатора. Факт инцидента (чат фичи 95956633): после
        // «Разрешить» координатор доложил «перепланирование запущено», а плана не было до
        // ручного «Продолжай». Что оборвало цепочку, НЕ установлено — варианта два:
        // (а) маркера не было; (б) маркер был, и гард стадии молча его отклонил.
        // Гарантия ниже не зависит от того, какой из вариантов имел место: она закрывает
        // оба — серверный вход не ждёт маркера, а отказ гарда стал видимым
        // (WorkMarkerRejectedTurn). Без активной волны
        // (розданных незакрытых step-задач текущей итерации — 0, единый читатель
        // TeamStageReader) и без нерозданного остатка (форму «закрытая волна + остаток»
        // выше по потоку обслуживают раздача и гейт — это не мёртвая зона, а конец
        // итерации) «Разрешить» входит в перепланирование на сервере тем же путём, что
        // editRest. Если активная волна ЕСТЬ, allow ведёт себя как раньше (текстовый ход
        // в общем хвосте): исполнителю разрешено выйти за план внутри волны. Двойной клик
        // закрыт CAS ResolveEscalationAsync выше; вход в уже идущее планирование не
        // дублируется (IsPlanningInFlight), а повторный вход в интервью идемпотентен сам
        // (alreadyInterview в EnterInterviewAsync).
        if (kind == TeamEscalationKind.PlanDeviation && actionId == "allow"
            && session.TeamImplement is not null && !_run.IsPlanningInFlight(sessionId))
        {
            var waveNow = TeamStageReader.ReadWave(sessionId, session.TeamImplement, _tasks);
            TeamImplementPlan? planNow = null;
            if (session.TeamImplement.PlanCardId is { } allowPlanId)
                planNow = await _history.GetTeamPlanAsync(sessionId, allowPlanId);
            // Нерозданный остаток плана — не «конец итерации»: эту форму (закрытая волна +
            // остаток) обслуживают раздача и гейт, предикат тот же, что у них.
            var restPending = planNow is not null
                && WaveStartPendingAfterDecision(planNow, waveNow);
            var stageNow = TeamStageReader.Read(sessionId, session.TeamImplement,
                _history, _run, _tasks, _log);
            // Проверка (final-задача) — итерация ещё жива: «Разрешить» в проверке ведёт
            // себя как раньше (общий хвост), перепланирование оборвало бы итоговую
            // проверку (TeamWaveServiceTests.RespondEscalation_ВсеПлановыеВолныЗакрыты).
            if (!waveNow.HasOpenWave && !restPending
                && stageNow != TeamImplementStage.Checking)
            {
                if (session.TeamImplement.Stopped)
                {
                    // Остановленный штаб в перепланирование не входим (гард StartTeamWorkAsync
                    // маркер всё равно не принял бы) — но и тишина недопустима: человек ждал
                    // движения и обязан увидеть причину.
                    await _intake.SendOrEnqueueAsync(sessionId,
                        TeamImplementPrompts.WorkMarkerRejectedTurn(stageNow, stopped: true),
                        senderPersonaId: null, silent: true, suppressTasksExecute: true);
                    return true;
                }
                try
                {
                    await _sessions.EnterInterviewAsync(sessionId, "человек разрешил выход за план",
                        withTurn: true);
                }
                catch (Exception ex)
                {
                    // Сбой входа: решение по карточке уже записано (CAS выше) и остаётся,
                    // исключения наружу нет — но человек видит причину: перепланирование
                    // не началось, а не висит в тишине.
                    _log.LogError(ex, "Вход в перепланирование по кнопке «Разрешить» " +
                        "(карточка {EscalationId}, чат {SessionId}) не удалась", escalationId, sessionId);
                    await _intake.SendOrEnqueueAsync(sessionId,
                        TeamImplementPrompts.WorkMarkerRejectedTurn(stageNow, stopped: false),
                        senderPersonaId: null, silent: true, suppressTasksExecute: true);
                }
                // Как у editRest: фаза уже Interview — закрытие волны карточку больше не
                // поднимет, а уже висящую устаревшую снимаем штатным путём.
                await CloseStaleWaveGatesAsync(sessionId, actionId);
                return true;
            }
        }

        // editRest (WaveGate) — Minor, волна 3: «Изменить остаток плана» это перепланирование,
        // а не «продолжай как есть» — заводим его тем же путём, что тупик в волне (clarify).
        if (actionId == "editRest")
        {
            await _sessions.EnterInterviewAsync(sessionId, "человек попросил изменить остаток плана",
                withTurn: true);
            // C1b3 (доработка по блокеру): фаза уже Interview — закрытие волны карточку
            // больше не поднимет (проверка фазы в TeamWaveService), а уже висящую
            // устаревшую снимаем штатным путём под тем же локом волны.
            await CloseStaleWaveGatesAsync(sessionId, actionId);
            return true;
        }

        // retryPlan (сбой планирования): повтор идёт НАПРЯМУЮ по сохранённой вводной —
        // без хода координатору (интервью уже пройдено, текст маркера сохранён дословно).
        // Правка плана («Изменить план») повторяется С НЕЙ ЖЕ — иначе повтор вернул бы
        // прежний план, и правка человека потерялась бы. Стадию уже поставили Planning выше,
        // гарды StartTeamWorkAsync повтору не нужны. Не получится снова — RunTeamPlanningAsync
        // опубликует новую карточку с той же кнопкой.
        if (actionId == "retryPlan")
        {
            var teamState = session.TeamImplement;
            if (!string.IsNullOrWhiteSpace(teamState?.LastPlanRequest))
                await _plan.RunTeamPlanningAsync(sessionId, teamState.LastPlanRequest,
                    teamState.LastPlanFeedback, _run.TurnStartedByHuman(sessionId));
            else
                _log.LogWarning("Повтор планирования в чате {SessionId}: сохранённая вводная пуста", sessionId);
            return true;
        }

        // Координатор узнаёт решение обычным ходом — как если бы человек написал его текстом.
        // В ленте — плашка механики, а не пузырь «Автоматически» с сырым текстом директивы.
        // Чат без штаба (FINAL-3, дефект fc57b013): кнопка «Завести фичу» карточки
        // DiscussionOutcome получает свой текст хода — без штабной рамки («карточка
        // остановки», «Продолжай с этого места»; у чата нет ни режима, ни координатора,
        // текст читает персона самого чата) — с прямым указанием вызвать tasks_start_feature
        // по итогам обсуждения. Ход помечается обсуждающим (discussionTurn): на своём конце
        // он пройдёт разбор исхода — фича не запущена, карточка поднимется снова (c2).
        // Штабной текст хода не меняется.
        var plainStartFeature = session.TeamImplement is null
            && kind == TeamEscalationKind.DiscussionOutcome && actionId == "startFeature";
        await _intake.SendOrEnqueueAsync(sessionId,
            plainStartFeature
                ? TeamImplementPrompts.DiscussionStartFeatureTurn(escalation, comment)
                : TeamImplementPrompts.EscalationResolvedTurn(escalation, actionId, label, comment),
            senderPersonaId: null, silent: true, suppressTasksExecute: true,
            staffNote: TeamStaffNotes.EscalationResolved, senderUserId: actorUserId,
            discussionTurn: plainStartFeature);
        return true;
    }

    // Снятие устаревших авто-гейт-карточек волны человеческим решением по плану (C1b3,
    // доработка по блокеру): карточку гасит реализация в TeamWaveService — только она
    // держит лок волны, под которым закрытие волны эту карточку публикует, поэтому
    // сироты между гашением и публикацией нет. Причина пишется прямо в карточку: человек
    // видит, почему гейт снят без ответа на него.
    private async Task CloseStaleWaveGatesAsync(string sessionId, string? actionId)
    {
        if (_sessions.TeamHandlers.WaveGateCloser is not { } closer) return;
        try
        {
            await closer(sessionId, "решение принято действием в плане");
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Гейт-карточки волны после решения {Action} (чат {SessionId}) не сняты",
                actionId, sessionId);
        }
    }

    // «Остановить» (кнопка человека): текущие исполнители дорабатывают, новые волны не
    // стартуют. Единая точка остановки для кнопки режима (ChatsController) и кнопки
    // «Остановить» информационной карточки волны (RespondTeamEscalationAsync): состояние И
    // карточка возврата живут здесь — без карточки продолжать остановленную практику
    // было бы нечем (сбой 28.08.2026).
    public async Task<Session?> StopTeamImplementAsync(string sessionId, string? userId = null)
    {
        if (_sessions.GetById(sessionId) is not { } session) return null;
        if (userId is not null && _sessions.ResolveOwnerId(session) != userId) return null;
        if (session.TeamImplement is null) return session;

        _run.WithTeamState(sessionId, t =>
        {
            // C1c (I5): отсечки сторожа не хранятся — гасить нечего.
            t.Stopped = true;
            return true;
        });
        // C1c (I5): номер волны для карточки — из снимка step-задач (вычисляемое значение).
        var wave = TeamStageReader.ReadWave(sessionId, session.TeamImplement!, _tasks).WaveNumber;
        session.UpdatedAt = DateTime.UtcNow;
        _sessions.SaveSessions();
        await _state.BroadcastTeamImplementAsync(sessionId, session);

        // Карточка возврата — один раз на остановку: повторное «Остановить» при уже открытой
        // карточке Stopped второй не плодит, человек решает по той, что висит
        if ((await GetOpenTeamEscalationsAsync(sessionId)).Any(e => e.Kind == TeamEscalationKind.Stopped))
            return session;
        var card = new TeamEscalation
        {
            Kind = TeamEscalationKind.Stopped,
            Title = "Практика остановлена",
            Details = "Новые волны не стартуют. Запущенные исполнители доработают начатое — " +
                      "нажмите «Продолжить», когда команде можно идти дальше.",
            Wave = wave,
            Actions = TeamEscalationActions.For(TeamEscalationKind.Stopped),
        };
        // Через раизер — с уведомлением и push (TeamWaveService); без него карточка всё равно
        // публикуется: молчаливых остановок в режиме не бывает
        if (_sessions.TeamHandlers.EscalationRaiser is { } raise) await raise(session, card);
        else await PublishTeamEscalationAsync(sessionId, card);
        return session;
    }

    // Карточка плана уже не актуальна (Э8, M8): либо текущая карточка режима другая, либо
    // её версия старше опубликованной. Нули — состояние до Э8 (версий не было): гард выключен,
    // прежнее поведение цело. PlanCardId=null — план ещё не публиковали, сравнивать не с чем.
    private static bool IsStalePlanCard(SessionTeamImplement team, string planId, TeamImplementPlan plan) =>
        (team.PlanCardId is { } currentId && currentId != planId)
        || (team.PlanVersion > 0 && plan.Version > 0 && plan.Version < team.PlanVersion);

    // Предикат «пора ли звать раздачу» после решения человека — ЕДИНЫЙ источник (п.19 ревью
    // C1b3: дубликат в ядре сессий сведён сюда). Зовётся из этой вертикали — ответ по карточке
    // остановки (RespondTeamEscalationAsync:738) и выход из интервью (CloseTeamTalkAsync:256) —
    // и из ядра SessionManager.ResumeTeamFromDecisionOnUserInput (SessionManager.cs:2520,
    // текстовый ответ человека — мёртвая зона конвейера, прод 2026-08-17): логика одна, шов
    // ради чистого предиката без сайд-эффектов не нужен. Волна закрыта (открытого уровня в
    // снимке нет), есть неразданные под-задачи — тогда пора звать TeamWaveService.
    // C1c (I5): стадия в предикате не проверяется. Она вычисляется от фактов, и в мёртвой
    // зоне (все розданные step-задачи Done, final ещё нет) проекция даёт Idle или Checking,
    // а не хранимую «волну»: условие stage == Wave делало предикат недостижимым, и решение
    // человека после закрытой волны не разворачивало остаток плана (мёртвая зона инцидента
    // 2026-08-17). «Двигает ли действие конвейер» решает вызывающий: финальные действия
    // (finish/finishWithIssues/stop/retryPlan/editRest) раздачу по состоянию не зовут.
    internal static bool WaveStartPendingAfterDecision(TeamImplementPlan plan,
        TeamStageReader.WaveRead wave) =>
        wave.WaveNumber > 0
        && !wave.HasOpenWave
        && plan.Subtasks.Any(s => s.TaskId is null);

    // Стадия возврата до первой волны по сохранённой разговорной фазе (C1b1, критерий c5):
    // легаси-поле «стадия до решения» удалено, «откуда ушли в ожидание» хранит Phase (C1a).
    // Интервью возвращается в интервью, подтверждение — в подтверждение; фаза не разговорная
    // (None: планирование, волна, ожидание вводной) — в планирование. internal: ядро сессий
    // (ResumeTeamFromDecisionOnUserInput) возвращает практику по тому же правилу — точка
    // истины одна, иначе кнопка и текстовый ответ расходились бы по стадиям возврата.
    internal static TeamImplementStage RestoredPreWaveStage(TeamImplementPhase phase) =>
        phase == TeamImplementPhase.Interview
            ? TeamImplementStage.Interview
            : phase == TeamImplementPhase.Confirming
                ? TeamImplementStage.Confirming
                : TeamImplementStage.Planning;

    // P2-2: гард интервью фичи (Presence этапа interview в маршруте + факт interview-задачи).
    // null — маршрута нет или interview-этапа в нём нет (легаси-фича и фаст-трек: ведёт себя
    // как optional, артефакт не создаётся — пункт 7). Вызывающий знает про привязку к штабу:
    // staff=true (StageGates — единственный резолвер дефолтов).
    private (string Presence, bool HasTask)? ReadInterviewGate(string epicId)
    {
        var route = _tasks!.GetById(epicId)?.Workflow;
        if (route is null) return null;
        var stage = route.Stages.FirstOrDefault(s => s.Role == TaskRoles.Interview);
        if (stage is null) return null;
        var presence = StageGates.For(route, stage.Id, staff: true)?.Presence ?? WorkflowStagePresence.On;
        var hasTask = _tasks.GetAll().Any(t => t.Role == TaskRoles.Interview && t.FeatureId == epicId);
        return (presence, hasTask);
    }

    // === Волна 1 team-blocker-honest: единая точка снятия блокера по факту ===
    // Доклад-блокер одновременно поднимает карточку человеку и будит координатора; координатор
    // обычно снимает блокер сам (переписал постановку, ответил исполнителю, перезапустил его),
    // и карточка должна гаснуть по факту этого действия — иначе стадия висит в
    // AwaitingDecision, а гейт запуска не даёт координатору исполнить собственное решение.
    // Сигналы: tasks_update/tasks_complete/tasks_run_executor задачи, на которую открыта
    // карточка, снятие под-задачи, chats_send в дочерний чат задачи, и маркер <team:resolved>
    // в ходе координатора. Карточка гасится тем же путём, что кнопка человека
    // (ResolveEscalationAsync → OnTeamEscalationResolved); стадия возвращается по правилам
    // default-ветки RespondTeamEscalationAsync (Wave со свежими отсечками / Idle при
    // Idle при закрытых волнах / планирование до первой волны), ТОЛЬКО если решающих
    // открытых карточек больше нет. P23 (team:work / все волны закрыты) — частный случай
    // той же логики. reason — короткий текст для ResolutionNote (карточка подпишется
    // «Снят штабом: {reason}»).
    public async Task<bool> TryResolveBlockerByFactAsync(string stabSessionId, string taskId,
        string reason)
    {
        if (string.IsNullOrWhiteSpace(stabSessionId)) return false;
        if (_sessions.GetById(stabSessionId) is not { } session) return false;
        if (session.TeamImplement is not { } team) return false;

        // Момент действия гашения — граница стора «Since <= at» при снятии ожидания задачи (Ф-2.48,
        // R-Ф-2.48 минор): берётся в начале гашения, а не в момент клира. Ожидание, поднятое во время
        // гашения (новый доклад, пока мы закрываем карточку), этим действием не снимается; взятый в
        // момент клира «at» делал бы сторож вырожденным (Since<=now всегда, окно — микросекунды).
        var resolvedAt = DateTime.UtcNow;

        // Открытые карточки блокера по задаче: для неактивного чата живут на диске, для
        // активного — в аккумуляторе. Гасим обе развилки и помогаем всем блокер-карточкам
        // задачи сразу. Сторона гашения — ResolveEscalationAsync (единая точка, как у кнопки).
        // P23 (taskId пустой): старый путь ловит блокеры без привязки к задаче (общий карточный
        // блокер) — гасим ВСЕ открытые блокеры. Это оставляет логику «team:work снял предмет
        // блокера» работающей для блокеров, которые создаются без TaskId (как в старых тестах).
        var open = await GetOpenTeamEscalationsAsync(stabSessionId);
        var blockers = string.IsNullOrEmpty(taskId)
            ? open.Where(e => e.Kind == TeamEscalationKind.Blocker).ToList()
            : open.Where(e => e.Kind == TeamEscalationKind.Blocker && e.TaskId == taskId).ToList();
        if (blockers.Count == 0) return false;

        foreach (var card in blockers)
        {
            // M3 (фикс-волна): ResolutionNote пишется в карточку ОДНИМ вызовом вместе с
            // Resolved/ChosenActionId — раньше отдельный MutateCardAsync у активного чата
            // ходил через диск и затирался ближайшим снимком аккумулятора, и подпись
            // «Снят штабом: …» жила только в транзитном WS-сообщении — после F5 её не было.
            var resolved = await _sessions.ResolveEscalationAsync(stabSessionId, card.Id,
                "resolvedByStaff", reason);
            if (resolved is null) continue;
            await _sessions.BroadcastAsync(stabSessionId, new TeamEscalationMessage(card.Id,
                card.Kind.ToWireToken(), card.Title, card.Details, card.Actions,
                card.TaskId, card.Wave, Resolved: true, ChosenActionId: "resolvedByStaff",
                card.PersonaId, ResolutionNote: reason,
                TaskTitle: card.TaskTitle));
            // Ф-2.48: карточка блокера и плашка «ждёт вас» — один факт с двумя читателями.
            // Гашение карточки по факту оставляло ожидание задачи стоять: человек видел
            // «ждёт вас» на странице фичи при снятом блокере (тот же живой случай, что вне
            // штаба). Карточки без TaskId (общий карточный блокер) — ожидания нет у чего.
            if (card.TaskId is { Length: > 0 } cardTaskId)
                await ClearAwaitingHumanByFactAsync(cardTaskId, resolvedAt);
        }

        // Возврат стадии ТОЛЬКО если решающих открытых карточек больше нет.
        // Информационные карточки (WaveAdded) не считаются: практику они не останавливали.
        // S4 (фикс-волна): чтение открытых карточек и сдвиг стадии — ОДНОЙ транзакцией.
        // Раньше две отдельные операции: между «прочитали список → hasDecisional=false» и
        // «WithTeamState{ставим Wave}» параллельный сигнал успевал поднять новую карточку
        // и перевести стадию в AwaitingDecision, которую мы тут же затирали на Wave — открытая
        // карточка висела без полосы, человек не знал, что от него ждут решения. Перечитываем
        // список под локом WithTeamState (sync-метод ITeamHistoryStore, см. S6): без него
        // возврат стадии шёл по устаревшему снимку.
        bool stageAdvanced = false;
        _run.WithTeamState(stabSessionId, t =>
        {
            var stillOpen = _history.GetOpenTeamEscalationsSync(stabSessionId);
            var hasDecisional = stillOpen.Any(e => !e.Kind.IsInformational());
            if (hasDecisional) return true;
            stageAdvanced = true;
            // C1b1: «откуда ушли в ожидание» хранит Phase (C1a) — возврат до первой волны
            // идёт по ней (RestoredPreWaveStage), как в default-ветке ответа на карточку.
            // C1c (I5): волна — из снимка step-задач, читается под тем же локом состояния
            // (снимок свеж относительно решения).
            var wave = TeamStageReader.ReadWave(stabSessionId, t, _tasks);
            var restored = wave.WaveNumber == 0
                ? RestoredPreWaveStage(t.Phase)
                : wave.AllClosed
                    ? TeamImplementStage.Idle
                    : TeamImplementStage.Wave;
            // C1c (I5): в хранилище остаётся только фаза возврата (та же карта, что в
            // default-ветке ответа на карточку): карточка закрыта фактом — фаза
            // возвращается по восстановленной стадии, интервью остаётся интервью.
            t.Phase = restored == TeamImplementStage.Interview
                ? TeamImplementPhase.Interview
                : restored == TeamImplementStage.Confirming
                    ? TeamImplementPhase.Confirming
                    : TeamImplementPhase.None;
            // C1c (I5): отсечки сторожа не заводятся — его активность вычисляется
            // из задач и ходов (BuildWaveSnapshot).
            return true;
        });
        if (!stageAdvanced) return true;
        session.UpdatedAt = DateTime.UtcNow;
        _sessions.SaveSessions();
        await _state.BroadcastTeamImplementAsync(stabSessionId, session);
        _log.LogInformation("Карточка блокера по задаче {TaskId} в чате-штабе {SessionId} погашена штабом: {Reason}",
            taskId, stabSessionId, reason);
        return true;
    }

    // Ф-2.48: снять ожидание человека задачи, чью карточку блокера мы погасили по факту.
    // Тот же клир, что у всех остальных точек снятия (TaskManager.ClearAwaitingHuman): он же
    // пишет waiting_cleared в журнал фичи. Сторож «Since <= at» — в сторе; «at» — момент начала
    // гашения (resolvedAt, R-Ф-2.48): ожидание, поднятое во время гашения новым докладом,
    // этим действием не снимается. task_changed — после успешного снятия и только при нём:
    // «updated» без изменения не шлём (тот же порядок, что у AwaitingHumanAnswerSubscriber).
    // Сбой не роняет гашение карточки: карточка уже погашена, это главный эффект вызова.
    private async Task ClearAwaitingHumanByFactAsync(string taskId, DateTime resolvedAt)
    {
        if (_tasks is null) return;
        try
        {
            var cleared = _tasks.ClearAwaitingHuman(taskId, resolvedAt);
            if (cleared is null || _broadcaster is null) return;
            await _broadcaster.ToTaskBoard(cleared.OwnerId ?? "", cleared.ProjectId,
                new TaskChangedMessage("updated", cleared));
        }
        catch (Exception e)
        {
            _log.LogWarning(e, "Ожидание человека: не удалось снять гашением блокера по задаче {TaskId}", taskId);
        }
    }

    // Для fire-and-forget задач: ошибку логируем, а не теряем молча. Копия приватного
    // хелпера TeamWakeupService — у вертикали свой логгер.
    private void FireAndForget(Task task, string context) =>
        task.ContinueWith(
            t => _log.LogWarning(t.Exception, "{Context}", context),
            TaskContinuationOptions.OnlyOnFaulted);
}

// Исход продолжения после согласования плана (SA1): REST-поля continuation /
// continuationReason двери POST api/tasks/{id}/stage-decision — wire-контракт (значения
// те же, что возвращает TeamDecisionService.ContinueAfterPlanApprovedAsync). Поля task и
// outcome прежнего ответа не меняются.
internal sealed record PlanContinuation(string Outcome, string? Reason);

internal static class PlanContinuationOutcomes
{
    // Волна роздана этим вызовом: волна вернула ФАКТИЧЕСКИ созданные задачи (R-SA1 M1 —
    // раздача, не запуск исполнителей).
    public const string Started = "started";
    // Параллельная дверь уже начала раздачу этой пары карточка+версия (claim карточка+версия,
    // R-SA1 B1) — WaveStarter не вызывался.
    public const string Already = "already";
    // Продолжение не состоялось по исходу гардов: см. PlanContinuationReasons.
    public const string Refused = "refused";
    // Задача не plan-артефакт / у фичи нет ключевого чата для продолжения (SA2) —
    // причина в PlanContinuationReasons.
    public const string None = "none";
}

internal static class PlanContinuationReasons
{
    // Практика на паузе (team.Stopped): решение записано, волна не раздана.
    public const string Stopped = "stopped";
    // Бюджет сверх M1: волна сама подняла карточку BudgetExhausted (она не подавлена).
    public const string Budget = "budget";
    // Задача не plan-артефакт штаб-фичи режима task / не принадлежит нажатой карточке (M3).
    public const string NotPlan = "not_plan";
    // У фичи нет штаба, но продолжать нечем (SA2): задача не plan-артефакт или у эпика
    // нет чата-источника — будить ключевой чат не по чему.
    public const string NoStaff = "no_staff";
    // Ключевой чат фичи (чат-источник эпика) удалён, не принадлежит владельцу фичи
    // или другого проекта (SA2).
    public const string NoChat = "no_chat";
    // Сбой продолжения: WaveStarter бросил (решение сохранено, claim снят — следующий
    // клик раздаёт), либо карточка/план отсутствуют, либо устаревший вызов, либо
    // версия решения не равна версии карточки (M3), либо волна не вернула задач (M1).
    public const string Failed = "failed";
    // route_gate (FeatureRouteLaunchRefusal) в контракте НЕТ — решение постановщика
    // по R-SA1: это гейт ЗАПУСКА step-задач, ответ согласования его не наблюдает
    // (см. комментарий к ContinueAfterPlanApprovedAsync); штатный отказ виден
    // человеку на карточке step-задачи.
}

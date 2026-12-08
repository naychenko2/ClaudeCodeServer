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
//     режима (стадия Interview/Planning/Idle → Planning, новый бюджет на итерации Idle,
//     погашение устаревшей карточки на Confirming) и зовёт RunTeamPlanningAsync. Точка
//     входа для классификации вводной как работы — спека «Бюджет» сбрасывает потолки
//     ИМЕННО здесь, а не на приёме сообщения (разговорный ход в Idle потолки не трогает).
//   • CloseTeamTalkAsync — маркер разговора `<team:talk/>` от координатора: выход из
//     интервью без работы, режим человека возвращается, бюджет не трогается. Третья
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
//   • RespondTeamEscalationAsync — реакция человека по карточке остановки (addBudget /
//     runNext / resume / retryPlan / finish / stop / keepFixing / skip / drop / editRest /
//     answer). Самый крупный блок эскалаций: карточка гаснет, состояние правится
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
// Собственные помощники (IsStalePlanCard/WaveStartPendingAfterDecision/AllPlannedWavesClosed)
// живут private static внутри класса: они узкие и другому сервису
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
        // Э8: интервью — легальная точка выхода в план (маркером его и закрывает координатор).
        // Confirming (правка плана текстом, прод 2026-08-04): координатор получил правку и
        // обязан пересобрать план маркером работы (PlanEditProtocol) — до фикса маркер здесь
        // молча проглатывался, и человек оставался со старой карточкой.
        // C1b1: стадия — через единый читатель (штаб-фича — проекция от фазы и фактов,
        // легаси — сохранённая Stage).
        var stage = TeamStageReader.Read(sessionId, team, _history, _run, _tasks, _log);
        if ((team.Stopped && stage != TeamImplementStage.Idle)
            || stage is not (TeamImplementStage.Interview
                or TeamImplementStage.Planning or TeamImplementStage.Idle
                or TeamImplementStage.Confirming))
        {
            _log.LogInformation("Маркер работы в чате-штабе {SessionId} пропущен: стадия {Stage}, остановка {Stopped}",
                sessionId, stage, team.Stopped);
            return;
        }

        // Интервью закончено — идёт планирование. Стадию двигаем ДО вызова планировщика:
        // он работает секунды, и всё это время бейдж обязан показывать «планирование», а не
        // «интервью», в котором человек ждал бы новых вопросов. План-режим остаётся: обе
        // стадии живут в одном непрерывном план-режиме.
        if (stage == TeamImplementStage.Interview)
        {
            _run.WithTeamState(sessionId, t =>
            {
                t.Stage = TeamImplementStage.Planning;
                // C1b1 (хвост C1a, п.12): Phase в тех же точках, где писался Stage.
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
        if (stage == TeamImplementStage.Confirming)
        {
            var nextVersion = team.PlanVersion + 1;
            _run.WithTeamState(sessionId, t =>
            {
                t.Stage = TeamImplementStage.Planning;
                t.Replanning = true;
                t.WaveStartedAt = null;
                t.WaveActivityAt = null;
                // C1b1 (хвост C1a, п.12): Phase в тех же точках, где писался Stage.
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
                t.Budget = _state.NewTeamImplementBudget();
                t.WaveNumber = 0;
                t.ClosedWave = 0;
                t.PlannedWaves = 0;
                t.WaveStartedAt = null;
                t.WaveActivityAt = null;
                // «Остановить» относилось к прошлой итерации — новая вводная её снимает
                t.Stopped = false;
                t.Stage = TeamImplementStage.Planning;
                // C1b1 (хвост C1a, п.12): Phase в тех же точках, где писался Stage.
                t.Phase = TeamImplementPhase.None;
                t.InterviewRounds = 0;
                t.Replanning = false;
                // Новая вводная после Idle (М6) — тоже НОВАЯ вводная в счёте IterationNumber,
                // отдельно от ResetTeamIterationOnUserInput (та ловит только самую первую):
                // без этого файл плана снова писался бы в тот же путь, что и у прошлой (прод
                // 2026-08-03, находка Веры).
                t.IterationNumber++;
                return true;
            });
            // План-режим — с классификации, а не с приёма сообщения: разговорный ход в
            // ожидании идёт в режиме человека, селектор не лочится.
            _state.EnterPlanPhaseMode(sessionId);
            session.UpdatedAt = DateTime.UtcNow;
            _dir.Persist();
            await _state.BroadcastTeamImplementAsync(sessionId, session);
        }

        await _plan.RunTeamPlanningAsync(sessionId, request, feedback, _run.TurnStartedByHuman(sessionId));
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

        _run.WithTeamState(sessionId, t =>
        {
            if (t.WaveNumber > 0)
            {
                t.Stage = TeamImplementStage.Wave;
                // Волна продолжается — страховка таймаута заводится заново
                if (t.ClosedWave < t.WaveNumber)
                {
                    t.WaveStartedAt = DateTime.UtcNow;
                    t.WaveActivityAt = DateTime.UtcNow;
                }
                // Интервью закончилось без плана — следующий план снова обычный, а не «новая
                // версия с обязательным подтверждением» (признак ставил вход в clarify)
                t.Replanning = false;
            }
            else
            {
                t.Stage = TeamImplementStage.Planning;
                t.InterviewRounds = 0;
            }
            // C1b1 (хвост C1a, п.12): Phase в тех же точках, где писался Stage — запись
            // сделана ровно в одной из двух веток выше, и та, и другая вне разговорной фазы.
            t.Phase = TeamImplementPhase.None;
            return true;
        });
        _state.RestoreUserMode(sessionId);
        session.UpdatedAt = DateTime.UtcNow;
        _dir.Persist();
        await _state.BroadcastTeamImplementAsync(sessionId, session);

        // Третья дверь в мёртвую зону (Major, ревью 2026-08-17): интервью могло закончиться
        // ПОСЛЕ закрытия волны (clarify посреди волны → CloseWaveIfDoneAsync стоит в
        // waitsHuman, ставит ClosedWave и конвейер не двигает). Тогда выше стадия вернулась
        // в Wave, но отсечки не заводятся (ClosedWave == WaveNumber) и раздачу следующей
        // никто не позвал — тот же стоящий конвейер, который сторож ловил бы только через
        // таймаут простоя. Тот же предикат и тот же вызов раздачи, что у двух других точек
        // выхода из ожидания; повод StateCatchUp — гейт при снятых авто-волнах решает
        // TeamWaveService, как и везде.
        if (session.TeamImplement is { } teamNow
            && teamNow.PlanCardId is { } planId
            && _sessions.TeamHandlers.WaveStarter is { } starter)
        {
            var plan = await _history.GetTeamPlanAsync(sessionId, planId);
            var stageNow = TeamStageReader.Read(sessionId, teamNow, _history, _run, _tasks, _log);
            if (plan is not null && WaveStartPendingAfterDecision(teamNow, plan, stageNow))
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
        // в Wave при WaveNumber=0 («волна-призрак» — сторож не тикает), ApprovedPlanVersion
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
            // C1b1: стадия — через единый читатель.
            var editStage = TeamStageReader.Read(sessionId, team, _history, _run, _tasks, _log);
            if (editStage is not (TeamImplementStage.Confirming or TeamImplementStage.Planning))
            {
                _log.LogInformation("Правка плана {PlanId} в чате {SessionId} пропущена: стадия {Stage}",
                    planId, sessionId, editStage);
                return null;
            }

            // Правка видна в ленте и остаётся в истории: при серверном перехвате хода
            // координатору не выдаётся, и без записи текст человека исчез бы из чата
            // (раньше кнопка слала его обычным сообщением).
            var editTs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            await _history.AppendAsync(sessionId,
                new StoredUserMessage(feedback.Trim(), timestamp: editTs, senderUserId: userId),
                new UserMessageMessage(feedback.Trim(), null, null, false, Timestamp: editTs, SenderUserId: userId));

            var nextVersion = team.PlanVersion + 1;
            _run.WithTeamState(sessionId, t =>
            {
                t.Stage = TeamImplementStage.Planning;
                // Тот же контур, что у clarify (Э8): следующий план — версия vN+1,
                // подтверждение обязательно даже при включённых авто-волнах.
                t.Replanning = true;
                // C1b1 (хвост C1a, п.12): Phase в тех же точках, где писался Stage.
                t.Phase = TeamImplementPhase.None;
                return true;
            });
            await _plan.SupersedeCurrentPlanCardAsync(sessionId, session, nextVersion);
            session.UpdatedAt = DateTime.UtcNow;
            _dir.Persist();
            await _state.BroadcastTeamImplementAsync(sessionId, session);

            // Планировщик зовётся напрямую: вводная — Request самой карточки (последняя
            // накопленная постановка итерации), правка уходит отдельным блоком промпта.
            await _plan.RunTeamPlanningAsync(sessionId, plan.Request, feedback, fromHuman: true);
            return plan;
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
                t.Stage = decision == TeamPlanDecision.Run
                    ? TeamImplementStage.Wave
                    : TeamImplementStage.Planning;
                // C1b1 (хвост C1a, п.12): Phase в тех же точках, где писался Stage.
                t.Phase = TeamImplementPhase.None;
                // Плановое число волн итерации — из самого плана, а не из потолка бюджета:
                // при плане в 2 волны бейдж обязан показать «волна 1 из 2»
                if (decision == TeamPlanDecision.Run)
                {
                    t.PlannedWaves = plan.WaveCount;
                    // Утверждённый план — новый счёт волн: иначе волна 1 нового плана попадала бы
                    // под защиту «эта волна уже закрыта» от предыдущего (Э5, повторные итерации)
                    t.WaveNumber = 0;
                    t.ClosedWave = 0;
                    // Э8: работа разрешена именно этой версии плана — по ней и только по ней
                    // стартуют волны (гард в TeamWaveService).
                    t.ApprovedPlanVersion = plan.Version;
                    // M1 (фикс-волна 4 team-blocker-honest): план сверх остатка бюджета —
                    // клик «Запустить» расширяет потолки ровно на недостающую разницу.
                    // Считаем от ОСТАТКА, а не от потолка: до фикса дельты
                    // считали `plan.Subtasks − MaxTasks`, игнорируя `TasksUsed`, и при
                    // уже потраченных волнах расширение выходило нулевым — гейт
                    // `ExceededReasonForWave` работал от остатка и поднимал карточку
                    // «Бюджет исчерпан» на следующей волне (Глеб: «MaxWaves=2, WavesUsed=1,
                    // план на 2 волны — потолки не сдвинулись, после волны 1 — карточка»).
                    // Гейт и расчёт дельты ОБЯЗАНЫ ходить по одной арифметике: число
                    // под-задач/волн, которые надо ещё вписать в остаток. Math.Max с
                    // 0 — защита от отрицательного остатка в редких состояниях
                    // (легаси-сессии без реинициализации счётчиков).
                    // Автоматическое расширение ТОЛЬКО на подтверждении плана человеком:
                    // сюда ходит только SessionHub.RespondTeamPlan с проверкой владельца,
                    // агентский путь (chats_send → PublishTeamPlanAsync) сюда не ведёт.
                    // Расширение происходит ДО старта волны — гейт
                    // TeamWaveService.StartWaveCoreAsync сразу видит новые потолки в
                    // Budget.ExceededReasonForWave и не поднимает карточку.
                    // M2: тот же счётчик живёт у MaxRuns — RunsUsed растёт на каждую
                    // под-задачу (TeamWaveService.StartWaveCoreAsync) и реизиссу
                    // (DecideReissueAsync). План флагманского случая (9 волн / 27 задач)
                    // при дефолте MaxRuns=20 упирался в третий счётчик на 6–7 волне.
                    // Формула PlanShortfall — единая точка с TeamStateService.FillAfterBudgetAsync
                    // (M1 фикс-волны 4 team-blocker-honest): то же выражение жило копией в двух
                    // файлах — копии расходятся тихо, а расхождение здесь означает, что плашка
                    // бюджета обещает человеку не то, что сделает запуск.
                    var deltaTasks = TeamImplementBudget.PlanShortfall(
                        t.Budget.MaxTasks, t.Budget.TasksUsed, plan.Subtasks.Count);
                    var deltaWaves = TeamImplementBudget.PlanShortfall(
                        t.Budget.MaxWaves, t.Budget.WavesUsed, plan.WaveCount);
                    var deltaRuns = TeamImplementBudget.PlanShortfall(
                        t.Budget.MaxRuns, t.Budget.RunsUsed, plan.Subtasks.Count);
                    t.Budget.MaxTasks += deltaTasks;
                    t.Budget.MaxWaves += deltaWaves;
                    t.Budget.MaxRuns += deltaRuns;
                }
                if (decision == TeamPlanDecision.Cancel) { t.PlanCardId = null; t.PlannedWaves = 0; }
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
            // C1b1: легаси-поле «стадия до решения» не пишется и не читается — возврат в
            // работу считает единый читатель стадии (штаб-фича — проекция от фактов;
            // легаси-возврат до первой волны идёт по Phase, см. TryResolveBlockerByFactAsync).
            t.Stage = TeamImplementStage.AwaitingDecision;
            // C1b1 (хвост C1a, п.12 + критерий c5 + контракт C1b2, п.1): Phase в тех же
            // точках, где писался Stage, НО публикация карточки разговорную фазу не завершает:
            // карточка — вопрос человеку посреди интервью/подтверждения, фаза живёт до его
            // ответа. Обнуление здесь стирало бы «откуда ушли в ожидание» — возврат до первой
            // волны обязан вернуть именно её (Interview/Confirming по Phase), а не
            // планирование по умолчанию. Терминальные карточки — исключение: после «Остановить»,
            // исчерпания бюджета или остановки фичи разговора, к которому можно вернуться,
            // нет, фаза закрывается вместе с практикой.
            if (escalation.Kind is TeamEscalationKind.Stopped
                or TeamEscalationKind.BudgetExhausted
                or TeamEscalationKind.FeatureStalled)
                t.Phase = TeamImplementPhase.None;
            // Волна больше не считается идущей: сторож зависших волн не должен второй раз
            // эскалировать то, что уже ждёт человека
            t.WaveStartedAt = null;
            t.WaveActivityAt = null;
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

    // Решение человека по карточке остановки (SessionHub.RespondTeamEscalation).
    // Кнопка — это ярлык: карточка гаснет, а координатору уходит ход с текстом решения,
    // как если бы человек написал его сам. Часть действий дополнительно двигает бэкенд:
    // addBudget расширяет потолки, runNext раздаёт следующую волну, resume снимает «Стоп»,
    // retryPlan повторяет планирование по сохранённой вводной (без хода координатору).
    public async Task<bool> RespondTeamEscalationAsync(string sessionId, string escalationId,
        string? actionId, string? comment = null, string? userId = null, string? actorUserId = null)
    {
        if (_sessions.GetById(sessionId) is not { } session) return false;
        var ownerId = _sessions.ResolveOwnerId(session);
        if (ownerId is null || (userId is not null && ownerId != userId)) return false;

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
            // Всё состояние решения — одной транзакцией: потолки, «Стоп», стадия и отсечки
            // сторожа правятся из разных потоков (квота хода, раздача волны, колбэки задач).
            _run.WithTeamState(sessionId, team =>
            {
                switch (actionId)
                {
                    // Добавить бюджет может ТОЛЬКО человек — этот путь идёт из хаба, у агента
                    // такого инструмента нет. Иначе потолок обходился бы действием координатора.
                    case "addBudget":
                        var fresh = _state.NewTeamImplementBudget();
                        team.Budget.MaxTasks += fresh.MaxTasks;
                        team.Budget.MaxWaves += fresh.MaxWaves;
                        team.Budget.MaxRuns += fresh.MaxRuns;
                        team.Budget.MaxRetries += fresh.MaxRetries;
                        team.Budget.MaxWakeups += fresh.MaxWakeups;
                        break;
                    case "resume":
                        team.Stopped = false;
                        break;
                    // «Остановить» с информационной карточки добавочной волны (Э5) — то же, что
                    // кнопка режима: запущенные исполнители дорабатывают, новые волны не идут
                    case "stop":
                        team.Stopped = true;
                        team.WaveStartedAt = null;
                        team.WaveActivityAt = null;
                        break;
                }
                // Практика возвращается в работу: волны идут дальше, стадию вернём в «волна»
                // (для «завершить» координатор сам подведёт итог — стадию двигать не станем;
                // для «остановить» стадия остаётся прежней — работа не возобновляется).
                // P23 (прод 2026-08-12): но если все плановые волны уже закрыты — возвращать в Wave
                // некуда, это вечная «волна N из N» без работы. В Idle: итерация завершена, режим
                // ждёт новой вводной. Хода координатору здесь нет, поэтому не Checking (оно зависло
                // бы без хода проверки), а сразу Idle — итог уже подведён в ходе работы волн.
                // «Чинить дальше» (m4, второй проход Глеба) — координатор чинит и перепроверяет
                // САМ, раздачи волны здесь нет (starter ниже зовётся только для
                // runNext/addBudget/resume): уводить стадию в Wave означало бы, что упавший
                // следующий ход не даст checkFailed (HandleTeamTurnEndAsync требует
                // Stage == Checking), а сторож волн в Checking не смотрит — молчаливый тупик.
                var restored = actionId switch
                {
                    "finish" or "finishWithIssues" => TeamImplementStage.Checking,
                    // «stop»/«editRest» оставляют стадию прежней: читатель для легаси-штаба
                    // возвращает сохранённую Stage — то же значение, что читалось раньше.
                    "stop" => stage,
                    "keepFixing" => TeamImplementStage.Checking,
                    // Повтор планирования по сохранённой вводной: интервью уже пройдено,
                    // сразу в планирование — даже когда волна уже была (сбой перепланирования)
                    "retryPlan" => TeamImplementStage.Planning,
                    // editRest (Minor, волна 3): «Изменить остаток плана» — не «продолжай как
                    // есть» (Wave), а перепланирование. EnterInterviewAsync ниже переставит
                    // стадию и корректно обнулит отсечки сторожа сам — здесь стадию не трогаем,
                    // чтобы не мелькала «волна» без отсечек (сторож её не увидел бы: волна уже
                    // закрыта, ClosedWave == WaveNumber, ветка обновления отсечек ниже не сработает).
                    "editRest" => stage,
                    // До первой волны «вернуть в работу» некуда: волны ещё не стартовали,
                    // и Wave здесь — «волна-призрак» (WaveNumber=0, PlanCardId=null, сторож
                    // не тикает, статус врёт про доклады — прод 2026-07-31). C1b1:
                    // легаси-поле «стадия до решения» удалено — «откуда ушли в ожидание»
                    // хранит Phase (разговорная фаза, C1a): интервью возвращается в
                    // интервью, подтверждение — в подтверждение, иначе в планирование.
                    // Если волна реально стартует по этому решению (runNext/addBudget/resume
                    // с планом), стадию Wave выставит сама раздача (TeamWaveService.StartWaveCore).
                    _ => team.WaveNumber == 0
                        ? RestoredPreWaveStage(team.Phase)
                        : AllPlannedWavesClosed(team)
                            ? TeamImplementStage.Idle
                            : TeamImplementStage.Wave,
                };
                team.Stage = restored;
                // C1b1 (хвост C1a, п.12): Phase в тех же точках, где писался Stage.
                team.Phase = restored == TeamImplementStage.Interview
                    ? TeamImplementPhase.Interview
                    : restored == TeamImplementStage.Confirming
                        ? TeamImplementPhase.Confirming
                        : TeamImplementPhase.None;
                // Вернулись в волну — заводим страховку таймаута заново: без отсечки сторож
                // молчал бы, и повторное зависание той же волны снова осталось бы незамеченным
                if (restored == TeamImplementStage.Wave && team.WaveNumber > 0
                    && team.ClosedWave < team.WaveNumber)
                {
                    team.WaveStartedAt = DateTime.UtcNow;
                    team.WaveActivityAt = DateTime.UtcNow;
                }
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

        // Раздача волны по решению человека — — тем же путём, что автоволна: план лежит в
        // карточке, раздаёт TeamWaveService (хук разрывает цикл DI). Явных кнопок четыре:
        // «Запустить», «Добавить бюджет», «Продолжить» и «Перезапустить» — после них практика
        // обязана поехать сама. Без раздачи волна не стартовала, WaveStartedAt оставался пустым
        // и сторож молчал: человек нажал кнопку, а работа встала навсегда без единого сигнала.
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
        // ничего не меняет: там ClosedWave < WaveNumber, предикат раздачи ложен.
        // Раздавать нечего (волна уже идёт) — StartWave вернёт пустой список и не навредит.
        if (session.TeamImplement is { } teamNow
            && teamNow.PlanCardId is { } planId
            && _sessions.TeamHandlers.WaveStarter is { } starter)
        {
            var plan = await _history.GetTeamPlanAsync(sessionId, planId);
            var trigger = actionId is "runNext" or "addBudget" or "resume" or "restart"
                ? TeamWaveTrigger.UserCommand
                : TeamWaveTrigger.StateCatchUp;
            var stageNow = TeamStageReader.Read(sessionId, teamNow, _history, _run, _tasks, _log);
            if (plan is not null && (trigger == TeamWaveTrigger.UserCommand
                    || WaveStartPendingAfterDecision(teamNow, plan, stageNow)))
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

        // editRest (WaveGate) — Minor, волна 3: «Изменить остаток плана» это перепланирование,
        // а не «продолжай как есть» — заводим его тем же путём, что тупик в волне (clarify).
        if (actionId == "editRest")
        {
            await _sessions.EnterInterviewAsync(sessionId, "человек попросил изменить остаток плана",
                withTurn: true);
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
        await _intake.SendOrEnqueueAsync(sessionId,
            TeamImplementPrompts.EscalationResolvedTurn(escalation, actionId, label, comment),
            senderPersonaId: null, silent: true, suppressTasksExecute: true,
            staffNote: TeamStaffNotes.EscalationResolved, senderUserId: actorUserId);
        return true;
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

        var wave = _run.WithTeamState(sessionId, t =>
        {
            t.Stopped = true;
            t.WaveStartedAt = null;
            t.WaveActivityAt = null;
            return t.WaveNumber;
        });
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

    // Та же логика предиката, что у двух других точек выхода из ожидания (ResumeTeamFromDecision
    // OnUserInput и ответ по карточке остановки) — она собственная для вертикали Team, и
    // внешнему коду знать её незачем. Старая логика (SessionManager.WaveStartPendingAfterDecision
    // до волны Г): волна закрыта (ClosedWave == WaveNumber), ещё в стадии Wave, есть
    // неразданные под-задачи — тогда пора звать TeamWaveService.
    // C1b1: стадия приходит параметром из единого читателя (штаб-фича — проекция,
    // легаси — сохранённая Stage), поля стадии внутри предиката не читаются.
    private static bool WaveStartPendingAfterDecision(SessionTeamImplement team, TeamImplementPlan plan,
        TeamImplementStage stage) =>
        stage == TeamImplementStage.Wave
        && team.WaveNumber > 0
        && team.ClosedWave == team.WaveNumber
        && plan.Subtasks.Any(s => s.TaskId is null);

    // Все плановые волны закрыты — единственное условие перевода итерации в Idle
    // (RespondTeamEscalationAsync, P23 прод 2026-08-12). Узкий предикат, чужому сервису
    // вертикали знать незачем.
    private static bool AllPlannedWavesClosed(SessionTeamImplement team) =>
        team.PlannedWaves > 0 && team.ClosedWave >= team.PlannedWaves;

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
    // AllPlannedWavesClosed / планирование до первой волны), ТОЛЬКО если решающих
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
            // C1b1: легаси-поле «стадия до решения» удалено — возврат до первой волны идёт
            // по сохранённой Phase (RestoredPreWaveStage), как в default-ветке ответа на карточку.
            var restored = t.WaveNumber == 0
                ? RestoredPreWaveStage(t.Phase)
                : AllPlannedWavesClosed(t)
                    ? TeamImplementStage.Idle
                    : TeamImplementStage.Wave;
            t.Stage = restored;
            // C1b1 (хвост C1a, п.12): Phase в тех же точках, где писался Stage. Карточка
            // закрыта фактом — фаза возвращается по восстановленной стадии (та же карта,
            // что в default-ветке ответа на карточку): интервью остаётся интервью.
            t.Phase = restored == TeamImplementStage.Interview
                ? TeamImplementPhase.Interview
                : restored == TeamImplementStage.Confirming
                    ? TeamImplementPhase.Confirming
                    : TeamImplementPhase.None;
            if (restored == TeamImplementStage.Wave && t.WaveNumber > 0
                && t.ClosedWave < t.WaveNumber)
            {
                t.WaveStartedAt = DateTime.UtcNow;
                t.WaveActivityAt = DateTime.UtcNow;
            }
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
}

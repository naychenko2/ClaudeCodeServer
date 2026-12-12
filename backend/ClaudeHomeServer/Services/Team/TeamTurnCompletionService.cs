using System.Collections.Concurrent;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Turn;
using ClaudeHomeServer.Services.Sessions;
// ReportUpResult — публичный enum, объявленный внутри класса SessionManager (Services).
// Через алиас using получаем короткое имя без префикса SessionManager в сигнатуре.

namespace ClaudeHomeServer.Services.Team;

// Шапка разбора хода штаба и доклад о блокере (этап 4, шаг 2г-3и, волна Ж плана выноса
// штаба, docs/research/session-core-split-2026-09.md, §5(4)). Сюда переехало тело шести
// блоков SessionManager, замыкающих штабной цикл «на терминале хода»:
//
//   • HandleTeamTurnCompletedAsync — подписчик шины turn/completed (этап 4 / шаг 1в):
//     по Outcome исхода и наличию плана в LastTeamTurnEnds решает, звать ли штабной
//     разбор хода, и в фоне (Task.Run) запускает HandleTeamTurnEndAsync. interrupted
//     и crashed без плана идут по отдельной ветке — там восстанавливаются отсечки
//     сторожа волн и выходят без штабного разбора.
//
//   • HandleTeamTurnEndAsync — тело штабного разбора хода (Э4 + Э5): восстановление
//     отсечек сторожа, авто-резолв карточки блокера (P23), разбор маркера эскалации/
//     работы/разговора, гард молчаливого тупика (Э7-фикс + Э8 + P16), обработка
//     упавшей и успешной проверки. Самый крупный блок штаба — 132 строки тела, и
//     он держит все развилки исходов хода координатора.
//
//   • RestoreWaveWatchdogIfPausedAsync — крючок конца хода «вернуть отсечки сторожа
//     волн». C1c (I5): отсечки не хранятся (активность волны вычисляется из задач
//     и ходов), крючок идемпотентен по построению. Статический хелпер
//     BuildSilentStallEscalation живёт рядом — он узкий и другому сервису вертикали
//     не нужен.
//
//   • ReportBlockerAsync — публичный метод ядра (ChatsController и фичи вызова
//     из чата исполнителя): пробуждает штаб через `TryConsumeTeamWakeup` (серия
//     пробуждений без прогресса; бюджет итерации снят 12.12.2026) и шлёт
//     координатору ход с BlockerReactionTurn. При отказе серии карточку
//     «координатор крутится без прогресса» поднимает сам TeamWakeupService
//     (единый канал для chats_send); здесь поднимается только карточка «практика
//     остановлена» (Stopped). Несостоявшееся пробуждение компенсируется
//     `RefundTeamWakeup` с поколением серии (m3, второй проход Глеба).
//
// Все шесть блоков работают через швы данных «штаб → ядро» (ITeamSessionDirectory/
// ITeamHistoryStore/ITeamRunState) и публичный API ядра: GetById/GetOwned/ResolveOwnerId/
// ReportUpAsync/BroadcastAsync/BroadcastTeamImplementAsync/EnterInterviewAsync/
// StartTeamWorkAsync/CloseTeamTalkAsync/
// TryConsumeTeamWakeup/RefundTeamWakeup/RaiseCoordinatorEscalationAsync/TryAutoResolveTeamBlockerAsync/
// RestoreWaveWatchdogIfPaused. Доступ к LastTeamTurnEnds идёт через достройку
// ITeamRunState (RecordTeamTurnEnd/TryTakeTeamTurnEnd, волна Ж) — вертикаль не получает
// SessionEntry, а ядро владеет единственным местом, где LastTeamTurnEnds живёт. Func-свойство
// EscalationRaiser с шага 2г-4 живёт в TeamCoordinator и читается через _sessions.TeamHandlers
// (прежде — Func-свойство ядра; разбор — docs/research/team-di-migration-2026-09.md §3).
//
// Owning-паттерн (как TeamDecisionService/TeamWakeupService/TeamEnableService): экземпляр
// создаётся в конструкторе SessionManager, а не через DI. Так разорван цикл
// «SessionManager хочет TeamTurnCompletionService, TeamTurnCompletionService хочет SessionManager»
// без Lazy<T> и без новых Func-каналов. Когда придёт шаг 2г-4, регистрация переедет в
// Program.cs, а owning-обёртки HandleTeamTurnEndAsync/HandleTeamTurnCompletedShim/
// ReportBlockerAsync в SessionManager будут сняты.
internal sealed class TeamTurnCompletionService
{
    private readonly SessionManager _sessions;
    private readonly ITeamSessionDirectory _dir;
    private readonly ITeamHistoryStore _history;
    private readonly ITeamRunState _run;
    private readonly ILogger<TeamTurnCompletionService> _log;
    private readonly TeamDecisionService _decision;
    // Реестр задач — для чтения паузы фичи при пробуждении по докладу (W4-HOLD-I, контракт
    // §1 :183). Параметр nullable (R-HOLD-I2): ядро передаёт null там, где реестр не подключён,
    // и гейт CI dotnet build -warnaserror (ci.yml:54) не допускает non-nullable. Смысл R-HOLD-I
    // сохранён: недостающий реестр — не молчаливое «паузы нет», а fail-fast в самом гейте.
    private readonly TaskManager? _tasks;
    // Стор persisted-операций старта фичи (D1): факт «tasks_start_feature вызван в ходе» —
    // запись с CallerSessionId == чат и CreatedAt не раньше начала хода. Nullable: без стора
    // (подсистема задач выключена) факт не находится — карточка исход обсуждения ставит,
    // как если бы вызова не было (fail-open в сторону карточки, не в сторону молчания).
    private readonly FeatureStartStore? _featureStarts;
    // Флаги «этот ход — ход обсуждающей механики» (D1, ADR-043 §1.6): ключ — (чат, ход),
    // значение — момент приёмки сообщения (граница для поиска факта tasks_start_feature).
    // Ставится хуком приёма хода (OnHumanTurnAccepted), потребляется атомарным TryRemove на
    // конце хода — тот же CAS «одна карточка на ход», что требует контракт шага. Живут в
    // памяти (не в файле): переживают только свой ход, после TryRemove записи о ходе нет.
    private readonly ConcurrentDictionary<(string SessionId, int TurnSeq), DateTime> _discussionTurns = new();

    internal TeamTurnCompletionService(SessionManager sessions, ITeamSessionDirectory dir,
        ITeamHistoryStore history, ITeamRunState run, TeamDecisionService decision,
        ILogger<TeamTurnCompletionService> log, TaskManager? tasks,
        FeatureStartStore? featureStarts = null)
    {
        _sessions = sessions;
        _dir = dir;
        _history = history;
        _run = run;
        _decision = decision;
        _log = log;
        _tasks = tasks;
        _featureStarts = featureStarts;
    }

    // Хук приёма хода (D1): ядро зовёт его на доставке пользовательского сообщения
    // (TurnIntake.SendDirectAsync, там же где публикация HumanMessageAccepted) — текст хода
    // и номер хода доступны только здесь, на конце хода остаётся один ответ координатора.
    // Метка «ход — обсуждающая механика» живёт до конца хода и потребляется там же (TryRemove).
    // turnSeq <= 0 — синтетический ход (local voice): метку не ставим, исход у него не ждут.
    public void OnHumanTurnAccepted(string sessionId, int turnSeq, string text)
    {
        if (turnSeq <= 0) return;
        if (!TeamProtocolMarkers.IsDiscussionMechanic(text)) return;
        // Свучка мёртвых меток: запись на тот же ключ перезаписывается (повторная доставка
        // того же сообщения), а записи чужих ходов этого чата старше часа — удалены (ход
        // длиннее часа без конца хода — это уже не «обсуждение без исхода», а зависание,
        // его ловят сторожа, не этот словарь).
        var now = DateTime.UtcNow;
        foreach (var (key, since) in _discussionTurns)
            if (key.SessionId == sessionId && now - since > TimeSpan.FromHours(1))
                _discussionTurns.TryRemove(key, out _);
        _discussionTurns[(sessionId, turnSeq)] = now;
    }

    // Читальная сторона метки (D1, ADR-043 §1.6, дефект fc57b013): ядро сессии спрашивает её
    // на терминале хода (TurnCompletion, через шов ITeamNotifier) — класть ли план в
    // LastTeamTurnEnds чату без штаба. Без плана разбор исхода обсуждения нечему: шина
    // turn/completed текст хода не доставляет, он едет только в записи плана.
    public bool IsDiscussionTurn(string sessionId, int turnSeq)
        => turnSeq > 0 && _discussionTurns.ContainsKey((sessionId, turnSeq));

    // Явная метка хода-обсуждения (D1, FINAL-3, дефект fc57b013): ход-решение кнопки
    // «Завести фичу» в чате без штаба. Без проверки текста (в отличие от OnHumanTurnAccepted):
    // вертикаль уже знает, что ход — хвост обсуждения. Ставится точкой доставки хода
    // (TurnIntake.SendDirectAsync, шва ITeamTurnIntake.discussionTurn) — номер хода
    // известен только там. Потребляется тем же TryRemove на конце хода: фича не запущена —
    // карточка исхода поднимается снова (критерий c2).
    public void MarkDiscussionTurn(string sessionId, int turnSeq)
    {
        if (turnSeq <= 0) return;
        _discussionTurns[(sessionId, turnSeq)] = DateTime.UtcNow;
    }

    // Подписчик шины turn/completed (этап 4 / шаг 1в): план вызова HandleTeamTurnEndAsync
    // лежит в LastTeamTurnEnds, ключ TurnSeq. Шина публикует turn/completed строго ОДИН раз
    // на ход, и подписчик забирает план ровно один раз. Дедуп SkipNextTeamTurnEnd в
    // OnMessageAsync ушёл вместе с переключением (двойной терминал ErrorMessage +
    // ResultMessage одного хода даёт один план по первой записи).
    //
    // Контракт фильтра по Outcome:
    //   - success | failed | egress_down | local_down — изымаем план и зовём штаб;
    //   - crashed — решает НЕ исход, а факт «терминал хода дошёл downstream»: план может
    //     отсутствовать штатно (SettleAsync без downstream), и это не сбой проводки;
    //   - interrupted — штаб НЕ зовём, но восстанавливаем отсечки сторожа
    //     (RestoreWaveWatchdogIfPausedAsync) — здесь, иначе прерванный ход result не
    //     пришлёт, и штатная ветка не восстановит;
    //   - cancelled — downstream не получает ничего (return до SettleAsync), сторож не трогаем.
    public Task HandleTeamTurnCompletedAsync(TurnCompleted e)
    {
        var outcome = e.Outcome;
        var turnSeq = e.Turn.TurnSeq;
        var sessionId = e.Turn.SessionId;

        // cancelled — downstream не получает ничего (return до SettleAsync): ни плана, ни повода
        // трогать сторож.
        if (outcome == "cancelled")
            return Task.CompletedTask;

        var session = _sessions.GetById(sessionId);
        if (session is null)
            return Task.CompletedTask;

        // interrupted — НЕ конец хода штаба, но это исход, где сторож волн после конца хода
        // **больше никто** не восстановит (HandleTeamTurnEndAsync возвращает отсечки штатно
        // на success | failed | egress_down | local_down). Ход оборвался без result, отсечки
        // сторожа, погашенные вопросом ASK, возвращаем здесь.
        if (outcome == "interrupted")
        {
            _sessions.RestoreWaveWatchdogIfPaused(sessionId);
            return Task.CompletedTask;
        }

        // Без живого TeamImplement штаб не работает вововсе — гард нужен на случай терминала
        // хода внешней персоны. Сторож волн у такого чата тоже не заведён.
        // Исключение — исход обсуждения (D1, ADR-043 §1.6, дефект fc57b013): карточку ждут
        // в ЛЮБОМ чате. Чат без штаба получает план в LastTeamTurnEnds только для хода-
        // обсуждения (гейт TurnCompletion через шов ITeamNotifier.IsDiscussionTurn), поэтому
        // здесь план изымаем и зовём разбор: в HandleTeamTurnEndAsync чат без штаба делает
        // только этот разбор и выходит — остальное поведение конца хода не-штаба не меняется.
        // Без плана (ход не был обсуждением, терминала не было) — прежний выход.
        if (session.TeamImplement is null)
        {
            if (_run.TryTakeTeamTurnEnd(sessionId, turnSeq, out var discussionText,
                    out var discussionFailed, out var discussionAsked))
            {
                var text = discussionText ?? string.Empty;
                var failedFlag = discussionFailed;
                var askedFlag = discussionAsked;
                // Task.Run — по той же причине, что и в штабной ветке: публикация карточки
                // синхронно-блокирующая, в read-loop шины им не место.
                _ = Task.Run(async () =>
                {
                    try
                    {
                        await HandleTeamTurnEndAsync(sessionId, text, failedFlag, askedFlag, turnSeq);
                    }
                    catch (Exception ex)
                    {
                        Console.Error.WriteLine(
                            $"[TeamTurnCompletionService] Исход обсуждения ({sessionId}): {ex.Message}");
                    }
                });
            }
            return Task.CompletedTask;
        }

        // Изъять план из LastTeamTurnEnds через шов ITeamRunState (волна Ж): отсутствие —
        // WARN, не бросаем: запись могла быть вытеснена потолком (8 записей, шторм), либо
        // OnMessageAsync не успел положить (невозможно по ордерингу), либо TurnSeq чужой.
        // Без плана штаб звать нечем.
        if (!_run.TryTakeTeamTurnEnd(sessionId, turnSeq, out var turnText, out var failed, out var asked))
        {
            // На crashed плана может не быть штатно (финал через SettleAsync — терминал downstream
            // не дошёл): это не сбой проводки, а второй законный путь исхода. Сторож волн при этом
            // восстановить всё равно надо — HandleTeamTurnEndAsync не позовут.
            if (outcome == "crashed")
            {
                _sessions.RestoreWaveWatchdogIfPaused(sessionId);
                return Task.CompletedTask;
            }
            _log?.LogWarning(
                "Подписчик turn/completed: sessionId={SessionId}, turnSeq={TurnSeq}, outcome={Outcome} — в LastTeamTurnEnds нет плана вызова HandleTeamTurnEndAsync",
                sessionId, turnSeq, outcome);
            return Task.CompletedTask;
        }

        // Task.Run — как и в прежнем OnMessageAsync: разбор маркеров и публикация карточек/WS —
        // синхронные блокирующие вызовы, в read-loop шины им не место. Гонок нет: публикация
        // turn/completed одна на ход, TryTakeTeamTurnEnd удаляет запись атомарно.
        _ = Task.Run(async () =>
        {
            try
            {
                // turnSeq проброшен для CAS карточки исхода обсуждения (D1): ключ «чат + ход»
                await HandleTeamTurnEndAsync(sessionId, turnText ?? string.Empty, failed, asked, turnSeq);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[TeamTurnCompletionService] Конец хода штаба ({sessionId}): {ex.Message}");
            }
        });

        return Task.CompletedTask;
    }

    // Конец хода штаба (Э4 + Э5): маркеры координатора и переход в ожидание вводной.
    // Приоритет — эскалация: она останавливает практику, и разворачивать волну поверх
    // остановки незачем. Стадию «ожидание» ставим только на успешном ходу: упавший ход
    // итог не подвёл, и «итерация завершена» было бы враньём.
    // asked — в этом ходу координатор задал вопрос ASK-карточкой: тогда интервью работает,
    // и гард молчаливого тупика молчит (иначе карточка «вопросов не будет» приходила бы
    // ровно поверх пришедших вопросов).
    public async Task HandleTeamTurnEndAsync(string sessionId, string turnText, bool failed,
        bool asked = false, int turnSeq = 0)
    {
        var session = _sessions.GetById(sessionId);
        if (session is null) return;
        if (session.TeamImplement is not { } team)
        {
            // Чат без штаба (D1, ADR-043 §1.6, дефект fc57b013): единственное действие конца
            // хода — разбор исхода обсуждения (метку ставит хук приёма хода, потребляется
            // здесь же). Всё остальное (сторож волн, авто-резолв блокеров, гард молчаливого
            // тупика, стадия проверки) — штабное: остальное поведение конца хода не-штаба
            // не меняем.
            await TryConsumeDiscussionOutcomeAsync(sessionId, turnText, failed, turnSeq, team: null);
            return;
        }

        // Вопрос ASK в волне гасил отсечки сторожа (OnAskQuestionStabAsync): ход завершился —
        // ответ получен или ход прерван, волна снова под надзором. Стадию не трогаем: если
        // дальше по ходу маркер эскалации, публикация карточки сама переведёт практику в
        // ожидание и снова обнулит отсечки.
        _sessions.RestoreWaveWatchdogIfPaused(sessionId);

        // P23 (прод 2026-08-12): практика в «ждёт решения» по карточке блокера, но координатор
        // в этом ходе снял предмет блокера сам — продолжил работу маркером team:work или подвёл
        // итог при закрытых волнах плана. Карточку не держать: иначе она висит по решённому
        // вопросу, стадия стоит в AwaitingDecision, а человек отвечает кнопкой на уже ненужную
        // эскалацию (прогон Веры P23). Если погасили — перечитываем состояние команды.
        // C1b1: стадия — через единый читатель (штаб-фича — проекция, легаси — Stage).
        if (TeamStageReader.Read(sessionId, team, _history, _run, _tasks, _log)
                == TeamImplementStage.AwaitingDecision
            && await _sessions.TryAutoResolveTeamBlockerAsync(sessionId, turnText)
            && session.TeamImplement is { } teamAfterResolve)
        {
            team = teamAfterResolve;
        }

        // Волна 1 team-blocker-honest: явный маркер снятия блокера `<team:resolved>суть</team>`
        // — координатор говорит, что снял блокер действием, без всякого team:work и финала
        // итерации. На каждое TaskId из `TaskId` открытых блокеров зовём TryResolveBlockerByFactAsync,
        // затем НЕ возвращаемся — идём дальше по остальным маркерам хода (M4, фикс-волна): раньше
        // немедленный return глотал `<escalate:*>`/`<team:work>`/`<team:talk/>` того же хода.
        // Координатор в одном ходу снял блокер и попросил решение — карточка развилки не
        // публиковалась; снял блокер и дал team:work — волна не стартовала.
        if (TeamProtocolMarkers.ParseResolvedMarker(turnText) is { } resolvedNote
            && TeamStageReader.Read(sessionId, team, _history, _run, _tasks, _log)
                == TeamImplementStage.AwaitingDecision)
        {
            var openBlockers = (await _history.GetOpenTeamEscalationsAsync(sessionId))
                .Where(c => c.Kind == TeamEscalationKind.Blocker && c.TaskId is not null)
                .Select(c => c.TaskId!)
                .Distinct()
                .ToList();
            foreach (var taskId in openBlockers)
                await _sessions.TryResolveBlockerByFactAsync(sessionId, taskId, resolvedNote);
            // намеренно не return — разбор продолжается ниже
        }

        if (TeamProtocolMarkers.ParseEscalationMarker(turnText) is { } marker)
        {
            // Тупик в волне (Э8) — не «жду решения», а возврат в интервью: волны на паузе,
            // карточка с push, следом ход с просьбой задать вопросы ASK-карточками.
            if (marker.Kind == TeamEscalationKind.NeedsClarification)
                await _sessions.EnterInterviewAsync(sessionId, marker.Text, withTurn: true);
            else
                await _sessions.RaiseCoordinatorEscalationAsync(sessionId, marker.Kind, marker.Text);
            return;
        }

        // P2-2 (пункт 6): маркер пропуска интервью <team:interview-skip>причина</team> —
        // ведущий пропускает optional-интервью с причиной (1..200 символов). Проверки
        // (причина, Presence != on — обязательный этап пропуска не допускает) внутри
        // RecordInterviewBrief; исключение не выходит из хода штаба: пропуск не записан —
        // координатор продолжит как обычно (гард молчаливого тупика его не ловит: ход
        // завершился маркером).
        if (TryParseInterviewSkipMarker(turnText) is { } skipReason)
        {
            if (session.TeamImplement is { } skipTeam && skipTeam.FeatureId is { } skipFeatureId
                && _tasks is not null)
            {
                try
                {
                    _tasks.RecordInterviewBrief(skipFeatureId, string.Empty,
                        InterviewBriefOutcomes.Skipped, skipReason);
                }
                catch (Exception ex)
                {
                    _log.LogWarning(ex, "Пропуск интервью фичи {Epic} не записан (чат {SessionId})",
                        skipFeatureId, sessionId);
                }
            }
            return;
        }

        if (TeamProtocolMarkers.ParseWorkMarker(turnText) is { } request)
        {
            await _decision.StartTeamWorkAsync(sessionId, request);
            return;
        }

        // Разговорный ответ в интервью (M6): работы нет — закрываем интервью без плана
        // и без ложной эскалации, практика возвращается в прежнее состояние.
        if (TeamProtocolMarkers.HasTalkMarker(turnText))
        {
            await _decision.CloseTeamTalkAsync(sessionId);
            return;
        }

        // === Исход обсуждения (D1, ADR-043 §1.6) ===
        // Ход-обсуждение отработан (исход найден или карточка поставлена) — до гарда
        // молчаливого тупика и разбора проверки дело не доходит
        if (await TryConsumeDiscussionOutcomeAsync(sessionId, turnText, failed, turnSeq, team))
            return;

        // Молчаливый тупик (Э7-фикс, находка Веры Major №3; Э8 расширил на Interview —
        // ревью Глеба): координатор ни разу не довёл дело до волны (WaveNumber == 0) и
        // закончил ход в planning или interview без маркера работы/эскалации — вводная, с
        // которой начинается практика, повисла бы без следа: ход завершился, плана нет,
        // карточки нет, бейдж «интервью»/«планирование» никогда не сдвинется. После первой
        // волны (WaveNumber > 0) такой же ответ без маркера — легитимный разговор по
        // WorkClassificationProtocol («что сейчас в работе?» и т.п.), эскалацию не поднимаем.
        // M9: интервью, вызванное тупиком в волне, приходит с WaveNumber > 0 — на него гард
        // «только до первой волны» не распространялся, и клятва карточки «сейчас придут
        // вопросы» нарушалась молча: вопросов нет, маркера нет, сторож волн в Interview
        // не тикает. Теперь стадия интервью под гардом при любом номере волны.
        // Прод 2026-08-04: гард обязан молчать, пока живо планирование по этой вводной
        // (TeamPlanningInFlight). Планировщик работает ДОЛЬШЕ хода (потолок 300 с), и за
        // это время в чате спокойно заканчиваются другие ходы — их конец без маркера при
        // Planning && WaveNumber == 0 не тупик координатора: план уже строится и придёт
        // карточкой (а не построится — карточку даст сбой/таймаут планировщика). Без флага
        // тревога «Координатор не понял вводную» поднималась на живой работе и висела
        // красной рядом с пришедшим планом.
        // Прод 2026-08-12 (P16): тот же аргумент — для async-субагента координатора. Ход,
        // что закончился текстом «запустил разведку», но в фоновом Tool-вызове оставил живого
        // агента (entry.Process.HasPendingBg), — НЕ тупик: координатор ждёт собственного
        // результата, и следующий ход (пробуждение по task-notification) почти наверняка
        // принесёт маркер team:work. Без исключения гард поднимал «Координатор не понял
        // вводную» на живой работе и уводил стадию в AwaitingDecision — тогда штатный
        // team:work уже не потреблялся (StartTeamWorkAsync её не принимает), и человеку
        // приходилось отвечать на ложную карточку (прогон Веры P16).
        // Задача b63fd8ea: голое HasAsyncAgent держало подавление бессрочно — фоновый агент
        // с heartbeat'ами мог не доводить координатора до маркера часами, и BgLingerTimeout
        // грейс тишины тут не лечит (это не потолок длительности). ShouldSuppressAsyncAgentStallGuard
        // подавляет гард ТОЛЬКО пока длительность подавления в окне порога (10 мин, см.
        // TeamAsyncAgentStallGuard); дольше — гард поднимает карточку молчаливого тупика.
        // C1c (I5): стадия и волна — через единый читатель (волна из снимка step-задач).
        var stalledStageNow = TeamStageReader.Read(sessionId, team, _history, _run, _tasks, _log);
        var stalledWaveNow = TeamStageReader.ReadWave(sessionId, team, _tasks);
        var stalledStage = stalledStageNow == TeamImplementStage.Interview
            || (stalledStageNow == TeamImplementStage.Planning && stalledWaveNow.WaveNumber == 0);
        if (stalledStage && !asked && !_run.IsPlanningInFlight(sessionId)
            && !_run.ShouldSuppressAsyncAgentStallGuard(sessionId))
        {
            // Атомарный pre-claim под WithTeamState (Minor 1, идемпотентность против
            // гонки с HandleBgAgentDoneAsync): без него оба пути прочитали бы одну и ту же
            // проекцию (Planning), дошли до publish и опубликовали карточку дважды.
            // C1c (I5): стадия не хранится и мьютексом быть не может — клеймо резервирует
            // рантайм-маркер SessionEntry.SilentStallClaimed под тем же локом состояния
            // (TryClaimSilentStall); параллельный путь увидит маркер в собственном
            // TryClaimSilentStall и выйдет. Снимок для построения карточки (стадия/волна)
            // читается из единого читателя ДО клейма.
            if (!_run.TryClaimSilentStall(sessionId))
                return;

            // Волна 6 (живая приёмка волны 5): ход мог не завершиться маркером по ДВУМ разным
            // причинам, и текст карточки должен их различать. «Координатор не понял вводную»/
            // «Уточнения так и не пришли» — координатор ОТВЕТИЛ, но без маркера: это честная
            // реакция на его текст (SilentPlanningStallDetails/ClarifyStallDetails цитируют
            // turnText). А `failed` — ход оборван технически (рестарт сервера, упавший процесс,
            // таймаут провайдера) ДО того, как координатор вообще успел ответить по существу:
            // turnText в этом случае пуст или обрублен, и цитировать в карточке нечего, а текст
            // «не понял вводную» отправляет человека переформулировать задачу, хотя проблема не
            // в ней. Формулировка карточки-инфраструктурного обрыва согласована с владельцем.
            var stalled = failed
                ? new TeamEscalation
                {
                    Kind = TeamEscalationKind.ProductDecision,
                    Title = "Ход прервался",
                    Details = TeamImplementPrompts.TurnInterruptedDetails(),
                    Wave = stalledWaveNow.WaveNumber,
                    Actions = TeamEscalationActions.For(TeamEscalationKind.ProductDecision),
                }
                : BuildSilentStallEscalation(stalledWaveNow.WaveNumber, turnText, stalledStageNow);
            // Публикация карточки ПОСЛЕ успешного claim. Резерв снимается
            // RollbackSilentStallClaim в ОБОИХ исходах (finally): публикация упала — гард
            // снова открыт (следующий конец хода поднимет карточку); опубликовалась — гард
            // закрыт фактом открытой карточки (правило 1 проекции), метка не нужна. Без
            // снятия при успехе маркер остался бы взведённым до рестарта — гард молчаливого
            // тупика для чата умер бы навсегда (карточку погасили, а новый тупик уже не
            // зарезервировал бы публикацию).
            // Гонки нет: от проверки гарда до claim — синхронный блок (без await), второй
            // путь либо провалится в своём claim (маркер наш), либо проверит гард уже после
            // публикации (карточка открыта → stalledStage false) и до claim не дойдёт.
            try
            {
                if (_sessions.TeamHandlers.EscalationRaiser is { } raise)
                    await raise(session, stalled);
                else
                    await _history.PublishTeamEscalationAsync(sessionId, stalled);
            }
            finally
            {
                if (!_run.RollbackSilentStallClaim(sessionId))
                    _log.LogInformation("Молчаливый тупик {SessionId}: резерв публикации карточки «{Title}» не был взведён — откат пропущен",
                        sessionId, stalled.Title);
            }
            return;
        }

        // Ход проверки упал (процесс умер, лимит провайдера, ошибка): итог не подведён, но и
        // висеть в «проверке» вечно нельзя — сторож волн сюда не смотрит, а новая вводная
        // из этой стадии не разворачивается. Зовём человека карточкой «проверка не прошла».
        // C1b1: стадия — через единый читатель.
        var endStage = TeamStageReader.Read(sessionId, team, _history, _run, _tasks, _log);
        if (failed && endStage == TeamImplementStage.Checking)
        {
            await _sessions.RaiseCoordinatorEscalationAsync(sessionId, TeamEscalationKind.CheckFailed,
                "Ход проверки завершился ошибкой — итог итерации не подведён. "
                + "Продолжить починку или закрыть итерацию с замечаниями?");
            return;
        }

        // Проверка завершилась без эскалации — итерация закрыта, режим ждёт следующую вводную
        // (сам режим при этом НЕ выключается: выключает его только человек из бейджа).
        if (!failed && endStage == TeamImplementStage.Checking)
        {
            _run.WithTeamState(sessionId, t =>
            {
                // C1c (I5): «Idle» не записывается — его даёт проекция (final/review-задачи
                // закрыты, правил 1-6 не срабатывают); отсечки сторожа не хранятся.
                t.Phase = TeamImplementPhase.None;
                return true;
            });
            await _dir.PersistAndBroadcastAsync(sessionId);
            _log.LogInformation("Итерация чата-штаба {SessionId} завершена — режим ждёт следующей вводной", sessionId);
        }
    }

    // Доклад о блокере (Э4): в отличие от промежуточного отчёта БУДИТ постановщика — ход
    // запускается сразу. Иначе «я застрял» лежит в ленте штаба до конца волны, а координатор
    // всё это время ждёт докладов о завершении, которых не будет.
    // Родитель — чат-штаб «Командной реализации» → человек дополнительно получает карточку
    // остановки с кнопками (молчаливых остановок в режиме не бывает).
    public async Task<ReportUpResult> ReportBlockerAsync(string sessionId, string text, string ownerId)
    {
        var chat = _sessions.GetOwned(sessionId, ownerId);
        var parentId = chat is null ? null : _sessions.EffectiveParentSessionId(chat);

        // Фича задачи докладчика на паузе (W4-HOLD-I, контракт §1 :183): доклад — карточка,
        // координатор не будится: причина молчания — пауза, платное пробуждение во время
        // остановки пустое (квота не расходуется). Человек карточку видит.
        // Гейт паузы без реестра задач работать не может — fail-fast, а не тихое «паузы нет»
        // (R-HOLD-I, минор): молчание докладчика при живой паузе выглядит как зависание.
        if (_tasks is null)
            throw new InvalidOperationException(
                "ReportBlockerAsync вызван без реестра задач: гейт паузы фичи не может работать");
        var paused = chat?.TaskId is { } taskId
            && _tasks.GetById(taskId) is { } taskOfChat && _tasks.FeatureIsPaused(taskOfChat);
        if (paused)
        {
            var quiet = await _sessions.ReportUpAsync(sessionId, TeamImplementPrompts.BlockerReportText(text),
                ownerId, withTurn: false);
            if (quiet is (ReportUpResult.Delivered or ReportUpResult.Queued)
                && _sessions.GetById(parentId!) is { TeamImplement: { } heldTeam } heldStab)
            {
                var card = new TeamEscalation
                {
                    Kind = TeamEscalationKind.Blocker,
                    Title = TeamImplementPrompts.EscalationTitle(TeamEscalationKind.Blocker, text),
                    Details = text,
                    TaskId = chat?.TaskId,
                    // C1c (I5): номер волны — из снимка step-задач (вычисляемое значение).
                    Wave = TeamStageReader.ReadWave(parentId!, heldTeam, _tasks).WaveNumber,
                    Actions = TeamEscalationActions.For(TeamEscalationKind.Blocker),
                };
                if (_sessions.TeamHandlers.EscalationRaiser is { } raiseHeld) await raiseHeld(heldStab, card);
                else await _history.PublishTeamEscalationAsync(parentId!, card);
            }
            _log.LogInformation("Доклад-блокер из чата {SessionId}: фича на паузе — координатор не разбужен", sessionId);
            return quiet;
        }

        // Пробуждение штаба — платный ход, инициированный агентом, поэтому оно под серией
        // без прогресса: иначе исполнитель поднимал бы координатора докладом-блокером
        // в бесконечном цикле (та же лавина, только с другого входа). Снят бюджет итерации
        // (фича «Снять бюджетные лимиты», 12.12.2026) — осталась серия пробуждений,
        // обнуляемая продвижением step-задач фичи.
        var wake = parentId is null
            ? (TeamMode: true, Allowed: true, Reason: (string?)null, Generation: 0)
            : _sessions.TryConsumeTeamWakeup(parentId);

        if (!wake.Allowed)
        {
            // Серия выбрана либо практика остановлена — ход не поднимаем, НО молча не
            // отходим: застрявший исполнитель без карточки означал бы ровно то зависание,
            // которого в режиме быть не должно. Доклад ложится в ленту, человек — видит
            // карточку и push, а координатор проснётся уже по его решению.
            var quiet = await _sessions.ReportUpAsync(sessionId, TeamImplementPrompts.BlockerReportText(text),
                ownerId, withTurn: false);
            // Карточку «практика остановлена» шлём ОДИН раз на остановку: практика уже
            // ждёт решения человека (стадия awaitingDecision), и каждый следующий блокер
            // волны добавлял бы к той же причине ещё одну карточку и ещё один push —
            // спам вместо сигнала. Карточку «координатор крутится без прогресса» здесь
            // НЕ дублируем: её поднимает сам TeamWakeupService в точке отказа (дедуп
            // по открытой карточке) — единый канал для chats_send и доклада-блокера.
            if (quiet is (ReportUpResult.Delivered or ReportUpResult.Queued)
                && _sessions.GetById(parentId!) is { TeamImplement: { } blockedTeam } blockedStab
                && blockedTeam.Stopped
                && TeamStageReader.Read(parentId!, blockedTeam, _history, _run, _tasks, _log)
                    != TeamImplementStage.AwaitingDecision)
            {
                var card = new TeamEscalation
                {
                    Kind = TeamEscalationKind.Stopped,
                    Title = "Исполнитель застрял, а практика остановлена",
                    Details = $"{text.Trim()}\n\nКоординатор не разбужен: {wake.Reason}.",
                    TaskId = chat?.TaskId,
                    // C1c (I5): номер волны — из снимка step-задач (вычисляемое значение).
                    Wave = TeamStageReader.ReadWave(parentId!, blockedTeam, _tasks).WaveNumber,
                    Actions = TeamEscalationActions.For(TeamEscalationKind.Stopped),
                };
                if (_sessions.TeamHandlers.EscalationRaiser is { } raiseBlocked) await raiseBlocked(blockedStab, card);
                else await _history.PublishTeamEscalationAsync(parentId!, card);
            }
            _log.LogWarning("Доклад-блокер из чата {SessionId}: ход штаба не запущен ({Reason})", sessionId, wake.Reason);
            return quiet;
        }

        var result = await _sessions.ReportUpAsync(sessionId, TeamImplementPrompts.BlockerReportText(text), ownerId,
            withTurn: true, reactionPrompt: TeamImplementPrompts.BlockerReactionTurn(chat?.Name, chat?.Id));
        if (result is not (ReportUpResult.Delivered or ReportUpResult.Queued))
        {
            // Пробуждение списано выше (wake.Allowed), а доклад не дошёл (TooDeep/NoParent/
            // NotFound) — координатор фактически не разбужен, серию не тратим (m3).
            // Поколение списания: возврат не тронет новую серию, если продвижение уже сбросило её.
            if (parentId is not null) _sessions.RefundTeamWakeup(parentId, wake.Generation);
            return result;
        }

        if (parentId is not null && _sessions.GetById(parentId) is { TeamImplement: { } team } stab)
        {
            var escalation = new TeamEscalation
            {
                Kind = TeamEscalationKind.Blocker,
                Title = TeamImplementPrompts.EscalationTitle(TeamEscalationKind.Blocker, text),
                Details = text,
                TaskId = chat?.TaskId,
                // C1c (I5): номер волны — из снимка step-задач (вычисляемое значение).
                Wave = TeamStageReader.ReadWave(parentId, team, _tasks).WaveNumber,
                Actions = TeamEscalationActions.For(TeamEscalationKind.Blocker),
            };
            if (_sessions.TeamHandlers.EscalationRaiser is { } raise) await raise(stab, escalation);
            else await _history.PublishTeamEscalationAsync(parentId, escalation);
        }
        return result;
    }

    // Карточка молчаливого тупика (ход завершился штатно, но без маркера) — вынесено из
    // HandleTeamTurnEndAsync, чтобы её не спутать с веткой инфраструктурного обрыва (см. там).
    // C1c (I5): стадия и номер волны приходят параметрами из единого читателя (в вызове —
    // снимок до клейма), в сессии волновых полей больше нет.
    // Разбор маркера пропуска интервью (P2-2): <team:interview-skip>причина</team>.
    // Содержимое тримится; пустое содержимое — маркер не считается (причина пропуска
    // обязательна, отказ выдаст RecordInterviewBrief). Маркер живёт вне код-блоков —
    // образцы других маркеров протокола (TeamProtocolMarkers) не меняются.
    private static string? TryParseInterviewSkipMarker(string text)
    {
        var m = System.Text.RegularExpressions.Regex.Match(text,
            @"<team:interview-skip>(.*?)</team>",
            System.Text.RegularExpressions.RegexOptions.Singleline);
        return m.Success ? m.Groups[1].Value.Trim() : null;
    }

    private static TeamEscalation BuildSilentStallEscalation(int waveNumber, string turnText,
        TeamImplementStage stage)
    {
        var clarifyStall = stage == TeamImplementStage.Interview && waveNumber > 0;
        return new TeamEscalation
        {
            Kind = TeamEscalationKind.ProductDecision,
            Title = clarifyStall ? "Уточнения так и не пришли" : "Координатор не понял вводную",
            Details = clarifyStall
                ? TeamImplementPrompts.ClarifyStallDetails(turnText, waveNumber)
                : TeamImplementPrompts.SilentPlanningStallDetails(turnText),
            Wave = waveNumber,
            Actions = TeamEscalationActions.For(TeamEscalationKind.ProductDecision),
        };
    }

    // === Исход обсуждения (D1) — помощники разбора конца хода механики ===

    // Разбор исхода обсуждения (D1, ADR-043 §1.6): ход был обсуждающей механикой (метку
    // поставил хук приёма хода OnHumanTurnAccepted) — обсуждение обязано кончиться исходом.
    // Порядок проверки — по контракту шага: факт tasks_start_feature в ходе СИЛЬНЕЕ маркера
    // (факт — действие, маркер — слова модели), но оба гасят карточку; нет ни того, ни
    // другого — карточка DiscussionOutcome («Завести фичу» / «Не пошло»). Метка потребляется
    // атомарным TryRemove — тот же CAS «одна карточка на ход»: повторный конец хода того же
    // хода (гонка двух вызовов) второй карточки не поставит. Упавший ход (failed) исхода
    // не ждёт: итог не подведён (у штаба карточку поднимет гард инфраструктурного обрыва,
    // у чата без штаба карточки просто не будет — итог хода не подведён, и это не тупик).
    // Возвращает true, если ход-обсуждение отработан (исход найден или карточка поставлена) —
    // вызывающий выходит, не идя к дальнейшему разбору. team — null для чата без штаба
    // (дефект fc57b013): карточка исхода ставится в ЛЮБОМ чате, волна у не-штаба — 0.
    private async Task<bool> TryConsumeDiscussionOutcomeAsync(string sessionId, string turnText,
        bool failed, int turnSeq, SessionTeamImplement? team)
    {
        if (failed || turnSeq <= 0) return false;
        if (!_discussionTurns.TryRemove((sessionId, turnSeq), out var turnStartedAt)) return false;
        if (TeamProtocolMarkers.ParseDiscussionOutcome(turnText) is null
            && !HasFeatureStartFact(sessionId, turnStartedAt))
            await PublishDiscussionOutcomeCardAsync(sessionId, turnText, team);
        return true;
    }

    // Факт «tasks_start_feature вызван в этом ходе»: persisted-операция старта фичи
    // (FeatureStartStore, data/feature-starts.json) с CallerSessionId == этот чат и CreatedAt
    // не раньше приёмки сообщения обсуждения (граница хода). Старые записи (фича стартовала
    // прошлым ходом) карточку не гасят. Факт сильнее маркера (контракт шага): это действие,
    // а не слова модели.
    private bool HasFeatureStartFact(string sessionId, DateTime turnStartedAt)
    {
        if (_featureStarts is null) return false;
        if (_sessions.GetById(sessionId) is not { } session) return false;
        var ownerId = _sessions.ResolveOwnerId(session);
        if (ownerId is null) return false;
        return _featureStarts.All(ownerId)
            .Any(r => r.CallerSessionId == sessionId && r.CreatedAt >= turnStartedAt);
    }

    // Карточка DiscussionOutcome: обсуждение кончилось без исхода. Публикуется тем же раизером,
    // что и прочие штабные карточки (push и уведомление — его забота); без раизера — прямо в
    // историю (переживает рестарт). Ошибка публикации логируется и НЕ роняет ход (контракт
    // шага: «отказ операции»); метка хода к этому моменту уже потреблена CAS'ом, повтора
    // публикации конец хода не устроит — это осознанная цена редкого сбоя записи.
    // team — null для чата без штаба (дефект fc57b013): раизер RaiseEscalationAsync к
    // TeamImplement нейтрален (адресат и заголовок — по сессии), волна у не-штаба — 0.
    private async Task PublishDiscussionOutcomeCardAsync(string sessionId, string turnText,
        SessionTeamImplement? team)
    {
        var summary = turnText.Trim();
        if (summary.Length > 500) summary = string.Concat(summary.AsSpan(0, 500), "…");
        var card = new TeamEscalation
        {
            Kind = TeamEscalationKind.DiscussionOutcome,
            Title = "Обсуждение кончилось без итога",
            Details = (summary.Length > 0
                ? $"Обсуждающая механика завершилась без маркера итога.\n\n{summary}\n\n"
                : "Обсуждающая механика завершилась без маркера итога.\n\n")
                + "Завести фичу по итогам обсуждения или признать, что не пошло?",
            // C1c (I5): номер волны — из снимка step-задач (вычисляемое значение).
            // Чат без штаба (дефект fc57b013): фичи и волн у него нет — 0.
            Wave = team is null ? 0 : TeamStageReader.ReadWave(sessionId, team, _tasks).WaveNumber,
            Actions = TeamEscalationActions.For(TeamEscalationKind.DiscussionOutcome),
        };
        try
        {
            if (_sessions.TeamHandlers.EscalationRaiser is { } raise
                && _sessions.GetById(sessionId) is { } session)
                await raise(session, card);
            else
                await _history.PublishTeamEscalationAsync(sessionId, card);
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Карточка исхода обсуждения ({SessionId}) не опубликована", sessionId);
        }
    }

    // Хук на завершение фонового async-агента (волна 3 задачи b63fd8ea).
    //
    // Решает три задачи; первые две завязаны на ОДНУ проверку HasAsyncAgent ПОСЛЕ учёта
    // текущего сообщения (снимок читает OnMessageAsync через entry.Process?.HasPendingBg; к
    // этому моменту все четыре источника BgAgentDoneMessage — HandleStructuredTaskNotification,
    // HandleTaskNotification, HandleTaskOutputCompletion, FinalizeRunAsync — уже удалили
    // задачу из run.PendingBg синхронно, см. комментарий в OnMessageAsync на эту тему).
    // Третья задача — про pre-claim, не про HasAsyncAgent, общего у них только лок
    // WithTeamState:
    //
    // 1. Major (регрессия P16): карточка «Координатор не понял вводную» поднимается
    //    ТОЛЬКО когда (а) bg-агент абортировался (Aborted=true) и (б) других живых
    //    async-агентов больше нет (HasAsyncAgent == false). Иначе структурный
    //    task_notification ставит Aborted = status != "completed" ДЛЯ ОДНОГО конкретного
    //    агента, даже если параллельно работает ДРУГОЙ — карточка сразу на первом аборте
    //    уводила стадию в AwaitingDecision, хотя координатор ЖИВ и второй агент ещё
    //    работает: дословный регресс P16 (Major, найден ревью Глеба — тест Глеб уронил
    //    репро мутацией).
    //
    // 2. Minor 2 (сброс метки AsyncAgentStallSince): метка на entry сбрасывается только
    //    когда после текущего done агентов больше нет вообще (HasAsyncAgent == false).
    //    Прежний безусловный сброс на ЛЮБОМ BgAgentDoneMessage перезапускал 10-минутный
    //    потолок подавления на КАЖДОМ агенте цепочки — суппрессия тянулась неограниченно,
    //    ровно против того, что баг b63fd8ea чинил. Этот сброс делает вызывающий код в
    //    OnMessageAsync (см. комментарий там) под TeamTurnLock, отдельным решением от
    //    публикации карточки — но на ТОЙ ЖЕ проверке HasAsyncAgent.
    //
    // 3. Minor 1 (идемпотентность против гонки с HandleTeamTurnEndAsync — НЕ про
    //    HasAsyncAgent): оба пути могут прийти к публикации почти одновременно
    //    (Task.Run штабного разбора идёт параллельно с read-loop OnMessageAsync);
    //    без атомарного pre-claim оба читали бы одну и ту же проекцию (Planning)
    //    и публиковали карточку дважды. Закрывается через ITeamRunState.TryClaimSilentStall
    //    — общий лок SessionStore.WithTeamState сериализует оба пути: C1c (I5) стадия
    //    не хранится и мьютексом быть не может, клеймо резервирует рантайм-маркер
    //    SessionEntry.SilentStallClaimed под тем же локом: первый ставит маркер,
    //    второй видит его в собственном TryClaimSilentStall и выходит. Снимок
    //    стадии/волны для заголовка карточки читается из единого читателя ДО клейма;
    //    откат при сбое публикации — RollbackSilentStallClaim (снимает маркер).
    //
    // Метод, а не шов: вертикаль TeamTurnCompletionService уже владеет гардом и его
    // эскалацией (BuildSilentStallEscalation + EscalationRaiser/PublishTeamEscalationAsync),
    // добавить сюда соседний путь публикации — естественное расширение, а не новая ось.
    public async Task HandleBgAgentDoneAsync(string sessionId, bool aborted, bool hasAsync, bool asked)
    {
        var session = _sessions.GetById(sessionId);
        if (session is null) return;
        if (session.TeamImplement is not { } team) return;

        // 1. Major: есть ещё живой async-агент — карточка не нужна (P16-регресс).
        //    Гард дождётся финального BgAgentDoneMessage от последнего агента или
        //    следующего хода + 10-минутного порога волны 1.
        if (hasAsync) return;

        // Агент завершился штатно — карточка не нужна. Метка подавления
        // AsyncAgentStallSince уже сброшена (или не тронута) в OnMessageAsync по той же
        // проверке HasAsyncAgent.
        if (!aborted) return;

        // Зеркало гарда из HandleTeamTurnEndAsync, но без 10-минутного суппрессирования
        // (агент уже мёртв, ждать дальше нечего).
        // C1c (I5): стадия и волна — через единый читатель.
        var bgStage = TeamStageReader.Read(sessionId, team, _history, _run, _tasks, _log);
        var bgWave = TeamStageReader.ReadWave(sessionId, team, _tasks);
        var stalledStage = bgStage == TeamImplementStage.Interview
            || (bgStage == TeamImplementStage.Planning && bgWave.WaveNumber == 0);
        if (!stalledStage) return;
        if (asked) return;
        if (_run.IsPlanningInFlight(sessionId)) return;

        // 3. Minor 1: атомарный pre-claim (маркер SessionEntry.SilentStallClaimed под
        // локом состояния — см. xml-doc TryClaimSilentStall). Снимок для заголовка
        // карточки читается из единого читателя ДО клейма.
        if (!_run.TryClaimSilentStall(sessionId))
            return;

        // turnText намеренно пуст: BgAgentDoneMessage не несёт координаторского текста,
        // и цитировать в карточке нечего. Формулировка «Координатор не понял вводную» и
        // так говорит, что текста-ответа не было.
        var escalation = BuildSilentStallEscalation(bgWave.WaveNumber, turnText: string.Empty, bgStage);
        // Публикация карточки ПОСЛЕ успешного claim. Резерв снимается в ОБОИХ исходах
        // (finally) — см. комментарий в HandleTeamTurnEndAsync: без снятия при успехе
        // маркер умер бы гард навсегда (до рестарта).
        try
        {
            if (_sessions.TeamHandlers.EscalationRaiser is { } raise)
                await raise(session, escalation);
            else
                await _history.PublishTeamEscalationAsync(sessionId, escalation);
        }
        finally
        {
            if (!_run.RollbackSilentStallClaim(sessionId))
                _log.LogInformation("Молчаливый тупик {SessionId} через хук: резерв публикации карточки «{Title}» не был взведён — откат пропущен",
                    sessionId, escalation.Title);
        }
    }
}

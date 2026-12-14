using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Tasks.Journal;
using ClaudeHomeServer.Services.Tasks.Projector;

namespace ClaudeHomeServer.Services.Tasks;

// В2-W1 (orchestrator-guard): сторож фичи. Оркестратор просыпается только от доклада своего чата:
// если доклада нет, шаги стоят в todo, а фича молчит часами. Сторож раз в IntervalMinutes находит
// простаивающие фичи владельца (последняя активность старше IdleMinutes) и кладёт карточку в
// ключевой чат (IKeyChatCardSender — та же доставка, что у пинка простоя: карточка сама будит ход,
// TaskExecutionService.TrySendAsync → SendMessageAsync(auto:true)). Сторож ТОЛЬКО напоминает:
// паузу, очередь и мерж не трогает и задачи не закрывает.
//
// Не будим, если выполнено любое: epic.Hold (пауза/очередь/черновик — FeatureHoldReasons);
// epic.AwaitingHumanSince (гейт человека); у фичи есть ЖИВАЯ задача InProgress (ход не завершён —
// ClaudeResult == null — или чат исполнителя занят, Starting/Working/Waiting, та же формула Busy,
// что в FeatureChatDoor.Snapshot); у фичи есть задача role=merge не Done; ключевой чат
// (FeatureKeyChain.FirstLive) не найден, или его Status — Working/Waiting, или у него есть
// ожидающее в очереди. InProgress с завершённым ходом и свободным чатом — reported_open
// (поправка плана, задача 7ee1aaa4): сторож его не глушит, наоборот — главный повод разбудить
// оркестратора.
//
// Защита от лавины: кулдаун на фичу CooldownMinutes; потолок на владельца MaxPerHour (скользящее
// окно 60 мин); счётчик безрезультатных напоминаний на фичу — растёт, если между двумя
// напоминаниями не было изменения задач фичи по правилу Ф1 (записи журнала created/status/
// waiting/verdict — DelegatorReactionSubscriber.ActivityKinds), сбрасывается при любом изменении.
// Сам счётчик — вход для В2-W2, здесь только ведётся и хранится.
//
// Состояние (последнее напоминание, счётчик, окно потолка) — на диске: data/feature-watch/
// {ownerId}.json, запись через временный файл + File.Move(overwrite) под per-owner замком.
// Битый файл → лог, старт с пустого состояния, без исключения. После рестарта кулдаун и потолок
// продолжают действовать. Бэкап: каталог в data/ едет в архив по умолчанию, секретов нет.
//
// В2-W2: после EscalateAfter безрезультатных напоминаний сторож эскалирует человеку карточкой
// FeatureStalled (шов IFeatureEscalationChannel — публикация через EscalationRaiser, гашение
// по факту тем же ядром ResolveEscalationAsync). Признак «эскалировано, ждём человека» с id
// карточки — на диске: пока он стоит, ни напоминаний, ни повторной эскалации по фиче нет.
// Действия кнопок (continue/pause/take_manual) — тот же сервис: IFeatureStallActionHandler
// под общим замком с тиком (пинок «Продолжить» и тик не могут уйти вдвоём).
//
// Конкурентность: повторный тик, пока идёт предыдущий (долгая отправка), не стартует
// (Interlocked-флаг; сервис — одиночка в DI, один экземпляр); тик и действия кнопок
// сериализованы общим SemaphoreSlim. Исключение тика не выходит из ExecuteAsync (.NET по
// умолчанию гасит весь хост). Выключатель — Orchestration:FeatureWatch:Enabled (по умолчанию
// true); чтение конфига — свойства-геттеры, как у LocalIdleNudgeService.
public sealed class FeatureWatchService(
    TaskManager tasks,
    FeatureJournalStore journal,
    IServiceProvider services,
    IConfiguration config,
    ILogger<FeatureWatchService> log) : BackgroundService, IFeatureStallActionHandler, IFeatureWakeBudget
{
    // Тестовый шов: подмена источников, которых в тесте нет в DI
    internal IKeyChatCardSender? Sender;
    internal IFeatureEscalationChannel? Channel;
    // C2C3: шов движка штаб-фичи (шаг 2 тика). Подмена в тестах (в DI вертикали нет Main-типов).
    internal IFeatureEngineWake? Wake;
    // S3: шов «коммиты с трейлером CCS-Task в дереве задачи» — подсказка к находке reported_open.
    // В DI — GitWorktreeHeadReader (TasksSubsystem.cs:69); подмена в тестах.
    internal IWorktreeCommitReader? Git;
    internal ISessionDirectory? Sessions { get; set; }
    internal FeatureWatchStateStore? States;
    // Тестовый шов: подмена таймера тика (тест ExecuteAsync — крошечный период; IntervalMinutes
    // из-за Math.Max(1,…) не даёт субминутного).
    internal Func<PeriodicTimer>? TimerFactory;

    // Подсказка оркестратору после доклада (фича 446f75cc, пилот A/B): значение конфига
    // читается в единственной точке OrchestratorReportHint.IsDeliveryEnabled; дефолт false
    // до итога пилота. internal set — шов тестов (групповые строки при флаге ON, c4).
    internal bool ReportHintsEnabled { get; set; } = OrchestratorReportHint.IsDeliveryEnabled(config);

    // Замок тика и действий кнопок: тик и «Продолжить» не могут уйти вдвоём (инвариант
    // «после эскалации — ни одного напоминания и ни одной второй эскалации»).
    private readonly SemaphoreSlim _gate = new(1, 1);

    // Защита от повторного тика: сервис — одиночка в DI, тик идёт по одному.
    private int _tickRunning;

    private bool Enabled => config.GetValue("Orchestration:FeatureWatch:Enabled", true);
    private TimeSpan Interval => TimeSpan.FromMinutes(Math.Max(1, config.GetValue("Orchestration:FeatureWatch:IntervalMinutes", 5)));
    private TimeSpan Idle => TimeSpan.FromMinutes(Math.Max(0, config.GetValue("Orchestration:FeatureWatch:IdleMinutes", 30)));
    private TimeSpan Cooldown => TimeSpan.FromMinutes(Math.Max(0, config.GetValue("Orchestration:FeatureWatch:CooldownMinutes", 60)));
    private int MaxPerHour => Math.Max(1, config.GetValue("Orchestration:FeatureWatch:MaxPerHour", 4));
    // В2-W2: после скольких безрезультатных напоминаний сторож эскалирует карточкой FeatureStalled.
    private int EscalateAfter => Math.Max(1, config.GetValue("Orchestration:FeatureWatch:EscalateAfter", 3));
    // ADR-043 §4 (шаг A3, применён в C2C3): потолок бюджета пробуждений на фичу — общий для
    // напоминаний, реакции на потерянные доклады, движка штаб-фичи и срока <waiting>. Применение
    // — гейт до шагов тика; сброс — только человеком (кнопка «Продолжить», HandleAsync).
    // Поправка 2026-12-12 (решение 12.12, ADR-043 §4): для штабной фичи потолок — не накопительный,
    // а ДЛИНА СЕРИИ без продвижения (WakesSinceProgress): серия сбрасывается продвижением задач
    // до проверки порога. У фич без штаба потолок остаётся накопительным.
    internal int MaxWakesPerIteration =>
        Math.Max(1, config.GetValue("Orchestration:FeatureWatch:MaxWakesPerIteration", 10));
    // ADR-043 §4 (шаг C2C3): срок ожидания по маркеру <waiting> — тот же интервал, что у тика
    // ожидания (Loop:WaitingTickSeconds; SessionManager.cs:454 читает тот же ключ, дефолт 300 с).
    // Будильник будит ключевой чат по этому сроку, потому WorkLoop-тик его больше не будит (I2).
    internal TimeSpan WaitingTickInterval => TimeSpan.FromSeconds(
        Math.Max(1, config.GetValue("Loop:WaitingTickSeconds", 300)));

    // S-DL (пункт 4): стартовая сверка карточек результата этапа — падение между Done и
    // публикацией ловится сразу, не дожидаясь первого тика (тик раз в IntervalMinutes).
    // Фоновая и exception-safe: сбой сверки не роняет хост, попытка повторится на тике.
    public override Task StartAsync(CancellationToken cancellationToken)
    {
        base.StartAsync(cancellationToken);
        _ = ReconcileAllAsync();
        return Task.CompletedTask;
    }

    private async Task ReconcileAllAsync()
    {
        try
        {
            var sender = Sender ?? services.GetService(typeof(IKeyChatCardSender)) as IKeyChatCardSender;
            var sessions = Sessions ?? services.GetService(typeof(ISessionDirectory)) as ISessionDirectory;
            if (sender is null || sessions is null) return;
            var all = tasks.GetAll();
            foreach (var epic in all.Where(t => t.OwnerId is not null
                    && t.Role == TaskRoles.Feature && t.Status != TaskItemStatus.Done))
            {
                var featureTasks = all.Where(t => t.FeatureId == epic.Id).ToList();
                await ReconcileStageResultsAsync(epic, featureTasks, sessions, sender);
                await ReconcileCompletionReportsAsync(epic, featureTasks, sessions, sender);
            }
        }
        catch (Exception ex)
        {
            log.LogWarning(ex, "Сверка карточек на старте не удалась");
        }
    }

    // S-DL (пункт 4): сверка карточек результата этапа. Условие: Done-артефакт с Show=on,
    // карточки (taskId, vN) в ключевом чате нет → публикация. Идемпотентность — по Id
    // карточки (AppendStoredOnceAsync): две доставки одного Done (событие + тик) дают одну
    // карточку. Решение, принятое до рестарта, не теряется: карточка — снимок, а решение
    // живёт в TaskItem.StageDecision (стор задач) и читается обратно как есть.
    // Show=off — карточки нет (страница фичи результат показывает: BuildPlans от Show не
    // зависит). Устаревшая версия не воскрешает снятую карточку: рассматривается только
    // текущая версия задачи (task.ResultVersion).
    private async Task ReconcileStageResultsAsync(TaskItem epic, List<TaskItem> featureTasks,
        ISessionDirectory sessions, IKeyChatCardSender sender)
    {
        if (epic.OwnerId is not { } ownerId) return;
        var keyId = FeatureKeyChain.FirstLive(
            FeatureKeyChain.Of(epic, featureTasks.Append(epic).ToList()), sessions, ownerId);
        if (keyId is null) return;
        var history = await sessions.GetHistoryAsync(keyId);
        var published = history.OfType<StoredStageResultMessage>()
            .Select(m => m.Id).ToHashSet(StringComparer.Ordinal);
        foreach (var task in featureTasks)
        {
            if (task.Status != TaskItemStatus.Done || task.ResultVersion is not int version) continue;
            if (!TaskManager.IsStageArtifact(task)) continue;
            // Show=off — карточки нет; правило — TaskManager.IsStageResultShown (иначе
            // потерянная карточка Done в старой фиче не восстанавливается ни рестартом,
            // ни тиком).
            if (!TaskManager.IsStageResultShown(epic, task)) continue;
            var id = $"stage-result:{task.Id}:v{version}";
            if (published.Contains(id)) continue;
            try
            {
                await sender.TryPublishStageResultAsync(keyId, task);
            }
            catch (Exception ex)
            {
                log.LogWarning(ex, "Публикация карточки результата этапа {Id} на тике не удалась", id);
            }
        }
    }

    // S2: сверка карточек сдачи step/rework. Потерянная карточка (падение между Done и
    // записью карточки — окна W1/W2 разреза ccd87797) восстанавливается на старте и на тике —
    // рядом со сверкой S-DL, по тому же образцу. Вызывается ДО гардов Hold/AwaitingHuman
    // (в TickEpicAsync): потерянная карточка восстанавливается на любом тике.
    // Префильтр по УЖЕ загруженной истории ключевого чата: шов зовётся только для кандидатов
    // без карточки — новых чтений history.json на каждом тике нет (урок 2026-11-05: лавина
    // загрузок ради одной задачи). Сам шов идемпотентен (предикат цикла сдачи + CAS
    // TryMarkCompletionDelivered), поэтому рыхлый префильтр безопасен: лишний вызов даёт
    // Duplicate. Исключение шва тик не валит и из BackgroundService не выходит: лог,
    // следующий тик повторит.
    private async Task ReconcileCompletionReportsAsync(TaskItem epic, List<TaskItem> featureTasks,
        ISessionDirectory sessions, IKeyChatCardSender sender)
    {
        if (epic.OwnerId is not { } ownerId) return;
        var keyId = FeatureKeyChain.FirstLive(
            FeatureKeyChain.Of(epic, featureTasks.Append(epic).ToList()), sessions, ownerId);
        if (keyId is null) return;
        var history = await sessions.GetHistoryAsync(keyId);
        var now = DateTime.UtcNow;
        foreach (var task in featureTasks)
        {
            if (!CompletionCardCycle.IsRecoveryCandidate(task, now)) continue;
            // Карточка этого цикла сдачи уже в истории — восстанавливать нечего.
            if (history.Any(m => CompletionCardCycle.IsCardOfCycle(m, task))) continue;
            try
            {
                await sender.TryRecoverCompletionReportAsync(task);
            }
            catch (Exception ex)
            {
                log.LogWarning(ex, "Сверка карточки сдачи {Id} на тике не удалась", task.Id);
            }
        }
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = TimerFactory?.Invoke() ?? new PeriodicTimer(Interval);
        try
        {
            while (await timer.WaitForNextTickAsync(stoppingToken))
            {
                try
                {
                    await TickAsync(DateTime.UtcNow);
                }
                catch (Exception ex)
                {
                    log.LogWarning(ex, "Тик сторожа фичи не удался");
                }
            }
        }
        catch (OperationCanceledException) { }
    }

    internal async Task TickAsync(DateTime now)
    {
        if (!Enabled) return;
        // Второй тик, пока идёт предыдущий (долгая отправка), не стартует.
        if (Interlocked.CompareExchange(ref _tickRunning, 1, 0) != 0) return;
        try
        {
            await _gate.WaitAsync();
            try
            {
                await TickCoreAsync(now);
            }
            finally
            {
                _gate.Release();
            }
        }
        finally
        {
            // HandleAsync (действия кнопок) сериализован тем же замком: пинок «Продолжить»
            // и тик не уйдут вдвоём.
            Volatile.Write(ref _tickRunning, 0);
        }
    }

    private async Task TickCoreAsync(DateTime now)
    {
        var sender = Sender ?? services.GetService(typeof(IKeyChatCardSender)) as IKeyChatCardSender;
        var sessions = Sessions ?? services.GetService(typeof(ISessionDirectory)) as ISessionDirectory;
        if (sender is null || sessions is null) return;
        var channel = Channel ?? services.GetService(typeof(IFeatureEscalationChannel)) as IFeatureEscalationChannel;
        var states = States ??= new FeatureWatchStateStore(config, log);

        var all = tasks.GetAll();
        foreach (var byOwner in all.Where(t => t.OwnerId is not null).GroupBy(t => t.OwnerId!))
        {
            var ownerId = byOwner.Key;
            var ownerTasks = byOwner.ToList();
            var epics = ownerTasks
                .Where(t => t.Role == TaskRoles.Feature && t.Status != TaskItemStatus.Done)
                .ToList();
            if (epics.Count == 0) continue;

            var state = states.Load(ownerId);
            var snapshot = Snapshot(sessions, ownerId);
            var changed = false;
            foreach (var epic in epics)
            {
                var featureTasks = ownerTasks.Where(t => t.FeatureId == epic.Id).ToList();
                // S-DL (пункт 4): сверка карточек результата этапа — НЕ зависит от гардов
                // сторожа (простой, AwaitingHuman, пауза): потерянная карточка публикуется
                // на любом тике, включая тик после рестарта.
                await ReconcileStageResultsAsync(epic, featureTasks, sessions, sender);
                // S2: сверка карточек сдачи step/rework — те же гарды не действуют:
                // потерянная карточка восстанавливается на любом тике.
                await ReconcileCompletionReportsAsync(epic, featureTasks, sessions, sender);
                changed |= await TickEpicAsync(now, ownerId, epic, ownerTasks, state, snapshot,
                    sender, sessions, channel);
            }
            // Сохраняем только если состояние изменилось (была отправка): файл не перетирается
            // на каждом тике, чтение-запись под тем же per-owner замке, что и тик.
            if (changed) states.Save(ownerId, state);
        }
    }

    // Возвращает true, если по фиче была отправка (состояние изменилось).
    private async Task<bool> TickEpicAsync(DateTime now, string ownerId, TaskItem epic,
        List<TaskItem> ownerTasks, FeatureWatchOwnerState state, List<FeatureIndexSession> snapshot,
        IKeyChatCardSender sender, ISessionDirectory sessions, IFeatureEscalationChannel? channel)
    {
        var featureTasks = ownerTasks.Where(t => t.FeatureId == epic.Id).ToList();

        // В2-W2: признак «эскалировано, ждём человека» — ни напоминаний, ни повторной эскалации.
        // Проверка ДО гарда Hold/AwaitingHuman: карточка гасится по факту сдвига фичи независимо
        // от паузы и «взятия вручную» — она не должна висеть, когда фича уже сдвинулась.
        if (state.Escalated.TryGetValue(epic.Id, out var escalated))
        {
            var moved = journal.Read(ownerId, epic.Id).Entries.Any(x =>
                DelegatorReactionSubscriber.ActivityKinds.Contains(x.Kind) && x.At > escalated.At);
            if (moved && channel is not null)
            {
                var keyId = FeatureKeyChain.FirstLive(
                    FeatureKeyChain.Of(epic, featureTasks.Append(epic).ToList()), sessions, ownerId);
                if (keyId is null)
                {
                    // Ключевого чата больше нет: гасить нечем — снять признак, лог не нужен.
                    state.Escalated.Remove(epic.Id);
                    state.Unproductive[epic.Id] = 0;
                    return true;
                }
                try
                {
                    // Гашение тем же ядром CAS (ResolveEscalationAsync): проигравший тик получил бы
                    // null, если человек нажал кнопку одновременно — карточка уже погашена.
                    await channel.ResolveByIdAsync(keyId, escalated.EscalationId, "Фича сдвинулась: задачи фичи изменились");
                }
                catch (Exception ex)
                {
                    // Гашение не удалось — признак стоит, попытка на следующем тике.
                    log.LogWarning(ex, "Гашение карточки FeatureStalled по факту (фича {Feature}) не удалось", epic.Id);
                    return false;
                }
                state.Escalated.Remove(epic.Id);
                state.Unproductive[epic.Id] = 0;
                return true;
            }
            return false;
        }

        // Пауза/очередь/черновик и гейт человека — сторож не будит.
        if (epic.Hold is not null || epic.AwaitingHumanSince is not null) return false;

        // Живая работа: InProgress с незавершённым ходом или занятым чатом исполнителя.
        // InProgress с завершённым ходом и свободным чатом — reported_open: сторожа не глушит.
        // Штаб-фича на стадии Wave — гард не применяется (R-C2C3, major 1): тик проходит к шагу 2,
        // движок сам решает (таймаут волны — его зона) и идемпотентен; условие таймаута здесь
        // не дублируется. Остальные фичи (не штаб) — гард как был.
        if (!IsHeadquartersWave(epic, featureTasks, sessions)
            && featureTasks.Any(t => t.Status == TaskItemStatus.InProgress && IsLiveWork(t, sessions))) return false;
        // Мерж не Done — фича ждёт мерж, а не оркестратора.
        if (featureTasks.Any(t => t.Role == TaskRoles.Merge && t.Status != TaskItemStatus.Done)) return false;

        var key = FeatureKeyChain.FirstLive(
            FeatureKeyChain.Of(epic, featureTasks.Append(epic).ToList()), sessions, ownerId);
        if (key is null || sessions.GetById(key) is not { } keySession) return false;
        // Ключевой чат ведёт ход или ждёт ответа — карточка встала бы в очередь.
        if (keySession.Status is SessionStatus.Working or SessionStatus.Waiting) return false;
        // В очереди чата есть ожидающее — его доставит сама очередь.
        if (sessions.HasPendingMessage(key)) return false;

        // Простой и срок ожидания: будильник по минимуму из порога простоя и срока маркера
        // <waiting> (ADR-043 §4, шаг C2C3): WorkLoop-тик ключевой чат фичи больше не будит,
        // будильник читает WaitingSince/WaitingReason из снимка ISessionDirectory. Ожидание
        // по живой задаче (WaitingReason == null) не будим: доклад придёт сам.
        var lastActivity = LastActivity(ownerId, epic.Id, journal, keySession) ?? keySession.UpdatedAt;
        var idleDue = now - lastActivity >= Idle;
        var waitingDue = keySession.WorkLoop is { Phase: "waiting", WaitingReason: { } waitReason } loop
            && now - (loop.WaitingSince ?? now) >= WaitingTickInterval;
        if (!idleDue && !waitingDue) return false;

        // === C2C3: единый будильник — реакция → движок → напоминание, строго ===

        // --- Бюджет пробуждений (C2C3; поправка 2026-12-12, ADR-043 §4) ---
        // Доставленная карточка будильника (реакция/движок/напоминание) — пробуждение фичи:
        // WakesUsed++ и, у штабной фичи, серия без продвижения++. Потолок стоит до шагов:
        // исчерпан — пробуждений нет, карточка FeatureStalled человеку — одна, пока не сбросит
        // кнопкой «Продолжить» (HandleAsync) или фича не сдвинулась (гашение по факту).
        // Штабная фича (есть чат с TeamImplement.FeatureId == epic.Id) — накопительный предел
        // заменён СЕРИЕЙ БЕЗ ПРОДВИЖЕНИЯ: MaxWakesPerIteration — длина серии; серия сбрасывается
        // ПЕРЕД проверкой порога — продвижением задач с момента последнего пробуждения
        // (записи журнала created/status/waiting/verdict, правило Ф1; смена заметки эпика
        // серию не сбрасывает — в списке видов активности её нет). Фичи без штаба — прежний
        // накопительный потолок. Второй таймер не добавляется: серия считается тем же тиком.
        var headquarters = sessions.GetAll().Any(s => s.TeamImplement?.FeatureId == epic.Id);
        if (headquarters && state.WakesSinceProgress.GetValueOrDefault(epic.Id) > 0)
        {
            var lastWake = state.LastNudged.GetValueOrDefault(epic.Id);
            var progressed = journal.Read(ownerId, epic.Id).Entries.Any(x =>
                DelegatorReactionSubscriber.ActivityKinds.Contains(x.Kind)
                && (lastWake == default || x.At > lastWake) && x.At <= now);
            if (progressed)
                state.WakesSinceProgress[epic.Id] = 0;
        }
        var budgetExhausted = headquarters
            ? state.WakesSinceProgress.GetValueOrDefault(epic.Id) >= MaxWakesPerIteration
            : state.WakesUsed.GetValueOrDefault(epic.Id) >= MaxWakesPerIteration;
        if (budgetExhausted)
            return await EscalateEpicAsync(now, epic, featureTasks, key, lastActivity,
                snapshot, state, channel,
                headquarters
                    ? "\nКоординатор крутится без прогресса: " +
                      state.WakesSinceProgress.GetValueOrDefault(epic.Id) +
                      " пробуждений подряд — задачи фичи не двигались. Пробуждений не будет, " +
                      "пока человек не нажмёт «Продолжить»."
                    : "\nБюджет пробуждений исчерпан: " + state.WakesUsed.GetValueOrDefault(epic.Id) +
                      " из " + MaxWakesPerIteration +
                      ". Пробуждений не будет, пока человек не сбросит счётчик кнопкой «Продолжить».",
                consumesBudget: false);

        // --- Шаг 0. Отложенная реакция (CAS, I1) ---
        // Живые пометки «реакция на доклад отложена» при снятой паузе: доставка карточки снятия
        // потерялась (RestoreReportReactionPending вернул пометки). Будильник забирает их тем же
        // CAS TakeReportReactionsPending и называет доклады той же формулировкой, что карточка
        // снятия паузы (TaskExecutionService.cs:1712-1719) — свой текст про доклады не пишем
        // (дублей нет по построению). Пауза отсечена гардом Hold выше. S2: причина пометки может
        // быть две — feature_paused (пауза) и awaiting_human (эпик ждал решения человека;
        // пометку поставила сверка карточек сдачи). Шаг 0 берёт ВСЕ причины (гард AwaitingHuman
        // выше значит, что человек ожидание уже снял) и называет их в карточке отдельными
        // строками; при сбое доставки пометки возвращаются ПО ГРУППАМ причин.
        var pending = featureTasks.Where(t => t.ReportReactionPendingAt is not null).ToList();
        if (pending.Count > 0)
        {
            var taken = await tasks.TakeReportReactionsPending(epic.Id, ownerId);
            if (taken.Count > 0)
            {
                var text0 = BuildCardText(now, epic, featureTasks, lastActivity, snapshot);
                // Фича 446f75cc: при флаге ON — тот же единственный сборщик, что и у карточки
                // снятия паузы (OrchestratorReportHint.BuildGroupLines, TaskExecutionService);
                // при OFF — прежний ReportLines. Совпадение формулировок двух путей даёт одна
                // функция (комментарий выше: «свой текст про доклады не пишем»).
                foreach (var line in ReportHintsEnabled
                             ? (IEnumerable<string>)OrchestratorReportHint.BuildGroupLines(taken)
                             : ReportLines(taken))
                    text0 += line;
                if (!await SendAlarmCardAsync(sender, key, text0))
                {
                    // Карточка не ушла — пометки возвращаются (та же семантика отката, что у
                    // карточки снятия: TaskExecutionService.SendCardAsync); следующий тик или
                    // повторное снятие паузы назовут доклады снова. Возврат — по группам
                    // исходной причины: иначе awaiting_human превратится в feature_paused (S2).
                    foreach (var group in taken.GroupBy(t => t.Reason))
                        tasks.RestoreReportReactionPending(
                            group.Select(t => t.Task.Id).ToList(), group.Key);
                    return false;
                }
                MarkWoken(state, epic.Id, now, headquarters);
                return true;
            }
        }

        // --- Шаг 2. Движок (ADR-043 §4, второй шаг тика) ---
        // Штаб-фича: движок сам решает — раздача следующей волны при авто-волнах, гейт-карточка
        // при снятых, карточка таймаута волны. Mine — будильник этого тика — движок: напоминание
        // молчит. Нет шва, сбой шва или NotMine — напоминание как раньше (сбой шва не валит тик).
        var wake = Wake ?? services.GetService(typeof(IFeatureEngineWake)) as IFeatureEngineWake;
        if (wake is not null)
        {
            bool mine;
            try
            {
                mine = await wake.WakeAsync(ownerId, epic.Id, key, now) == FeatureWakeVerdict.Mine;
            }
            catch (Exception ex)
            {
                log.LogWarning(ex, "Шов движка фичи {Feature} упал — считаем «не моё»", epic.Id);
                mine = false;
            }
            if (mine)
            {
                // Движок взял пробуждение: книжка та же, что у напоминания, кроме счётчика
                // безрезультатных (Unproductive растёт только на напоминаниях).
                MarkWoken(state, epic.Id, now, headquarters);
                return true;
            }
        }

        // Кулдаун на фичу.
        state.LastNudged.TryGetValue(epic.Id, out var prevNudge);
        if (prevNudge != default && now - prevNudge < Cooldown) return false;

        // Потолок на владельца: скользящее окно 60 минут.
        state.SentAt = state.SentAt.Where(t => now - t < TimeSpan.FromMinutes(60)).ToList();
        if (state.SentAt.Count >= MaxPerHour) return false;

        // В2-W2: счётчик безрезультатных дошёл до порога — эскалация вместо очередного
        // напоминания (те же гарды Idle/кулдаун/потолок, та же точка отправки).
        if (state.Unproductive.GetValueOrDefault(epic.Id) >= EscalateAfter)
            return await EscalateEpicAsync(now, epic, featureTasks, key, lastActivity,
                snapshot, state, channel);

        var text = BuildCardText(now, epic, featureTasks, lastActivity, snapshot);
        if (waitingDue)
        {
            // Срок маркера <waiting> истёк — называем причину ожидания и правило: модель
            // должна продолжить работу или снять маркер. Пробуждение по сроку тикает бюджет
            // тем же MarkWoken ниже; дальше — кулдаун.
            var reason = keySession.WorkLoop!.WaitingReason ?? "ожидание";
            var waitMin = (int)(now - (keySession.WorkLoop.WaitingSince ?? now)).TotalMinutes;
            text += "\nКлючевой чат ждёт по маркеру «" + reason + "» " + waitMin +
                " мин — срок тика ожидания истёк: продолжи работу или сними маркер ожидания.";
        }
        // Отказ отправки (false или исключение): напоминание не считается отправленным —
        // кулдаун не взводится, счётчик не растёт, исключения наружу нет.
        bool delivered;
        try
        {
            delivered = await sender.TrySendAsync(key, text);
        }
        catch (Exception ex)
        {
            log.LogWarning(ex, "Напоминание по фиче {Feature} не доставлено", epic.Id);
            delivered = false;
        }
        if (!delivered) return false;

        // Состояние: последнее напоминание, окно потолка и бюджет пробуждений (ADR-043 §4:
        // доставленное напоминание — пробуждение фичи) — одна точка учёта MarkWoken; счётчик
        // безрезультатных (правило Ф1) ведётся только на напоминаниях.
        MarkWoken(state, epic.Id, now, headquarters);
        if (prevNudge != default)
        {
            // Между двумя напоминаниями не было изменения задач фичи по правилу Ф1
            // (записи журнала created/status/waiting/verdict, полуинтервал (prevNudge, now]).
            var changedInWindow = journal.Read(ownerId, epic.Id).Entries.Any(x =>
                DelegatorReactionSubscriber.ActivityKinds.Contains(x.Kind)
                && x.At > prevNudge && x.At <= now);
            state.Unproductive[epic.Id] = changedInWindow
                ? 0
                : state.Unproductive.GetValueOrDefault(epic.Id) + 1;
        }
        return true;
    }

    // В2-W2: эскалация вместо напоминания — карточка FeatureStalled в ключевой чат через шов
    // (реализация в Main поверх EscalationRaiser). Отказ публикации (false или исключение):
    // признак «эскалировано» НЕ ставится — повторная попытка на следующем тике; кулдаун и
    // потолок не взводятся, счётчик не растёт. Успех: признак с id карточки на диске — глушит
    // и напоминания, и повторную эскалацию, пока человек не ответил или фича не сдвинулась.
    // detailsTail — свой хвост карточки: у эскалации безрезультатных — «напоминаний без ответа»,
    // у эскалации исчерпанного бюджета (C2C3) — свой текст; null — дефолтный хвост.
    // consumesBudget=false у бюджетной эскалации: счётчик у потолка не растёт («WakesUsed
    // не растёт», c3) — иначе он вылезал бы за потолок при каждой карточке исчерпания.
    private async Task<bool> EscalateEpicAsync(DateTime now, TaskItem epic, List<TaskItem> featureTasks,
        string keyId, DateTime lastActivity, List<FeatureIndexSession> snapshot,
        FeatureWatchOwnerState state, IFeatureEscalationChannel? channel,
        string? detailsTail = null, bool consumesBudget = true)
    {
        if (channel is null) return false;
        var unproductive = state.Unproductive.GetValueOrDefault(epic.Id);
        var text = BuildCardText(now, epic, featureTasks, lastActivity, snapshot);
        var card = new TeamEscalation
        {
            Kind = TeamEscalationKind.FeatureStalled,
            Title = "Фича «" + epic.Title + "» стоит",
            Details = text + (detailsTail ?? "\nнапоминаний без ответа: " + unproductive),
            TaskId = epic.Id,
            Actions = TeamEscalationActions.For(TeamEscalationKind.FeatureStalled),
        };
        bool delivered;
        try
        {
            delivered = await channel.PublishAsync(keyId, card);
        }
        catch (Exception ex)
        {
            log.LogWarning(ex, "Эскалация по фиче {Feature} не доставлена", epic.Id);
            delivered = false;
        }
        if (!delivered) return false;

        // Успех: признак на диске глушит напоминания и повторную эскалацию. Эскалация —
        // пробуждение фичи (ADR-043 §4: бюджет общий), счётчик бюджета растёт; у бюджетной
        // эскалации счётчик у потолка не растёт (consumesBudget=false, «WakesUsed не растёт»).
        state.LastNudged[epic.Id] = now;
        state.SentAt.Add(now);
        state.Escalated[epic.Id] = new FeatureEscalatedInfo(card.Id, now);
        if (consumesBudget)
            state.WakesUsed[epic.Id] = state.WakesUsed.GetValueOrDefault(epic.Id) + 1;
        return true;
    }


    // Доработка B2 (ревью 0c86cb0d, пункт 1): шов IFeatureWakeBudget — TeamEnableService
    // зовёт при ПЕРЕКЛЮЧЕНИИ режима штаба (true→false и false→true; повторное включение
    // поверх активного режима — M4, не переключение, — не зовёт). Смысл: накопительный
    // счётчик всю штабную жизнь копился скрыто (продвижением не сбрасывался), и выключение
    // режима возвращало гейт к нему — у бывшей штабной фичи немедленная карточка «исчерпано»
    // и остановка пробуждений до «Продолжить». Сброс под тем же замком, что у тика и
    // кнопок: переключение режима и тик не могут уйти вдвоём. Серию без продвижения
    // сбрасываем той же семантикой, что у кнопки «Продолжить» (HandleAsync): переключение
    // режима — явное действие человека, автосбросов у бюджета нет.
    public async Task ResetAsync(string ownerId, string featureId)
    {
        await _gate.WaitAsync();
        try
        {
            var states = States ??= new FeatureWatchStateStore(config, log);
            var state = states.Load(ownerId);
            state.WakesUsed[featureId] = 0;
            state.WakesSinceProgress[featureId] = 0;
            states.Save(ownerId, state);
        }
        finally
        {
            _gate.Release();
        }
    }

    // Одна точка учёта пробуждения фичи (C2C3): кулдаун, окно потолка владельца и бюджет.
    // Счётчик безрезультатных (Unproductive) сюда не входит: он растёт только на напоминаниях
    // (правило Ф1 считает окна между напоминаниями).
    // headquarters (поправка 2026-12-12, ADR-043 §4): у штабной фичи растёт ещё и серия без
    // продвижения (WakesSinceProgress) — сброс её ПЕРЕД проверкой порога в TickEpicAsync
    // и по кнопке «Продолжить». Вызывается только на доставленных пробуждениях: отказ
    // доставки серию не расходует.
    private static void MarkWoken(FeatureWatchOwnerState state, string featureId, DateTime now,
        bool headquarters)
    {
        state.LastNudged[featureId] = now;
        state.SentAt.Add(now);
        state.WakesUsed[featureId] = state.WakesUsed.GetValueOrDefault(featureId) + 1;
        if (headquarters)
            state.WakesSinceProgress[featureId] =
                state.WakesSinceProgress.GetValueOrDefault(featureId) + 1;
    }

    // Доставка карточки будильника с ловлей исключений доставки: false — не доставлено
    // (кулдаун/потолок не взводятся — тот же контракт отказа, что у напоминания и эскалации).
    private async Task<bool> SendAlarmCardAsync(IKeyChatCardSender sender, string sessionId, string text)
    {
        try
        {
            return await sender.TrySendAsync(sessionId, text);
        }
        catch (Exception ex)
        {
            log.LogWarning(ex, "Карточка будильника фичи не доставлена в чат {Session}", sessionId);
            return false;
        }
    }

    // В2-W2: действие человека по карточке FeatureStalled (IFeatureStallActionHandler; вызывается
    // из TeamDecisionService после выигранного CAS). Под общим замком с тиком: пинок «Продолжить»
    // и тик не могут уйти вдвоём. Карточку здесь не гасим — CAS ядра уже погасил её в Main.
    // continue — сброс счётчика/признака и одно напоминание оркестратору сразу (без проверки
    // кулдауна — в этом и смысл «сразу»; кулдаун и потолок взводятся этим пинком и дальше
    // действуют как в В2-W1). pause/take_manual — сброс признака/счётчика, действие на TaskManager.
    public async Task HandleAsync(string ownerId, string featureId, string escalationId, string actionId)
    {
        await _gate.WaitAsync();
        try
        {
            var states = States ??= new FeatureWatchStateStore(config, log);
            var state = states.Load(ownerId);
            var changed = false;
            var unproductiveBefore = state.Unproductive.GetValueOrDefault(featureId);
            if (state.Escalated.Remove(featureId))
            {
                state.Unproductive[featureId] = 0;
                changed = true;
            }
            switch (actionId)
            {
                case "continue":
                    // C2C3: кнопка «Продолжить» — сброс бюджета пробуждений (ADR-043 §4:
                    // сброс только человеком; автоматических сбросов у счётчика нет).
                    // Поправка 12.12: сбрасывается и серия без продвижения штабной фичи —
                    // кнопка разрешает следующую доставку.
                    state.WakesUsed[featureId] = 0;
                    state.WakesSinceProgress[featureId] = 0;
                    changed = true;
                    changed |= await PingOrchestratorAsync(ownerId, featureId, states, state);
                    break;
                case "pause":
                    // Тем же методом, каким ставит паузу человек (TasksController POST hold):
                    // SetHold, не прямая запись поля. Прерывание ходов и вещание доски —
                    // обвязка REST-ручки, для сторожа лишняя: сторож фичу уже не видит.
                    tasks.SetHold(featureId, FeatureHoldReasons.Manual);
                    break;
                case "take_manual":
                    tasks.SetAwaitingHuman(featureId,
                        "Взято вручную после " + unproductiveBefore + " напоминаний сторожа");
                    break;
                default:
                    log.LogWarning("Действие {Action} по карточке FeatureStalled (фича {Feature}) не распознано",
                        actionId, featureId);
                    break;
            }
            if (changed) states.Save(ownerId, state);
        }
        finally
        {
            _gate.Release();
        }
    }

    // Одно напоминание оркестратору сразу («Продолжить»): тот же текст, что у тика, без
    // проверки кулдауна (в этом смысл «сразу»); потолок действует — исчерпан, пинок не идёт.
    // Кулдаун и потолок взводятся пинком и далее действуют как в В2-W1. false — не доставлено.
    internal async Task<bool> PingOrchestratorAsync(string ownerId, string featureId,
        FeatureWatchStateStore states, FeatureWatchOwnerState state)
    {
        var sender = Sender ?? services.GetService(typeof(IKeyChatCardSender)) as IKeyChatCardSender;
        var sessions = Sessions ?? services.GetService(typeof(ISessionDirectory)) as ISessionDirectory;
        if (sender is null || sessions is null) return false;
        var epic = tasks.GetAll().FirstOrDefault(t => t.Id == featureId && t.Role == TaskRoles.Feature);
        if (epic is null) return false;
        var featureTasks = tasks.GetAll().Where(t => t.FeatureId == featureId).ToList();
        var key = FeatureKeyChain.FirstLive(
            FeatureKeyChain.Of(epic, featureTasks.Append(epic).ToList()), sessions, ownerId);
        if (key is null || sessions.GetById(key) is not { } keySession) return false;
        var lastActivity = LastActivity(ownerId, featureId, journal, keySession);
        if (lastActivity is null) return false;

        state.SentAt = state.SentAt.Where(t => DateTime.UtcNow - t < TimeSpan.FromMinutes(60)).ToList();
        if (state.SentAt.Count >= MaxPerHour) return false;

        var text = BuildCardText(DateTime.UtcNow, epic, featureTasks, lastActivity.Value, Snapshot(sessions, ownerId));
        bool delivered;
        try
        {
            delivered = await sender.TrySendAsync(key, text);
        }
        catch (Exception ex)
        {
            log.LogWarning(ex, "Пинок оркестратору по фиче {Feature} не доставлен", featureId);
            delivered = false;
        }
        if (!delivered) return false;
        state.LastNudged[featureId] = DateTime.UtcNow;
        state.SentAt.Add(DateTime.UtcNow);
        return true;
    }

    // Живая работа: ход не завершён (ClaudeResult == null) ИЛИ чат исполнителя занят
    // (Starting/Working/Waiting — та же формула Busy, что в FeatureChatDoor.Snapshot).
    // InProgress с завершённым ходом и свободным чатом — reported_open: сторожа не глушит.
    private static bool IsLiveWork(TaskItem t, ISessionDirectory sessions)
    {
        if (t.ClaudeResult is not null)
        {
            if (t.LinkedSessionId is not { } chat) return false;
            return sessions.GetById(chat) is { } s
                && s.Status is SessionStatus.Starting or SessionStatus.Working or SessionStatus.Waiting;
        }
        return true;
    }

    // Штаб-фича на стадии Wave (R-C2C3): есть чат-штаб с привязкой к эпику
    // (TeamImplement.FeatureId) и открытая волна — есть step не Done (правило 5 проекции
    // стадии). Точную стадию (открытые карточки, интервью, планирование) гард считать не
    // может — швы стадии живут в Main; её перепроверяет движок (TeamWaveService.AlarmTickAsync).
    private static bool IsHeadquartersWave(TaskItem epic, List<TaskItem> featureTasks, ISessionDirectory sessions) =>
        sessions.GetAll().Any(s => s.TeamImplement?.FeatureId == epic.Id)
        && featureTasks.Any(t => t.Role == TaskRoles.Step && t.Status != TaskItemStatus.Done);

    // Активность фичи: максимум из At записей журнала фичи и UpdatedAt ключевого чата.
    private static DateTime? LastActivity(string ownerId, string featureId,
        FeatureJournalStore journal, Session keySession)
    {
        DateTime? last = keySession.UpdatedAt;
        foreach (var e in journal.Read(ownerId, featureId).Entries)
            if (last is null || e.At > last) last = e.At;
        return last;
    }

    // Снимок сессий владельца — та же форма, что у FeatureChatDoor.Snapshot (формула Busy).
    // Ожидание по маркеру `<waiting>` (WaitingSince/WaitingReason из Session.WorkLoop) —
    // ADR-043 §4: будильник читает срок пробуждения отсюда (применение — C2C3).
    private static List<FeatureIndexSession> Snapshot(ISessionDirectory sessions, string ownerId) =>
        sessions.GetAll()
            .Where(s => sessions.ResolveOwnerId(s) == ownerId)
            .Select(s => new FeatureIndexSession(s.Id, s.TaskId, s.ProjectId, s.IsArchived, s.Model, s.PersonaId,
                s.Status is SessionStatus.Starting or SessionStatus.Working or SessionStatus.Waiting,
                s.WorkLoop?.WaitingSince, s.WorkLoop?.WaitingReason))
            .ToList();

    // S2: правило решения отложенных докладов — общий хвост всех групп причин (та же
    // формулировка, что у карточки снятия паузы: TaskExecutionService.ReportsPart).
    private const string ReportsRuleTail =
        ". По каждому прими решение по правилам доклада шага фичи: следующий шаг фичи " +
        "действием трекера или решение за человеком — awaitingHuman на эпике.";

    // S2: строки названных отложенных докладов — по одной на группу причин. Текст про паузу
    // («Доклады за паузу без реакции») остаётся только для feature_paused; сдачи, ждавшие
    // решения человека (awaiting_human — пометку поставила сверка карточек сдачи, S2),
    // получают свою строку.
    private static IEnumerable<string> ReportLines(IReadOnlyList<ReportReactionTake> taken)
    {
        foreach (var group in taken.GroupBy(t => t.Reason))
        {
            var named = string.Join(", ", group.Select(t => $"«{t.Task.Title}» (id: {t.Task.Id})"));
            yield return group.Key == DelegatorReportReasonCodes.AwaitingHuman
                ? "\n\nСдачи, ждавшие решения человека: " + named + ReportsRuleTail
                : "\n\nДоклады за паузу без реакции: " + named + ReportsRuleTail;
        }
    }

    private string BuildCardText(DateTime now, TaskItem epic, List<TaskItem> featureTasks,
        DateTime lastActivity, List<FeatureIndexSession> snapshot)
    {
        var idleMin = (int)(now - lastActivity).TotalMinutes;
        var sb = new StringBuilder();
        sb.Append("Фича «").Append(epic.Title).Append("» простаивает: без активности ").
            Append(idleMin).Append(" мин.");

        // Шаги в todo (stepRef — название, до 8), в порядке карточки на доске.
        var todoSteps = featureTasks
            .Where(t => t.Status == TaskItemStatus.Todo
                && t.Role is TaskRoles.Step or TaskRoles.Rework
                && !string.IsNullOrWhiteSpace(t.StepRef))
            .OrderBy(t => t.Order)
            .ThenBy(t => t.StepRef, StringComparer.Ordinal)
            .ToList();
        if (todoSteps.Count > 0)
            sb.Append("\nШаги в todo: ").Append(string.Join("; ",
                todoSteps.Take(8).Select(t => $"{t.StepRef} — {t.Title}")));

        // Сверка трекера: reported_open и dead_verdict — как есть, без своего вывода.
        // Тот же проход, что у FeatureProjector: учёт шагов → сверка.
        var accounting = FeatureStepAccounting.Build(
            featureTasks.Where(t => t.Role is TaskRoles.Step or TaskRoles.Rework).ToList(),
            featureTasks.Where(t => t.Role is TaskRoles.Review or TaskRoles.Qa or TaskRoles.Final).ToList(),
            featureTasks.Where(t => t.Role == TaskRoles.Plan).ToList(),
            now, snapshot,
            featureTasks.Where(t => t.Role == TaskRoles.Merge).ToList(),
            epic.BaselineSteps);
        var findings = FeatureTracker.Build(epic, featureTasks, accounting, now, snapshot)
            .Where(i => i.Kind is FeatureTracker.ReportedOpen or FeatureTracker.DeadVerdict)
            .ToList();
        if (findings.Count > 0)
        {
            // S3: git зовётся ТОЛЬКО при находке reported_open (не на каждую задачу тика).
            var git = findings.Any(i => i.Kind == FeatureTracker.ReportedOpen)
                ? Git ?? services.GetService(typeof(IWorktreeCommitReader)) as IWorktreeCommitReader
                : null;
            sb.Append("\nНаходки: ").Append(string.Join("; ",
                findings.Select(i => DescribeFinding(i, featureTasks, CommitHint(i, featureTasks, git)))));
        }

        sb.Append("\nСледующий: ").Append(NextStepText(todoSteps, accounting));
        sb.Append("\nПоставь следующий шаг (tasks_create / tasks_run_executor) или переведи фичу в ").
            Append("«ждёт человека» с причиной (tasks_update эпика, awaitingHuman).");
        return sb.ToString();
    }

    private static string DescribeFinding(FeatureTrackerIssue issue, List<TaskItem> featureTasks,
        string? commitHint)
    {
        var task = issue.TaskId is not null
            ? featureTasks.FirstOrDefault(t => t.Id == issue.TaskId)
            : null;
        var title = task?.Title ?? issue.TaskId ?? issue.StepRef ?? "?";
        var text = issue.StepRef is not null
            ? $"{issue.Kind}: «{title}» ({issue.StepRef})"
            : $"{issue.Kind}: «{title}»";
        return commitHint is null ? text : $"{text} — {commitHint}";
    }

    // S3: подсказка «коммит есть, сдачи нет» (разрез ccd87797 §4): у находки reported_open в
    // дереве задачи есть коммит с трейлером CCS-Task — работа закоммичена, но не сдана. Только
    // диагностика: Done по git не ставим, досье сдачей не считаем, исполнителя не перезапускаем.
    // Шов вернул null/пусто, дерева нет или шов бросил — подсказки нет, тик не падает.
    private static string? CommitHint(FeatureTrackerIssue issue, List<TaskItem> featureTasks,
        IWorktreeCommitReader? git)
    {
        if (git is null || issue.Kind != FeatureTracker.ReportedOpen || issue.TaskId is not { } taskId)
            return null;
        var task = featureTasks.FirstOrDefault(t => t.Id == taskId);
        if (task?.WorktreePath is not { Length: > 0 } path) return null;
        try
        {
            var commits = git.CommitsWithTaskTrailer(path, taskId, 1);
            if (commits is null || commits.Count == 0) return null;
            var sha = commits[^1].Sha; // порядок от старого к новому — берём самый свежий
            if (sha.Length < 7) return null;
            return $"есть коммит {sha[..7]} с CCS-Task этой задачи — проверь работу и закрой задачу вручную (tasks_complete) или перезапусти исполнителя";
        }
        catch
        {
            return null;
        }
    }

    // Что предлагается следующим: первый todo-шаг по порядку, у которого все шаги из строки
    // «После:» ЕГО СОБСТВЕННОГО описания приняты. Источник — описание шага, не эпика (вердикт
    // R-В2-W1, Major 2): в трекере «После:» живёт в карточке шага, в описании эпика строки нет.
    // Строки нет или не разобралась — шаг не кандидат; кандидатов нет — «следующий шаг не
    // определён».
    private static string NextStepText(List<TaskItem> todoSteps,
        FeatureStepAccounting.Result accounting)
    {
        foreach (var t in todoSteps)
        {
            var afterRefs = ParseAfterLine(t.Description);
            if (afterRefs is null) continue;
            if (afterRefs.All(r => IsAccepted(accounting, r)))
                return $"{t.StepRef} — {t.Title}";
        }
        return "следующий шаг не определён";
    }

    // Шаг принят: цепочка его stepRef с исходом accepted (FeatureStepChain.Outcome).
    private const string ChainAccepted = "accepted";

    private static bool IsAccepted(FeatureStepAccounting.Result accounting, string stepRef) =>
        accounting.Chains.Any(c => FeatureStepAccounting.StepKeyComparer.Equals(c.StepRef, stepRef)
            && c.Outcome == ChainAccepted);

    // Разбор строки «После:» описания: stepRefs через запятую или точку с запятой.
    // Строки нет или список пуст — null (не разобралась).
    internal static List<string>? ParseAfterLine(string? description)
    {
        if (string.IsNullOrWhiteSpace(description)) return null;
        foreach (var rawLine in description.Split('\n'))
        {
            var line = rawLine.Trim();
            if (!line.StartsWith("После:", StringComparison.Ordinal)) continue;
            var refs = line["После:".Length..]
                .Split([',', ';'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
                .Distinct(FeatureStepAccounting.StepKeyComparer)
                .ToList();
            return refs.Count == 0 ? null : refs;
        }
        return null;
    }
}

// Состояние сторожа по владельцу: последнее напоминание по фиче, счётчик безрезультатных,
// окно потолка (моменты отправки за последние 60 минут), признак «эскалировано».
internal sealed class FeatureWatchOwnerState
{
    public Dictionary<string, DateTime> LastNudged { get; set; } = new(StringComparer.Ordinal);
    public Dictionary<string, int> Unproductive { get; set; } = new(StringComparer.Ordinal);
    // В2-W2: признак «эскалировано, ждём человека» по фиче — id карточки и момент эскалации
    // (граница окна гашения по факту). Старые файлы состояния без этого поля десериализуются
    // с инициализатором (поле в JSON отсутствует — свойство не трогается).
    public Dictionary<string, FeatureEscalatedInfo> Escalated { get; set; } = new(StringComparer.Ordinal);
    public List<DateTime> SentAt { get; set; } = [];
    // ADR-043 §4 (шаг A3): бюджет пробуждений по фиче — сколько пробуждений (доставленных
    // напоминаний, реакций, движка и эскалаций) фича израсходовала. Старые файлы состояния без
    // этого поля десериализуются с инициализатором (поле в JSON отсутствует — свойство не трогается).
    // Потолок — MaxWakesPerIteration (гейт до шагов тика); сброс — только человеком («Продолжить»,
    // HandleAsync); автосброса нет — при движении фичи счётчик стоит (ADR-043 §4).
    public Dictionary<string, int> WakesUsed { get; set; } = new(StringComparer.Ordinal);
    // ADR-043 §4 (поправка 2026-12-12, решение 12.12): серия пробуждений штабной фичи БЕЗ
    // продвижения задач. У штабной фичи (чат с TeamImplement.FeatureId == epic.Id) накопительный
    // потолок WakesUsed заменён этой серией: MaxWakesPerIteration — её длина; сброс — продвижением
    // задач (журнал created/status/waiting/verdict с момента последнего пробуждения, ПЕРЕД проверкой
    // порога) и кнопкой «Продолжить». Старые файлы состояния без поля десериализуются
    // инициализатором: серия стартует с нуля, накопительный счётчик старт новой серии не блокирует.
    public Dictionary<string, int> WakesSinceProgress { get; set; } = new(StringComparer.Ordinal);
}

// Признак «эскалировано, ждём человека» по фиче (В2-W2): id карточки FeatureStalled и момент
// эскалации — граница окна «изменение задач фичи по правилу Ф1» для гашения по факту.
internal sealed record FeatureEscalatedInfo(string EscalationId, DateTime At);

// Состояние сторожа на диске: data/feature-watch/{ownerId}.json. Запись через временный файл +
// File.Move(overwrite) под per-owner замком (тот же замок, что у тика: тик идёт по одному).
// Битый файл → лог, старт с пустого состояния, без исключения. Путь — только через SafePath.Join
// (инвариант FileService.SafeJoin); id владельца — по белому списку, как у FeatureJournalStore.
internal sealed class FeatureWatchStateStore
{
    private static readonly Regex IdPattern = new(@"^[A-Za-z0-9_-]{1,128}$", RegexOptions.Compiled);

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    private readonly string _dir;
    private readonly ILogger? _log;

    // Замок на владельца: сериализует чтение-изменение-запись файла владельца.
    private readonly ConcurrentDictionary<string, object> _locks = new();

    // Тестовый шов: подмена File.Move (обрванная запись — прежний файл цел).
    internal Action<string, string>? MoveFile;

    public FeatureWatchStateStore(IConfiguration config, ILogger? log = null)
        : this(ResolveDir(config), log) { }

    // Прямой конструктор для тестов: произвольная папка.
    public FeatureWatchStateStore(string dir, ILogger? log = null)
    {
        _dir = dir;
        _log = log;
    }

    private static string ResolveDir(IConfiguration config)
    {
        var dataPath = config["DataPath"]
            ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json");
        return Path.Combine(Path.GetDirectoryName(dataPath)!, "feature-watch");
    }

    public FeatureWatchOwnerState Load(string ownerId)
    {
        try
        {
            if (!IsValidId(ownerId)) return new();
            var path = GetPath(ownerId);
            if (!File.Exists(path)) return new();
            return JsonSerializer.Deserialize<FeatureWatchOwnerState>(File.ReadAllText(path), JsonOpts) ?? new();
        }
        catch (Exception ex)
        {
            // Битый файл — лог и старт с пустого состояния, без исключения наружу.
            _log?.LogWarning(ex, "FeatureWatch: файл состояния {Owner} битый — старт с пустого", ownerId);
            return new();
        }
    }

    public void Save(string ownerId, FeatureWatchOwnerState state)
    {
        if (!IsValidId(ownerId)) return;
        var lockObj = _locks.GetOrAdd(ownerId, _ => new object());
        lock (lockObj)
        {
            var path = GetPath(ownerId);
            var tmp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(path)!);
                File.WriteAllText(tmp, JsonSerializer.Serialize(state, JsonOpts));
                (MoveFile ?? ((from, to) => File.Move(from, to, true)))(tmp, path);
            }
            catch (Exception ex)
            {
                // Сбой записи: прежний файл цел (писали во временный), лог и дальше.
                _log?.LogWarning(ex, "FeatureWatch: не удалось сохранить состояние {Owner}", ownerId);
                try { File.Delete(tmp); } catch { /* временный файл оставим на подметку */ }
            }
        }
    }

    private string GetPath(string ownerId) => SafePath.Join(_dir, $"{ownerId}.json");

    private static bool IsValidId(string id) =>
        !string.IsNullOrEmpty(id) && IdPattern.IsMatch(id);
}
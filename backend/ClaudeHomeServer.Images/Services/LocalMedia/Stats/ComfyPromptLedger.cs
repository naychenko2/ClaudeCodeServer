using System.Collections.Concurrent;
using ClaudeHomeServer.Services.Media;

namespace ClaudeHomeServer.Services.Images.LocalMedia;

// Запись реестра прогонов ComfyUI: кто поставил (Origin — шаг 6), оценка времени (EtaSeconds),
// детали (Details — модель/промпт/параметры, шаг 2), когда встал в очередь (EnqueuedAt), когда
// начался (StartedAt) и чем закончился (Outcome, RunSeconds, CompletedAt). Словари реестра —
// ConcurrentDictionary; порядок «started → finished» для журнала держит замок Gate/IsFinished
// (MarkStarted и Complete берут его на одной записи), StartedAt ставится один раз Interlocked-меткой
public sealed class ComfyPromptRecord
{
    public string PromptId { get; }
    public LocalJobOrigin? Origin { get; }
    public int? EtaSeconds { get; }
    public LocalRunDetails? Details { get; }
    public DateTimeOffset EnqueuedAt { get; }
    public DateTimeOffset? StartedAt { get; internal set; }
    // completed | failed | cancelled
    public string? Outcome { get; internal set; }
    public int? RunSeconds { get; internal set; }
    public DateTimeOffset? CompletedAt { get; internal set; }

    // Замок порядка «started → finished» для журнала (MarkStarted/Complete)
    internal object Gate { get; } = new();
    internal bool IsFinished { get; set; }

    private int _startedMarked;
    // Пометка старта одним наблюдателем: Interlocked-метка — параллельные MarkStarted на одну
    // запись ставят StartedAt ровно один раз и пишут один Started в журнал
    internal bool TryMarkStarted(DateTimeOffset now)
    {
        if (Interlocked.Exchange(ref _startedMarked, 1) == 1) return false;
        StartedAt = now;
        return true;
    }

    internal ComfyPromptRecord(string promptId, LocalJobOrigin? origin, int? etaSeconds, LocalRunDetails? details,
        DateTimeOffset enqueuedAt)
    {
        PromptId = promptId;
        Origin = origin;
        EtaSeconds = etaSeconds;
        Details = details;
        EnqueuedAt = enqueuedAt;
    }
}

// Единый реестр prompt_id ComfyUI → происхождение/ETA/исход (в памяти): «чей этот прогон».
// Покрывает и прямые local_* (они ещё и в LocalMediaJobStore), и прогоны редакторов (картинки/
// звук/видео), которых в сторе нет. ComfyProgressTracker берёт из него «наш ли это prompt_id».
// Кольцо завершённых (Recent) хранит записи не старше RecentWindow: статистика смотрит свежее,
// а память не растёт без конца. Журнал истории (ComfyRunHistory, шаг 2) — единственный, кого
// реестр вызывает: Register → enqueued, MarkStarted → started, Complete → finished
public sealed class ComfyPromptLedger(TimeProvider? time = null, ComfyRunHistory? history = null)
{
    // Кольцо завершённых: не старше этого
    public static readonly TimeSpan RecentWindow = TimeSpan.FromHours(1);

    private readonly ConcurrentDictionary<string, ComfyPromptRecord> _active = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, ComfyPromptRecord> _recent = new(StringComparer.Ordinal);
    private readonly TimeProvider _time = time ?? TimeProvider.System;
    private readonly ComfyRunHistory? _history = history;

    // Постановка прогона: запись с EnqueuedAt. Повторная регистрация того же prompt_id
    // идемпотентна (существующая запись не затирается); повторная постановка после завершения
    // (запись уже в _recent) не теряет Origin: новый null при старом заданном — держим старый.
    // details — детали для журнала (модель/промпт/параметры); null — не знаем.
    // Enqueued пишется только когда запись ДЕЙСТВИТЕЛЬНО новая: две точки регистрации одного
    // prompt_id не дают дубля строки журнала (дефект e304afb1 — на прогон шлюза приходило две
    // записи). Завершённая запись в _recent повторной постановкой возвращается в активные — это
    // новый прогон, его enqueued нужен.
    public void Register(string promptId, LocalJobOrigin? origin, int? etaSeconds, LocalRunDetails? details = null)
    {
        if (string.IsNullOrEmpty(promptId)) return;
        // Origin восстанавливаем и из активных, и из кольца: повторная регистрация без origin
        // для задачи шлюза не должна обойти гашение промпта ниже. Два независимых шага: активная
        // запись без Origin не отменяет фолбэк в кольцо
        if (origin is null && _active.TryGetValue(promptId, out var active) && active.Origin is { } activeOrigin)
            origin = activeOrigin;
        if (origin is null && _recent.TryGetValue(promptId, out var recent) && recent.Origin is { } oldOrigin)
            origin = oldOrigin;
        // Промпт площадки в реестр и журнал не пишется (ADR-044 §5): у задач шлюза
        // (Source = media-gateway) контент площадки у нас не хранится. Гасим здесь, одной
        // точкой, — для любого адаптера, пишущего в реестр (comfy-шов, адаптер шлюза, видео, звук);
        // модель и параметры остаются
        if (origin?.Source == LocalJobOrigin.SourceMediaGateway && details is not null)
            details = new LocalRunDetails(details.Model, "", details.Params);
        // GetOrAdd, а не AddOrUpdate: сравнение ссылок говорит, чья запись легла в словарь.
        // Проигравшая гонку заявка (ReferenceEquals false) журнал не трогает
        var created = new ComfyPromptRecord(promptId, origin, etaSeconds, details, _time.GetUtcNow());
        var record = _active.GetOrAdd(promptId, created);
        if (!ReferenceEquals(record, created)) return;
        // Новый прогон того же prompt_id — старое завершение не в счёт
        _recent.TryRemove(promptId, out _);
        _history?.Enqueued(promptId, origin, details);
    }

    // Прогон начался (первое наблюдение running). Атомарность «проверил-записал» для StartedAt
    // даёт Interlocked-метка записи, а не фабрика словаря: AddOrUpdate со throw из add-фабрики
    // падал на гонке с Complete (дефект 2c8ff01a) — параллельные poll'ы шлюза (Running и
    // Completed на одну задачу), Complete успел перенести запись в кольцо между ContainsKey
    // и AddOrUpdate → InvalidOperationException → 500 на POST /api/media-gw/v1/jobs.
    // Запись исчезла — старт уже учтён журналом
    // (Complete пишет finished): no-op, а не сбой. Неизвестный id — no-op, как раньше.
    // Повторный вызов время не двигает, Started в журнал пишется один раз (метка)
    public void MarkStarted(string promptId)
    {
        if (!_active.TryGetValue(promptId, out var record)) return;
        // Под замком записи вместе с Complete: «started» не может лечь в журнал ПОСЛЕ «finished»
        // (инвариант: started не позже finished). Запись уже завершена — старт задним числом не ставим
        lock (record.Gate)
        {
            if (record.IsFinished) return;
            if (record.TryMarkStarted(_time.GetUtcNow()))
                _history?.Started(promptId, record.Origin);
        }
    }

    // Перенос в кольцо завершённых; кольцо хранит записи не старше RecentWindow.
    // error — текст сбоя ComfyUI (недоверенный, обрезанный журналом); null — не failed.
    // Обязателен (без дефолта), чтобы компилятор поймал точку, забывшую передать ошибку
    public void Complete(string promptId, string outcome, int? runSeconds, string? error)
    {
        if (_active.TryRemove(promptId, out var record))
        {
            lock (record.Gate)
            {
                record.Outcome = NormalizeOutcome(outcome);
                record.RunSeconds = runSeconds;
                record.CompletedAt = _time.GetUtcNow();
                record.IsFinished = true;
                _recent[promptId] = record;
                _history?.Finished(promptId, record.Origin, record.Outcome, runSeconds, error);
            }
            Prune();
        }
    }

    // Исход прогона: completed | failed | cancelled | interrupted, иначе failed (защита от мусора).
    // interrupted — был enqueued, finished нет, после рестарта prompt_id не найден (MaxNullHistoryTicks)
    private static string NormalizeOutcome(string? outcome) =>
        outcome is "completed" or "failed" or "cancelled" or "interrupted" ? outcome : "failed";

    // Активна и известна: трекер копит шаги только для таких prompt_id
    public bool Contains(string promptId) => _active.ContainsKey(promptId);

    // Есть хотя бы один активный прогон: слушатель прогресса держит сокет, пока есть кому слушать.
    // bool по _active, без аллокаций (Count у ConcurrentDictionary — O(1))
    public bool HasActive() => _active.Count > 0;

    // Запись (активная или из кольца); null — не знаем
    public bool TryGet(string promptId, out ComfyPromptRecord? record)
    {
        if (_active.TryGetValue(promptId, out record)) return true;
        return _recent.TryGetValue(promptId, out record);
    }

    // Активные прогоны, новые сверху
    public IReadOnlyList<ComfyPromptRecord> Active() =>
        _active.Values.OrderByDescending(r => r.EnqueuedAt).ToList();

    // Кольцо завершённых (не старше RecentWindow), новые сверху
    public IReadOnlyList<ComfyPromptRecord> Recent()
    {
        Prune();
        return _recent.Values.OrderByDescending(r => r.CompletedAt ?? r.EnqueuedAt).ToList();
    }

    // Чистка кольца: записи старше RecentWindow (по CompletedAt, а её нет — по EnqueuedAt)
    public void Prune()
    {
        var now = _time.GetUtcNow();
        foreach (var (id, record) in _recent)
        {
            var anchor = record.CompletedAt ?? record.EnqueuedAt;
            if (now - anchor > RecentWindow) _recent.TryRemove(id, out _);
        }
    }
}

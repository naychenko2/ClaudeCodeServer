using ClaudeHomeServer.Services.ImageEditor;

namespace ClaudeHomeServer.Services.MediaGateway;

/// <summary>
/// In-memory-состояние медиа-шлюза v1 (ADR-044): реестр задач (id шлюза → ticket ComfyUI)
/// и живость стенда. На диск ничего не пишется: задачи v1 живут до рестарта процесса,
/// после рестарта старый id даёт 404.
///
/// Промпты и результаты не хранятся: результат читается из шва (ILocalImageMedia.PollAsync),
/// реестр помнит только соответствие «id задачи шлюза → ticket», инсталляцию-владелицу
/// и последнее известное состояние. Единственный писатель — контроллер шлюза (синглтон);
/// весь доступ под замком. Поля задачи пишутся один раз (init) либо атомарно
/// (string-ссылка и enum), поэтому выдача ссылки наружу без копии безопасна.
/// </summary>
public sealed class MediaGatewayJobRegistry
{
    /// <summary>
    /// Задача шлюза: свой id, не prompt_id ComfyUI. GUID, а не счётчик с нуля: счётчик при
    /// каждом старте процесса заново давал job-1, job-2 — совпадения с записями журнала
    /// local-media-history прошлого запуска, и читатель истории склеивал свежую задачу
    /// со старой записью (время enqueued/finished и исход наследовались, дефект К19).
    /// Для клиента id — непрозрачная строка (контракт v1), формат не фиксирован.
    /// </summary>
    public sealed class Job
    {
        public required string Id { get; init; }
        public required string InstallId { get; init; }
        public required string Op { get; init; }
        public required string? Model { get; init; }
        public required string Kind { get; init; }
        public int? EtaSeconds { get; init; }
        public DateTime CreatedAt { get; init; } = DateTime.UtcNow;

        /// <summary>ticket ComfyUI; выставляется после успешной постановки в очередь шва.</summary>
        public string? Ticket { get; set; }

        public LocalImageState State { get; set; } = LocalImageState.Queued;
    }

    private readonly object _lock = new();
    private readonly List<Job> _jobs = [];

    /// <summary>
    /// Живость стенда: момент, когда он в последний раз замечен лежавшим (null — жив).
    /// Available шва кешируется, поэтому момент падения шлюз считает сам.
    /// </summary>
    public DateTime? DownSince { get; private set; }

    /// <summary>Отмечает живость стенда на текущий момент; возвращает DownSince для снимка очереди.</summary>
    public DateTime? TrackDown(bool alive)
    {
        lock (_lock)
        {
            if (alive) DownSince = null;
            else DownSince ??= DateTime.UtcNow;
            return DownSince;
        }
    }

    public Job Add(string installId, string op, string? model, string kind, int? etaSeconds)
    {
        lock (_lock)
        {
            var job = new Job
            {
                Id = "job-" + Guid.NewGuid().ToString("N"),
                InstallId = installId,
                Op = op,
                Model = model,
                Kind = kind,
                EtaSeconds = etaSeconds,
            };
            _jobs.Add(job);
            return job;
        }
    }

    public void SetTicket(string id, string ticket)
    {
        lock (_lock)
        {
            var job = FindInternal(id);
            if (job is not null) job.Ticket = ticket;
        }
    }

    public void SetState(string id, LocalImageState state)
    {
        lock (_lock)
        {
            var job = FindInternal(id);
            if (job is not null) job.State = state;
        }
    }

    /// <summary>Своя задача или null: чужой id не подтверждаем — контроллер отвечает 404, не 403.</summary>
    public Job? Find(string id, string installId)
    {
        lock (_lock)
        {
            var job = FindInternal(id);
            return job is not null && job.InstallId == installId ? job : null;
        }
    }

    public bool Remove(string id, string installId)
    {
        lock (_lock)
        {
            var index = _jobs.FindIndex(j => j.Id == id && j.InstallId == installId);
            if (index < 0) return false;
            _jobs.RemoveAt(index);
            return true;
        }
    }

    /// <summary>Свои задачи, ещё стоящие в очереди (queued/running), — для подсчёта и позиций.</summary>
    public List<Job> OwnActive(string installId)
    {
        lock (_lock)
        {
            return _jobs
                .Where(j => j.InstallId == installId
                            && j.State is LocalImageState.Queued or LocalImageState.Running)
                .ToList();
        }
    }

    public int ActiveCount(string installId) => OwnActive(installId).Count;

    private Job? FindInternal(string id) => _jobs.FirstOrDefault(j => j.Id == id);
}
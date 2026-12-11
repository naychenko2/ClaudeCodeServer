using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Media;

namespace ClaudeHomeServer.Services.MediaGateway;

/// <summary>
/// In-memory-состояние медиа-шлюза v1 (ADR-044): реестр задач (id шлюза → ticket ComfyUI)
/// и живость стенда. На диск ничего не пишется: после рестарта процесса реестр пуст,
/// старый id даёт 404. Завершённые и забранные записи живут не до рестарта, а до
/// истечения TTL (<see cref="FinishedTtl"/>) и убираются по возрасту; идущие задачи
/// уборка не трогает — они ждут терминального состояния.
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

        /// <summary>
        /// Вид медиа задачи: image (шов ILocalImageMedia), video (ILocalVideoMedia) или
        /// audio (ILocalAudioMedia). Реестр общий, тикеты трёх швов несовместимы: опрос
        /// своей ветки идёт только по своим задачам, чужой вид по id не находится (404)
        /// и чужим швом не опрашивается.
        /// </summary>
        public required string MediaKind { get; init; }

        public int? EtaSeconds { get; init; }

        // Страховка на будущее: Add всегда проставляет CreatedAt часами реестра,
        // но инициализатор не даст будущему создателю Job забыть про него
        // и получить default(0001)
        public DateTime CreatedAt { get; init; } = DateTime.UtcNow;

        /// <summary>
        /// Момент первого терминального состояния (Completed/Failed); null — задача ещё идёт.
        /// От него отсчитывается TTL уборки: срок жизни завершённой записи, а не всей задачи
        /// (долгая очередь не должна съедать окно, в которое клиент забирает результат).
        /// </summary>
        public DateTime? FinishedAt { get; private set; }

        /// <summary>ticket ComfyUI; выставляется после успешной постановки в очередь шва.</summary>
        public string? Ticket { get; set; }

        // Состояние меняется только через ApplyState: терминальный момент фиксируется
        // в одном месте, и запись не может остаться без FinishedAt — её не убрал бы TTL
        public LocalImageState State { get; private set; } = LocalImageState.Queued;

        /// <summary>
        /// Путь смены состояния в прод-сборках единственный: зовёт реестр из SetState под
        /// замком. Выставляет состояние и фиксирует момент первого терминального состояния
        /// один раз. Прямая запись State в обход оставила бы завершённую запись без
        /// FinishedAt — уборка по TTL никогда её не забрала бы. Метод internal: IVT-сборки
        /// (тесты) могут звать его напрямую и без лока реестра — для них SetState не
        /// единственный путь.
        /// </summary>
        internal void ApplyState(LocalImageState state, DateTime nowUtc)
        {
            State = state;
            if (state is LocalImageState.Completed or LocalImageState.Failed)
                FinishedAt ??= nowUtc;
        }
    }

    /// <summary>
    /// Сколько живёт завершённая (Completed/Failed) запись реестра с момента терминального
    /// состояния, прежде чем её уберёт уборка по возрасту. Двое суток: клиенту площадки по
    /// контракту v1 (submit → poll → result с ретраями) этого хватает, чтобы забрать результат,
    /// а память процесса не растёт бесконечно от задач, которые никто не снял явным DELETE.
    /// Идущие (queued/running) задачи уборка не трогает: у них нет терминального момента.
    /// Отдельной настройки не заводим намеренно — срок продиктован контрактом, а не машиной стенда.
    /// </summary>
    public static readonly TimeSpan FinishedTtl = TimeSpan.FromDays(2);

    private readonly object _lock = new();
    private readonly List<Job> _jobs = [];

    // Часы уборки и меток: в тестах подменяются, в бою — системные (паттерн проекта,
    // как MediaHistoryIndex; параметр опционален, чтобы DI и `new` без аргументов работали)
    private readonly TimeProvider _time;

    public MediaGatewayJobRegistry(TimeProvider? time = null) => _time = time ?? TimeProvider.System;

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

    public Job Add(string installId, string op, string? model, string kind, int? etaSeconds,
        string mediaKind = MediaGatewayProtocol.MediaTypeImage)
    {
        lock (_lock)
        {
            PruneLocked();
            var job = new Job
            {
                Id = "job-" + Guid.NewGuid().ToString("N"),
                InstallId = installId,
                Op = op,
                Model = model,
                Kind = kind,
                MediaKind = mediaKind,
                EtaSeconds = etaSeconds,
                CreatedAt = _time.GetUtcNow().UtcDateTime,
            };
            _jobs.Add(job);
            return job;
        }
    }

    public void SetTicket(string id, string ticket)
    {
        lock (_lock)
        {
            PruneLocked();
            var job = FindInternal(id);
            if (job is not null) job.Ticket = ticket;
        }
    }

    public void SetState(string id, LocalImageState state)
    {
        lock (_lock)
        {
            PruneLocked();
            var job = FindInternal(id);
            if (job is null) return;
            // Терминальный момент фиксируется внутри ApplyState: от него идёт TTL уборки
            job.ApplyState(state, _time.GetUtcNow().UtcDateTime);
        }
    }

    /// <summary>Своя задача или null: чужой id не подтверждаем — контроллер отвечает 404, не 403.</summary>
    public Job? Find(string id, string installId)
    {
        lock (_lock)
        {
            PruneLocked();
            var job = FindInternal(id);
            return job is not null && job.InstallId == installId ? job : null;
        }
    }

    public bool Remove(string id, string installId)
    {
        lock (_lock)
        {
            PruneLocked();
            var index = _jobs.FindIndex(j => j.Id == id && j.InstallId == installId);
            if (index < 0) return false;
            _jobs.RemoveAt(index);
            return true;
        }
    }

    /// <summary>
    /// Свои задачи, ещё стоящие в очереди (queued/running), — для подсчёта и позиций.
    /// mediaKind сужает до задач одного шва (image/video/audio): тикеты трёх швов
    /// несовместимы, и опрос своей ветки не должен трогать чужие задачи. null — все виды.
    /// </summary>
    public List<Job> OwnActive(string installId, string? mediaKind = null)
    {
        lock (_lock)
        {
            PruneLocked();
            return _jobs
                .Where(j => j.InstallId == installId
                            && (mediaKind is null || j.MediaKind == mediaKind)
                            && j.State is LocalImageState.Queued or LocalImageState.Running)
                .ToList();
        }
    }

    /// <summary>Потолок очереди ключа общий для видов: картинки, видео и звук делят слот установки.</summary>
    public int ActiveCount(string installId) => OwnActive(installId).Count;

    /// <summary>
    /// Уборка по возрасту (под замком): убирает завершённые и забранные записи, чей возраст
    /// от терминального момента достиг <see cref="FinishedTtl"/>. Возраст ровно на границе
    /// срока — уже убираем (интервал [завершение, завершение + TTL)). Идущие записи
    /// (FinishedAt == null) не трогаются никогда. Зовётся из каждого метода, который трогает
    /// задачи, — отдельного таймера нет: реестр in-memory, уборка ленивая и бесплатная.
    /// </summary>
    private void PruneLocked()
    {
        var now = _time.GetUtcNow().UtcDateTime;
        _jobs.RemoveAll(j =>
            (j.State is LocalImageState.Completed or LocalImageState.Failed)
            && j.FinishedAt is { } finished
            && now - finished >= FinishedTtl);
    }

    private Job? FindInternal(string id) => _jobs.FirstOrDefault(j => j.Id == id);
}
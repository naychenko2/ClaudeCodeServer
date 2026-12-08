using System.Threading.Channels;

namespace ClaudeHomeServer.Services.Hygiene;

// Что произошло и в каком объёме разрешён проход (см. разрез §4):
//   StepClosed    — закрытие шага/доработки: только категория 1 (артефакты), дерево фичи НЕ сносим;
//   FeatureClosed — мерж/закрытие фичи: снос дерева эпика и шагов по общим гейтам;
//   TaskDeleted   — удаление задачи: освобождение аренды ревью, снос — по общим правилам ночью;
//   TaskClosed    — закрытие обычной задачи (S7, любая роль кроме feature/merge/step/rework):
//                   только категория 1 (артефакты), дерево задачи не сносим.
public enum HygieneTrigger { StepClosed, FeatureClosed, TaskDeleted, TaskClosed }

// Запрос в очередь гигиены. Несёт projectId и время — по ним фоновый цикл склеивает запросы
// и отбрасывает устаревшие. В запросе НЕТ ссылок на сервисы и никаких данных, требующих I/O.
public sealed record HygieneRequest(
    string ProjectId,
    string TaskId,
    HygieneTrigger Trigger,
    DateTime EnqueuedAtUtc);

// Очередь событийной уборки. Подписчик на TaskCompleted/TaskDeleted только кладёт запрос
// (Channel.TryWrite — без I/O, без await, без исключений наружу); исполняет фоновый цикл
// HygieneService.QueueLoopAsync. Склейка по проекту: из пачки берётся ПОСЛЕДНИЙ запрос каждого
// проекта; отложенный запуск — проход не раньше чем через Delay после последнего запроса;
// устаревшие (старше MaxAge на момент готовности) отбрасываются — ситуация уже изменилась,
// хвосты доберёт ночной проход.
//
// Очередь в памяти процесса (снимок и история — S2): рестарт сервера теряет накопленное,
// но ночное окно и порог диска переживут — это страховка, а не единственный путь уборки.
public sealed class HygieneQueue
{
    // Отложенный запуск: окно на откат и доработку после закрытия задачи (разрез §4).
    public static readonly TimeSpan Delay = TimeSpan.FromHours(2);
    // Запрос старше этого на момент готовности считается устаревшим и отбрасывается.
    // Заведомо БОЛЬШЕ Delay с запасом 1 ч: после отложенного запуска запрос уже выждал Delay,
    // а реальные часы и Task.Delay дают задержку 2ч + ε — при MaxAge == Delay (ревью
    // 10c3e306, major 1) фильтр устаревания отбрасывал ВЕСЬ батч и событийный проход
    // в бою не выполнялся никогда. Запрос, выждавший Delay, ещё актуален.
    public static readonly TimeSpan MaxAge = TimeSpan.FromHours(3);

    // Unbounded: подписчик не должен ждать и не может блокироваться (поток события TaskManager).
    // SingleReader: единственный читатель — фоновый цикл сервиса.
    private readonly Channel<HygieneRequest> _channel = Channel.CreateUnbounded<HygieneRequest>(
        new UnboundedChannelOptions { SingleReader = true });

    // Швы тестов: часы и ожидание задержки. В бою — реальные часы и Task.Delay.
    internal Func<DateTime> UtcNow { get; set; } = () => DateTime.UtcNow;
    internal Func<TimeSpan, CancellationToken, Task> WaitAsync { get; set; } =
        (ts, ct) => Task.Delay(ts, ct);

    // Сколько запросов принято (шов тестов: «в очередь уходит 1 запрос» — без потребления).
    internal int EnqueuedCount { get; private set; }

    // Объём прохода по триггеру (правила «шаг → кат. 1», «фича/merge → кат. 2–3 и 7»):
    // StepClosed/TaskClosed разрешают только очистку артефактов — дерево НЕ сносится;
    // FeatureClosed/TaskDeleted — полное решение планировщика (снос по гейтам возможен).
    public static HygieneAction? MaxActionFor(HygieneTrigger trigger) => trigger switch
    {
        HygieneTrigger.StepClosed or HygieneTrigger.TaskClosed => HygieneAction.CleanArtifacts,
        _ => null,
    };

    // Инфорсинг объёма: при заданном maxAction (закрытие шага/обычной задачи) решение-снос
    // понижается до очистки артефактов (или skip, если артефактов нет) — дерево не сносится.
    // Применяет исполнитель прохода к каждому решению-кандидату (подключение — после S2).
    public static HygieneDecision ClampDecision(HygieneDecision decision, HygieneAction? maxAction, bool hasArtifacts)
    {
        if (maxAction == HygieneAction.CleanArtifacts && decision.Action == HygieneAction.RemoveWorktree)
            return hasArtifacts
                ? new HygieneDecision(HygieneAction.CleanArtifacts, "объём по триггеру: только артефакты, дерево не сносим")
                : new HygieneDecision(HygieneAction.Skip, "объём по триггеру: артефактов нет");
        return decision;
    }

    // Вызывается из потока события: TryWrite — без I/O, без await, без исключений наружу.
    // Переполнение невозможно (unbounded), поэтому результат не проверяем.
    public void Enqueue(HygieneRequest request)
    {
        EnqueuedCount++;
        _channel.Writer.TryWrite(request);
    }

    // Забрать пачку готовых запросов. Ждёт первый запрос, вычитывает всё доступное, склеивает
    // по проекту (последний wins), ждёт отложенную задержку от самого позднего запроса пачки
    // и отбрасывает устаревшие. Пустой список — если канал закрыт (сервис останавливается).
    public async Task<IReadOnlyList<HygieneRequest>> TakeReadyAsync(CancellationToken ct)
    {
        if (!await _channel.Reader.WaitToReadAsync(ct)) return [];

        // Вычитываем всё доступное (что придёт во время ожидания задержки — в следующей пачке)
        var batch = new List<HygieneRequest>();
        while (_channel.Reader.TryRead(out var request)) batch.Add(request);
        if (batch.Count == 0) return [];

        // Склейка по проекту: из запросов одного проекта берём самый свежий
        var coalesced = batch
            .GroupBy(r => r.ProjectId, StringComparer.Ordinal)
            .Select(g => g.OrderByDescending(r => r.EnqueuedAtUtc).First())
            .ToList();

        // Отложенный запуск: ждём, пока готовым станет самый поздний запрос пачки
        var latest = coalesced.Max(r => r.EnqueuedAtUtc);
        var elapsed = UtcNow() - latest;
        if (elapsed < Delay) await WaitAsync(Delay - elapsed, ct);

        // Устаревшие отбрасываем: запрос, который пролежал дольше MaxAge, уже не актуален
        var now = UtcNow();
        return coalesced.Where(r => now - r.EnqueuedAtUtc <= MaxAge).ToList();
    }
}
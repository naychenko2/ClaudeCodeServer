using ClaudeHomeServer.Services.Hygiene;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services.Hygiene;

// Очередь событийной уборки (S3): склейка по проекту, отложенный запуск 2 ч, отбрасывание
// устаревших. Тест очереди не зависит от HygieneService — проверяется саму очередь.
// Мутация «не склеивать по проекту» (убрать GroupBy в TakeReadyAsync) краснит
// ТриЗапросаОдногоПроекта_ОдинЗапуск и СклейкаБерётПоследнийЗапрос.
public class HygieneQueueTests
{
    // Часы-заглушка: WaitAsync сдвигает фиктивные часы на запрошенную задержку — отложенные
    // 2 часа «проходят» мгновенно, тест не зависит от реального времени.
    private static (HygieneQueue Queue, Func<DateTime> Clock) MakeQueue()
    {
        var now = new DateTime(2026, 12, 7, 0, 0, 0, DateTimeKind.Utc);
        var queue = new HygieneQueue
        {
            UtcNow = () => now,
            WaitAsync = (ts, _) =>
            {
                now += ts;
                return Task.CompletedTask;
            },
        };
        return (queue, () => now);
    }

    [Fact]
    public async Task ТриЗапросаОдногоПроекта_ОдинЗапуск()
    {
        var (queue, clock) = MakeQueue();
        var t0 = clock();
        queue.Enqueue(new HygieneRequest("p1", "t1", HygieneTrigger.StepClosed, t0));
        queue.Enqueue(new HygieneRequest("p1", "t2", HygieneTrigger.StepClosed, t0));
        queue.Enqueue(new HygieneRequest("p1", "t3", HygieneTrigger.StepClosed, t0));

        var ready = await queue.TakeReadyAsync(CancellationToken.None);

        ready.Should().HaveCount(1, "склейка по проекту: три запроса одного проекта — один запуск");
        ready[0].ProjectId.Should().Be("p1");
    }

    [Fact]
    public async Task СклейкаБерётПоследнийЗапрос()
    {
        var (queue, clock) = MakeQueue();
        var t0 = clock();
        queue.Enqueue(new HygieneRequest("p1", "старый", HygieneTrigger.StepClosed, t0));
        queue.Enqueue(new HygieneRequest("p1", "средний", HygieneTrigger.StepClosed, t0.AddMinutes(30)));
        queue.Enqueue(new HygieneRequest("p1", "свежий", HygieneTrigger.StepClosed, t0.AddMinutes(60)));

        var ready = await queue.TakeReadyAsync(CancellationToken.None);

        ready.Should().ContainSingle();
        ready[0].TaskId.Should().Be("свежий", "из запросов одного проекта берётся самый свежий");
    }

    [Fact]
    public async Task ОтложенныйЗапуск_НеРаньшеДвухЧасов()
    {
        var (queue, clock) = MakeQueue();
        var t0 = clock();
        queue.Enqueue(new HygieneRequest("p1", "t1", HygieneTrigger.FeatureClosed, t0));

        var ready = await queue.TakeReadyAsync(CancellationToken.None);

        // WaitAsync сдвинул часы ровно на задержку: запрос стал готов через HygieneQueue.Delay
        (clock() - t0).Should().Be(HygieneQueue.Delay);
        ready.Should().ContainSingle();
    }

    [Fact]
    public async Task РазныеПроекты_НеСклеиваются()
    {
        var (queue, clock) = MakeQueue();
        var t0 = clock();
        queue.Enqueue(new HygieneRequest("p1", "t1", HygieneTrigger.StepClosed, t0));
        queue.Enqueue(new HygieneRequest("p2", "t2", HygieneTrigger.FeatureClosed, t0));

        var ready = await queue.TakeReadyAsync(CancellationToken.None);

        ready.Should().HaveCount(2, "запросы разных проектов не склеиваются — два запуска");
        ready.Select(r => r.ProjectId).Should().BeEquivalentTo(["p1", "p2"]);
    }

    [Fact]
    public async Task УстаревшийЗапрос_Отбрасывается()
    {
        var (queue, clock) = MakeQueue();
        // Запрос, который уже пролежал дольше MaxAge к моменту разбора (очередь копилась)
        var stale = clock() - HygieneQueue.MaxAge - TimeSpan.FromMinutes(1);
        queue.Enqueue(new HygieneRequest("p1", "t1", HygieneTrigger.StepClosed, stale));

        var ready = await queue.TakeReadyAsync(CancellationToken.None);

        ready.Should().BeEmpty("запрос старше MaxAge устарел — хвосты доберёт ночной проход");
    }

    // S3-д (ревью 10c3e306, major 1): реальные часы и Task.Delay дают задержку 2ч + ε.
    // При MaxAge == Delay фильтр устаревания отбрасывал ВЕСЬ батч — событийный проход
    // в бою не выполнялся никогда. Заглушка MakeQueue двигала часы ровно на ts и маскировала
    // дефект: здесь сдвиг на ts + 1 мс. Мутация «MaxAge обратно в 2 ч» краснит этот тест.
    [Fact]
    public async Task СдвигЧасовНаМиллисекунду_БатчНеПустой()
    {
        var now = new DateTime(2026, 12, 7, 0, 0, 0, DateTimeKind.Utc);
        var queue = new HygieneQueue
        {
            UtcNow = () => now,
            WaitAsync = (ts, _) =>
            {
                now += ts + TimeSpan.FromMilliseconds(1);
                return Task.CompletedTask;
            },
        };
        queue.Enqueue(new HygieneRequest("p1", "t1", HygieneTrigger.StepClosed, now));

        var ready = await queue.TakeReadyAsync(CancellationToken.None);

        ready.Should().ContainSingle("запрос, выждавший Delay, ещё актуален: MaxAge > Delay");
    }
}
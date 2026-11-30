using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Services.Sessions;

/// <summary>
/// Прод-путь interrupt-барьера (H2, доработка по ревью 3add7392): «Стоп» человека —
/// <see cref="TurnProcessHost.Interrupt"/> → <see cref="TurnProcessHost.RecordUserInterrupt"/> →
/// <see cref="SessionHistory.FlushAccumulatorSnapshot"/> → синхронный барьер
/// <see cref="TurnAccumulator.FlushPendingAsync"/>. Аккумулятор здесь не подменяется — тест
/// бьёт по прод-обвязке, ядро собрано тем же <see cref="SessionCoreTestHost"/> (AddSessionCore),
/// канал записи — фейк с гейтом: «запись началась» и «запись завершилась» наблюдаемы прямо,
/// без таймеров (conventions.md: время — через TCS, не через паузы).
/// Мутация «вернуть RecordUserInterrupt к отправке-без-ожидания» (fire-and-forget вместо
/// синхронного барьера) краснит тест: при закрытом гейте «Стоп» уже вернулся бы, хотя запись
/// ещё в полёте.
/// </summary>
public class TurnProcessHostInterruptBarrierTests : IDisposable
{
    private readonly string _tempDir;

    public TurnProcessHostInterruptBarrierTests() =>
        _tempDir = Path.Combine(Path.GetTempPath(), "h2_interrupt_" + Guid.NewGuid().ToString("N"));

    public void Dispose() => Helpers.TestFs.DeleteDirectoryResilient(_tempDir);

    // Фейк канала записи: сигнал WriteStarted — вход в SaveAsync (consumer на диске), сама
    // запись стоит на внешнем гейте до Release(). Тот же приём, что в SessionHistoryWriteQueueTests.
    private sealed class GatedHistoryService : ChatHistoryService
    {
        private readonly TaskCompletionSource<bool> _gate = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource<bool> _started = new(TaskCreationOptions.RunContinuationsAsynchronously);

        internal GatedHistoryService(string dataDir) : base(Cfg(dataDir)) { }
        internal void Release() => _gate.TrySetResult(true);
        internal Task WriteStarted => _started.Task;

        private static IConfiguration Cfg(string dataDir) => new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(dataDir, "projects.json"),
            }).Build();

        public override async Task SaveAsync(string claudeSessionId, List<StoredMessage> messages)
        {
            _started.TrySetResult(true);
            await _gate.Task;
            await base.SaveAsync(claudeSessionId, messages);
        }
    }

    // c1 (доработка H2): после «Стоп» history.json содержит отметку прерывания БЕЗ
    // дополнительного await — синхронный барьер не выпускает Interrupt, пока маркер не на
    // диске. Пока запись стоит на гейте: Interrupt не вернулся (в мутанте «отправка без
    // ожидания» — вернулся бы, хотя файла ещё нет); после освобождения — Interrupt завершён
    // и файл содержит StoredInterruptedMessage.
    [Fact]
    public async Task Стоп_МаркерНаДискеДоВозвратаInterrupt()
    {
        var svc = new GatedHistoryService(_tempDir);
        using var host = SessionCoreTestHost.Build(_tempDir, s => s.AddSingleton<ChatHistoryService>(svc));
        var projectDir = Directory.CreateDirectory(Path.Combine(_tempDir, "proj")).FullName;
        var project = host.Services.GetRequiredService<ProjectManager>()
            .Create("P", projectDir, "owner-id", "owner");
        var chat = await host.Manager.CreateAsync(project.Id, ClaudeMode.Auto);

        // Ход «в работе» без процесса — тот же случай зависшего чата: RecordUserInterrupt
        // (TurnProcessHost.cs:644) срабатывает и на нём, и на живом ходе.
        var entry = host.Services.GetRequiredService<SessionStore>().Sessions[chat.Id];
        entry.Info.Status = SessionStatus.Working;
        await host.Services.GetRequiredService<SessionHistory>().EnsureAccumulatorAsync(entry);
        entry.Accumulator!.OnUserMessage("задача", []);

        var historyPath = Path.Combine(_tempDir, "sessions", chat.Id, "history.json");
        var stop = Task.Run(() => host.Services.GetRequiredService<TurnProcessHost>().Interrupt(chat.Id));

        // consumer вошёл в запись маркера и стоит на гейте
        var started = await Task.WhenAny(svc.WriteStarted, Task.Delay(15_000));
        started.Should().BeSameAs(svc.WriteStarted, "запись маркера «Стоп» не началась");

        // Гейт закрыт, запись не завершена — «Стоп» обязан ещё держать поток.
        // В мутанте «отправка-без-ожидания» Interrupt вернулся бы до записи.
        stop.IsCompleted.Should().BeFalse("синхронный барьер H2 держит возврат «Стоп» до записи маркера");
        File.Exists(historyPath).Should().BeFalse("при закрытом гейте файла ещё нет");

        svc.Release();
        await stop; // запись доигралась — барьер выпустил «Стоп»

        var loaded = await svc.LoadAsync(chat.Id);
        loaded.Should().ContainSingle(m => m is StoredInterruptedMessage,
            "после возврата «Стоп» history.json содержит отметку прерывания (durable)");
    }

    // Фейк «сбойного диска»: каждая запись бросает, как отказ ФС (тот же приём, что
    // FailingHistoryService в SessionHistoryWriteQueueTests).
    private sealed class FailingHistoryService : ChatHistoryService
    {
        internal FailingHistoryService(string dataDir) : base(new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(dataDir, "projects.json"),
            }).Build())
        {
        }

        public override Task SaveAsync(string claudeSessionId, List<StoredMessage> messages) =>
            throw new IOException("диск отказался писать");
    }

    // Хвост H2 (ревью 3add7392 п.4): сбой диска в «Стоп» не возвращает ошибку человеку и
    // не теряет отметку: исключение барьера гасится логом (до H2 сбой был только строкой в
    // stderr), отметка остаётся в аккумуляторе — живая лента показывает её сразу, сбой
    // касается только durable-части. Мутация «вернуть FlushAccumulatorSnapshot к
    // GetResult() без try/catch» краснит тест: Interrupt бросает IOException в хаб.
    [Fact]
    public async Task Стоп_СбойДиска_НеОшибкаЧеловека_ОтметкаВАккумуляторе()
    {
        var svc = new FailingHistoryService(_tempDir);
        using var host = SessionCoreTestHost.Build(_tempDir, s => s.AddSingleton<ChatHistoryService>(svc));
        var projectDir = Directory.CreateDirectory(Path.Combine(_tempDir, "proj")).FullName;
        var project = host.Services.GetRequiredService<ProjectManager>()
            .Create("P", projectDir, "owner-id", "owner");
        var chat = await host.Manager.CreateAsync(project.Id, ClaudeMode.Auto);

        var entry = host.Services.GetRequiredService<SessionStore>().Sessions[chat.Id];
        entry.Info.Status = SessionStatus.Working;
        await host.Services.GetRequiredService<SessionHistory>().EnsureAccumulatorAsync(entry);
        entry.Accumulator!.OnUserMessage("задача", []);

        var stop = () => host.Services.GetRequiredService<TurnProcessHost>().Interrupt(chat.Id);
        stop.Should().NotThrow("сбой записи отметки не должен возвращаться человеку ошибкой «Стоп»");

        entry.Accumulator!.GetAll().Should().Contain(m => m is StoredInterruptedMessage,
            "отметка не теряется при сбое записи: она в аккумуляторе и в живой ленте");
    }
}

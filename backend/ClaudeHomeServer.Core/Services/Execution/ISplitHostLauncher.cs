namespace ClaudeHomeServer.Services.Execution;

// Шов пары контейнеров на сессию (OC-ISO, разрез §1.3): адаптер opencode-claude-agent
// (вертикаль Llm, OC-2B) держит только этот контракт, а реализация (SplitHostManager —
// менеджер пары, OC-2A) живёт в вертикали Execution. Шов нужен, потому что Llm ссылается
// только на контракты ClaudeHomeServer.Services.Execution из Core, а не на сборку Execution
// (сторож границ SubsystemBoundaryTests). Поток моста между заглушкой и слушателем пары
// (кадры SplitBridgeProtocol) потребитель шва не видит: для адаптера пара — обычный stdio.

/// <summary>
/// Запуск пары контейнеров на сессию. Реализация сверяет запуск с <see cref="SplitLaunchPolicy"/>
/// и собирает docker-аргументы с <see cref="SplitMountPolicy"/> до первого процесса: отказ —
/// <see cref="SplitHostRefusedException"/>, ноль запусков.
/// </summary>
public interface ISplitHostLauncher
{
    /// <summary>
    /// Поднимает пару контейнеров сессии (внутренний Claude и мост к наружной заглушке) и
    /// открывает его stdio. Ключ сессии — «владелец/сессия» (У13): пути, имена контейнеров
    /// и сокет не пересекаются между владельцами.
    /// </summary>
    Task<ISplitHostSession> StartAsync(SplitHostRequest request, CancellationToken cancellationToken = default);
}

/// <summary>Что запустить: владелец, ключ сессии и проверенные параметры внутреннего Claude.</summary>
public sealed record SplitHostRequest(string OwnerId, string SessionKey, SplitLaunchRequest Launch);

/// <summary>
/// Отказ запуска пары: текст готов для человека (формулировки отказов хода — в заявке
/// OC-1D владельцу слоя Llm). Отказ происходит до запуска процессов, а не посреди хода.
/// </summary>
public sealed class SplitHostRefusedException(string message) : Exception(message);

/// <summary>
/// Запущенная пара: потоки внутреннего Claude и его жизненный цикл. Жизнью владеет
/// потребитель: <see cref="DisposeAsync"/> (а также <see cref="StopAsync"/>) гасит оба
/// контейнера и сокет сессии (У14 — сироты не остаются после «Стоп», удаления чата
/// и смерти бэкенда). Обрыв канала гасит пару без резервного запуска (У12).
/// </summary>
public interface ISplitHostSession : IAsyncDisposable
{
    /// <summary>Ключ сессии («владелец/сессия»).</summary>
    string SessionKey { get; }

    /// <summary>stdin внутреннего Claude (поток stream-json).</summary>
    Stream Stdin { get; }

    /// <summary>stdout внутреннего Claude.</summary>
    Stream Stdout { get; }

    /// <summary>stderr внутреннего Claude.</summary>
    Stream Stderr { get; }

    /// <summary>Ждать выхода внутреннего процесса и вернуть его код выхода.</summary>
    Task<int> WaitExitAsync(CancellationToken cancellationToken = default);

    /// <summary>Погасить пару по причине (остановка хода, удаление чата, обрыв моста).</summary>
    Task StopAsync(string reason, CancellationToken cancellationToken = default);
}
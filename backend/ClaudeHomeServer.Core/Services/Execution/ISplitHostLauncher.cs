namespace ClaudeHomeServer.Services.Execution;

// Шов пары контейнеров на сессию (OC-ISO, разрез §1.3): адаптер opencode-claude-agent
// (вертикаль Llm, OC-2B) держит только этот контракт, а реализация (SplitHostManager —
// менеджер пары, OC-2A0) живёт в вертикали Execution. Шов нужен, потому что Llm ссылается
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
    ///
    /// Отмена во время запуска (<paramref name="cancellationToken"/>, RP-1 п.11): если
    /// отмена пришла до завершения подъёма, реализация обязана погасить уже поднятые
    /// контейнеры и сокет сессии и выбросить OperationCanceledException — полуребённой
    /// пары не остаётся и ключ сессии не занимает. Контракт исполняет SplitHostManager
    /// (OC-2A0); потребитель вправе считать отменённый StartAsync не запустившим сессию.
    /// </summary>
    Task<ISplitHostSession> StartAsync(SplitHostRequest request, CancellationToken cancellationToken = default);
}

/// <summary>
/// Что запустить: владелец, ключ сессии и проверенные параметры внутреннего Claude.
///
/// Формат ключей (RP-1 п.12, RP-1u п.7): <paramref name="OwnerId"/> — строгий один
/// сегмент пути: без «/» и «\», не «.» и не «..» (иначе per-owner-граница У13 не
/// определима: «a/../b» схлопнулось бы в «b», «owner/» — в «owner»);
/// <paramref name="SessionKey"/> — «владелец/сессия»: часть владельца — тот же строгий
/// один сегмент, часть сессии — идентификатор сессии чата в канонической UUID D-форме
/// (36 символов с дефисами, не Guid.Empty — тот же формат, что политика сверяет у
/// <c>--session-id</c>, SplitLaunchPolicy): из ключа строятся имя контейнера, сокет
/// сессии и пути маунтов, поэтому сессионная часть обязана быть безопасной для имени
/// файла. Имена контейнеров, сокет и пути маунтов строятся из ключа и не должны
/// пересекаться между владельцами. Формат проверяет при получении реализация
/// (SplitHostManager, OC-2A0); <see cref="SplitMountPolicy"/> независимо сверяет ownerId
/// ещё раз перед сборкой маунтов внутренней роли.
/// </summary>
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
///
/// Идемпотентность (RP-1 п.11): <see cref="StopAsync"/> и <see cref="DisposeAsync"/>
/// идемпотентны — повторные вызовы, вызовы параллельно друг с другом и вызовы после
/// уже вышедшего внутреннего процесса завершаются без исключения и без повторного
/// «убийства» контейнеров; после первого завершённого вызова пара погашена. Контракт
/// исполняет реализация (SplitHostManager, OC-2A0).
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

    /// <summary>
    /// Погасить пару по причине (остановка хода, удаление чата, обрыв моста). Идемпотентно
    /// (RP-1 п.11): повторные вызовы и вызовы после <see cref="IAsyncDisposable.DisposeAsync"/>
    /// безвредны — пара гарантированно погашена после первого завершённого вызова.
    /// </summary>
    Task StopAsync(string reason, CancellationToken cancellationToken = default);
}
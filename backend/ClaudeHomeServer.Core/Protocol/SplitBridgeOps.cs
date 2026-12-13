namespace ClaudeHomeServer.Protocol;

// Операции split-моста (OC-ISO, разрез §2.2 У4): мост перевозит только потоки stdio внутреннего
// Claude и ничего управляющего. Из наружной стороны (заглушка в наружном контейнере, ей командует
// OpenCode) входят ровно кадры stdin и EOF; stdout/stderr/exit/control — только из внутренней
// стороны. Перечень замкнут по образцу RelayOperations.All: сторож SplitBridgeGuardTests сверяет
// его с allow-list теста, новая операция без правки сторожа красит сборку.

/// <summary>
/// Сторона моста — отправитель кадра. Outer — наружный контейнер (заглушка claude, сторона
/// OpenCode, недоверенная): её вход в мост ограничен stdin. Inner — доверенная сторона, держащая
/// внутренний Claude (слушатель пары на хосте или брокер внутри внутреннего контейнера —
/// топология выбирается ревизией архива, разрез §2.1): только она возвращает вывод, код выхода
/// и служебные кадры.
/// </summary>
public enum SplitBridgeSide
{
    Outer,
    Inner,
}

/// <summary>
/// Операции split-моста — замкнутый перечень. Числа каналов те же, что у канала исполнения
/// (<see cref="SplitBridgeChannel"/>); строковые имена — для разбора кадров и журналов.
/// </summary>
public static class SplitBridgeOps
{
    /// <summary>Данные stdin внутреннего Claude (поток stream-json от OpenCode).</summary>
    public const string Stdin = "stdin";

    /// <summary>Конец ввода: OpenCode закрыл stdin сессии.</summary>
    public const string StdinEof = "stdin-eof";

    /// <summary>Вывод внутреннего Claude (stdout).</summary>
    public const string Stdout = "stdout";

    /// <summary>Вывод внутреннего Claude (stderr).</summary>
    public const string Stderr = "stderr";

    /// <summary>Код выхода внутреннего процесса — конец хода.</summary>
    public const string Exit = "exit";

    /// <summary>Служебный кадр (рукопожатие, состояние пары): изнутри — да, снаружи — нет.</summary>
    public const string Control = "control";

    public static readonly IReadOnlyList<string> All =
        [Stdin, StdinEof, Stdout, Stderr, Exit, Control];

    /// <summary>
    /// Операции, запрещённые наружной стороне: из неё пропущены ровно <see cref="Stdin"/> и
    /// <see cref="StdinEof"/>. Чужой <see cref="Exit"/> — ложное завершение хода и повод для
    /// резервного запуска (У12); <see cref="Control"/> — команда через мост (У4).
    /// </summary>
    private static readonly string[] OuterDenied = [Stdout, Stderr, Exit, Control];

    /// <summary>
    /// Годится ли операция <paramref name="op"/> от стороны <paramref name="side"/>. Незнакомая
    /// операция (нет в <see cref="All"/>) — отказ с любой стороны.
    /// </summary>
    public static bool IsAllowed(SplitBridgeSide side, string? op) =>
        op is not null && All.Contains(op) &&
        (side == SplitBridgeSide.Inner || !OuterDenied.Contains(op));
}
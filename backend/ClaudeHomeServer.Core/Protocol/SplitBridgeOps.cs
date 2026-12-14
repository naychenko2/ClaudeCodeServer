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

    // Перечни обёрнуты в Array.AsReadOnly (RP-1u п.2): публичное IReadOnlyList не должен
    // допускать приведение к string[] и мутацию общего состояния фильтра стороны
    public static readonly IReadOnlyList<string> All =
        Array.AsReadOnly(new[] { Stdin, StdinEof, Stdout, Stderr, Exit, Control });

    /// <summary>
    /// Операции, разрешённые наружной стороне: ровно stdin и его конец — единственное, что
    /// наружная сторона шлёт в мост. Публичны для сторожа (RP-1 п.10): каждая операция
    /// <see cref="All"/> явно отнесена к стороне — здесь либо в <see cref="OuterDenied"/>;
    /// операция без явной классификации наружной стороной по умолчанию не допускается.
    /// </summary>
    public static readonly IReadOnlyList<string> StdinOps = Array.AsReadOnly(new[] { Stdin, StdinEof });

    /// <summary>
    /// Операции, запрещённые наружной стороне: дополнение <see cref="StdinOps"/> в пределах
    /// <see cref="All"/>. Чужой <see cref="Exit"/> — ложное завершение хода и повод для
    /// резервного запуска (У12); <see cref="Control"/> — команда через мост (У4). Публичны
    /// для сторожа (RP-1 п.10): SplitBridgeGuardTests сверяет, что классификация покрывает
    /// весь перечень без пробелов и пересечений — новая операция без явного решения о
    /// стороне красит сборку.
    /// </summary>
    public static readonly IReadOnlyList<string> OuterDenied =
        Array.AsReadOnly(new[] { Stdout, Stderr, Exit, Control });

    /// <summary>
    /// Годится ли операция <paramref name="op"/> от стороны <paramref name="side"/>. Незнакомая
    /// операция (нет в <see cref="All"/>) — отказ с любой стороны. Наружная сторона — только
    /// <see cref="StdinOps"/> (default-deny): операция без явной классификации сама по себе
    /// наружу не открывается, её сторона решается явной правкой перечней.
    /// </summary>
    public static bool IsAllowed(SplitBridgeSide side, string? op) =>
        op is not null && All.Contains(op) &&
        (side == SplitBridgeSide.Inner || StdinOps.Contains(op));
}
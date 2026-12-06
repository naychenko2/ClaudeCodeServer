namespace ClaudeHomeServer.Models;

// Режим учёта веса токенов записи расхода: как считать «вес» строки при классификации
// и агрегации. Режим — строка «full|effective» (дефолт full); хранилище записей не меняется:
// режим влияет только на расчёт веса при чтении.
public enum SpendTokenMode
{
    // Полный вес: все токены записи, включая чтение кэша (историческая формула WeightOf).
    Full,
    // Эффективный вес: чтение кэша весит 0 — cache hit оплачивается ~10 % от полного
    // тарифа, а у Claude кэш — 96–99 % трафика, поэтому без него класс строки искажён.
    Effective,
}

// Строковые ключи режима и разбор: единая точка для параметров API и хранилища настроек.
public static class SpendTokenModes
{
    public const string Full = "full";
    public const string Effective = "effective";

    // Разбор строки режима. Неизвестное или пустое значение — не ошибка вызова, а дефолт:
    // TryParse вернёт false, а вызывающий считает вес по полному режиму (дефолт full).
    public static bool TryParse(string? mode, out SpendTokenMode parsed)
    {
        switch (mode)
        {
            case Full:
                parsed = SpendTokenMode.Full;
                return true;
            case Effective:
                parsed = SpendTokenMode.Effective;
                return true;
            default:
                parsed = SpendTokenMode.Full;
                return false;
        }
    }
}

// Компоненты токенов записи, спроецированные под режим учёта: в эффективном режиме
// чтение кэша обнуляется, сумма компонент всегда равна Total (контракт бюджетов).
public sealed record SpendTokenProjection(
    long Input,
    long Output,
    long CacheRead,
    long CacheCreation,
    long Total);

// Единая формула веса токенов: эффективные = вход + запись кэша + выход (чтение кэша весит 0).
// SpendCostTiers.WeightOf делегирует сюда полный режим — числа старых расчётов не меняются.
public static class SpendTokenWeight
{
    // Полный вес: все токены записи, включая чтение кэша.
    public static long Full(long input, long output, long cacheRead, long cacheCreation) =>
        input + output + cacheRead + cacheCreation;

    // Эффективный вес: чтение кэша весит 0.
    public static long Effective(long input, long output, long cacheCreation) =>
        input + output + cacheCreation;

    // Проекция компонентов под режим: в эффективном CacheRead=0 и Total = input+output+cacheCreation;
    // в полном компоненты без изменений. Сумма компонент всегда равна Total.
    // Отрицательные значения (сбой CLI даёт отрицательные токены) клампятся в 0 по каждой
    // компоненте на входе: эффективный вес никогда не превышает полный.
    public static SpendTokenProjection Project(SpendTokenMode mode, long input, long output,
        long cacheRead, long cacheCreation)
    {
        input = Math.Max(0, input);
        output = Math.Max(0, output);
        cacheRead = Math.Max(0, cacheRead);
        cacheCreation = Math.Max(0, cacheCreation);
        // Именованные аргументы: у Full и Effective разное число параметров, позиционный
        // вызов рядом легко спутать (третий аргумент — то cacheRead, то cacheCreation)
        return mode switch
        {
            SpendTokenMode.Effective => new SpendTokenProjection(input, output, 0, cacheCreation,
                Effective(input: input, output: output, cacheCreation: cacheCreation)),
            _ => new SpendTokenProjection(input, output, cacheRead, cacheCreation,
                Full(input: input, output: output, cacheRead: cacheRead, cacheCreation: cacheCreation)),
        };
    }

    // Вес по строковому ключу режима («full|effective»); неизвестный ключ — дефолт full.
    public static long Of(string? mode, long input, long output, long cacheRead, long cacheCreation) =>
        SpendTokenModes.TryParse(mode, out var parsed)
            ? Project(parsed, input, output, cacheRead, cacheCreation).Total
            : Full(input, output, cacheRead, cacheCreation);
}
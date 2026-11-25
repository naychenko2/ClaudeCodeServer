using Xunit;

namespace ClaudeHomeServer.Tests.Helpers;

// Пуск теста только на Unix: отказ обхода каталога здесь даётся правами (EACCES на opendir),
// на Windows такого механизма нет. Пропуск явный, с причиной: молчаливый return в xUnit v2/v3
// выглядит как passed и скрывает, что тест не выполнялся.
public sealed class UnixOnlyFactAttribute : FactAttribute
{
    public UnixOnlyFactAttribute()
    {
        if (OperatingSystem.IsWindows())
            Skip = "Отказ обхода каталога — правами Unix: на Windows механизма нет";
    }
}

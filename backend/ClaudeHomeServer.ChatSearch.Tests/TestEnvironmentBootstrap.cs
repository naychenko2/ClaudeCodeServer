using System.Runtime.CompilerServices;

namespace ClaudeHomeServer.Tests;

/// <summary>
/// Переводит процесс тестов ChatSearch в среду "Testing" до первого теста.
///
/// Зачем: TestEnvironmentGuard из TestKit — [ModuleInitializer], но исполняется при первом
/// запуске кода ИЗ TestKit, а не при загрузке зависимости как таковой. Тесты этой сборки
/// строят хост через TestWebApplicationFactory, но до первого обращения к TestKit среда
/// остаётся средой процесса — в CI ASPNETCORE_ENVIRONMENT не ставится вовсе → Production →
/// AddGatedHostedFrom регистрирует hosted-цикл ChatSearchIndexer; его стартовый reconcile
/// ставит в очередь живые сессии и ProcessWriteAsync перезаписывает прямо засеянные тестами
/// строки пустой историей (indexed_count=0). Тогда выдача тестов зависит от тика цикла, а шов
/// MarkInitialReconcileDoneForTests перестаёт быть единственным источником готовности.
///
/// Почему строки свои, а не вызов TestEnvironmentGuard: гарант в TestKit internal, и
/// InternalsVisibleTo ради него расширил бы затронутый тестовый периметр на все проекты,
/// ссылающиеся на TestKit. Здесь нужны ровно те же две переменные; ASP.NET Core читает их
/// при WebApplication.CreateBuilder — раньше любой строчки Program.cs.
/// </summary>
internal static class TestEnvironmentBootstrap
{
    [ModuleInitializer]
    internal static void SetTestingEnvironment()
    {
        // DOTNET_ENVIRONMENT сильнее ASPNETCORE_ENVIRONMENT у generic host — ставим обе,
        // как TestKit-гарант, чтобы среда была Testing при любой заданной на машине.
        Environment.SetEnvironmentVariable("DOTNET_ENVIRONMENT", "Testing");
        Environment.SetEnvironmentVariable("ASPNETCORE_ENVIRONMENT", "Testing");
    }
}

using System.Runtime.CompilerServices;
using ClaudeHomeServer.Tests.Helpers;

namespace ClaudeHomeServer.Tests;

/// <summary>
/// Включает TestKit-гарант среды до первого теста ЭТОЙ сборки.
///
/// Зачем: TestEnvironmentGuard — [ModuleInitializer] сборки TestKit, а модульный инициализатор
/// CLR исполняется не при загрузке сборки как зависимости: он исполняется, когда впервые
/// запускается код ИЗ этой сборки. Контроллерные тесты строят хост через TestWebApplicationFactory
/// (сборка TestKit.Host), и гарант обычно успевает сработать при этом обращении. Но шард меняет
/// состав testhost'а, и без гаранта среда процесса остаётся «как есть» — в CI ASPNETCORE_ENVIRONMENT
/// не ставится вовсе → Production → AddGatedHostedFrom регистрирует hosted-цикл ChatSearchIndexer;
/// его стартовый reconcile ставит в очередь живые сессии и ProcessWriteAsync перезаписывает прямо
/// засеянные тестами строки пустой историей (indexed_count=0). Тогда выдача тестов зависит от тика
/// цикла, а шов MarkInitialReconcileDoneForTests перестаёт быть единственным источником готовности.
///
/// Падения без этого файла мы не наблюдали (20/20 контроллерных тестов зелёные и в Production):
/// фабрика из TestKit.Host трогает код TestKit раньше. Это защита порядка на случай шарда, где
/// «спаситель» не попадётся, — как у Mcp.Tests (там падение воспроизвелось в CI run 41028084876).
///
/// Почему инициализатор здесь, а не в TestKit: он guaranteed для сборки, чьи тесты строят
/// хосты, — любой её код идёт после него. Здесь вызов, а не копия строк: единственный источник
/// истины по Testing-среде остаётся в TestEnvironmentGuard; допуск internal-гаранта адресный —
/// запись ClaudeHomeServer.ChatSearch.Tests в InternalsVisibleTo TestKit.csproj, а не расширение
/// на все проекты со ссылкой на TestKit.
/// </summary>
internal static class TestEnvironmentBootstrap
{
    [ModuleInitializer]
    internal static void EnableTestGuards() => TestEnvironmentGuard.SetTestingEnvironment();
}

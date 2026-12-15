using System.Reflection;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.OpenCode;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Сторож (минор C-D15-H6W #11): <see cref="ILlmSessionAdapter.LaunchSnapshotStale"/> —
/// DIM с умолчанием false: продуктовые адаптеры без снимка авторизации НЕ ограничивают
/// переиспользование тёплого процесса (инвариант D15-H6W: хост
/// TurnProcessHost.EnsureProcessCoreAsync пересоздаёт адаптер только по отметке
/// устаревшего снимка; снимок держит пилот opencode-v2 — отпечаток запечённых
/// MCP-записей HarnessSeriesMcp.AuthFingerprint).
///
/// Второе переопределение свойства молча поменяло бы семантику переиспользования
/// своего харнесса (хост стал бы пересоздавать адаптер на каждой сверке) — это
/// осознанное решение: тест заставляет принять его осознанно и обновить ожидаемый
/// набор в том же коммите.
///
/// Продуктовые адаптеры живут в сборке Llm (фабрика LlmSessionAdapterFactory и все
/// движки: ClaudeSession, FallbackLlmSessionAdapter, QwenSession, OpenCodeSession) —
/// скан по ней. Текущее состояние: переопределение ровно одно — OpenCodeSession.
/// </summary>
public class HarnessSnapshotStaleDimGuardTests
{
    [Fact]
    public void LaunchSnapshotStaleПереопределяетРовноОдинПродуктовыйАдаптер()
    {
        var adapterInterface = typeof(ILlmSessionAdapter);
        var concrete = ConcreteAdapterTypes(adapterInterface.Assembly);

        concrete.Should().NotBeEmpty("продуктовые адаптеры живут в сборке Llm");
        var overriders = concrete
            .Where(t => OverridesLaunchSnapshotStale(t, adapterInterface))
            .ToList();

        overriders.Should().Equal(new[] { typeof(OpenCodeSession) },
            "единственный держатель снимка запуска — пилот opencode-v2 (отпечаток запечённых "
            + "MCP-записей); второе переопределение LaunchSnapshotStale — осознанное решение, "
            + "обнови этот сторож в том же коммите");
    }

    private static List<Type> ConcreteAdapterTypes(Assembly assembly)
    {
        Type[] types;
        try
        {
            types = assembly.GetTypes();
        }
        catch (ReflectionTypeLoadException ex)
        {
            types = ex.Types.Where(t => t is not null).ToArray()!;
        }
        return types
            .Where(t => t is { IsClass: true, IsAbstract: false }
                && t.GetInterfaces().Contains(typeof(ILlmSessionAdapter)))
            .ToList();
    }

    // Карта интерфейса: у НЕпереопределённого DIM целевой метод — собственная дефолтная
    // реализация интерфейса (DeclaringType == интерфейс); у переопределения — геттер
    // самого типа. Имя члена карты — геттер свойства: «get_LaunchSnapshotStale».
    private static bool OverridesLaunchSnapshotStale(Type type, Type adapterInterface)
    {
        const string getterName = "get_" + nameof(ILlmSessionAdapter.LaunchSnapshotStale);
        var map = type.GetInterfaceMap(adapterInterface);
        for (var i = 0; i < map.InterfaceMethods.Length; i++)
        {
            if (map.InterfaceMethods[i].Name != getterName) continue;
            return map.TargetMethods[i].DeclaringType != adapterInterface;
        }
        return false;
    }
}
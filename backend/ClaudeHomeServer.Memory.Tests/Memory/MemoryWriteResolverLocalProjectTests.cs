using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Memory;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services.Memory;

// B5 (фича «Запрещённые провайдеры в локальных проектах»): ResolveAsync зовёт раннер
// с признаком localProject — по нему CheapTextRunner пропускает шаг запрещённого
// провайдера в цепочке. Фейк реализует 7-арговый RunAsync сам: дефолтное делегирование
// интерфейса ушло бы в 6-арговый без признака, и флаг потерялся бы по дороге.
public class MemoryWriteResolverLocalProjectTests
{
    private const string NewFact = "новый факт";
    private const string CandidateText = "соседний факт";

    // Перехватывающий раннер: фиксирует признак в 7-арговом RunAsync и отвечает
    // валидным ADD — решение резолвера детерминировано.
    private sealed class CapturingRunner : ICheapTextRunner
    {
        public List<bool> LocalProjects { get; } = [];

        public bool UsesLocal(string actionKey) => false;
        public bool HasFreeRoute(string actionKey) => true;
        public bool HasRoute(string actionKey) => true;
        public string DescribeRoute(string actionKey, string? fallbackModel) => "fake";

        public Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel = null,
            string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default) =>
            RunAsync(actionKey, prompt, fallbackModel, ownerId, jsonFormat, false, ct);

        public Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel, string? ownerId,
            object? jsonFormat, bool localProject, CancellationToken ct)
        {
            LocalProjects.Add(localProject);
            return Task.FromResult("{\"op\":\"ADD\"}");
        }

        public Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId = null,
            object? jsonFormat = null, CancellationToken ct = default) => Task.FromResult<string?>(null);

        // Не зовётся в этих тестах (резолвер идёт через 7-арговый RunAsync) — реализован,
        // чтобы класс компилировался: абстрактный член интерфейса.
        public Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt,
            string? fallbackModel, string? ownerId, TimeSpan? timeout, int? maxTokens,
            object? jsonFormat, CancellationToken ct) => Task.FromResult<OneShotResult>(null!);
    }

    private static IReadOnlyList<MemoryWriteCandidate> Candidates() =>
    [
        new MemoryWriteCandidate("c1", CandidateText),
    ];

    private static (MemoryWriteResolver Resolver, CapturingRunner Runner) Stand()
    {
        var runner = new CapturingRunner();
        var resolver = new MemoryWriteResolver(runner, new ConfigurationBuilder().Build(),
            NullLogger<MemoryWriteResolver>.Instance);
        return (resolver, runner);
    }

    // Тексты с общим словом «факт»: keyword-пре-фильтр (порог 0.15) обязан пропустить
    // вызов к модели — иначе тест проверял бы путь до пре-фильтра, а не до раннера.
    [Fact]
    public async Task ResolveAsync_ЛокальныйПроект_ПризнакДоезжаетДоРаннера()
    {
        var (resolver, runner) = Stand();

        var decision = await resolver.ResolveAsync("u1", NewFact, "semantic", Candidates(),
            localProject: true);

        decision.Op.Should().Be(MemoryWriteOp.Add);
        runner.LocalProjects.Should().ContainSingle().Which.Should().BeTrue();
    }

    // Путь без признака (вызывающий не передал — персональная/сферная память): как до фичи.
    [Fact]
    public async Task ResolveAsync_БезПризнака_ПоведениеКакПрежде()
    {
        var (resolver, runner) = Stand();

        await resolver.ResolveAsync("u1", NewFact, "semantic", Candidates());

        runner.LocalProjects.Should().ContainSingle().Which.Should().BeFalse();
    }
}

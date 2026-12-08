using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Services;

// Б2: единая точка финализации онбординга (PersonasCrudService.FinalizeOnboardingAsync).
// apply-transcript идёт через тот же метод, что и make-default (П9): флаг OnboardingFinalized
// ставится один раз, событие onboarding_completed — ровно одно на сессию, в том числе при
// двух параллельных финалах (проверка-и-установка под замком по sessionId).
// Свежая фабрика на каждый тест: OnboardingSessionId/AssistantPersonaId живут в общем
// UserStore-синглтоне, а счёт событий требует записывающего ISessionBroadcaster.
[Trait("Category", "Host")]
public class OnboardingFinalizeTests : IDisposable
{
    private readonly TestSessionBroadcaster _broadcaster = new();
    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _client;

    // Готовый черновик персоны — модель «договорилась» до него, но до personas_set_default не дошла
    private static readonly string DraftJson = JsonSerializer.Serialize(new
    {
        role = "Личный тренер",
        name = "Марина",
        description = "Помощник и тренер",
        @character = "Ты обаятельный помощник.",
        tone = "тепло и на равных",
        mustDo = new[] { "Отвечай по делу" },
        mustNot = new[] { "Не воды" },
        outputFormat = "Коротко",
        speechExamples = new[] { "Привет!" },
        greeting = "Здравствуйте!",
        color = "blue",
        avatarPrompt = "friendly woman 30s",
    });

    public OnboardingFinalizeTests()
    {
        _factory = new TestWebApplicationFactory
        {
            ExtraServices = s =>
            {
                s.AddSingleton<ICheapTextRunner>(new StubCheapRunner(DraftJson));
                // Записывающий вещатель: счёт событий onboarding_completed
                // (регистрация позже встроенной — побеждает)
                s.AddSingleton<ISessionBroadcaster>(_broadcaster);
            }
        };
        _client = _factory.CreateAuthenticatedClient();
    }

    public void Dispose() => _factory.Dispose();

    // Число событий onboarding_completed (session-группа: одно на финализацию)
    private int CompletedEvents =>
        _broadcaster.Session.Count(t => t.Message is OnboardingCompletedMessage);

    private async Task EnsureHomeConfiguredAsync()
    {
        var homes = Path.Combine(_factory.TempDir, "homes");
        Directory.CreateDirectory(homes);
        (await _client.PutAsJsonAsync("/api/settings", new { defaultProjectsPath = homes }))
            .EnsureSuccessStatusCode();
    }

    private async Task<JsonElement> MeAsync() => JsonSerializer.Deserialize<JsonElement>(
        await (await _client.GetAsync("/api/auth/me")).Content.ReadAsStringAsync())!;

    // make-default с заголовком сессии-вызывателя (путь MCP personas_set_default)
    private async Task<HttpResponseMessage> MakeDefaultFromSessionAsync(string personaId, string sessionId)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, $"/api/personas/{personaId}/make-default");
        request.Headers.Add("X-Caller-Session-Id", sessionId);
        return await _client.SendAsync(request);
    }

    // apply-transcript финализует (событие + флаг OnboardingFinalized). Последующий
    // set_default из той же сессии — no-op финализации: событие не дублируется.
    [Fact]
    public async Task ApplyTranscript_ЗатемSetDefault_РовноОдноСобытие()
    {
        await EnsureHomeConfiguredAsync();
        // Заготовку завёл стартовый проход провижна: DefaultPersonaId == AssistantPersonaId
        (await _client.PostAsync("/api/onboarding/user/start", null)).EnsureSuccessStatusCode();
        var me = await MeAsync();
        var sessionId = me.GetProperty("onboardingSessionId").GetString()!;
        var assistantId = me.GetProperty("defaultPersonaId").GetString()!;

        // apply-transcript: заготовка обновлена, знакомство завершено
        (await _client.PostAsync("/api/onboarding/user/apply-transcript", null))
            .StatusCode.Should().Be(HttpStatusCode.OK);
        CompletedEvents.Should().Be(1, "apply-transcript финализует через общую точку");

        // set_default из той же сессии: флаг уже стоит — вторая финализация не уходит
        (await MakeDefaultFromSessionAsync(assistantId, sessionId))
            .StatusCode.Should().Be(HttpStatusCode.OK);

        CompletedEvents.Should().Be(1,
            "apply-transcript и set_default — два пути к одной финализации сессии");
    }

    // Два параллельных финала одной сессии (двойной клик / две вкладки): проверка-и-установка
    // OnboardingFinalized под замком по sessionId — событие ровно одно.
    [Fact]
    public async Task ПараллельныеФиналыОднойСессии_ОдноСобытие()
    {
        await EnsureHomeConfiguredAsync();
        (await _client.PostAsync("/api/onboarding/user/start", null)).EnsureSuccessStatusCode();
        var me = await MeAsync();
        var sessionId = me.GetProperty("onboardingSessionId").GetString()!;
        var personaId = me.GetProperty("defaultPersonaId").GetString()!;

        var results = await Task.WhenAll(
            MakeDefaultFromSessionAsync(personaId, sessionId),
            MakeDefaultFromSessionAsync(personaId, sessionId));
        results.Should().OnlyContain(r => r.StatusCode == HttpStatusCode.OK);

        CompletedEvents.Should().Be(1, "два параллельных финала одной сессии — одно событие");
    }

    private sealed class StubCheapRunner(string answer) : ICheapTextRunner
    {
        public bool UsesLocal(string actionKey) => false;
        public bool HasFreeRoute(string actionKey) => false;
        public bool HasRoute(string actionKey) => true;
        public string DescribeRoute(string actionKey, string? fallbackModel) => "claude";
        public Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel = null,
            string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default)
            => Task.FromResult(answer);
        public Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId = null,
            object? jsonFormat = null, CancellationToken ct = default) => Task.FromResult<string?>(answer);
        public Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt,
            string? fallbackModel = null, string? ownerId = null, TimeSpan? timeout = null,
            int? maxTokens = null, object? jsonFormat = null, CancellationToken ct = default)
            => throw new NotSupportedException();
    }
}
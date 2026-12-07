using System.Diagnostics.Metrics;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Core.Telemetry;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace ClaudeHomeServer.Tests.Services;

// R-Б12 (M1): финализация онбординга не должна залипать наполовину. Флаг OnboardingFinalized
// ставится В КОНЦЕ FinalizeOnboardingAsync: исключение в середине тела (досев профиля бросает)
// оставляет сессию НЕфинализированной, и повторный вызов доводит дело до конца — событие
// onboarding_completed ровно одно, метрика ccs.intro.completed ровно одна, IntroCompletedAt
// проставлен, OnboardingSessionId очищен.
//
// Класс идёт ОТДЕЛЬНОЙ коллекцией с DisableParallelization: MeterListener слушает process-wide
// Meter «ClaudeHomeServer.Core», а ccs.intro.completed — общий счётчик продукта. Соседние
// онбординг-классы (OnboardingControllerTests, OnboardingApplyTranscriptTests,
// AvatarSpendPathsTests) финализуют знакомства и дописали бы в тот же счётчик свои измерения
// в окно слушателя — образец: MidTurnSteerMetricsCollection (MidTurnSteeringMetricsTests.cs).
[CollectionDefinition("OnboardingFinalizeFailure", DisableParallelization = true)]
public class OnboardingFinalizeFailureCollection;

[Trait("Category", "Host")]
[Collection("OnboardingFinalizeFailure")]
public class OnboardingFinalizeFailureTests : IClassFixture<OnboardingFinalizeFailureTests.Host>
{
    private readonly Host _host;
    private readonly HttpClient _client;

    public OnboardingFinalizeFailureTests(Host host)
    {
        _host = host;
        _client = host.CreateAuthenticatedClient();
    }

    // Хост на КЛАСС (храповик HostPerClassRatchet): тест в классе один, состояние хоста
    // (UserStore, онбординг-сессия) между тестами не течёт. Записывающий вещатель и шов
    // сбоя — поля фикстуры; xunit создаёт её сам и гасит.
    public sealed class Host : TestWebApplicationFactory
    {
        // Записывающий вещатель: счёт событий onboarding_completed
        // (регистрация позже встроенной — побеждает)
        public readonly TestSessionBroadcaster Broadcaster = new();

        // Шов сбоя, взводимый из тела теста: стартовый прогрев хоста (StartupWarmup) сам
        // досевает заготовку через тот же метод — «вечный» бросок сломал бы прогрев, а
        // разовый бросок, заведённый в конструкторе, прогрев бы съел.
        private ThrowingBindings _bindings = null!;

        public Host()
        {
            ExtraServices = s =>
            {
                s.AddSingleton<ISessionBroadcaster>(Broadcaster);
                // Шов сбоя (R-Б12, M1): взводится в теле теста — бросает ОДИН досев
                s.AddSingleton<PersonaBindingsService>(sp => _bindings = new ThrowingBindings(sp));
            };
        }

        // Взвести разовый сбой досева профиля (см. ThrowingBindings.ArmThrowOnce)
        public void ArmThrowOnce() => _bindings.ArmThrowOnce();
    }

    // Число событий onboarding_completed (session-группа: одно на финализацию)
    private int CompletedEvents =>
        _host.Broadcaster.Session.Count(t => t.Message is OnboardingCompletedMessage);

    private async Task EnsureHomeConfiguredAsync()
    {
        var homes = Path.Combine(_host.TempDir, "homes");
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

    // Счётчик измерений ccs.intro.completed за время действия слушателя. Слушатель заводится
    // на весь тест: первая попытка обязана дать 0 (сбой до broadcast и метрики), повтор — 1.
    private long _introCompletedMeasurements;

    private MeterListener StartIntroCompletedListener()
    {
        var listener = new MeterListener();
        listener.InstrumentPublished = (instrument, l) =>
        {
            if (instrument.Meter.Name == ServerMetrics.MeterName
                && instrument.Name == "ccs.intro.completed")
                l.EnableMeasurementEvents(instrument);
        };
        listener.SetMeasurementEventCallback<long>(
            (_, value, _, _) => Interlocked.Add(ref _introCompletedMeasurements, value));
        listener.Start();
        return listener;
    }

    [Fact]
    public async Task ИсключениеВСерединеФинализации_ПовторныйВызовДоводитДоКонца()
    {
        await EnsureHomeConfiguredAsync();
        (await _client.PostAsync("/api/onboarding/user/start", null)).EnsureSuccessStatusCode();
        var me = await MeAsync();
        var sessionId = me.GetProperty("onboardingSessionId").GetString()!;
        var userId = me.GetProperty("userId").GetString()!;

        // Предохранитель personas_create держит, пока жива заготовка-ассистент — снимаем
        // статус заготовки (та же деградация, что в OnboardingControllerTests): предмет
        // теста — досев персоне, созданной мастером.
        var users = _host.Services.GetRequiredService<UserStore>();
        users.SetAssistantPersona(userId, null);

        // Персона создана В онбординге (X-Caller-Session-Id → OnboardingCreatedPersonaId):
        // досев профиля разрешён только ей — значит, сбой попадёт ровно в нашу ветку.
        var create = new HttpRequestMessage(HttpMethod.Post, "/api/personas");
        create.Headers.Add("X-Caller-Session-Id", sessionId);
        create.Content = JsonContent.Create(new { name = "Поднятая мастером" });
        var created = await _client.SendAsync(create);
        created.EnsureSuccessStatusCode();
        var personaId = JsonSerializer.Deserialize<JsonElement>(
            await created.Content.ReadAsStringAsync()).GetProperty("id").GetString()!;

        using var listener = StartIntroCompletedListener();

        // Взводим разовый сбой ПЕРЕД первой попыткой: прогрев хоста уже досеял заготовку
        // боевым кодом, бросить должен именно досев финализации.
        _host.ArmThrowOnce();

        // Первая попытка: SeedDefaultPersonaProfile бросает в середине финализации →
        // 500, событие и метрика не отправлены, флаг OnboardingFinalized НЕ поставлен.
        var first = await MakeDefaultFromSessionAsync(personaId, sessionId);
        first.StatusCode.Should().Be(HttpStatusCode.InternalServerError,
            "исключение в середине финализации не гасится контроллером");
        CompletedEvents.Should().Be(0, "сбой происходит до broadcast — событие не уходило");
        _introCompletedMeasurements.Should().Be(0, "сбой происходит до метрики — счётчик молчал");

        // Повторный вызов: флаг не стоит — финализация доводится до конца, а не глушится
        // навсегда (именно это и чинил R-Б12 M1: раньше флаг ставился ДО тела).
        var second = await MakeDefaultFromSessionAsync(personaId, sessionId);
        second.StatusCode.Should().Be(HttpStatusCode.OK);

        CompletedEvents.Should().Be(1, "повтор доводит дело: ровно одно событие onboarding_completed");
        _introCompletedMeasurements.Should().Be(1, "ровно одна метрика ccs.intro.completed за весь тест");

        // Финал действительно завершён: OnboardingSessionId очищен, IntroCompletedAt проставлен.
        var meAfter = await MeAsync();
        meAfter.GetProperty("onboardingSessionId").ValueKind.Should().Be(JsonValueKind.Null,
            "повторный финал очистил ссылку на онбординг-сессию");
        users.FindByUsername(TestWebApplicationFactory.TestUsername)!.IntroCompletedAt
            .Should().NotBeNull("знакомство завершено — момент завершения зафиксирован");
    }

    // Подмена шва финализации: взведённый (ArmThrowOnce) досев профиля дефолта бросает —
    // разовый сбой в середине FinalizeOnboardingAsync (R-Б12, M1); следующий досевает
    // боевым кодом, чтобы повторный финал мог довести дело до конца. Остальные методы — боевые.
    private sealed class ThrowingBindings : PersonaBindingsService
    {
        private bool _armed;

        public ThrowingBindings(IServiceProvider sp) : base(
            sp.GetRequiredService<PersonaManager>(),
            sp.GetRequiredService<ProjectManager>(),
            sp.GetRequiredService<WorkspaceKnowledgeStore>(),
            sp.GetRequiredService<KnowledgeService>(),
            sp.GetRequiredService<SkillsService>(),
            sp.GetRequiredService<UserStore>(),
            sp.GetRequiredService<IConfiguration>(),
            sp.GetRequiredService<ILogger<PersonaBindingsService>>())
        { }

        // Разовый бросок: следующий вызов досева падает, остальные — боевые
        public void ArmThrowOnce() => _armed = true;

        public override Persona SeedDefaultPersonaProfile(string ownerId, Persona persona)
        {
            if (_armed)
            {
                _armed = false;
                throw new InvalidOperationException("досев падает по условию теста (R-Б12, M1)");
            }
            return base.SeedDefaultPersonaProfile(ownerId, persona);
        }
    }
}
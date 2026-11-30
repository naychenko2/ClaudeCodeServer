using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Ненаведённый провайдер (пустой <c>LlmProviders:{Key}:ApiKey</c> → Enabled=false): отправка
/// в живой чат после рестарта доезжала до LlmSessionAdapterFactory и падала обычным
/// InvalidOperationException — SignalR-хаб показывал общий сбой («An unexpected error occurred
/// invoking 'SendMessage'»), а настоящий текст «Провайдер … не настроен» терялся (бое, 2026-11-30).
/// Правка: EnsureProcessOrRefuseAsync ловит ТОЛЬКО ProviderNotConfiguredException (не
/// InvalidOperationException целиком — прочие сбои подъёма остаются честными исключениями,
/// модель за отказом не подменяем) и публикует текст точки отказа через RefuseTurnAsync
/// (action: null) — карточкой отказа в ленту, как детский маршрут. Создание чата REST'ом
/// возвращает настоящий текст как было (контроллер ловит базовый тип; бросок настоящей фабрики
/// мерит модульный тест LlmSessionAdapterFactoryTests).
/// </summary>
/// <remarks>
/// Настоящая фабрика адаптеров здесь не собирается: композитная сборка ClaudeSession +
/// FallbackLlmSessionAdapter тянет лаунчер CLI, которого в TestWebApplicationFactory нет.
/// Стаб бросает ProviderNotConfiguredException с боевым текстом точки отказа на glm-сессиях
/// и делегирует стандартному стабу хоста на прочих — приём хода не отличает его от настоящего.
/// </remarks>
[Trait("Category", "Host")]
public class ProviderNotConfiguredRefusalTests : IClassFixture<ProviderNotConfiguredRefusalTests.Hosts>
{
    // Хост на класс: стаб-фабрика поверх встроенного стаба хоста (последняя регистрация
    // выигрывает), остальные регистрации трогать не надо.
    public sealed class Hosts : TestWebApplicationFactory
    {
        public Hosts()
        {
            ExtraServices = services => services.AddSingleton<ILlmSessionAdapterFactory>(
                new ProviderNotConfiguredRefusalStubFactory(LlmAdapters));
        }
    }

    private readonly Hosts _hosts;
    public ProviderNotConfiguredRefusalTests(Hosts hosts) => _hosts = hosts;

    private SessionManager Sessions => _hosts.Services.GetRequiredService<SessionManager>();
    private UserStore Users => _hosts.Services.GetRequiredService<UserStore>();
    private ProjectManager Projects => _hosts.Services.GetRequiredService<ProjectManager>();

    // ── белый ящик: entry.Process через рефлексию (тот же приём, что ChildTurnRouteRefusalTests) ──

    private object GetEntry(string sessionId)
    {
        var map = (System.Collections.IDictionary)typeof(SessionManager)
            .GetProperty("_sessions", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!
            .GetValue(Sessions)!;
        return map[sessionId]!;
    }

    private void ClearProcess(string sessionId) =>
        GetEntry(sessionId).GetType().GetField("Process")!.SetValue(GetEntry(sessionId), null);

    // ── фикстура: владелец, проект, чат вне провайдера ──

    private (string OwnerId, string ProjectId, string ChatId) Fixture(string tag)
    {
        var owner = Users.Add("pnc-owner-" + tag, "pnc-pw-123456", "user");
        var dir = Path.Combine(_hosts.TempDir, "pnc_" + tag);
        Directory.CreateDirectory(dir);
        var project = Projects.Create("Провайдер-тест-" + tag, dir, owner.Id, owner.Username,
            createDirectory: false);
        var chat = Sessions.CreateAsync(project.Id, ClaudeMode.Default,
            name: "Чат на провайдере").GetAwaiter().GetResult();
        return (owner.Id, project.Id, chat.Id);
    }

    // Отправка в чат с ненаведённым провайдером: приём завершается штатно (без исключения до
    // хаба), в ленту идёт карточка отказа с настоящим текстом точки отказа и БЕЗ метки action
    // (фронту менять ничего не предлагается), чат не зависает в Working — следующий ход идёт
    // обычным путём.
    [Fact]
    public async Task ОтправкаВЖивомЧате_НенаведённыйПровайдер_ОтказВЛентуБезМеток()
    {
        var (ownerId, _, chatId) = Fixture("send");

        // Сценарий боевого инцидента: чат жил до смены конфига (адаптер жив, provider/модель
        // годились), после рестарта процесс поднимается заново — и уже по текущему конфигу
        // провайдер не настроен. Состояние «процесс мёртв» ставится снятием entry.Process.
        Sessions.GetById(chatId)!.Model = "glm-5";
        ClearProcess(chatId);

        // Тот же вызов хаба: до правки падение вызова краснит тест необработанным исключением (c1)
        await Sessions.SendMessageAsync(chatId, "привет", [], senderUserId: ownerId);

        var history = await Sessions.GetHistoryAsync(chatId);
        history.OfType<StoredErrorMessage>().Should().Contain(m =>
            m.Text.Contains("не настроен") && m.Action == null,
            "текст точки отказа идёт в ленту как есть, метки action у отказа нет");

        Sessions.GetById(chatId)!.Status.Should().NotBe(SessionStatus.Working,
            "ход не стартовал: чат не должен зависать занятым");
    }

    // Создание чата REST'ом: исключение с настоящим текстом доезжает до контроллера, тот
    // возвращает BadRequest с текстом как было (ChatsController ловит базовый
    // InvalidOperationException — ProviderNotConfiguredException ему наследует).
    [Fact]
    public async Task СозданиеЧата_НенаведённыйПровайдер_ИсключениеСНастоящимТекстом()
    {
        var (_, projectId, _) = Fixture("create");

        var act = async () => await Sessions.CreateAsync(projectId, ClaudeMode.Default,
            name: "Чат на glm", model: "glm-5");

        (await act.Should().ThrowAsync<ProviderNotConfiguredException>())
            .WithMessage("*не настроен*LlmProviders:glm:ApiKey*");
    }
}

// Стаб-фабрика поверх стаба хоста: на glm-сессиях бросает ProviderNotConfiguredException с
// боевым текстом точки отказа (текст формирует точка отказа, а не приём), на прочих — делегирует.
internal sealed class ProviderNotConfiguredRefusalStubFactory(FakeLlmSessionAdapterFactory inner)
    : ILlmSessionAdapterFactory
{
    // glm-модель или закреплённый ключ glm — точка отказа боевого инцидента
    public static bool IsDisabledProviderSession(Session session) =>
        session.Model == "glm-5" || session.Provider == "glm";

    public ILlmSessionAdapter Create(Session session, LlmSessionContext context) =>
        IsDisabledProviderSession(session)
            ? throw new ProviderNotConfiguredException(
                "Провайдер «GLM» не настроен: задай LlmProviders:glm:ApiKey в appsettings.Local.json")
            : inner.Create(session, context);
}

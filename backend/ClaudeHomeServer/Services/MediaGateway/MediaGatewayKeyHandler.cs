using System.Security.Claims;
using System.Text.Encodings.Web;
using Microsoft.AspNetCore.Authentication;
using Microsoft.Extensions.Options;

namespace ClaudeHomeServer.Services.MediaGateway;

/// <summary>
/// Схема аутентификации ключа инсталляции медиа-шлюза. Ключ инсталляции открывает ТОЛЬКО
/// ручки шлюза: схема именованная, дефолтной не делается никогда, и ни одна политика
/// api/*, /hubs/session, /mcp/*, /gw/t/*, /preview/** её не содержит — пользовательский
/// JWT и ключ шлюза не пересекаются.
///
/// Заголовок: <c>Authorization: MediaKey &lt;ключ&gt;</c> — намеренно не Bearer: это другой
/// класс токена (образец — DeviceAuthHandler). В принципал кладётся claim
/// <see cref="InstallationIdClaim"/>; проверка SHA-256 — на каждом запросе
/// (кеш стора ≤30 с и сбрасывается отзывом), отозванный ключ → Fail.
///
/// Ставится на эндпоинты явно:
/// <c>[Authorize(AuthenticationSchemes = MediaGatewayKeyHandler.SchemeName)]</c>.
/// </summary>
public sealed class MediaGatewayKeyHandler : AuthenticationHandler<AuthenticationSchemeOptions>
{
    public const string SchemeName = "MediaGatewayKey";

    /// <summary>Префикс схемы в Authorization — намеренно не Bearer: это другой класс токена.</summary>
    public const string TokenPrefix = "MediaKey ";

    /// <summary>Инсталляция в принципале.</summary>
    public const string InstallationIdClaim = "install_id";

    private readonly InstallationStore _store;
    private readonly IOptionsMonitor<MediaGatewayOptions> _gatewayOptions;

    public MediaGatewayKeyHandler(
        IOptionsMonitor<AuthenticationSchemeOptions> options,
        ILoggerFactory logger,
        UrlEncoder encoder,
        InstallationStore store,
        IOptionsMonitor<MediaGatewayOptions> gatewayOptions) : base(options, logger, encoder)
    {
        _store = store;
        _gatewayOptions = gatewayOptions;
    }

    protected override Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        // Рубильник выключен — шлюза нет: ЛЮБОЙ запрос (с ключом и без) аутентифицируется
        // пустым принципалом, ручки отвечают 404 «как будто их нет» (проверка в начале каждой
        // ручки, ADR-043 §1). Проверка до разбора заголовка: без ключа раньше возвращался
        // NoResult → 401 challenge до входа в ручку — «несуществующие» ручки светились 401
        // (замечание QA вердикта d4f2f1ec)
        if (!_gatewayOptions.CurrentValue.Enabled)
        {
            var empty = new ClaimsPrincipal(new ClaimsIdentity([], SchemeName));
            return Task.FromResult(AuthenticateResult.Success(
                new AuthenticationTicket(empty, Scheme.Name)));
        }

        var header = Request.Headers.Authorization.ToString();
        if (!header.StartsWith(TokenPrefix, StringComparison.OrdinalIgnoreCase))
            return Task.FromResult(AuthenticateResult.NoResult());

        var raw = header[TokenPrefix.Length..].Trim();
        var installation = _store.Authenticate(raw);
        if (installation is null)
            return Task.FromResult(AuthenticateResult.Fail("Ключ инсталляции не опознан или отозван"));

        var identity = new ClaimsIdentity(
            [new Claim(InstallationIdClaim, installation.Id)],
            SchemeName);

        var ticket = new AuthenticationTicket(new ClaimsPrincipal(identity), Scheme.Name);
        return Task.FromResult(AuthenticateResult.Success(ticket));
    }

    protected override Task HandleChallengeAsync(AuthenticationProperties properties)
    {
        Response.Headers.WWWAuthenticate = "MediaKey";
        return base.HandleChallengeAsync(properties);
    }
}

public static class MediaGatewayAuthExtensions
{
    /// <summary>
    /// Регистрирует схему ключа инсталляции рядом с дефолтной JwtBearer (вызов — в Program.cs).
    /// Дефолтной не делается никогда: обычный периметр [Authorize] остаётся на JwtBearer,
    /// а шлюзные эндпоинты называют схему явным [Authorize(AuthenticationSchemes = ...)].
    /// </summary>
    public static AuthenticationBuilder AddMediaGatewayKey(this AuthenticationBuilder builder) =>
        builder.AddScheme<AuthenticationSchemeOptions, MediaGatewayKeyHandler>(
            MediaGatewayKeyHandler.SchemeName, displayName: null, configureOptions: _ => { });
}
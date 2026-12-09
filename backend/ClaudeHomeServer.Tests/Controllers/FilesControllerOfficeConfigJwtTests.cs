// Р19 (фича b26af270): подпись конфигурации OnlyOffice JWT.
// При непустом OnlyOffice:JwtSecret office-config возвращает token — HS256-подпись
// {document, editorConfig, documentType} секретом DS; DS при JWT_ENABLED=true принимает
// только подписанный конфиг (Р18). Пустой секрет — прежнее поведение: токена нет.
// Стенд бесхостовый (образец FilesControllerPrivateAttachmentsReadTests).

using System.IdentityModel.Tokens.Jwt;
using System.Text.Json;
using System.Security.Claims;
using ClaudeHomeServer.Controllers;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Docs;
using ClaudeHomeServer.Services.Files;
using ClaudeHomeServer.Services.Llm;
using FluentAssertions;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.IdentityModel.Tokens;
using Moq;
using Xunit;

namespace ClaudeHomeServer.Tests.Controllers;

public sealed class FilesControllerOfficeConfigJwtTests : IDisposable
{
    private readonly string _dir;
    private readonly UserStore _users;
    private readonly ProjectManager _projects;
    private readonly ProjectAccessService _access;
    private readonly SyncService _sync;
    private readonly FileService _files;
    private readonly ProjectTreeLocator _locator;
    private readonly JwtService _jwt;
    private readonly string _ownerId;

    public FilesControllerOfficeConfigJwtTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "r19_oojwt_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        var baseConfig = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_dir, "projects.json"),
            // Конвертер — печать файла как есть (тот же приём, что в FilesControllerPrivateAttachmentsReadTests):
            // хостовый markitdown на проверяемой ручке не зовётся
            ["Markitdown:Command"] = OperatingSystem.IsWindows() ? "cmd /c type" : "cat",
        }).Build();

        _users = new UserStore(baseConfig, new Helpers.FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        _ownerId = _users.GetFirst()!.Id;
        _projects = new ProjectManager(baseConfig, _users, new AppSettingsService(baseConfig));
        _access = new ProjectAccessService(_projects, new NoSessions(),
            new SharedProjectsGate(baseConfig, new FeatureFlagService(_users)));
        _sync = new SyncService(baseConfig);
        _files = new FileService(null, _projects, NullLogger<FileService>.Instance);
        _locator = new ProjectTreeLocator(TestLauncherFactory.Instance, NullLogger<ProjectTreeLocator>.Instance);
        _jwt = new JwtService(baseConfig, _users, NullLogger<JwtService>.Instance);
    }

    public void Dispose() => Helpers.TestFs.DeleteDirectoryResilient(_dir);

    // --- helpers ---

    /// <summary>Проект владельца с файлом o.docx на диске.</summary>
    private (string ProjectId, string Root) Project()
    {
        var root = Path.Combine(_dir, "proj_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(root);
        var id = _projects.Create("Р19 " + Guid.NewGuid().ToString("N")[..6], root, _ownerId,
            _users.GetById(_ownerId)!.Username).Id;
        Write(root, "o.docx", "docx-bytes");
        return (id, root);
    }

    private static void Write(string root, string rel, string content)
    {
        var abs = Path.Combine(root, rel);
        Directory.CreateDirectory(Path.GetDirectoryName(abs)!);
        File.WriteAllText(abs, content);
    }

    private FilesController As(string projectId, string? secret)
    {
        var settings = new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_dir, "projects.json"),
            ["Markitdown:Command"] = OperatingSystem.IsWindows() ? "cmd /c type" : "cat",
        };
        if (secret is not null) settings["OnlyOffice:JwtSecret"] = secret;
        var cfg = new ConfigurationBuilder().AddInMemoryCollection(settings).Build();

        var http = new DefaultHttpContext
        {
            User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", _ownerId)])),
        };
        http.SetRequestScope(new RequestScope(_ownerId, _ownerId, ProjectRole.Owner));
        return new FilesController(_files, _projects, _access, _sync, cfg, _jwt,
            NullLogger<FilesController>.Instance, DocAi(), null!, _locator)
        { ControllerContext = new ControllerContext { HttpContext = http } };
    }

    private static DocumentAiService DocAi() =>
        new(new MarkitdownService(CatConfig(), NullLogger<MarkitdownService>.Instance),
            new Mock<ICheapTextRunner>().Object, CatConfig());

    private static IConfiguration CatConfig() =>
        new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Markitdown:Command"] = OperatingSystem.IsWindows() ? "cmd /c type" : "cat",
        }).Build();

    /// <summary>Разбор ответа office-config в JsonElement (анонимный тип — через JSON-круг).</summary>
    private static JsonElement Parse(IActionResult result)
    {
        var ok = result.Should().BeOfType<OkObjectResult>().Subject;
        return JsonDocument.Parse(JsonSerializer.Serialize(ok.Value!)).RootElement.Clone();
    }

    /// <summary>HS256-валидация токена данным секретом; возвращает распарсенный токен.</summary>
    private static JwtSecurityToken ValidateWithSecret(string token, string secret)
    {
        var handler = new JwtSecurityTokenHandler();
        var principal = handler.ValidateToken(token, new TokenValidationParameters
        {
            ValidateIssuer = false,
            ValidateAudience = false,
            ValidateLifetime = false,
            RequireExpirationTime = false,
            IssuerSigningKey = new SymmetricSecurityKey(System.Text.Encoding.UTF8.GetBytes(secret)),
        }, out var validated);
        return (JwtSecurityToken)validated;
    }

    // --- tests ---

    [Fact]
    public void СекретЗадан_ТокенПодписанИПоляСовпадают()
    {
        var (projectId, _) = Project();
        var c = As(projectId, secret: new string('s', 48));
        var res = c.OfficeConfig(projectId, "o.docx");

        var json = Parse(res);
        var token = json.GetProperty("token").GetString()!;
        token.Should().NotBeNullOrEmpty();

        // Подпись HS256 секретом DS: валидация проходит, payload повторяет поля ответа
        var payload = ValidateWithSecret(token, new string('s', 48));
        payload.Payload["document"].Should().NotBeNull();
        var document = (JsonElement)payload.Payload["document"]!;
        document.GetProperty("key").GetString().Should().Be(json.GetProperty("document").GetProperty("key").GetString());
        var editorConfig = (JsonElement)payload.Payload["editorConfig"]!;
        editorConfig.GetProperty("mode").GetString().Should().Be(json.GetProperty("editorConfig").GetProperty("mode").GetString());

        // documentType в токене — по маппингу DOC_TYPES (docx → word)
        payload.Payload["documentType"].Should().Be("word");
    }

    [Fact]
    public void Токен_ЧужимСекретомНеВалиден()
    {
        var (projectId, _) = Project();
        var c = As(projectId, secret: new string('s', 48));
        var res = c.OfficeConfig(projectId, "o.docx");
        var token = Parse(res).GetProperty("token").GetString()!;

        var wrongSecret = new string('x', 48);
        var act = () => ValidateWithSecret(token, wrongSecret);
        act.Should().Throw<SecurityTokenInvalidSignatureException>();
    }

    [Fact]
    public void ПустойСекрет_ТокенаНет_ПоляКакРаньше()
    {
        var (projectId, _) = Project();

        // Ключ не задан вообще и задан пустой строкой — оба случая «подпись выключена»
        foreach (var secret in new[] { (string?)null, "" })
        {
            var c = As(projectId, secret);
            var res = c.OfficeConfig(projectId, "o.docx");
            var json = Parse(res);
            json.TryGetProperty("token", out _).Should().BeFalse(
                "пустой OnlyOffice:JwtSecret — прежнее поведение без токена");
            json.TryGetProperty("document", out _).Should().BeTrue();
            json.TryGetProperty("editorConfig", out _).Should().BeTrue();
        }
    }

    // Сессийная часть ProjectAccessService в этом наборе не работает — заглушка (как в образце)
    private sealed class NoSessions : ISessionDirectory
    {
        public Session? GetById(string id) => null;
        public IReadOnlyCollection<Session> GetAll() => [];
        public string? ResolveOwnerId(Session s) => null;
        public Task<IReadOnlyList<StoredMessage>> GetHistoryAsync(string sessionId) =>
            Task.FromResult<IReadOnlyList<StoredMessage>>([]);
        public bool SetWikiMark(string sessionId, string? mark) => false;
        public bool HasPendingMessage(string sessionId) => false;
    }
}


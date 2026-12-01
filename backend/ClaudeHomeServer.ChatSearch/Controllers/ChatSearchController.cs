using System.Security.Claims;
using ClaudeHomeServer.Services.Composition;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.Data.Sqlite;

namespace ClaudeHomeServer.Services.ChatSearch.Controllers;

// REST поиска по чатам (CS-4): GET /api/chats/search. [Authorize]; владелец — ТОЛЬКО claim
// sub JWT, никаких параметров актора (иначе клиент назвал бы чужого). Cache-Control: no-store.
//
// Вертикаль — ProjectReference (ApplicationPart, модель Plugins): при выключенной
// подсистеме Register не вызывается, ChatSearchService в DI нет — гейт отвечает честным
// 503 search_unavailable, а не случайным 404.
//
// Контроллер тонкий: разбор/валидация запроса, гейт, перенос отказов сервиса в HTTP.
// Вся видимость, ранжирование и cursor — в ChatSearchService.
[ApiController]
[Authorize]
// Параметр projectId у действия — отметка группы матрицы ADR-016 §4 (сторож G1): поиск
// читает серверную history.json и файлов проекта не трогает — Platform.
[ProjectCapability(ProjectCapabilityArea.Platform)]
[Route("api/chats/search")]
[EnableRateLimiting("chat-search")]
// no-store и на автоматических 400 привязки модели, и на ответах экшена (заголовок
// выставляется ещё раз явно до любого исхода — см. Search).
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
public sealed class ChatSearchController(
    IConfiguration config,
    // Опциональная зависимость: при выключенной подсистеме сервиса нет, а контроллер
    // (ApplicationPart) всё равно активируется — гейт 503 срабатывает раньше.
    ChatSearchService? service = null) : ControllerBase
{
    // Тот же таймаут, что в контракте: 2 с на запрос (значения квот — стартовые, разрез §4).
    private static readonly TimeSpan SearchTimeout = TimeSpan.FromSeconds(2);

    private const string SubClaim = "sub";

    private string UserId => User.FindFirstValue(SubClaim)!;

    [HttpGet]
    public async Task<IActionResult> Search(
        [FromQuery] string? q = null,
        [FromQuery] string? projectId = null,
        [FromQuery] bool global = false,
        [FromQuery] string? archived = null,
        [FromQuery] int limit = ChatSearchQuery.DefaultLimit,
        [FromQuery] string? cursor = null,
        CancellationToken cancellationToken = default)
    {
        // Ответ поиска не кэшируется ни сервером, ни клиентом (контракт; фрагменты не
        // попадают в offline-стораджи). Ставим до любого исхода, включая отказы.
        Response.Headers.CacheControl = "no-store";

        if (!SubsystemGate.IsEnabled(config, "chat-search") || service is null)
            return Error(503, "search_unavailable", "Поиск по чатам выключен");

        var text = (q ?? string.Empty).Trim();
        if (text.Length > ChatSearchQuery.MaxQueryLength)
            return Error(400, "invalid_query",
                $"Запрос длиннее {ChatSearchQuery.MaxQueryLength} символов");

        var project = string.IsNullOrWhiteSpace(projectId) ? null : projectId.Trim();
        if (project is not null && global)
            return Error(400, "invalid_query", "projectId и global=true взаимоисключающи");

        var archive = string.IsNullOrWhiteSpace(archived) ? "exclude" : archived.Trim().ToLowerInvariant();
        if (archive is not ("exclude" or "include" or "only"))
            return Error(400, "invalid_query", "archived: ожидается exclude|include|only");

        if (limit is < 1 or > ChatSearchQuery.MaxLimit)
            return Error(400, "invalid_query", $"limit: ожидается 1..{ChatSearchQuery.MaxLimit}");

        var request = new ChatSearchRequest(text, project, global, archive, limit, cursor);

        try
        {
            // 2 с — контракт; SQLite-вызов не отменяем (короткий), но ответ клиенту не держим.
            var result = await Task.Run(() => service.Search(UserId, request), cancellationToken)
                .WaitAsync(SearchTimeout, cancellationToken);
            return Ok(result);
        }
        catch (ChatSearchRequestException ex)
        {
            return Error(ex.Status, ex.Code, ex.Message);
        }
        catch (TimeoutException)
        {
            return Error(503, "search_unavailable", "Поиск временно недоступен");
        }
        catch (SqliteException)
        {
            // SQL недоступен (битая/занятая БД): честный 503; клиент показывает title-only.
            return Error(503, "search_unavailable", "Поиск временно недоступен");
        }
    }

    private IActionResult Error(int status, string code, string message) =>
        new ObjectResult(new { error = message, code }) { StatusCode = status };
}

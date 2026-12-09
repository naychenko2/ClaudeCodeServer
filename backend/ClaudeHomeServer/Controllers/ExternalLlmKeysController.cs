using System.Text.Json;
using ClaudeHomeServer.Services.Llm.External;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Controllers;

// Админ-REST ключей площадок внешнего фасада /ext/llm (фича «Локальная модель как внешний
// LLM-провайдер», разрез a705a20b §1, §6). Роль admin — как у RemoteCommandsController:
// ключ выдаёт только человек, MCP-инструментов у фичи НЕТ намеренно (разрез §1).
//
// Секрет (полный ключ ccsk_...) показывается ровно один раз — в ответе на POST. В списке и
// в keys.json его нет: стор хранит только SHA-256-хеш и префикс для узнавания.
//
// Сбой записи стора на диск — 500 без пробоя исключения наружу: стор откатил память,
// здесь только текст отказа.
[ApiController]
[Route("api/admin/external-llm")]
[Authorize(Roles = "admin")]
public class ExternalLlmKeysController(ExternalKeyStore store) : ControllerBase
{
    /// <summary>Список ключей площадок: без хешей и секретов, новые первыми.</summary>
    [HttpGet("keys")]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public IActionResult List() => Ok(store.List().Select(ToDto));

    /// <summary>Выдать ключ площадки. Единственный ответ, где живёт секрет: повторить его
    /// нельзя — в сторе только хеш, при утере ключа остаются отзыв и перевыпуск.</summary>
    [HttpPost("keys")]
    public IActionResult Create([FromBody] CreateExternalKeyRequest request)
    {
        try
        {
            var issued = store.Issue(request.Name, UserName, request.AllowedModels,
                request.MonthlyTokenLimit, request.DailyTokenLimit, request.Note);
            return Ok(new { key = issued.FullKey, record = ToDto(issued.Key) });
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(new { error = ex.Message });
        }
        catch (ExternalKeyStoreWriteException)
        {
            return StatusCode(StatusCodes.Status500InternalServerError,
                new { error = "Не удалось сохранить ключ на диск" });
        }
    }

    /// <summary>Правка квот ключа. Поле, ОТСУТСТВУЮЩЕЕ в теле, не меняется; явный null —
    /// снять потолок; число — поставить (хвост ревью Ф2, п.5: раньше отсутствие поля
    /// сливалось с явным null, и клиент, приславший только monthlyTokenLimit, молча
    /// снимал суточный лимит). Отдельный глагол, потому что выдача необратима: лимиты
    /// живут у записи, а не у момента выдачи.</summary>
    [HttpPatch("keys/{id}")]
    public IActionResult UpdateLimits(string id, [FromBody] UpdateExternalKeyLimitsRequest request)
    {
        try
        {
            if (!store.UpdateLimits(id, ToPatchValue(request.MonthlyTokenLimit), ToPatchValue(request.DailyTokenLimit)))
                return NotFound();
            var record = store.List().FirstOrDefault(k => k.Id == id);
            // Отдельная ветка, а не Ok(record is null ? NotFound() : ...) (хвост ревью Ф2,
            // п.6): тернарник отдавал 200 с ПУСТЫМ телом вместо 404.
            if (record is null) return NotFound();
            return Ok(ToDto(record));
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(new { error = ex.Message });
        }
        catch (ExternalKeyStoreWriteException)
        {
            return StatusCode(StatusCodes.Status500InternalServerError,
                new { error = "Не удалось сохранить лимиты на диск" });
        }
    }

    /// <summary>Мягкий отзыв: запись остаётся надгробием ради истории, действует сразу.
    /// Повторный отзыв идемпотентен; 404 — ключа нет.</summary>
    [HttpDelete("keys/{id}")]
    public IActionResult Revoke(string id)
    {
        try
        {
            if (!store.Revoke(id, UserName)) return NotFound();
            return Ok(new { id, revoked = true });
        }
        catch (ExternalKeyStoreWriteException)
        {
            return StatusCode(StatusCodes.Status500InternalServerError,
                new { error = "Не удалось сохранить отзыв на диск" });
        }
    }

    /// <summary>Расход по ключам за текущий месяц (файл usage-YYYY-MM.json пишет ExternalQuotaLedger,
    /// шаг Ф5; до первого внешнего запроса — нули).</summary>
    [HttpGet("usage")]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public IActionResult Usage()
    {
        var usage = store.GetUsage().ToDictionary(u => u.KeyId);
        return Ok(store.List().Select(k => new
        {
            keyId = k.Id,
            name = k.Name,
            monthTokens = usage.TryGetValue(k.Id, out var u) ? u.MonthTokens : 0L,
            dailyTokens = usage.TryGetValue(k.Id, out var d) ? d.DailyTokens : 0L,
            // Токены, списанные ОЦЕНКОЙ при обрыве без usage (разрез §6, «≈» в UI).
            estimatedTokens = usage.TryGetValue(k.Id, out var e) ? e.EstimatedTokens : 0L,
            monthlyTokenLimit = k.MonthlyTokenLimit,
            dailyTokenLimit = k.DailyTokenLimit,
        }));
    }

    // Кто выдал/отозвал ключ (аудит записи): имя из JWT, как у RemoteCommandsController.
    private string UserName => User.Identity?.Name ?? "неизвестный";

    // Три-состояние поля PATCH (хвост ревью Ф2, п.5): поля нет в теле → Unspecified
    // (значение не меняется); явный null → Clear (снять потолок); число → Set.
    // Ни число, ни null → 400 с текстом (как у валидации стора).
    private static QuotaPatch ToPatchValue(JsonElement? field)
    {
        if (field is null) return QuotaPatch.Unspecified;
        var value = field.Value;
        if (value.ValueKind == JsonValueKind.Null) return QuotaPatch.Clear();
        if (value.ValueKind != JsonValueKind.Number)
            throw new InvalidOperationException("Квота должна быть числом или null");
        return QuotaPatch.Set(value.GetInt64());
    }

    // DTO записи: всё, что видит админ, КРОМЕ хеша — он не нужен ни одному экрану.
    private static object ToDto(ExternalApiKey k) => new
    {
        id = k.Id,
        name = k.Name,
        prefix = k.Prefix,
        createdAt = k.CreatedAt,
        createdBy = k.CreatedBy,
        lastUsedAt = k.LastUsedAt,
        revokedAt = k.RevokedAt,
        revokedBy = k.RevokedBy,
        allowedModels = k.AllowedModels,
        monthlyTokenLimit = k.MonthlyTokenLimit,
        dailyTokenLimit = k.DailyTokenLimit,
        note = k.Note,
    };
}

public sealed class CreateExternalKeyRequest
{
    public string Name { get; set; } = "";
    public IReadOnlyList<string>? AllowedModels { get; set; }
    public long? MonthlyTokenLimit { get; set; }
    public long? DailyTokenLimit { get; set; }
    public string? Note { get; set; }
}

public sealed class UpdateExternalKeyLimitsRequest
{
    // JsonElement?, а не long? (хвост ревью Ф2, п.5): long? сливает «поле не прислано»
    // (свойство null) и «явный null» (снять потолок) в одно значение. JsonElement?
    // различает: свойства нет → null, есть с null → ValueKind=Null, есть число → Number.
    public JsonElement? MonthlyTokenLimit { get; set; }
    public JsonElement? DailyTokenLimit { get; set; }
}
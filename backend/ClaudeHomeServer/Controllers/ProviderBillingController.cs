using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Llm.Plans;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Controllers;

// Модель оплаты провайдеров (фича ba1509e6, волна 2, шаг Б1): админский срез «кто по
// подписке, кто по расходу» и запись выбора по ключу. Привязан к ключу llm — обращения
// идут в учёт отключения вертикали (как /api/usage/plans рядом).
//
// Ответ — ProviderBillingSlice резолвера как есть: безопасный DTO без ключей доступа, URL и
// env (их в типе нет). Сигналов в SignalR нет: полоса перечитывает срез после своих
// действий; PUT возвращает свежий срез сразу, чтобы правка была видна без второго запроса.
//
// Валидация ключа и запись — в резолвере и сторе (там же файловый замок и версия):
// контроллер только переводит машинный код отказа в HTTP. Код наружу — как есть: по нему
// фронт различает «ключа нет в каталоге», «этому провайдеру модель не выбирается»,
// «модель не из списка» и «состояние изменилось, перечитай».
[ApiController]
[Authorize(Roles = "admin")]
[Route("api/usage/provider-billing")]
[SubsystemUsage("llm")]
public class ProviderBillingController(ProviderBillingResolver billing) : ControllerBase
{
    [HttpGet]
    public IActionResult Get() => Ok(billing.GetSlice());

    // Поставить модель оплаты по ключу. Для правки существующей записи updatedAt обязателен:
    // это версия оптимистической конкуренции (свежая — из GET); расхождение — 409 без
    // изменения записи. Первый выбор — без updatedAt. Аудит (кто правил) —идентичность текущего
    // адмена, не из тела: тело не может заявить себя кем-то другим.
    [HttpPut("{key}")]
    public IActionResult Set(string key, [FromBody] SetRequest? req)
    {
        if (!billing.TrySetModel(key, req?.Model, req?.UpdatedAt, User.Identity?.Name, out var error))
            return WriteError(error);
        return Ok(billing.GetSlice());
    }

    private IActionResult WriteError(string? error) => error switch {
        ProviderBillingResolver.UnknownKeyError => NotFound(new { error }),
        ProviderBillingResolver.NotApplicableError => BadRequest(new { error }),
        ProviderBillingStore.InvalidError => BadRequest(new { error }),
        ProviderBillingStore.ConflictError => StatusCode(409, new { error }),
        _ => StatusCode(500, new { error }),
    };

    // Тело PUT: модель + версия хранимой записи. Ключ — в маршруте, не в теле (как у плана).
    public sealed record SetRequest(string? Model, DateTime? UpdatedAt);
}

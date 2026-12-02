using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Llm.Plans;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Controllers;

// Планы провайдеров и подписок и их прогнозы (разрез bbe6f109 §2.7, вариант Г): админская
// конфигурация «когда платим и хватит ли лимита». Привязана к ключу llm — обращения к ней
// идут в учёт отключения вертикали (как /api/usage рядом).
//
// Ответ — PlansSnapshot/PlanStatus из ProviderPlanService как есть: фронт не придумывает
// имён и не пересчитывает прогноз. Сигналов в SignalR нет: полоса обновляет себя сама после
// своих действий (макет «Планы и прогнозы»).
//
// Запись — только через ProviderPlanService (не через стор напрямую): там и файловый замок,
// и оптимистический план_conflict, и измерение периода при close-period из тех же статусов,
// что читает GET. Отказ провайдера баланса или выключенная Spend — статус в ответе, не 500.
[ApiController]
[Authorize(Roles = "admin")]
[Route("api/usage/plans")]
[SubsystemUsage("llm")]
public class UsagePlansController(ProviderPlanService plans) : ControllerBase
{
    // Границы даты оплаты по разрезу: сегодня минус год / плюс три года. Текст 400 —
    // формулировка макета §2.6.
    private const int MaxFutureYears = 3;
    private const int MaxPastYears = 1;

    // Карточки планов (план + расчёт) и кандидаты без плана — одним ответом; отдельного
    // запроса кандидатов нет. Spend выключена — analyticsAvailable=false и вердикт
    // «аналитика выключена» в строках, не 500.
    [HttpGet]
    public async Task<IActionResult> Get(CancellationToken ct) =>
        Ok(await plans.GetSnapshotAsync(ct));

    // Создать или заменить план. Для правки существующего updatedAt обязателен: это версия
    // оптимистической конкуренции (свежая — из GET). Расхождение с хранимым — 409
    // plan_conflict: чужая правка не перезаписывается вслепую. Новый план — без updatedAt.
    [HttpPut("{kind}/{key}")]
    public async Task<IActionResult> Upsert(string kind, string key,
        [FromBody] PlanUpsertRequest req, CancellationToken ct)
    {
        if (!ProviderPlanKinds.TryParse(kind, out var kindNorm))
            return BadRequest(new { error = "Неизвестный вид плана" });
        if (!ProviderPlanUnits.TryParse(req.Unit, out var unit))
            return BadRequest(new { error = "Неизвестная единица плана" });
        if (!ProviderPlanPeriods.TryParse(req.Period, out var period))
            return BadRequest(new { error = "Период должен быть больше нуля" });

        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        if (req.NextPaymentDate is not DateOnly date
            || date > today.AddYears(MaxFutureYears) || date < today.AddYears(-MaxPastYears))
            return BadRequest(new { error = "Дата оплаты должна быть в пределах трёх лет от сегодня" });

        if (req.Limit is double limit && limit <= 0)
            return BadRequest(new { error = "Лимит должен быть больше нуля" });
        if (req.Remaining is double remaining && req.Limit is double lim && remaining > lim)
            return BadRequest(new { error = "Остаток не может быть больше лимита" });

        var plan = new ProviderPlan {
            Kind = kindNorm,
            Key = key,
            DisplayName = req.DisplayName,
            Unit = unit,
            Currency = req.Currency,
            Amount = req.Amount ?? 0,
            Period = period,
            NextPaymentDate = date,
            Limit = req.Limit,
            Remaining = req.Remaining,
            RemainingAsOf = req.RemainingAsOf,
            AutoRenew = req.AutoRenew ?? true,
            UpdatedAt = DateTime.UtcNow,
            UpdatedBy = User.Identity?.Name,
        };
        if (!plans.TryUpsert(plan, req.UpdatedAt, out var error))
            return WriteError(error);
        return Ok(await plans.GetSnapshotAsync(ct));
    }

    // Удалить план; история закрытых периодов этого плана уходит вместе с ним (подтверждение
    // — на фронте). Нет плана — 404, а не молчаливый успех: опечатка в ключе не должна
    // выглядеть как «удалили».
    [HttpDelete("{kind}/{key}")]
    public async Task<IActionResult> Delete(string kind, string key, CancellationToken ct)
    {
        if (!plans.TryDelete(kind, key, out var error))
            return WriteError(error);
        return Ok(await plans.GetSnapshotAsync(ct));
    }

    // Явное действие «Оплачено — новый период»: строка закрытого периода с фактическими
    // значениями на момент закрытия + сдвиг даты оплаты на период. Сервер сам дату не
    // двигает — этот сдвиг и есть действие (разрез §2.8.6).
    [HttpPost("{kind}/{key}/close-period")]
    public async Task<IActionResult> ClosePeriod(string kind, string key,
        [FromBody] ClosePeriodRequest? req, CancellationToken ct)
    {
        var (ok, error) = await plans.TryClosePeriodAsync(kind, key, req?.UpdatedAt, ct);
        if (!ok) return WriteError(error);
        return Ok(await plans.GetSnapshotAsync(ct));
    }

    // Машинный код ошибки стора → HTTP: конфликт версии — 409, нет плана — 404,
    // неваливная запись — 400, отказ диска — 500. Код наружу — как есть ("plan_conflict"):
    // по нему фронт различает «перезагрузить и править заново» и «исправь поле».
    private IActionResult WriteError(string? error) => error switch {
        ProviderPlanStore.ConflictError => StatusCode(409, new { error }),
        "plan_not_found" => NotFound(new { error }),
        "plan_invalid" => BadRequest(new { error }),
        _ => StatusCode(500, new { error }),
    };

    // Тело PUT: поля плана (составной ключ — в маршруте, не в теле) + updatedAt хранимой
    // правки для конкуренции. Единицы и валюты не смешиваются: money несёт Currency,
    // quota — нет (валидатор стора это не ловит, но и фронт по макету их не даёт вместе).
    public sealed record PlanUpsertRequest(
        string? DisplayName,
        string? Unit,
        string? Currency,
        double? Amount,
        string? Period,
        DateOnly? NextPaymentDate,
        double? Limit,
        double? Remaining,
        DateOnly? RemainingAsOf,
        bool? AutoRenew,
        DateTime? UpdatedAt);

    // Тело close-period: только версия правки (для конкуренции с одновременным PUT).
    // Измеренные значения периода собирает сервер, не клиент.
    public sealed record ClosePeriodRequest(DateTime? UpdatedAt);
}

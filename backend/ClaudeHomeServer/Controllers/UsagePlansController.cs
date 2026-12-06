using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Llm;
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
public class UsagePlansController(
    ProviderPlanService plans,
    ProviderPlanStore store,
    // Одна точка состояния плана (модель оплаты, живость ключа, действующий цикл, разрешение
    // закрыть период). Лёгкая ветка обязана фильтровать тем же состоянием, что тяжёлая:
    // две проекции одного плана — полоса и карточка — разошлись бы молча.
    ProviderBillingResolver billing,
    // Подпись аккаунта Claude для строки напоминания — из того же пула, что видит карточка.
    ClaudeSubscriptionPool pool) : ControllerBase
{
    // Границы даты оплаты по разрезу: сегодня минус год / плюс три года. Текст 400 —
    // формулировка макета §2.6.
    private const int MaxFutureYears = 3;
    private const int MaxPastYears = 1;

    private const string ScopeReminder = "reminder";

    // Карточки планов (план + расчёт) и кандидаты без плана — одним ответом; отдельного
    // запроса кандидатов нет. Spend выключена — analyticsAvailable=false и вердикт
    // «аналитика выключена» в строках, не 500.
    // scope=reminder — ЛЁГКИЙ ответ для глобальной полосы-напоминания (прецедент
    // GET /api/usage?scope=limits): только строки «платим в ближайшие сутки», без прогноза,
    // балансов и кандидатов. Проекция — прямо из снимка стора: без балансов и прогноза
    // идти в ProviderPlanService не за чем, а его «аналитика выключена» полосе не нужна.
    // Серверный кэш здесь не заводим (осознанное отклонение от §8 макета): снимок стора
    // неизменяем, проекция стоит микросекунды, а кэш заморозил бы today/daysUntil.
    [HttpGet]
    public async Task<IActionResult> Get([FromQuery] string? scope = null, CancellationToken ct = default) {
        if (string.Equals(scope, ScopeReminder, StringComparison.OrdinalIgnoreCase))
            return Ok(BuildReminder());
        return Ok(await plans.GetSnapshotAsync(ct));
    }

    // Создать или заменить план. Для правки существующего updatedAt обязателен: это версия
    // оптимистической конкуренции (свежая — из GET). Расхождение с хранимым — 409
    // plan_conflict: чужая правка не перезаписывается вслепую. Новый план — без updatedAt.
    // Тело правки несёт только поля формы: история закрытых периодов и несказанный ручной
    // остаток сохраняются сервером в сторе (там же, где файловый замок) — правка суммы их
    // не трогает, и расчётный остаток не становится ручным (финальный вердикт F1 §2).
    [HttpPut("{kind}/{key}")]
    public async Task<IActionResult> Upsert(string kind, string key,
        [FromBody] PlanUpsertRequest req, CancellationToken ct)
    {
        if (!ProviderPlanKinds.TryParse(kind, out var kindNorm))
            return BadRequest(new { error = "Неизвестный вид плана" });
        if (!ProviderPlanUnits.TryParse(req.Unit, out var unit))
            return BadRequest(new { error = "Неизвестная единица плана" });
        // Дата и период — пара оплаченного цикла; здесь проверяются только заявленные значения:
        // границы даты и разбор периода. Требовать их или отвергать половину пары решает не
        // контроллер (матрицу Б2 он не дублирует): у режима «по расходу» их нет вовсе, а
        // неполный набор становится состоянием «требует настройки», а не 400 на входе.
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        if (req.NextPaymentDate is DateOnly date
            && (date > today.AddYears(MaxFutureYears) || date < today.AddYears(-MaxPastYears)))
            return BadRequest(new { error = "Дата оплаты должна быть в пределах трёх лет от сегодня" });

        string? period = null;
        if (!string.IsNullOrWhiteSpace(req.Period) && !ProviderPlanPeriods.TryParse(req.Period, out period))
            return BadRequest(new { error = "Период должен быть больше нуля" });

        // Граница прежнее: ноль на API — не значение и не маркер (400). Явное снятие
        // условия — отдельный контракт запроса (не поднят до решения постановщика).
        if (req.Limit is double limit && limit <= 0)
            return BadRequest(new { error = "Лимит должен быть больше нуля" });
        if (req.Remaining is double remaining && req.Limit is double lim && remaining > lim)
            return BadRequest(new { error = "Остаток не может быть больше лимита" });

        var plan = new ProviderPlan {
            Kind = kindNorm,
            Key = key,
            DisplayName = req.DisplayName,
            Unit = unit,
            // Пустая строка валюты — «валюту не заявляли», а не валюта "": нормализуем до null
            // до стора (стор "" принимает, а прогноз ниже сравнивал бы "" с USD).
            Currency = string.IsNullOrWhiteSpace(req.Currency) ? null : req.Currency,
            Amount = req.Amount ?? 0,
            Period = period,
            NextPaymentDate = req.NextPaymentDate,
            Limit = req.Limit,
            LimitStartDate = req.LimitStartDate,
            Remaining = req.Remaining,
            RemainingAsOf = req.RemainingAsOf,
            // Отсутствие поля — «автопродления не заявляли», а не «включить»: молча
            // включать его правкой нельзя (прежнее решение админа сохраняет стор; M1).
            AutoRenew = req.AutoRenew,
            UpdatedAt = DateTime.UtcNow,
            UpdatedBy = User.Identity?.Name,
        };
        // modelUpdatedAt — версия настройки оплаты, которую видел редактор (тот же
        // оптимистический контракт, что updatedAt плана): форма после смены модели не должна
        // сохранить прежние условия — отказ 409 без записи, форма перечитывает срез.
        if (!plans.TryUpsert(plan, req.UpdatedAt, req.ModelUpdatedAt, out var error))
            return WriteError(error);
        return Ok(await plans.GetSnapshotAsync(ct));
    }

    // Удалить план; история закрытых периодов этого плана уходит вместе с ним (подтверждение
    // — на фронте). Нет плана — 404, а не молчаливый успех: опечатка в ключе не должна
    // выглядеть как «удалили». Версия в теле обязательна, как у close-period: устаревшая
    // или отсутствующая — 409 plan_conflict, план и его история не тронуты (вердикт F1 §3):
    // удаление с устаревшего экрана не сносит более новый план.
    [HttpDelete("{kind}/{key}")]
    public async Task<IActionResult> Delete(string kind, string key,
        [FromBody] DeleteRequest? req, CancellationToken ct)
    {
        if (!plans.TryDelete(kind, key, req?.UpdatedAt, req?.ModelUpdatedAt, out var error))
            return WriteError(error);
        return Ok(await plans.GetSnapshotAsync(ct));
    }

    // Явное действие «Оплачено — новый период»: строка закрытого периода с фактическими
    // значениями на момент закрытия + сдвиг даты оплаты на период. Сервер сам дату не
    // двигает — этот сдвиг и есть действие (разрез §2.8.6). Версия в теле обязательна:
    // без неё или с устаревшей — 409 plan_conflict без записи (вердикт F1 §3).
    [HttpPost("{kind}/{key}/close-period")]
    public async Task<IActionResult> ClosePeriod(string kind, string key,
        [FromBody] ClosePeriodRequest? req, CancellationToken ct)
    {
        var (ok, error) = await plans.TryClosePeriodAsync(kind, key, req?.UpdatedAt, req?.ModelUpdatedAt, ct);
        if (!ok) return WriteError(error);
        return Ok(await plans.GetSnapshotAsync(ct));
    }

    // Машинный код ошибки стора → HTTP: конфликт версии — 409, нет плана — 404,
    // неваливная запись — 400, отказ диска — 500. Код наружу — как есть ("plan_conflict"):
    // по нему фронт различает «перезагрузить и править заново» и «исправь поле».
    // Лёгкая проекция полосы-напоминания: только автопродлеваемые планы с действующим
    // датированным циклом подтверждённого состояния и датой оплаты «сегодня/завтра»
    // (daysUntil ≤ 1, просрочка включается). Даты — UTC: сервер считает
    // today и daysUntil, клиент из локальных часов «завтра/сегодня» не выводит.
    // store.All — цельный неизменяемый снимок (стор заменяет его целиком при записи):
    // частично записанного плана читатель не видит, блокировка не нужна. DTO-строки —
    // новые объекты, живых ссылок стора в ответе нет.
    private ReminderResponse BuildReminder() {
        var asOf = DateTime.UtcNow;
        var today = DateOnly.FromDateTime(asOf);
        var due = new List<ReminderItem>();
        foreach (var p in store.All) {
            if (p.AutoRenew == false) continue;
            // Полное состояние плана — тот же резолвер, что у записи и у карточки: в полосу
            // идёт только действующий датированный цикл подтверждённого состояния. Режим
            // «по расходу» (даже с остатком прежней даты), план «требует настройки» и выбывший
            // ключ строкой оплаты не становятся; прежний план без модели остаётся — его
            // поведение держат Kind/Unit плана (режим совместимости, разрез d4041b9b §3).
            // Резолвер читает только стор настроек, реестр и пул: внешних запросов и
            // арифметики прогноза у него нет — лёгкий ответ по-прежнему не зовёт ни Spend,
            // ни баланс.
            var scope = billing.ResolvePlanScope(p.Kind, p.Key, p);
            if (!scope.CanClosePeriod) continue;
            // Значения строки — из той же пары «дата + период», которую проверяет резолвер:
            // без неё нет ни строки, ни просрочки.
            if (p.NextPaymentDate is not DateOnly payDate || !ProviderPlanPeriods.TryParse(p.Period, out _))
                continue;
            var daysUntil = payDate.DayNumber - today.DayNumber;
            if (daysUntil > 1) continue;
            // modelVersion — из того же разреза scope: полоса подтверждает close-period по
            // обеим версиям (updatedAt + modelVersion), как редактор по полному DTO. Без
            // неё строка при выбранной модели давала бы 409 billing_conflict (вердикт F2 §1).
            // Аккаунт строки — тем же правилом, что в PlanStatus (шаг Ш2): для провайдера
            // провайдер и подпись аккаунта, для подписки — "claude" и подпись пула.
            var isProvider = p.Kind == ProviderPlanKinds.Provider;
            var account = isProvider ? billing.FindPlanAccount(p.Key) : null;
            var subscription = isProvider ? null : pool.All.FirstOrDefault(s =>
                string.Equals(s.Key, p.Key, StringComparison.OrdinalIgnoreCase));
            due.Add(new ReminderItem(
                p.Kind, p.Key,
                string.IsNullOrWhiteSpace(p.DisplayName) ? p.Key : p.DisplayName,
                payDate, p.Period!, p.AutoRenew ?? true, p.Amount, p.Currency, daysUntil,
                p.UpdatedAt, scope.ModelVersion,
                isProvider ? account?.ProviderKey ?? LlmProviderConfig.ProviderKeyOf(p.Key) : "claude",
                isProvider
                    ? account?.Label
                    : string.IsNullOrWhiteSpace(subscription?.DisplayName) ? null : subscription.DisplayName));
        }
        due.Sort((a, b) => {
            var c = a.NextPaymentDate.CompareTo(b.NextPaymentDate);
            if (c != 0) return c;
            c = string.Compare(a.DisplayName, b.DisplayName, StringComparison.Ordinal);
            if (c != 0) return c;
            return string.Compare(a.Key, b.Key, StringComparison.Ordinal);
        });
        return new ReminderResponse(asOf, today, due, due.Count, HasMore: false);
    }

    private IActionResult WriteError(string? error) => error switch {
        ProviderPlanStore.ConflictError => StatusCode(409, new { error }),
        "plan_not_found" => NotFound(new { error }),
        "plan_invalid" => BadRequest(new { error }),
        // Валюта плана вне разрешённой (не USD) — отказ записи, не арифметика прогноза.
        ProviderPlanStore.CurrencyError => BadRequest(new { error }),
        // Несовместная пара вида и единицы — отказ записи на вход, а не режим на чтении (вердикт F1 §6).
        ProviderPlanStore.KindUnitPairError => BadRequest(new { error }),
        // Версия настройки оплаты не та: перечитать срез и править заново.
        ProviderBillingStore.ConflictError => StatusCode(409, new { error }),
        // Новый план без выбора модели и единица вне матрицы выбранной — 400 с машинным
        // кодом причины: фронт по нему показывает, чего не хватает (шаг Б3/К1).
        ProviderBillingResolver.ReasonModelRequired => BadRequest(new { error }),
        ProviderBillingResolver.ReasonUnitNotAllowed => BadRequest(new { error }),
        // Закрытие там, где нет действующего датированного цикла: состояние плана не
        // совпадает с действием — 409, без списания и без сдвига даты.
        ProviderPlanStore.NoCycleError => StatusCode(409, new { error }),
        ProviderPlanService.CloseNotAllowedError => StatusCode(409, new { error }),
        // Ключ плана провайдера — неизвестный аккаунт: запись по такому ключу невозможна.
        ProviderBillingResolver.UnknownKeyError => NotFound(new { error }),
        _ => StatusCode(500, new { error }),
    };

    // Тело PUT: поля плана (составной ключ — в маршруте, не в теле) + updatedAt хранимой
    // правки для конкуренции. Единицы и валюты не смешиваются: money несёт Currency,
    // quota — нет; совместность пары вида и единицы держит стор (KindUnitPairError → 400),
    // и фронт по макету таких пар не даёт вовсе.
    public sealed record PlanUpsertRequest(
        string? DisplayName,
        string? Unit,
        string? Currency,
        double? Amount,
        string? Period,
        DateOnly? NextPaymentDate,
        double? Limit,
        DateOnly? LimitStartDate,
        double? Remaining,
        DateOnly? RemainingAsOf,
        bool? AutoRenew,
        DateTime? UpdatedAt,
        // Версия настройки оплаты, которую видел редактор; null — «настройки не видел».
        DateTime? ModelUpdatedAt);

    // Тело close-period: только версия правки (для конкуренции с одновременным PUT) и
    // версия настройки, с которой читался экран. Измеренные значения периода собирает
    // сервер, не клиент.
    public sealed record ClosePeriodRequest(DateTime? UpdatedAt, DateTime? ModelUpdatedAt);

    // Тело DELETE: только версия хранимой правки (тот же клиент, что у close-period):
    // удаление с устаревшей версии — конфликт, а не снос более нового плана (вердикт F1 §3).
    public sealed record DeleteRequest(DateTime? UpdatedAt, DateTime? ModelUpdatedAt);

    // Ответ scope=reminder: строки «платим в ближайшие сутки» для глобальной полосы.
    // asOf — момент расчёта (ISO-UTC), today — дата UTC, по которой считается daysUntil;
    // totalDue — ровно due.Count; hasMore — загotovка пагинации (в v1 всегда false).
    public sealed record ReminderResponse(
        DateTime AsOf,
        DateOnly Today,
        IReadOnlyList<ReminderItem> Due,
        int TotalDue,
        bool HasMore);

    // Строка напоминания: daysUntil считает сервер (NextPaymentDate − today в UTC-датах);
    // 0 — сегодня, 1 — завтра, <0 — просрочка. displayName — DisplayName плана, пусто — Key.
    // updatedAt — версия плана: подтверждение оплаты (close-period) идёт по ней, как и
    // правка; без версии полоса подтверждала вслепую и сдвигала дату дважды (вердикт F1 §3).
    // modelVersion — версия настройки оплаты того же ключа (та, что отдал бы полный срез в
    // PlanStatus.modelVersion): close-period полосы идёт по обеим версиям, как правка
    // редактора; для аккаунтов Claude и без настройки — null, «версии нет» (вердикт F2 §1).
    public sealed record ReminderItem(
        string Kind,
        string Key,
        string DisplayName,
        DateOnly NextPaymentDate,
        string Period,
        bool AutoRenew,
        double Amount,
        string? Currency,
        int DaysUntil,
        DateTime UpdatedAt,
        DateTime? ModelVersion,
        // Аккаунт строки (эпик 0aa4777c): провайдер, к которому относится ключ, и подпись
        // аккаунта — то же правило, что у PlanStatus.
        string? ProviderKey,
        string? AccountLabel);
}

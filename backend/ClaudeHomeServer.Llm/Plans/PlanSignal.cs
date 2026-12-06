using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Llm.Plans;

// Сигнал свёрнутой карточки плана: ровно один тон и код на строку — «на что посмотреть
// прямо сейчас». ЧИСТАЯ функция: вход — уже собранный статус (никаких внешних запросов),
// выход — описание для фронта; текст человеку собирает фронт по коду.
//
// Отличается от вердикта: вердикт описывает состояние плана, сигнал — срочность. Их тоны
// могут расходиться («неиспользованный лимит» при платеже через два дня — вердикт спокойный,
// сигнал payment_3d). Не заменяет строку свежести снимков и янтарную кромку hasExhausted:
// окна без плана в сигнал не входят по построению — у строки без плана нет ни статуса,
// ни сигнала.
public sealed record PlanSignal(string Tone, string Code)
{
    public const string ToneRisk = "risk";
    public const string ToneWarn = "warn";
    public const string ToneInfo = "info";

    // risk — срок уже наступил или прогноз упирается в него; warn — близко к порогу;
    // info — требует внимания, но не срочности. Ровно один код на строку: при нескольких
    // признаках выигрывает сильный тон, внутри тона — первый по списку (срочнее к человеку).
    public const string PaymentOverdue = "payment_overdue";
    public const string Window90 = "window_90";
    public const string EtaBeforePayment = "eta_before_payment";
    public const string Window80 = "window_80";
    public const string Eta7d = "eta_7d";
    public const string Payment3d = "payment_3d";
    public const string Manual5d = "manual_5d";
    public const string NeedsConfirmation = "needs_confirmation";
    public const string NoSnapshot = "no_snapshot";

    // Пороги — константы здесь, как вердикты в PlanForecast: одна шкала срочности на весь
    // продукт. Окно читается из прогноза WindowPace (пересечение сброса и проекция к сбросу)
    // и из факта утилизации: факт срабатывает и без прогноза (окно только началось).
    public const double WindowHighPct = 90.0;
    public const double WindowWarnPct = 80.0;
    public const int EtaSoonDays = 7;
    public const int PaymentSoonDays = 3;
    public const int ManualStaleDays = 5;

    public static PlanSignal? Evaluate(PlanStatus status, DateOnly today) {
        // «Требует явного шага админа» — ПЕРВЫМ и как info, не risk (критерий Б1/c3):
        // у такой строки активной проекции нет (выбывший ключ, чужая единица, неполный
        // набор), её дата оплаты — недействующая память плана: ни напоминания, ни
        // просрочки по ней нет. Ждущий внимания выбор читается раньше срочности расхода.
        if (status.RequiresConfirmation) return new PlanSignal(ToneInfo, NeedsConfirmation);

        // Просрочка: дата оплаты уже прошла, а подтверждения оплаты не было (авто-закрытия
        // нет, §2.8.6) — самый сильный сигнал активной строки, читается и без прогноза
        // (вердикт overdue).
        if (status.NextPaymentDate is DateOnly payDate && payDate < today)
            return new PlanSignal(ToneRisk, PaymentOverdue);

        // Окно: прогноз текущего недельного окна (WindowPace) и факт утилизации.
        // 89.9 — ещё warn, 90.0 — risk: границы включительные к сильному тону. Факт
        // срабатывает и без прогноза — окно только началось, а утилизация уже высокая.
        var usedPct = status.WindowUsedPct;
        if (status.WindowPace?.CrossingAt != null || usedPct >= WindowHighPct)
            return new PlanSignal(ToneRisk, Window90);

        // Прогноз исчерпания раньше даты оплаты — «не дотянет до платежа» (eta < оплаты,
        // без просрочки). Дата ровно в день оплаты — не раньше: её здесь нет.
        if (status.EtaDate is DateOnly eta && status.NextPaymentDate is DateOnly pay
            && eta < pay)
            return new PlanSignal(ToneRisk, EtaBeforePayment);

        if (status.WindowPace?.ProjectedPct >= WindowWarnPct || usedPct >= WindowWarnPct)
            return new PlanSignal(ToneWarn, Window80);

        // Прогноз исчерпания в горизонте недели: ровно на 7-й день — ещё сигнал,
        // на 8-й — уже нет.
        if (status.EtaDate is DateOnly etaSoon
            && etaSoon.DayNumber - today.DayNumber <= EtaSoonDays)
            return new PlanSignal(ToneWarn, Eta7d);

        // Платёж на пороге: ровно через 3 дня — warn, через 4 — уже нет. Просрочка
        // (отрицательная дистанция) взята сильным тоном выше.
        if (status.NextPaymentDate is DateOnly upcoming
            && upcoming.DayNumber - today.DayNumber is >= 0 and <= PaymentSoonDays)
            return new PlanSignal(ToneWarn, Payment3d);

        // Ручной остаток старше пяти дней — цифра, которую кто-то забыл обновить:
        // ровно 5 дней — ещё сигнал, 6 — уже нет.
        if (status.RemainingSource == "manual" && status.RemainingAsOf is DateOnly asOf
            && today.DayNumber - asOf.DayNumber >= ManualStaleDays)
            return new PlanSignal(ToneWarn, Manual5d);

        // Квота живого плана без единого окна с данными — смотреть не на что:
        // info, не warn: absence данных — не угроза расхода.
        if (status.Unit == ProviderPlanUnits.Quota
            && status.WindowPace is null && status.WindowUsedPct is null)
            return new PlanSignal(ToneInfo, NoSnapshot);

        return null;
    }
}

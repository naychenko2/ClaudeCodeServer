using System.Collections.Concurrent;
using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Text;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.ChildMode;
using ClaudeHomeServer.Services.Llm;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Controllers;

/// <summary>
/// Онбординг правил детского режима: чат-интервью с закреплённым тьютором, в котором ребёнку
/// объясняют правила, уже выставленные админом (KM-B6b, ADR-041 «Контракт», ручки №6–7).
///
/// start идемпотентен: незавершённый чат онбординга (тот же поиск, что исключает его из списка
/// чатов KM-B6a: OnboardingKind = ChildRules) возвращается как есть, нового — новый чат с
/// закреплёнными полями как у KM-B6a. Перед резюмом незавершённый чат догоняется к живому профилю
/// (SessionManager.RepinChildRulesAsync, Г32): смена поставщика, пропущенная PUT'ом под идущим
/// ходом, дотягивается следующим входом ребёнка, а не вторым сохранением профиля взрослым; под ещё
/// идущим ходом поля не двигаются, а отказ называет ожидание. agree пишет ТОЛЬКО
/// RulesAgreedAt/RulesSummary под тем же локом UserStore, что и админский PUT: согласие не затирает
/// лимиты, правка лимитов — согласие.
/// Сброс согласия — только админ (resetRules, KM-B1e).
///
/// Первое сообщение — та же процедура, что у OnboardingController.user/start: лок kickoff с
/// try-захватом, проверка немоты, системная директива тьютору — она пересказывает правила из
/// профиля, поэтому живёт здесь, а не в OnboardingPrompts (те статичны, правила — из стора).
/// apply-transcript сюда не перенесён: он переписывает персону, детская ручка пишет только
/// факт согласия (ADR-041 «Отвергнуто»).
///
/// Порядок отказов: start — 403 not_child → 503 policy_unavailable → 409 rules_already_agreed;
/// agree — 403 not_child → 400 summary_empty → 400 summary_too_long → 404 not_rules_chat →
/// 409 rules_already_agreed; если профиль пропал между проверкой согласия и записью —
/// 503 policy_unavailable. Необработанного исключения наружу нет: сбой чтения, расчёта или
/// создания — 503.
///
/// Г23: отказ первого входа называет причину, а не прячет её под общим 503. Порядок после
/// rules_already_agreed: маршрут профиля не резолвится (ChildRoute.Evaluate, И2″) → 409
/// route_unavailable; окно/дневный лимит/бюджет (ChildLimitsCalculator, И3; rulesExempt снимает
/// только rules_pending) → 409 {code: состояние через ToWire}; существующий чат не сверяется с
/// живым маршрутом (IChildModeGate.LaunchMismatch) → 409 chat_mismatch.
/// </summary>
[ApiController]
[Authorize]
[Route("api/child")]
// Причина отказа первого входа — только эти три точки: ChildLimitsCalculator (окно/лимит/бюджет),
// ChildRoute (маршрут профиля, И2″) и сверка LaunchMismatch у гейта. Пул и реестр — вход только
// для ChildRoute.Evaluate: та же чистая функция, что у валидатора профиля и у сверки запуска.
// Реестр опционален (тот же приём, что у ChildModeGate): без него Evaluate — fail-closed
// (ChildRoute.cs:133: «providers == null — отказ»), т.е. 409 route_unavailable с причиной в
// журнале, а не 500 на неконструируемом контроллере.
// Атрибута SubsystemUsage здесь нет: ручка детская (ядро), а не обращение к вертикали llm —
// приписал бы все эндпоинты онбординга вертикали (тот же порядок, что у ChildChatsController).
public class ChildRulesController(
    IChildModePolicy policy,
    IChildModeGate childGate,
    ChildLimitsCalculator limits,
    UserStore users,
    SessionManager sessions,
    ClaudeSubscriptionPool? pool,
    ILogger<ChildRulesController> logger,
    LlmProviderRegistry? providers = null) : ControllerBase
{
    private string UserId => User.FindFirstValue(JwtRegisteredClaimNames.Sub)!;

    // Идемпотентность double-start (две вкладки): поиск и создание чата атомарны под
    // per-ключевым семафором по ownerId — иначе параллельные start породили бы два чата
    // онбординга. Статический реестр: контроллер per-request, а гонка межзапросная
    // (тот же приём, что у OnboardingController). Ключей: rules:{userId} — по числу детей,
    // kickoff:{chatId} — по числу чатов онбординга; не чистятся.
    private static readonly ConcurrentDictionary<string, SemaphoreSlim> Locks = new();

    private static SemaphoreSlim LockFor(string key) =>
        Locks.GetOrAdd(key, _ => new SemaphoreSlim(1, 1));

    [ChildAllowed]
    [HttpPost("rules/start")]
    public async Task<IActionResult> Start()
    {
        if (policy.For(UserId) is not { } snapshot)
            return ChildError(403, "not_child", "Эта ручка только для детей.");
        if (snapshot.DenyAll || snapshot.Profile is null)
            return Unavailable();

        var gate = LockFor("rules:" + UserId);
        // Ожидание лока — вне try: отмена запроса в очереди не должна уходить необработанным
        // исключением в пайплайн.
        try { await gate.WaitAsync(HttpContext.RequestAborted); }
        catch (OperationCanceledException) { return BadRequest(new { code = "cancelled", message = "Операция отменена" }); }

        Session? chat = null;
        ChildProfile? profile = null;
        IActionResult? earlyReturn = null;
        try
        {
            // Перечитываем профиль под локом: параллельный start или resetRules админа могли
            // сменить состояние, пока этот запрос стоял в очереди. Нечитаемый под локом профиль
            // (DenyAll) — тот же 503, что и до лока: отказ обязан стоять до всякого создания чата.
            var fresh = policy.For(UserId);
            if (fresh is not { DenyAll: false, Profile: { } live })
                earlyReturn = Unavailable();
            else
            {
                // Профиль под локом живой и читаемый: всё дальше — только по нему
                // (отказ первого входа, закрепление чата, kickoff тьютора).
                profile = live;
                earlyReturn = FirstEntryRefusal(live);
                if (earlyReturn is null)
                {
                    // Г32: догон незавершённого чата правил к живому профилю — до резюма и сверки
                    // запуска. PUT со сменой поставщика пропускает чат с идущим ходом
                    // (RepinOneChildChatAsync), а догона на старте хода (LiveRouteFor /
                    // CatchUpChildChatAsync) чату правил не расширяется: он не ходит по урокам.
                    // Без этой точки следующий вход отказывал 409 chat_mismatch, и выходом был
                    // неочевидный второй PUT профиля. Догон — тот же RepinChildRulesAsync, что в
                    // PUT: принятый маршрут профиля (LiveRulesRouteFor), идущий ход не прерывается,
                    // транскрипт копируется только на свободном чате, сериализация — тем же
                    // ChildRepinGate (строгий порядок общий с PUT). Согласованный чат правил —
                    // история, он снимается кандидатом там же.
                    await sessions.RepinChildRulesAsync(UserId);
                    // Резюм: живой незавершённый чат онбординга возвращается как есть
                    // (GetProjectlessChats уже отдаёт по UpdatedAt убыв. — берём последний).
                    chat = sessions.GetProjectlessChats(UserId)
                        .FirstOrDefault(s => s.OnboardingKind == OnboardingKinds.ChildRules && s.ChildSpace != null);
                    if (chat is null)
                    {
                        // Закреплённые поля — как у чата «Уроки» (KM-B6a): сверка И1-бис и лимиты И3
                        // идут внутри старта хода; чат правил — единственное исключение И3 (ChildModeGate).
                        chat = await sessions.CreateChatAsync(UserId, ChildModeLaunch.RequiredMode,
                            model: live.Model, personaId: live.TutorPersonaId,
                            onboardingKind: OnboardingKinds.ChildRules, childSpace: ChildSpaces.Lessons,
                            providerKey: live.ProviderKey);
                        // CanonicalizeModel мог переписать модель — закрепляем ровно профильную
                        if (chat.Model != live.Model)
                        {
                            chat.Model = live.Model;
                            sessions.SaveSessions();
                        }
                    }
                    else if (childGate.LaunchMismatch(UserId, chat) is { } mismatch)
                    {
                        // Параллельный PUT мог зафиксировать новый маршрут МЕЖДУ догоном и сверкой:
                        // догон читал живой профиль до записи PUT (UsersController.SetChildProfileChecked),
                        // а сверка — уже после, когда чат ещё не перезакреплён (RepinChildRulesAsync PUT'а
                        // зовётся только после провижна). Повторный догон идемпотентен и приводит чат к
                        // актуальному профилю; если расхождение осталось (живой ход, непринятый маршрут,
                        // сбой переноса) — отказ ниже. Без повтора вход отказывал 409 chat_mismatch,
                        // хотя PUT уже всё доделает: гонка «PUT ↔ вход» (Г32 c4).
                        await sessions.RepinChildRulesAsync(UserId);
                        if (childGate.LaunchMismatch(UserId, chat) is { } retryMismatch)
                        {
                            mismatch = retryMismatch;
                            // Существующий чат не сверяется с живым маршрутом (полями профиля): резюм
                            // вернул бы чат, который не сможет ходить. Внутренняя причина сверки —
                            // в журнале; ребёнку — текст без обещания уведомления: эта точка события
                            // child/route-refusal не публикует (единственная публикация —
                            // ChildModeGate.LogRefusal), обещания здесь не будет никогда — тот же
                            // выбор, что у TurnRefusalFor для чата правил (ChildModeGate.cs:121-123).
                            logger.LogWarning("Детский режим: чат онбординга правил не сверяется с живым маршрутом (owner {Owner}, chat {Chat}): {Reason}",
                                UserId, chat.Id, mismatch);
                            // Догон не дотянул чат: под идущим ходом перенос на нового поставщика
                            // отложен (RepinOneChildChatAsync). Wire-код остаётся прежним —
                            // chat_mismatch, нового не заводим, — но текст называет причину честно:
                            // «дождись окончания ответа», а не общий «не совпадает». Ошибки здесь нет:
                            // для чата правил расхождение полей при живом ходе — ровно этот отложенный
                            // перенос (тот же пропуск, что у PUT), и после конца хода его дотягивает
                            // следующий вход.
                            earlyReturn = sessions.HasTurnInFlight(chat.Id)
                                ? ChildError(409, "chat_mismatch", "Тьютор ещё отвечает. Дождись окончания ответа и открой разговор ещё раз.")
                                : ChildError(409, "chat_mismatch", ChildRoute.RefusedTextNoGuardians);
                        }
                    }
                }
            }
        }
        catch (Exception e)
        {
            logger.LogWarning(e, "Детский режим: онбординг правил не открыт (owner {Owner})", UserId);
            earlyReturn = Unavailable();
        }
        finally { gate.Release(); }

        if (earlyReturn is not null) return earlyReturn;

        await EnsureKickoffAsync(chat!, profile!);
        return Ok(new { sessionId = chat!.Id });
    }

    // Отказы первого входа по живому профилю (Г23): null — чат можно открывать. Порядок —
    // контрактный: rules_already_agreed → route_unavailable → <состояние И3>. Каждый называет
    // причину, а не общий 503: 503 остаётся только за нечитаемым профилем и за сбоем расчёта.
    private IActionResult? FirstEntryRefusal(ChildProfile profile)
    {
        if (profile.RulesAgreedAt is not null)
            return ChildError(409, "rules_already_agreed", "Правила уже согласованы — уроки открыты.");

        // Маршрут профиля (И2″) — то, чем этот чат будет открыт: не резолвится — открыть нечем.
        // Согласие на риск — поле живого профиля (решение 26), его читает вызывающий. Текст —
        // без обещания уведомления: эта точка события child/route-refusal не публикует (единственная
        // публикация — ChildModeGate.LogRefusal), «уведомление отправлено» было бы неправдой даже
        // при опекунах — тот же выбор, что у ChildRoute.Resolve. Причина отказа (Refusal) — в
        // журнале: по ней взрослый отличит «нет маршрута» от «модели не той» и от «нет согласия
        // на риск»; в ответе внутреннего имени причины нет никогда.
        if (ChildRoute.Evaluate(profile.ProviderKey, profile.Model,
                profile.RouteRiskAcknowledgedAt is not null, pool, providers) is { Refusal: { } refusal })
        {
            logger.LogWarning("Детский режим: маршрут профиля ребёнка {Owner} не развёрнут: {Reason}",
                UserId, refusal);
            return ChildError(409, "route_unavailable", ChildRoute.RefusedTextNoGuardians);
        }

        // Окно, дневной лимит и бюджет действуют и на чат правил: исключение И3 снимает только
        // rules_pending (отсюда rulesExempt). Отказ — та же форма, что у создания урока (№3):
        // {code: состояние через ToWire} + текст И3.
        try
        {
            if (limits.Evaluate(UserId, ChildSpaces.Lessons, DateTimeOffset.UtcNow, rulesExempt: true) is { } status
                && ChildLimitsCalculator.Blocks(status.State))
                return new JsonResult(new { code = ChildStateJsonConverter.ToWire(status.State), message = ChildLimitTexts.For(status.State) })
                    { StatusCode = 409 };
        }
        catch (Exception e)
        {
            logger.LogWarning(e, "Детский режим: лимиты не посчитались при старте онбординга правил (owner {Owner})", UserId);
            return Unavailable();
        }
        return null;
    }

    // Запись согласия в профиль (RulesAgreedAt/RulesSummary): DenyAll-ребёнку закрыта гейтом до тела
    // ([ChildRequiresProfile], ADR-041 ред. 9) — при нечитаемом профиле согласие не ставится.
    [ChildAllowed]
    [ChildRequiresProfile]
    [HttpPost("rules/agree")]
    public IActionResult Agree([FromBody] ChildRulesAgreeRequest req)
    {
        if (policy.For(UserId) is null)
            return ChildError(403, "not_child", "Эта ручка только для детей.");

        // Бюджет ADR-041: 1..2000 символов; leading/trailing пробелы — не содержание.
        var summary = (req.Summary ?? "").Trim();
        if (summary.Length == 0)
            return ChildError(400, "summary_empty", "Скажи в двух словах, о чём договорились.");
        if (summary.Length > 2000)
            return ChildError(400, "summary_too_long", "Слишком длинно — хватит пары фраз.");

        // Чужой, не детский и не онбординг правил — одно тело 404 (существование не раскрываем)
        var chat = req.SessionId is { } sid ? sessions.GetOwnedVisible(sid, UserId) : null;
        if (chat is null || chat.OnboardingKind != OnboardingKinds.ChildRules || chat.ChildSpace is null)
            return ChildError(404, "not_rules_chat", "Это не чат правил.");

        if (policy.For(UserId)?.Profile?.RulesAgreedAt is not null)
            return ChildError(409, "rules_already_agreed", "Правила уже согласованы.");

        // Чтение-изменение-запись под локом UserStore (AgreeChildRules): пишутся ТОЛЬКО
        // RulesAgreedAt/RulesSummary живого профиля — лимиты и тьютор целы при параллельном
        // PUT админа. false — согласие уже поставил кто-то раньше (одна гонка — один 200)
        // или профиль пропал между проверкой выше и записью (отключение режима взрослым
        // посреди запроса). Ответ по живому состоянию: 409 только если согласовано на самом
        // деле, иначе 503 — ложного «уже согласовано» при пропавшем профиле нет.
        var at = DateTime.UtcNow;
        if (!users.AgreeChildRules(UserId, at, summary))
            return policy.For(UserId)?.Profile?.RulesAgreedAt is not null
                ? ChildError(409, "rules_already_agreed", "Правила уже согласованы.")
                : Unavailable();

        return Ok(new { rulesAgreedAt = at });
    }

    // Первый ход тьютора — та же процедура, что EnsureKickoffAsync у OnboardingController:
    // и создание, и резюм проходят через неё, без неё чат открывается «немым». Лок
    // kickoff:{id} с try-захватом: параллельный start, пока kickoff в полёте, уходит сразу.
    // Сбой kickoff не рушит start: чат уже создан, следующий start повторит попытку.
    private async Task EnsureKickoffAsync(Session session, ChildProfile profile)
    {
        var gate = LockFor("kickoff:" + session.Id);
        if (!await gate.WaitAsync(0))
            return; // kickoff уже в полёте (параллельный start) — второго не нужно
        try
        {
            // Перечитываем под локом: статус и история могли смениться с момента резолва в start.
            // Путь человека — GetOwnedVisible (сторож HumanSessionAccessGuard): для своего
            // projectless-чата CanSee = владение (SessionAccess.cs:24), семантика та же.
            var fresh = sessions.GetOwnedVisible(session.Id, UserId);
            if (fresh is null) return;
            var history = await sessions.GetHistoryAsync(fresh.Id);
            if (!IsMuteRulesChat(history, fresh.Status)) return;
            await sessions.SendMessageAsync(fresh.Id, RulesKickoffDirective(profile),
                [], systemDirective: true, senderUserId: UserId);
        }
        catch (Exception ex)
        {
            // Молчание недопустимо: в проде без лога причину «немого чата» не найти
            logger.LogError(ex, "Детский режим: сбой kickoff онбординга правил {SessionId}", session.Id);
        }
        finally { gate.Release(); }
    }

    // Критерий «чат немой» — тот же, что IsMuteOnboarding у OnboardingController: нет реплик
    // собеседника; нет неслужебных сообщений пользователя (затравка в истории есть, в ленте
    // невидима); статус не Working и не Waiting — без проверки статуса повторный start в окно
    // между доставкой и первым ответом задублировал бы первую реплику.
    private static bool IsMuteRulesChat(IReadOnlyList<StoredMessage> history, SessionStatus status) =>
        status is not (SessionStatus.Working or SessionStatus.Waiting)
        && !history.Any(m => m is StoredTextMessage)
        && !history.Any(m => m is StoredUserMessage { SystemDirective: not true });

    // Затравка тьютора: правила пересказываются из живого профиля — их выставил админ, тьютор
    // их объясняет, а не выставляет (ADR-041 §5). Текст фактов — из ChildProfile.Spaces и
    // бюджетов; формулировку для ребёнка тьютор строит сам.
    private static string RulesKickoffDirective(ChildProfile profile)
    {
        var sb = new StringBuilder();
        sb.AppendLine("[Системный старт онбординга правил] Ребёнок только что открыл знакомство с правилами «Уроков». " +
            "Правила уже выставил взрослый — тьютор их объясняет, а не выставляет. Факты такие:");
        var lessons = profile.Spaces.TryGetValue(ChildSpaces.Lessons, out var s) ? s : null;
        if (lessons?.Windows.Count > 0)
            foreach (var w in lessons.Windows)
            {
                var days = w.Weekdays is { Count: > 0 } wd
                    ? string.Join(", ", wd.Order().Select(d => WeekdayNames[d - 1]))
                    : "в любой день";
                sb.AppendLine($"— уроки разрешены в окно {w.From}–{w.To}, {days}.");
            }
        else
            sb.AppendLine("— окна уроков ещё не выставлены — честно скажи об этом и не выдумывай.");
        if (lessons?.DailyMinutes is { } minutes)
            sb.AppendLine($"— дневной предел присутствия: {minutes} мин.");
        if (profile.DailyBudgetUsd is { } daily)
            sb.AppendLine($"— дневной предел расхода: ${daily}.");
        if (profile.MonthlyBudgetUsd is { } monthly)
            sb.AppendLine($"— месячный предел расхода: ${monthly}.");
        sb.AppendLine("Начни первым: коротко поздоровайся и объясни эти правила простым языком — что можно, " +
            "когда, сколько времени; что случится, когда время или бюджет кончатся; что при «мне неприятно» " +
            "можно остановить всё кнопкой. Спроси, согласен ли ребёнок жить по этим правилам. Когда согласится — " +
            "сформулируйте вместе короткий итог (пара фраз о том, что запомнили): он сохранится как согласие. " +
            "Правила не меняй и не обещай изменить: их правит только взрослый. Ход за тобой, не жди реплики от ребёнка.");
        return sb.ToString().TrimEnd();
    }

    private static readonly string[] WeekdayNames = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

    private static JsonResult Unavailable() =>
        ChildError(503, "policy_unavailable", "Настройки режима не читаются — попросите взрослого проверить.");

    private static JsonResult ChildError(int status, string code, string message) =>
        new(new { code, message }) { StatusCode = status };
}

// Тело POST /api/child/rules/agree (ADR-041, ручка №7): summary 1..2000 символов.
public record ChildRulesAgreeRequest(string? SessionId, string? Summary);

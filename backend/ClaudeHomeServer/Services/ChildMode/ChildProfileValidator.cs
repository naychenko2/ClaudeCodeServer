using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;

namespace ClaudeHomeServer.Services.ChildMode;

/// <summary>
/// Проверки входа админ-ручки детского профиля (KM-B1e, ADR-041 «Контракт», ручка №10).
/// Чистая функция: принимает тело + живого пользователя стора + пул подписок, возвращает
/// отказ {code, message} или null. Коды — буквально из ADR: фронт переводит их в свой текст
/// (features/childMode/ChildProfileEditor). Порядок — по таблице ADR: среда, провайдер,
/// окна/пространства, опекуны.
/// Живёт отдельно от контроллера: та же валидация нужна ручке кабинета опекуна волны 2
/// (IGuardianAccess.UpdateProfileAsync, заметка «Детский режим — волна 2»).
/// </summary>
public static class ChildProfileValidator
{
    public sealed record Reject(string Code, string Message);

    // Известные ключи пространств (ChildSpaces, ADR-041 §6): волна 1 — «Уроки»; «studio»
    // заложен, чтобы формат не менять. Сторонний ключ — invalid_space: лимиты по нему не
    // прочитает ни один потребитель, а опечатка админа в профиле висела бы вечно.
    private static readonly HashSet<string> KnownSpaces = new(StringComparer.Ordinal)
    {
        ChildSpaces.Lessons,
        ChildSpaces.Studio,
    };

    public static Reject? Validate(ChildProfileDto req, User user, IUserStore users, ClaudeSubscriptionPool pool,
        LlmProviderRegistry providers)
    {
        // Ход ребёнка идёт в песочнице (И2/И4): среда после появления чатов не меняется
        // (guard в UsersController.Update), поэтому локальному пользователю режим не включается.
        if (user.ExecutionEnvironment != ExecutionEnvironments.Container)
            return new("not_container", "Детский режим включается только пользователям со средой исполнения container.");

        // Маршрут профиля — тот, что несёт чат правил (тот же ChildRoute.Evaluate, что на запуске).
        // Профиль без маршрутов («не настроен») допустим: пустые providerKey и model не резолвятся
        // ни в какую запись, а нечитаемый профиль уже закрыт политикой (ChildModePolicy.IsValid →
        // DenyAll, уроки и чат правил не стартуют). Отказывать при включении — значило бы запрещать
        // настройку по частям: админ не смог бы сохранить лимиты, ещё не выбрав поставщика.
        // Согласие здесь не берётся из снимка user.ChildMode (Г33, дефект 32138272): снимок,
        // прочитанный до записи, не авторизует фиксацию — параллельный отзыв между чтением и
        // записью пропустил бы рискованный маршрут. Этот проход отвечает за форму маршрута при
        // приказе тела «поставить» или «не трогать»; решение по ЖИВОМУ согласию — за операцией
        // записи (CheckRoute под локом стора, тот же Evaluate и те же коды).
        // Отзыв галкой (Г37): окно шлёт PUT всем профилем, поэтому снятая галка приходит вместе
        // с ЖИВЫМ маршрутом — этот проход такое тело пропускает: принятие маршрута здесь не
        // проверяется. Совпадает ли маршрут тела живому — решает CheckRoute под локом стора
        // (по живому профилю, не по снимку); другой маршрут без согласия отбивается там же.
        if (req.AcknowledgeRouteRisk != false
            && (!string.IsNullOrWhiteSpace(req.ProviderKey) || !string.IsNullOrWhiteSpace(req.Model)))
        {
            if (RouteReject(ChildRoute.Evaluate(req.ProviderKey, req.Model, req.AcknowledgeRouteRisk != false, pool, providers),
                    "профиля", req.ProviderKey) is { } profileRoute)
                return profileRoute;
        }

        if (ValidateSpaces(req.Spaces) is { } spaceError) return spaceError;

        // Предметы (Т2a, разрез §2): проверяется только то, что есть в теле — PUT без subjects
        // (null) не перечёркивает список: живые предметы сохраняет стор (SetChildProfile).
        if (ValidateSubjects(req.Subjects) is { } subjectError) return subjectError;

        // Опекун — реальный пользователь: уведомление стоп-сигнала и кабинет волны 2
        // должны указывать на живую учётку, а не в пустоту.
        // Разграничение (Г13, дефект 6efb3ce6): несуществующий id, уже лежащий в ЖИВОМ профиле, —
        // остаток удаления до каскада UserStore.Delete: он не блокирует всю правку (стор снимет
        // его при записи, SetChildProfile). Заведомо новый несуществующий id — опечатка админа:
        // остаётся guardian_not_found, иначе мусор записался бы в профиль.
        var liveGuardians = user.ChildMode?.GuardianUserIds;
        foreach (var guardianId in req.GuardianUserIds ?? [])
        {
            if (users.GetById(guardianId) is null && liveGuardians?.Contains(guardianId) != true)
                return new("guardian_not_found", "Среди опекунов есть id несуществующего пользователя.");
        }

        return null;
    }

    /// <summary>
    /// Решение по маршруту профиля на ГРАНИЦЕ ФИКСАЦИИ записи (Г33, дефект 32138272): та же
    /// ChildRoute.Evaluate и те же коды отказа, что у <see cref="Validate"/>, но согласие — по
    /// ЖИВОМУ профилю, а не по снимку запроса. Вызывается из операции записи стора под его локом
    /// (UserStore.SetChildProfileChecked): снимок, прочитанный до записи, фиксацию не авторизует —
    /// параллельный отзыв, зафиксированный первым, отказывает рискованному маршруту.
    /// Трёхзначный acknowledgeRouteRisk тела: true — «поставить» (согласие будет), false —
    /// «отозвать» (его не будет), поле не передано — решение по живому профилю.
    /// live только читается: мутировать его под локом стора вызывающему нельзя.
    /// </summary>
    public static Reject? CheckRoute(ChildProfileDto req, ChildProfile? live, ClaudeSubscriptionPool pool,
        LlmProviderRegistry providers)
    {
        if (string.IsNullOrWhiteSpace(req.ProviderKey) && string.IsNullOrWhiteSpace(req.Model))
            return null;

        // Отзыв галкой при живом маршруте (Г37): окно шлёт PUT всем профилем, поэтому false
        // приходит вместе с тем же маршрутом, что уже стоит. Это снятие согласия, а не фиксация
        // нового рискованного маршрута — пропускаем. Равенство — по ЖИВОМУ профилю под локом
        // стора (не по снимку контроллера: доверие снимку — дефект Г33). Другой маршрут без
        // согласия остаётся прежним громким отказом (route_risk_unacknowledged). Здоровье
        // живого маршрута отзыв не гейтит: маршрут уже выставлен, его проверки — на запуске.
        if (req.AcknowledgeRouteRisk == false && live is not null
            && string.Equals(req.ProviderKey ?? "", live.ProviderKey, StringComparison.Ordinal)
            && string.Equals(req.Model ?? "", live.Model, StringComparison.Ordinal))
            return null;

        var consent = req.AcknowledgeRouteRisk switch
        {
            true => true,
            false => false,
            _ => live?.RouteRiskAcknowledgedAt is not null,
        };
        return RouteReject(ChildRoute.Evaluate(req.ProviderKey, req.Model, consent, pool, providers),
            "профиля", req.ProviderKey);
    }

    /// <summary>
    /// Готовность профиля к первому входу ребёнка — для взрослого, который его настраивает (Г26):
    /// чем закрыт путь к чату правил на момент чтения. Чистая функция по СНИМКЮ профиля (тому же,
    /// что отдаёт ручка): ничего не решает, не пишет и прав не требует; вердикт даёт всегда —
    /// «сбой проверки» (профиля нет / он не читается политикой) решает ВЫЗЫВАЮЩИЙ, не давая
    /// функции разбирать то, что она не видит.
    /// Маршрут — та же чистая ChildRoute.Evaluate, что на запуске и в Validate (правил отбора
    /// в двух местах нет); согласие — состояние снимка (acknowledgeRouteRisk), поле живого профиля
    /// здесь не читается (тот же порядок, что у Evaluate). Окна «Уроков» — тот же разбор границы,
    /// что у ValidateSpaces. Порядок причин — как у первого входа (ChildRulesController.
    /// FirstEntryRefusal): сначала маршрут, потом окна; имена — те же wire-токены, что отдают
    /// 409 первого входа и rulesBlockedBy статуса.
    /// </summary>
    public static ChildReadinessDto EvaluateReadiness(ChildProfileDto profile, ClaudeSubscriptionPool pool,
        LlmProviderRegistry providers)
    {
        var decision = ChildRoute.Evaluate(profile.ProviderKey, profile.Model,
            profile.AcknowledgeRouteRisk == true, pool, providers);
        var windowsEmpty = !HasLessonWindows(profile);

        return new ChildReadinessDto(
            decision.Accepted,
            decision.Refusal is { } refusal ? ToWireReason(refusal) : null,
            windowsEmpty,
            !decision.Accepted ? OnboardingBlockedByRouteUnavailable
                : windowsEmpty ? ChildStateJsonConverter.ToWire(ChildState.OutOfWindow)
                : null);
    }

    // «Маршрут профиля не развёрнут» — то же имя, чем называет это 409 первого входа
    // (ChildRulesController.FirstEntryRefusal; там оно пока литералом — свести его к этой
    // константе правка той ручки, вне этой задачи). readiness и живой отказ обязаны называть
    // одну причину одним токеном: два имени одной проблемы фронт (Г28) читал бы как два
    // разных состояния. Смена токена в 409 краснит
    // GetProfile_ПричиныReadiness_ТемиЖеЧтоУЖивогоОтказа — он сторож равенства, а не
    // обещание, что источник один.
    public const string OnboardingBlockedByRouteUnavailable = "route_unavailable";

    // Имя отказа для взрослого — camelCase-имя члена ChildRouteRefusal (тот же словарь, что у
    // самого ChildRoute; нового словаря отказа не заводим). Принятый маршрут не имеет причины:
    // null. Инвариант: у routeOk=false причина названа всегда — новый член enum'а выходит под
    // маркером «unmapped:» со своим именем: его ещё нет в контракте, а выдуманное имя было бы
    // обещанием, которое Г28 не переведёт; пустая строка значила бы «отказ есть, причины нет».
    internal static string? ToWireReason(ChildRouteRefusal refusal) => refusal switch
    {
        ChildRouteRefusal.NoRoute => "noRoute",
        ChildRouteRefusal.ModelNotConcrete => "modelNotConcrete",
        ChildRouteRefusal.ModelUnpriced => "modelUnpriced",
        ChildRouteRefusal.ModelNotOnPlan => "modelNotOnPlan",
        ChildRouteRefusal.RiskUnacknowledged => "riskUnacknowledged",
        ChildRouteRefusal.ModelNotOfProvider => "modelNotOfProvider",
        var notInContract => $"unmapped:{notInContract}",
    };

    // Окна «Уроков», способные пустить первый вход: запись с разбираемыми обеими границами
    // (тот же «HH:mm», что у ValidateSpaces; непарная запись — не окно, как в DailyTimeWindow.
    // Contains). Пространства нет / словарь null / окон нет — «входить некуда», тот же смысл,
    // что у out_of_window калькулятора (ChildLimitsCalculator.cs:88). Это НЕ «окно сейчас
    // закрыто»: readiness момента не судит — динамику (сейчас вне окна, лимит, бюджет)
    // называет статус ребёнка, здесь — только то, что не выставлено вовсе.
    private static bool HasLessonWindows(ChildProfileDto profile) =>
        profile.Spaces?.TryGetValue(ChildSpaces.Lessons, out var lessons) == true &&
        lessons?.Windows?.Any(w => w is not null
            && TimeOnly.TryParseExact(w.From, "HH:mm", out _)
            && TimeOnly.TryParseExact(w.To, "HH:mm", out _)) == true;

    // Пространства: ключ — из KnownSpaces (пустой/сторонний — invalid_space), окна — формат
    // «HH:mm» и ISO-дни 1..7 (invalid_window). Пустой список/отсутствие окон — законное
    // значение SpaceLimits («окон нет»), не отказ: отказывать вне окна — дело политики (И3).
    private static Reject? ValidateSpaces(Dictionary<string, ChildSpaceLimitsDto>? spaces)
    {
        foreach (var (key, limits) in spaces ?? [])
        {
            if (string.IsNullOrWhiteSpace(key) || !KnownSpaces.Contains(key))
                return new("invalid_space", $"Неизвестное пространство '{key}'. Сейчас допустимы только {string.Join(", ", KnownSpaces)}.");
            if (limits is null)
                return new("invalid_space", $"Пространство '{key}' задано без лимитов.");
            foreach (var window in limits.Windows ?? [])
            {
                if (window is null)
                    return new("invalid_window", "Окно не задано.");
                // Тот же разбор границы, что у DailyTimeWindow.TryParseBounds и ChildModePolicy:
                // «25:00» и мусор — не окно. To < From — переход через полночь — законное окно.
                if (!TimeOnly.TryParseExact(window.From, "HH:mm", out _) || !TimeOnly.TryParseExact(window.To, "HH:mm", out _))
                    return new("invalid_window", "Окно времени должно быть в формате ЧЧ:ММ.");
                if (window.Weekdays is { } days && days.Any(d => d is < 1 or > 7))
                    return new("invalid_window", "Дни недели задаются числами 1..7 (ISO).");
            }
        }
        return null;
    }

    // Предметы (Т2a, разрез §2): id — тот же slug и уникальность, что у политики SubjectsValid
    // (ChildModePolicy.cs:46): валидатор пишет те же ключи в стор, и дубль сделал бы ребёнка
    // DenyAll. label 1..40, глиф 1..3, цвет — ключ из ChildSubject.ColorKeys (палитра живёт
    // на фронте, здесь — только ключ). Предмет — только плитка: маршрута и репетитора в нём нет
    // (Б17c, они в проекте-предмете), поэтому и согласия на маршрут предмета не бывает.
    private static Reject? ValidateSubjects(List<ChildSubjectDto>? subjects)
    {
        var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var subject in subjects ?? [])
        {
            var id = subject?.Id ?? "";
            // Тот же разбор, что у SubjectId в политике: ^…$ без Multiline, но $ пропускает
            // хвостовой \n — поэтому \z. Дубль — тот же отказ: два предмета с одним ключом
            // не различимы ни для чата (Session.ChildSubject), ни для провижна (Т2b).
            // Пустой элемент списка ([null] в теле) — тоже невалидный ключ.
            if (subject is null || !SubjectIdRegex.IsMatch(id) || !ids.Add(id))
                return new("subject_id_invalid", $"Ключ предмета «{id}» недопустим: строчные буквы, цифры и «-», длина 1..32, без повторов в списке.");
            if (string.IsNullOrWhiteSpace(subject.Label) || subject.Label.Length > 40)
                return new("subject_label_invalid", $"Название предмета «{id}» — от 1 до 40 символов.");
            if (string.IsNullOrWhiteSpace(subject.Glyph) || subject.Glyph.Length > 3)
                return new("subject_glyph_invalid", $"Глиф предмета «{id}» — от 1 до 3 символов.");
            if (!ChildSubject.ColorKeys.Contains(subject.Color ?? "", StringComparer.Ordinal))
                return new("subject_color_invalid", $"Цвет предмета «{id}» вне палитры: допустимы {string.Join(", ", ChildSubject.ColorKeys)}.");
        }
        return null;
    }

    // Отказ ChildRoute → код 400 ADR-041 ред. 4. Текст один для профиля и предмета: маршрут
    // ребёнка — любой маршрут реестра взрослых (решение 25), поэтому и «что не так» у них одно:
    // ключ не резолвится ни в запись пула с API-ключом, ни в включённый провайдер.
    private static Reject? RouteReject(ChildRouteDecision decision, string what, string? providerKey) =>
        decision.Refusal switch
        {
            null => null,
            ChildRouteRefusal.NoRoute => new("provider_not_api_key",
                $"Провайдер {what} должен быть записью пула с API-ключом или включённым провайдером моделей."),
            ChildRouteRefusal.ModelNotConcrete => new("model_not_concrete",
                $"Модель {what} должна быть конкретной: без tier:*, preset:*, default и claude."),
            ChildRouteRefusal.ModelUnpriced => new("model_unpriced",
                $"У облачной модели {what} не задана цена: без неё бюджет ребёнка не ограничивает расход."),
            // Модель не тянется планом подписки (Б1а, pool.SupportsModel): запись есть, но её тариф
            // эту модель не поддерживает — это не «нет такой записи» и не «нет согласия».
            ChildRouteRefusal.ModelNotOnPlan => new("model_not_on_plan",
                $"Модель {what} недоступна на плане этой подписки «{providerKey}»."),
            ChildRouteRefusal.RiskUnacknowledged => new("route_risk_unacknowledged",
                $"Маршрут {what} не Anthropic: нужно согласие на профиле ребёнка (acknowledgeRouteRisk)."),
            ChildRouteRefusal.ModelNotOfProvider => new("model_not_of_provider",
                $"Модель {what} не принадлежит поставщику «{providerKey}»."),
            _ => new("provider_not_api_key", $"Маршрут {what} не принят."),
        };

    // [GeneratedRegex] не нужен: проверка редкая (тот же приём, что у SubjectId в политике).
    private static readonly System.Text.RegularExpressions.Regex SubjectIdRegex = new(@"^[a-z0-9-]{1,32}\z");
}

// Wire-контракт ручки №10 (ADR-041, «DTO»): имена полей — буквально из ADR, их же зеркалит
// фронт (frontend/src/features/childMode/types.ts). Живёт рядом с валидатором: это одна
// контрактная пара — тело и его проверки. resetRules — только во входе, в ответе его нет.
// Все необязательные поля — nullable: тело {enabled:false} — законный запрос (ADR-041),
// и авто-валидация MVC ([ApiController]) не имеет права отбивать его до контроллера:
// не-nullable reference-поле стало бы «обязательным». Отсутствующее/null поле разбирают
// валидатор и маппинг (пустой список/пустой словарь), а не тип записи.
public record ChildProfileDto(
    bool Enabled,
    List<string>? GuardianUserIds,
    string? ProviderKey,
    string? Model,
    Dictionary<string, ChildSpaceLimitsDto>? Spaces,
    // Предметы (Т2a, разрез §2): отсутствие/null — «предметы не трогать» (живое слияние стора),
    // явный [] — очистить. Порядок списка = порядок плиток на главной (сохраняется как есть).
    List<ChildSubjectDto>? Subjects,
    decimal? DailyBudgetUsd,
    decimal? MonthlyBudgetUsd,
    int? WarnMinutes,
    bool? ResetRules,
    // Согласие админа на риск маршрутов (ADR-041 ред. 4, решение 26): ОДНО на профиль ребёнка,
    // покрывает все предметы и чат правил, сменой модели или поставщика не сбрасывается.
    // Из ВХОДА читается только флаг: true — поставить, поля нет — не трогать, false — отозвать.
    // Момент и автор — поля сервера: их пишет живое слияние стора под замком, из тела они не
    // читаются никогда (тот же приём, что с тьютором и привязкой знания). В ответе
    // acknowledgeRouteRisk = «согласие стоит», routeRiskAcknowledgedAt — момент.
    bool? AcknowledgeRouteRisk = null,
    // Поля только ответа (Б4a, ADR-041 ред. 4 решение 30): из тела не читаются никогда,
    // в ответе — всегда. Автор согласия (решение 26): окно показывает, кто его дал —
    // прежде автор оставался только в сторе.
    DateTimeOffset? RouteRiskAcknowledgedAt = null,
    string? RouteRiskAcknowledgedBy = null,
    // Готовность опекунов к механизму общих проектов (ADR-041 ред. 6 решение 60): кураторы
    // проектов-предметов — опекуны с флагом shared-projects. Окно прямо скажет, у кого включить
    // флаг; сервер флаг за человека не включает.
    List<ChildGuardianDto>? Guardians = null,
    // Рубильник инстанса SharedProjects:Enabled (SharedProjectsGate): без него флаги опекунов
    // ничего не открывают.
    bool? SharedProjectsInstanceEnabled = null);
// Предмет в wire-контракте: плитка (Б17c — без маршрута, репетитора, знаний и согласия:
// их несёт проект-предмет). KnowledgeMoved — только поле ответа: у предмета была привязана база
// знаний, материалы надо перенести в папку проекта-предмета; из тела не читается.
public record ChildSubjectDto(
    string? Id,
    string? Label,
    string? Glyph,
    string? Color,
    bool? Enabled,
    bool? KnowledgeMoved = null);
public record ChildSpaceLimitsDto(List<ChildTimeWindowDto>? Windows, int? DailyMinutes);
public record ChildTimeWindowDto(string? From, string? To, List<int>? Weekdays);
// Опекун профиля в ответе (Б4a): sharedProjectsFlag — пользовательский флаг shared-projects
// без учёта рубильника инстанса (SharedProjectsGate.FlagOn); порядок — как guardianUserIds.
public record ChildGuardianDto(string UserId, bool SharedProjectsFlag);
// Ответ 200 ручки №10: { profile, tutorPersonaId, readiness }. Profile — null только когда профиля нет
// (выключение пользователя, который им и не был); при включении — всегда целый.
// Readiness (Г26) считает только GET по своему снимку профиля; PUT и галка её не считают —
// в их ответе поля нет (null — «не проверено», не «готов»).
public record ChildProfileResponse(ChildProfileDto? Profile, string TutorPersonaId,
    ChildReadinessDto? Readiness = null);

/// <summary>
/// Готовность профиля к первому входу ребёнка (Г26): поле ответа GET child-profile, из тела
/// не читается никогда. RouteOk — принят ли ChildRoute маршрут профиля; RouteRefusal — его
/// причина для взрослого (не текст ребёнка: ребёнку причину называет отказ своей ручки),
/// null — маршрут принят. WindowsEmpty — в профиле нет ни одного окна «Уроков» с разбираемыми
/// границами. OnboardingBlockedBy — первая по порядку первого входа причина из проверяемого
/// здесь ("route_unavailable", "out_of_window" — те же токены, что у 409 rules/start и
/// rulesBlockedBy статуса), null — из проверяемого здесь ничего не закрыто (про время, лимит
/// и бюджете readiness не судит: они динамичны и живут в статусе ребёнка).
/// </summary>
public record ChildReadinessDto(
    bool RouteOk,
    // Причина отказа — строка с camelCase-именем члена ChildRouteRefusal ("noRoute",
    // "riskUnacknowledged"): тот же словарь, что у самого ChildRoute, а не новый. Пустой она
    // не бывает при routeOk=false: члена вне этого словаря наружу отдаётся под маркером
    // "unmapped:<имя>" — «отказ есть, а имени в контракте ещё нет», а не «отказа нет». Имя
    // вынесено явно, а не через конвертер: атрибут уровня свойства перекрывает глобальный
    // JsonStringEnumConverter (Program.cs:228) и даёт PascalCase — поймано красным.
    string? RouteRefusal,
    bool WindowsEmpty,
    // Имена — те же, что у живого отказа: "route_unavailable" из OnboardingBlockedByRouteUnavailable
    // (та же строка, что 409 rules/start) и "out_of_window" из ChildStateJsonConverter.ToWire
    // (тот же словарь, что rulesBlockedBy статуса), а не литералы этой функции.
    string? OnboardingBlockedBy);

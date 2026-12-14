using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;

namespace ClaudeHomeServer.Services.Llm.OpenCodeClaudeAgent;

// =================================================================================================
// История харнесса «opencode-claude-agent» — ТОЛЬКО НА ЧТЕНИЕ (OC-ISO, шаг OC-2B; эпик
// 25d6beae, задача c22442db, инвариант U5/У14 карточки CUT).
//
// Инвариант шага: ни одно обращение к профилю владельца не идёт мимо гейта области
// (EnsureNativeScope-семантика: владелец, проект, канонический корень, персона, родной ID
// — белым списком SessionIdGuard и равенством привязке). Гейт — своя копия семантики
// SessionStore.EnsureNativeScope: та internal в основной вертикали (вертикаль Llm её не
// видит — граница слоёв), а конкретно здесь сравнивается с ключом «opencode-claude-agent»
// (в HarnessContract ключ ещё не заведён — заявка №1 OC-1D, проводка OC-2C).
//
// Ветка (branch) и правка-откат (edit-rollback) — явный Unsupported (ПЕРВЫЙ член enum:
// fail-closed и в моках): операция не выполняется, новый чат не создаётся, текст отказа
// постоянен. Удаление и ветка — зона OC-3D; resume — OC-3A.
//
// Запись изнаружу невозможна по построению (У5): класс не имеет методов записи, а
// наружная роль пары не монтирует профиль владельца вообще (SplitMountPolicy.AllowedMounts
// — 0 маунтов профиля у Outer): внешняя сторона пары до профиля физически не дотягивается.
// Чтение — чистое: файл транскрипта только читается, ничего не пишется (хеш-инвариант:
// профили обоих владельцев байтово не меняются).
// =================================================================================================

// Исход обращения к истории. Unsupported — ПЕРВЫЙ член намеренно (образец SteerOutcome):
// default = отказ, fail-closed держится и в моках без Setup.
public enum ClaudeAgentHistoryOutcome { Unsupported, Read }

// Явный отказ гейта области: путь мимо EnsureNativeScope-семантики не читает и не пишет
// (семантика та же, что у NativeScopeRefusedException основной вертикали — InvalidOperationException,
// REST → 400). Вторая перегрузка (с внутренней причиной) — для сбоя резолвера канонического
// корня: fail-closed переводится в отказ области с сохранением причины (RP-2B п.13).
public sealed class ClaudeAgentHistoryRefusedException : InvalidOperationException
{
    public ClaudeAgentHistoryRefusedException(string message) : base(message) { }
    public ClaudeAgentHistoryRefusedException(string message, Exception inner) : base(message, inner) { }
}

// Результат чтения: родной ID, путь транскрипта в профиле владельца и его содержимое
// (null — транскрипт на диске ещё не лежит: сессия новая или профиль не синхронизирован).
public sealed record ClaudeAgentHistoryRead(string NativeSessionId, string TranscriptPath, string? Content);

// История пары «opencode-claude-agent»: чтение транскрипта родной сессии из профиля
// владельца под гейтом области; ветка и правка-откат — явный Unsupported.
public sealed class ClaudeAgentHistory
{
    // Тексты явного отказа (видны человеку и тестам: «текст отказа, число новых чатов 0»).
    public const string BranchRefusalText =
        "Ветвление истории (branch) харнессом «opencode-claude-agent» не поддерживается: "
        + "явный отказ, новый чат не создаётся (ветка — зона OC-3D).";
    public const string EditRollbackRefusalText =
        "Откат правки истории (edit-rollback) харнессом «opencode-claude-agent» не "
        + "поддерживается: явный отказ, новый чат не создаётся (правка-откат — зона OC-3D).";

    private readonly string _profilesRoot;

    // Шов канонического корня (блокер D-OC-2B-3): ТЕКУЩИЙ канонический корень проекта чата
    // — семантика SessionStore.CanonicalNativeRoot (корень проекта → SafePath.Canonical;
    // null — чат вне проекта либо проект/корень не резолвятся). Гейт области сверяет по
    // нему binding.RootPath: перенос корня или симлинк меняют каноническую форму — старый
    // корень для чтения недостоверен. Резолвер подаётся СНАРУЖИ (стор проектов живёт в
    // основной вертикали — вертикаль Llm его не видит, граница слоёв); проводка — OC-3D.
    private readonly Func<Session, string?> _canonicalRoot;

    public ClaudeAgentHistory(string profilesRoot, Func<Session, string?> canonicalRootResolver)
    {
        if (string.IsNullOrWhiteSpace(profilesRoot))
            throw new ArgumentException("Корень профилей (ProfilesRoot) не задан.", nameof(profilesRoot));
        ArgumentNullException.ThrowIfNull(canonicalRootResolver);
        _profilesRoot = profilesRoot;
        _canonicalRoot = canonicalRootResolver;
    }

    // Ветка — явный Unsupported: до гейта не доходит (операция не поддерживается вообще),
    // ничего не создаётся и не меняется.
    public ClaudeAgentHistoryOutcome Branch(Session session) => ClaudeAgentHistoryOutcome.Unsupported;

    // Правка-откат — явный Unsupported (та же семантика, что у ветки).
    public ClaudeAgentHistoryOutcome EditRollback(Session session) => ClaudeAgentHistoryOutcome.Unsupported;

    // Чтение транскрипта родной сессии: КАЖДОЕ обращение — через EnsureNativeScope-гейт
    // (ниже). Чтение чистое: файл не пишется и не создаётся.
    public Task<ClaudeAgentHistoryRead> ReadAsync(Session session, string? nativeId = null,
        string? callerOwnerId = null, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(session);
        var binding = session.HarnessBinding;
        var effectiveId = nativeId ?? binding?.NativeSessionId;
        EnsureNativeScope(session, binding, effectiveId, callerOwnerId);
        // Гейт прошёл: область подтверждена (владелец, проект, персона, ID — сверены выше).
        var root = binding!.RootPath;
        var path = TranscriptPath(binding.OwnerId!, root!, effectiveId!);
        string? content = null;
        if (File.Exists(path))
            content = File.ReadAllText(path);
        return Task.FromResult(new ClaudeAgentHistoryRead(effectiveId!, path, content));
    }

    // Путь транскрипта в профиле владельца: <ProfilesRoot>/<owner>/projects/<mangled-root>/<id>.jsonl.
    // Мангл корня — конвенция раскладки профиля Claude (спецсимволы пути → «-»): все три
    // компонента пути подставляются ТОЛЬКО после гейта (RP-2B п.3): ID — белый список
    // SessionIdGuard, «..» и разделители отсеяны; владелец — строгий один сегмент пути
    // (разделители и «.»/«..» отсеяны в EnsureNativeScope); корень — каноническая форма
    // привязки: мангл оставляет в сегменте пути только ASCII-буквы и цифры (разделители
    // в путь не переживают мангл).
    private string TranscriptPath(string ownerId, string rootPath, string nativeId)
    {
        var mangled = new string(rootPath.Select(c => char.IsAsciiLetterOrDigit(c) ? c : '-').ToArray());
        return Path.Combine(_profilesRoot, ownerId, "projects", mangled, nativeId + ".jsonl");
    }

    // Гейт области (семантика SessionStore.EnsureNativeScope, срез OC-2B): каждый пункт —
    // отказ (ClaudeAgentHistoryRefusedException), чтение НЕ состоится.
    private void EnsureNativeScope(Session session, SessionHarnessBinding? binding,
        string? nativeId, string? callerOwnerId)
    {
        if (binding is null)
            throw new ClaudeAgentHistoryRefusedException(
                "Обращение к истории отклонено: у чата нет привязки к движку «"
                + ClaudeAgentHarness.Key + "» — область истории не определима.");
        if (!string.Equals(binding.HarnessKey?.Trim(), ClaudeAgentHarness.Key, StringComparison.Ordinal))
            throw new ClaudeAgentHistoryRefusedException(
                $"Обращение к истории отклонено: чат привязан к движку «{binding.HarnessKey}» — "
                + "история чужого движка через область «" + ClaudeAgentHarness.Key + "» не читается.");
        var owner = callerOwnerId ?? session.OwnerId;
        if (string.IsNullOrWhiteSpace(owner))
            throw new ClaudeAgentHistoryRefusedException(
                "Обращение к истории отклонено: владелец не определён (поток без владельца — "
                + "per-owner-граница U13 не определима).");
        if (!string.Equals(binding.OwnerId, owner, StringComparison.Ordinal))
            throw new ClaudeAgentHistoryRefusedException(
                "Обращение к истории отклонено: владелец чата не совпадает с владельцем "
                + "привязки — чужой профиль не читается (U13).");
        // Путь-инъекция владельца (RP-2B п.3): ownerId попадает в путь транскрипта КАК
        // каталог профиля — строгий один сегмент пути (образец валидации ClaudeAgentProcess.cs:
        // 161–165): разделители и «.»/«..» отсеиваются ДО построения пути. Источник ownerId
        // серверный, но гейт fail-closed по построению — не по доверию к источнику.
        var boundOwner = binding.OwnerId;
        if (boundOwner is null
            || boundOwner.Contains('/') || boundOwner.Contains('\\')
            || boundOwner is "." or "..")
            throw new ClaudeAgentHistoryRefusedException(
                $"Обращение к истории отклонено: владелец привязки «{boundOwner}» — строгий "
                + "один сегмент пути (каталог профиля): разделители и «.»/«..» в путь "
                + "транскрипта не подставляются (U13).");
        if (!string.Equals(binding.ProjectId, session.ProjectId, StringComparison.Ordinal))
            throw new ClaudeAgentHistoryRefusedException(
                "Обращение к истории отклонено: проект чата сменился после привязки — область "
                + "устарела, родное состояние такого чата не читается.");
        // Порядок пунктов — как в оригинале (RP-2B п.14; SessionStore.cs:1515–1525):
        // проект → корень → персона. При двойном нарушении (сменились и корень, и персона)
        // текст отказа — про корень, как и в оригинале.
        // Обязательность RootPath — ОТКЛОНЕНИЕ ОТ ОРИГИНАЛА, документированное: там пустой
        // RootPath — «сверять не с чем» (binding.RootPath is { } boundRoot — пункт пропускается,
        // SessionStore.cs:1518), здесь корень ОБЯЗАТЕЛЕН: путь транскрипта строится из
        // binding.RootPath (мангл корня — TranscriptPath), без него область не определима —
        // явный отказ, а не тихий обход гейта.
        if (string.IsNullOrWhiteSpace(binding.RootPath))
            throw new ClaudeAgentHistoryRefusedException(
                "Обращение к истории отклонено: корень чата не зафиксирован в привязке — путь "
                + "транскрипта не определим (читаем только область с закреплённым корнем).");
        // Сверка канонического корня (блокер D-OC-2B-3; оригинал — SessionStore.cs:1518-1521):
        // привязка зафиксировала канонический корень проекта в момент бинда. Перенос корня
        // или симлинк «в другое место» меняют каноническую форму — привязка устарела,
        // родное состояние недостоверно: ОТКАЗ, а не чтение по устаревшему корню. Резолвер,
        // вернувший null (чат вне проекта, проект/корень не резолвятся), — тоже расхождение
        // с зафиксированным корнем (оригинал: null != boundRoot — отказ).
        // Сбой РЕЗОЛВЕРА (RP-2B п.13) — не сырое исключение наружу: fail-closed сохранён,
        // но сбой переводится в отказ области с причиной и внутренней ошибкой.
        string? canonical;
        try
        {
            canonical = _canonicalRoot(session);
        }
        catch (Exception ex)
        {
            throw new ClaudeAgentHistoryRefusedException(
                "Обращение к истории отклонено: канонический корень проекта не резолвится "
                + "(сбой резолвера: " + ex.Message + ") — область истории недостоверна, "
                + "транскрипт не читается.", ex);
        }
        if (canonical != binding.RootPath)
            throw new ClaudeAgentHistoryRefusedException(
                "Обращение к истории отклонено: корень проекта сменился с момента привязки "
                + "(или указывает через симлинк в другое место) — область истории недостоверна, "
                + "транскрипт не читается.");
        if (!string.Equals(binding.PersonaId, session.PersonaId, StringComparison.Ordinal))
            throw new ClaudeAgentHistoryRefusedException(
                "Обращение к истории отклонено: персона чата сменилась после привязки — область "
                + "устарела, родное состояние такого чата не читается.");
        if (string.IsNullOrWhiteSpace(binding.NativeSessionId))
            throw new ClaudeAgentHistoryRefusedException(
                "Обращение к истории отклонено: родной ID сессии в привязке не записан — "
                + "движок ещё не выдавал сессию.");
        if (!SessionIdGuard.IsSafe(nativeId)
            || !string.Equals(nativeId, binding.NativeSessionId, StringComparison.Ordinal))
            throw new ClaudeAgentHistoryRefusedException(
                "Обращение к истории отклонено: запрошенный ID сессии не проходит белый список "
                + "или не равен привязке — чужой/битый ID в путь транскрипта не подставляется.");
    }
}
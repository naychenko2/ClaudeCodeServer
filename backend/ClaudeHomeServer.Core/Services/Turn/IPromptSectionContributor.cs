using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Llm;

namespace ClaudeHomeServer.Services.Turn;

// Результат работы контрибьютора: одна или несколько секций системного промпта и
// (опционально) айтемы манифеста F3 «использовано сейчас». Один контрибьютор может
// породить несколько секций — примеры:
//
//   PersonaRecallContributor → recall-memory + dossier-recall (обе под гейтом MemoryMcp);
//   CodeGraphContributor    → code-graph + code-navigation (статичная подсказка рядом).
//
// Секции НЕ сортируются контрибьютором: порядок задаётся Order, сборка — шиной.
//
// Этап 5, шаг 6: record-тип переехал в Core, чтобы контрибьюторы в чужих вертикалях
// (CodeGraph, Notes, …) ссылались на Core-DTO без зависимости от Turn (разрыв
// цикла Turn ⇄ CodeGraph/Notes/…). Поведение шины не меняется.
public sealed record PromptSectionContribution(
    IReadOnlyList<PromptSection> Sections,
    IReadOnlyList<RecallItem>? ManifestItems = null);

// Одна секция системного промпта хода: Key — ключ секции (recall-notes, persona-layer …),
// Text — её текст. Порядок секций задаёт порядок склейки.
//
// Этап 5, шаг 6: record-тип переехал в Core (из Services/Turn/TurnEvents.cs) по той же
// причине — контрибьюторы в чужих вертикалях ссылаются на Core-DTO, Turn-импорт не нужен.
//
// InTurnTail — секция уходит ХВОСТОМ ХОДА (вклейкой в текст хода) всегда, независимо от
// RecallInTurnText провайдера, и в системный блок не попадает никогда. Для секций, которые
// меняются от хода к ходу по самой своей природе (состояние редактора картинки, ADR-018 §2):
// в системном блоке они обнуляли бы prefix cache всей истории у любого провайдера. Такую
// секцию ClaudeSession подхватывает сам, без явной проводки ключа; Title — её заголовок в
// снимке «что ушло модели».
public sealed record PromptSection(string Key, string Text, string? Title = null, bool InTurnTail = false);

// Контекст сессии, который шина кладёт в PromptAssembling для контрибьюторов.
// Намеренно лёгкий: ровно то, что нужно для гейта IsEnabled и для вызова сервисов
// контрибьютором. НЕ несёт удалённые 6 полей LlmSessionContext (провайдеры Func<…>) и
// DossierTrailerHint — контрибьюторы получают эти данные сами из своих DI-зависимостей
// и Session. per-owner изоляция — через Session.OwnerId.
//
// MainRootPath — корень ГЛАВНОЙ ветки проекта (project.RootPath), нужен отдельно от
// RootPath (рабочая директория сессии): у чата с отдельным worktree они расходятся, и
// CodeGraphContributor использует MainRootPath как fallback для slice графа (ADR-003),
// пока граф worktree-ветки ещё не построен. null — чат вне проекта, fallback не
// применяется; равен RootPath — обычный чат без worktree, fallback сводится к no-op
// (CodeGraphPromptProvider.GetSliceAsync это уже учитывает).
//
// Этап 5, шаг 6: record-тип переехал в Core (из Services/Turn/PromptSectionContributor.cs)
// по той же причине.
public sealed record PromptSessionContext(
    Session Session,
    string? OwnerId,
    Persona? Persona,
    string? RootPath,
    string? MainRootPath = null,
    // Снимки «подключён ли MCP-сервер сессии» — нужны для IsEnabled: recall-notes
    // работает только при NotesMcp, recall-memory — только при MemoryMcp. Без этих
    // флагов гейт был бы размазан по контрибьюторам и терялся бы при рефакторинге
    // (golden-фикстура 4 ловит именно потерю гейтинга).
    bool HasNotesMcp = false,
    bool HasMemoryMcp = false,
    bool HasWorkspaceMcp = false,
    // Секции workspace-MCP, реально смонтированные сессией (для PersonaBindings:
    // привязки типов без своей секции пропускаются).
    IReadOnlyList<string>? WorkspaceSections = null,
    // Группа «нужен контент проекта на сервере» работает (ADR-016 §4); false — локальный
    // проект, контрибьюторы CodeGraph и досье молчат
    bool ServerContent = true,
    // MCP-сервер local-media доехал до хода (в нём уже учтены чат проекта, файлы на
    // сервере, не ADR-016 и не ReadOnly-персона)
    bool HasLocalMediaMcp = false,
    // MCP-сервер редактора картинок (image_new/image_generate) доехал до хода: без него
    // TrimMcpServers или выключенный модуль оставляют ход без этих инструментов
    bool HasImageEditorMcp = false,
    // MCP-сервер прогона тестов (run_tests) доехал до хода: в нём учтены подсистема, чат
    // проекта на сервере и персона, которой не запрещён Bash; TrimMcpServers — тоже
    bool HasTestsMcp = false,
    // MCP-сервер сборки (dev: build) доехал до хода: гейты те же, что у tests, а
    // TrimMcpServers гасит его отдельно (Keep("dev"))
    bool HasDevMcp = false,
    // У сервера dev выданы start_stand/stop_stand: облегчённый профиль (KeepMcpTools) оставляет
    // только build, и подсказка не должна звать снятый инструмент
    bool HasDevStandTools = true,
    // MCP-сервер модуля «Звук» (audio_*) доехал до хода — по той же причине, что у картинок
    bool HasAudioEditorMcp = false,
    // MCP-сервер модуля «Видео» (video_*) доехал до хода — по той же причине
    bool HasVideoEditorMcp = false,
    // Живого человека у хода нет — см. TurnAudience.IsUnattended
    bool Unattended = false,
    // Хук PreToolUse «потребители правленого файла» реально доедет до CLI хода (local-владелец на Linux, http-адрес).
    // Только диагностика: хвост первого хода ConsumersTailContributor идёт независимо от признака (правки через Bash хук не видит)
    bool ConsumersHookActive = false,
    // Рамка хода (S2a-4, разрез И.3 в ревизии 29.10): вердикт TurnFrame/ITurnFrameSource. Narrow —
    // общий проект: личное пространство арендатора (личный vault, личная память, память глобальных
    // персон) в подборку хода не попадает, при любом акторе включая владельца. Wide — личный чат:
    // защищать не от чего. Контрибьюторы личных данных (recall заметок, память персоны) проверяют
    // вердикт в IsEnabled/BuildAsync. Продакшен-место (ClaudeSession) ставит его всегда по
    // ITurnFrameSource; дефолт Wide — «вердикта нет»: тестовые пути без источника и чат вне проекта
    // (личное пространство и так его).
    TurnFrameKind Frame = TurnFrameKind.Wide,
    // Детский ход (KM-B6c, ADR-041 §4 «Защита данных несовершеннолетнего»): долгая память
    // персоны и команды, заметки, досье и граф кода ребёнку не собираются — это политика
    // волны 1, а не следствие пустого ChildModeAllowList (список волны 2 расширяется,
    // политика — нет). Ставится по снимку политики того же хода, что и весь детский слой
    // (ChildPolicyProvider, KM-B3b): отдельного чтения стора контрибьюторы не делают.
    // Контрибьюторы личных данных проверяют признак в IsEnabled — тот же приём, что у Frame.
    bool IsChild = false,
    // Роль оркестратора (ADR-043 §3, инвариант I4): ключевой чат фичи или штаб с персоной.
    // Вычисляется РОВНО ОДИН раз в TurnLaunchContextFactory (там же, где featureCoordinator)
    // и переносится через LlmSessionContext. Гейт директивы оркестратора
    // (OrchestratorDirectiveContributor) читает этот флаг и НЕ пересчитывает его из Session:
    // директива ⇔ гейт, одно значение. false — обычный чат, секции нет.
    bool OrchestratorRole = false);

public static class TurnAudience
{
    // Ход без живого человека: исполнитель задачи, ход правила автоматизации персоны или
    // делегированный ход (Task() из другого чата). Единственная точка этого признака.
    public static bool IsUnattended(Session session, int agentDepth) =>
        session.TaskExecution || session.AutomationRuleId is not null || agentDepth >= 1;
}

// Контракт контрибьютора секции системного промпта (этап 2 плана «Шина событий хода»,
// ADR-013). Реестр собирается Filter-событием prompt/assembling; регистрация — через
// DI и SessionManager, по одному экземпляру на инстанс (как шина). per-owner изоляция
// держится на OwnerId сессии в PromptAssembling.Turn, а не на отдельных шинах.
//
// Этап 5, шаг 6: контракт переехал в Core (из прежнего Services/Turn/PromptSectionContributor.cs),
// потому что его реализации теперь живут в чужих вертикалях (CodeGraph, Notes, …) и
// компилятору нужен контракт до того, как ссылаться на конкретные классы. Прецедент
// в Core уже был: IKnowledgeSyncParticipant (`Core/Services/Knowledge/`) собирает
// реестр через `IEnumerable<>`, а не по конкретным типам. Делаем ровно так же.
//
// Инвариант: контрибьютор НЕ меняет порядок склейки секций и не трогает склейку
// «слой персоны через TurnPromptAssembler.Combine + PersonaSeparator после всех
// секций» (CLAUDE.md, «Голосовой режим чата»). Чтобы оговорка голосового режима
// клеилась ПОСЛЕДНИМ блоком после слоя персоны, слой персоны едет своей секцией
// Key="persona-layer", а Combine различает её и использует PersonaSeparator.
//
// Исключения внутри BuildAsync ГАСЯТСЯ контрибьютором (как прежние inline-провайдеры):
// recall/граф/привязки не должны ронять ход. Возврат null — секция не добавляется
// (например, ничего не нашлось или вспомогательная секция пуста).
public interface IPromptSectionContributor
{
    // Ключ секции в снапшоте/UI ("recall-notes", "persona-layer"…).
    string Key { get; }

    // Заголовок секции для снапшота промпта (карточка «что ушло модели»).
    string Title { get; }

    // Порядок в склейке: меньше = раньше. Стабильный на всё время жизни бэкенда.
    // Фиксированный шаг (100) — чтобы новые контрибьюторы вставали между
    // существующими без перетряхивания всех Order'ов.
    //
    // Шина TurnEventBus.ApplyAsync сортирует подписчиков по Order перед прогоном
    // (TurnEventBus.cs:79). DI-порядок `IEnumerable<IPromptSectionContributor>`
    // НЕ канонический — после инверсии контрибьюторов разные вертикали регистрируют
    // свои в своих `*Subsystem.Register`, и порядок в IEnumerable задаётся порядком
    // `AddSubsystems`, а не Order'ом контрибьютора. Поэтому шина и сортирует
    // явно. См. PromptSectionContributorsRegistration.RegisterAll.
    int Order { get; }

    // Группа секции ("persona" | "mcp" | "project" | "recall" | "misc") — по ней UI
    // считает стоимость слоя персоны.
    string Group { get; }

    // ОБЯЗАТЕЛЬНЫЙ предикат включения. Без него контрибьютор дёрнется на ходах
    // без подключённого notes/memory/persona MCP-контекста и уронит ход NPE
    // (см. ClaudeSession.cs:2632, 2798 — прежний гейт «_recallProvider is not null
    // && _notesMcp is not null»). golden-фикстуры 5/6 (RecallProviderЗаданНо…,
    // PersonaRecallProviderЗаданНо…) ловят именно потерю этого гейтинга.
    bool IsEnabled(PromptSessionContext sessionContext);

    // TS-18 (параллельная сборка recall): безопасен ли контрибьютор в параллельной
    // группе с соседним по Order ParallelSafe-контрибьютором (см.
    // PromptSectionContributorsRegistration). Утверждает это только тот, кто проверен:
    // не делит изменяемого состояния с соседом (ни общего StringBuilder, ни списка
    // секций, ни scoped-DI сервиса с состоянием без своей защиты), его результат
    // строится из его собственных сервисов и конфига, а его исключение или таймаут
    // не трогает соседа. Порядок секций при этом остаётся по Order (склейка группы — в реестре),
    // таймауты — внутренние, как раньше. Дефолт false: последовательный, пока не сказано.
    bool ParallelSafe => false;

    // Построить секции для данной сессии и текста хода. turnText может быть null —
    // контрибьютор сам решит, нужно ли ему что-то искать. Исключения не выпускать.
    Task<PromptSectionContribution?> BuildAsync(
        PromptSessionContext sessionContext, string? turnText);
}
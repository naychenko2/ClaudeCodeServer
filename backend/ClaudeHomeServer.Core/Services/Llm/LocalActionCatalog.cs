namespace ClaudeHomeServer.Services.Llm;

// Профиль вызова: задаёт размер контекстного окна, лимит вывода и таймауты. Разные
// фоновые задачи грузят модель по-разному — от мелкой классификации (short) до
// суммаризации большого транскрипта (large). num_ctx особенно важен:
// Ollama по умолчанию режет вход до ~4k токенов и МОЛЧА теряет хвост промпта.
public enum CheapProfile { Small, Text, Large }

// Базовые параметры профиля (переопределяются секцией Ollama:Profiles в конфиге).
// Параметров по ДВА на каждый ограничитель — по числу маршрутов, и по одной и той же
// причине: локальные значения калибровались под Ollama на своём железе, облачным моделям
// они малы.
//  • TimeoutMs / CloudTimeoutMs — потолок времени. Облачная сильная модель на сложной
//    задаче отвечает заметно дольше локали, и локальный потолок её обрывал (прод
//    2026-08-04: планировщик «Командной реализации» на opus не уложился в 90 с).
//  • NumPredict / CloudNumPredict — потолок ВЫВОДА. Локальный бережёт память Ollama
//    (num_predict), облачный уходит в max_tokens запроса. Тот же перекос и та же цена:
//    у профиля Large на облаке 1024 токена вывода обрывали JSON плана на полуслове,
//    ParsePlan возвращал null, и человек видел «план не построился» — симптом,
//    неотличимый от таймаута (прод 2026-08-05). Облачные значения — с запасом на
//    крупный структурный ответ, но не выше 8k: это потолок вывода, который держат
//    практически все модели агрегатора, а больший провайдер может отбить 400-й.
public sealed record CheapProfileSpec(
    int NumCtx, int NumPredict, int TimeoutMs, int CloudTimeoutMs, int CloudNumPredict);

// Одно место применения модели. Исторически — фоновое one-shot действие, с v2 каталог
// накрывает и агентные места (группа «Чаты и персоны»): им тоже назначается исполнитель.
// Key — стабильный идентификатор (ключ в конфиге Ollama:Actions, сторе назначений и UI).
// DefaultLocal — рекомендация по умолчанию (политика A): при настроенном Ollama действие
// уходит на локаль, если в конфиге явно не сказано иначе.
// Agentic — место запускает агентную сессию claude CLI (не one-shot): локаль и
// direct:-модели ему недоступны, маршрут резолвится ModelAssignmentResolver'ом,
// а не CheapTextRunner'ом.
// Input — что место получает на вход: текст или ещё и картинки (ADR-027 §2). Для мест с
// картинками локаль, direct:-модели, пресеты и модели без зрения недоступны — как Agentic.
// FacePose — место умеет считать ракурс лица не LLM-ом (значение стора face-pose; его
// форма — шаг 12б, сейчас признак только описывает место).
// Tier — слот по умолчанию, когда админ ничего не выбирал; null = вычислить из Profile
// (Small/Text → слабая, Large → средняя): см. EffectiveDefaultTier.
// CloudTimeoutMs — пер-местный потолок ожидания ОБЛАЧНОГО шага вместо потолка профиля:
// для мест, чей исполнитель отвечает дольше (или зависает дольше), чем допускает профиль,
// не трогая общий потолок для всех остальных мест того же профиля. null = профиль.
// CloudNumPredict — пер-местный потолок ВЫВОДА облачного шага (max_tokens) вместо
// профильного CloudNumPredict: для мест, чей ответ не влезает в профильный лимит,
// не трогая лимит остальных мест того же профиля. null = профиль.
// NumCtx / NumPredict / TimeoutMs — локальные пер-местные лимиты: num_predict (потолок
// вывода) и TimeoutMs (потолок времени локального шага) работают как облачные Cloud*;
// NumCtx у разных движков — разное: у Ollama это окно входа модели (num_ctx едет в
// запросе), у llama-server/Strata окно фиксируется ключом -c при старте сервера и NumCtx
// окно модели НЕ расширяет — это только бюджет обрезки промпта до отправки
// (LlamaServerClient). Для мест, где большое окно не влезает в профильное, ответ — в
// потолок вывода, а работа — в профильное время. Пер-местное значение сильнее профиля и
// переопределения Ollama:Profiles (склейка — LocalActionRouter.ProfileFor). null = профиль.
// ParallelExecutors — место умеет вести НЕСКОЛЬКО работ на локальных движках одновременно и
// потому смотрит список своих исполнителей (ICheapTextRunner.LocalExecutorsFor /
// IsLocalEngineReadyAsync): ночь разбирает отобранные чаты параллельно по движкам. Для всех
// остальных мест цепочка одна, как раньше: одна работа, один проход по цепочке. Флаг только
// описательный — он ничего не разрешает сам, он говорит вызывающему, что тому можно делить
// работу на исполнителей.
// FailOnInputOverflow — переполнение входа для этого места = отказ окна, а не обрезка хвоста
// промпта (Q1-S10): местам вики неполный вход дороже отказа — ночной разбор не увидел бы
// половины дельты, судья судил бы по неполным цитатам, и потеря пропала бы молча. Раннер
// отказывает LocalInputOverflowException ДО вызова движка (CheapTextRunner.RunOnClientAsync).
// Флаг стоит только у мест вики (wiki-ingest / wiki-nightly / wiki-judge): остальные места
// режутся клиентом, как раньше (num_ctx Ollama, TrimToBudget LlamaServerClient).
public sealed record LocalAction(
    string Key, string Title, string Group, CheapProfile Profile, bool DefaultLocal,
    bool Agentic = false, ModelTier? Tier = null, int? CloudTimeoutMs = null,
    int? CloudNumPredict = null, ActionInput Input = ActionInput.Text, bool FacePose = false,
    int? NumCtx = null, int? NumPredict = null, int? TimeoutMs = null,
    bool ParallelExecutors = false, bool FailOnInputOverflow = false);

// Вход места каталога: только текст или текст плюс картинки (разметка фото персонажа)
public enum ActionInput { Text, Images }

// Каталог всех фоновых one-shot действий — единый источник правды для роутинга и UI.
// Сюда НЕ входят технически неприменимые: задача-исполнитель (агентная сессия с
// инструментами, не one-shot) и генерация картинок fal.ai.
// Два слоя: статический массив встроенных действий + динамический слой LLM-действий
// внешних модулей (контракт §10.1, ключи module:{id}:{key}) — его наполняет ModuleRegistry
// на старте, по паттерну динамических флагов module-{id} в FeatureFlagService.
public static class LocalActionCatalog
{
    // Ключи действий — ссылаются потребители (типобезопасно вместо строк-литералов).
    // Группа «Чаты и персоны» (Agentic): места, где раньше модель выбиралась неявно.
    public const string ChatNew = "chat-new";
    public const string ChatPersona = "chat-persona";
    // Голосовой режим чата (Session.VoiceMode): разговор без инструментов. Единственное
    // чатовое место с НЕагентной семантикой — локаль для него пригодна.
    public const string ChatVoice = "chat-voice";
    public const string TasksExecutor = "tasks-executor";
    public const string SubagentConsultant = "subagent-consultant";
    public const string ModulesLlm = "modules-llm";

    public const string ActionRank = "action-rank";
    public const string NotesTags = "notes-tags";
    public const string NotesLinks = "notes-links";
    public const string NotesDailySummary = "notes-daily-summary";
    public const string NoteTitle = "note-title";
    public const string NoteToc = "note-toc";
    public const string NoteTranslate = "note-translate";
    // LLM-wiki (ADR-035 §7; Ф2 — решения 12, 12а): места Хранителя — ingest источника
    // (два прохода: утверждения, затем план), одиночный факт по заявке агента и ночная
    // работа: отбор чатов для разбора (wiki-triage) и разбор отобранных чатов (wiki-nightly).
    public const string WikiIngest = "wiki-ingest";
    public const string WikiFact = "wiki-fact";
    public const string WikiNightly = "wiki-nightly";
    public const string WikiTriage = "wiki-triage";
    // Судья спорных правок вики (J-J1): вердикт по спорной операции пакета. Место добавлено
    // отдельно от ночной работы: ночной синтез остаётся только локальным, судью выбирает админ.
    public const string WikiJudge = "wiki-judge";
    public const string ChatTitle = "chat-title";
    public const string ChatRetitle = "chat-retitle";
    public const string ChatExtractTasks = "chat-extract-tasks";
    public const string TeamImplementPlan = "team-implement-plan";
    public const string MemoryWriteResolve = "memory-write-resolve";
    public const string PersonaMemoryAutolearn = "persona-memory-autolearn";
    public const string TeamMemoryAutolearn = "team-memory-autolearn";
    public const string TeamMemoryCompress = "team-memory-compress";
    public const string PersonaMemoryConsolidate = "persona-memory-consolidate";
    public const string TeamMemoryConsolidate = "team-memory-consolidate";
    public const string AutomationGate = "automation-gate";
    public const string DocSummary = "doc-summary";
    public const string DocExtract = "doc-extract";
    public const string DocTags = "doc-tags";
    public const string DocFormat = "doc-format";
    public const string KbDescribe = "kb-describe";
    public const string PersonaMatch = "persona-match";
    public const string TaskAi = "task-ai";
    public const string TaskClassify = "task-classify";
    public const string TaskNormalizeTitle = "task-normalize-title";
    public const string TaskDedup = "task-dedup";
    // Авторезюме фичи по кнопке (W4-ANB, разрез §4): вход — детерминированная выжимка
    // FeatureRun (≤4000 симв.), ответ — короткий markdown. По умолчанию локаль: цена
    // одного короткого вызова, исполнителя выбирает админ в «Поставщиках моделей».
    public const string FeatureSummary = "feature-summary";
    // Рекоменд маршрута фичи (разрез workflow §5, B4a): вход — Title/Description эпика + каталог
    // шаблонов, ответ — JSON { templateId, skipped, rationale }. Пишет только WorkflowProposal
    // (И7), подтверждает человек
    public const string FeatureWorkflowRecommend = "feature-workflow-recommend";
    public const string SkillSuggest = "skill-suggest";
    public const string SessionSummary = "session-summary";
    // Сводка карточки архива чата (шаг 5 плана «Архив чатов» v4): 2–3 предложения по кнопке
    // «Собрать сводку», кэшируется в Session.ArchiveSummary. Не путать с SessionSummary —
    // «Итогом сессии», который выносится заметкой и трогать который нельзя
    public const string ChatDigest = "chat-digest";
    // Умный подбор фото персонажа (ADR-027, §6): ракурс и эмоция из текста запроса.
    // Только бесплатная цепочка (RunFreeAsync), платный claude не используется
    public const string CharacterSceneParse = "character-scene-parse";
    // «Авто» локальных моделей картинок (Ш3): категория запроса, когда правила по словам молчат.
    // Только бесплатная цепочка, котировка ждёт не дольше 2 с
    public const string ImageRouteClassify = "image-route-classify";
    // Разметка фото персонажа (ADR-027, §2): модель смотрит на картинки, поэтому Input = Images
    public const string CharacterPhotoAngle = "character-photo-angle";
    public const string CharacterPhotoEmotion = "character-photo-emotion";
    // Темы чатов проекта: раскладка верхнеуровневых чатов проекта по
    // реестру тем. Только локальная модель
    public const string ChatSubjects = "chat-subjects";
    // Карта плана («Визуальный разворот плана», часть B): структурный слепок markdown-плана
    // по кнопке «Собрать схему», кэш в data/plan-maps.json
    public const string PlanMap = "plan-map";
    public const string NotificationSummary = "notification-summary";
    public const string GitCommitMsg = "git-commit-msg";
    public const string GitStashName = "git-stash-name";
    public const string SkillTranslate = "skill-translate";
    public const string SkillGenerate = "skill-generate";
    public const string DailyBriefing = "daily-briefing";
    public const string PersonaAiCondition = "persona-ai-condition";
    public const string PersonaAiCharacter = "persona-ai-character";
    public const string PersonaAutomationSuggest = "persona-automation-suggest";
    public const string PersonaBindingsSuggest = "persona-bindings-suggest";
    public const string PersonaQuickCreate = "persona-quick-create";
    // Подбор голоса персоны по её характеру: модель выбирает ОДИН ключ из белого списка
    public const string PersonaVoice = "persona-voice";
    public const string PersonaAiTeam = "persona-ai-team";
    public const string Changelog = "changelog";
    public const string PromptAudit = "prompt-audit";
    // Разбор инцидента телеметрии по кнопке «Объяснить» — ЕДИНСТВЕННОЕ место, где в этой
    // фиче участвует модель: само досье собирается детерминированным кодом
    public const string IncidentExplain = "incident-explain";
    // Паспорта изменений (ADR-004, этап 1): выжимка «зачем/решения/отказы/грабли» на коммит
    public const string DossierSummary = "dossier-summary";
    // Конспект обсуждения (ADR-004 §6): структурированный протокол чата для discussions/
    // в ветке решений — НЕ дословный транскрипт
    public const string DiscussionDigest = "discussion-digest";
    // Фон проекта (ADR-008): JSON со списком фигур дудла и ключом цвета палитры
    public const string ProjectBackground = "project-background";
    // Значок проекта (ADR-009): имя иконки из белого списка lucide — разметки от модели
    // не приходит никогда. Место обслуживает ОБА хода подбора (слова → выбор из меню)
    public const string ProjectIcon = "project-icon";
    // Уборка карты проекта: формулировки поверх готовых фактов сканера CLAUDE.md.
    // Модель не видит карту целиком (100 КБ в окно не влезают) и ничего, кроме суждения,
    // не диктует — патч, якорь и вид находки берутся из отчёта сканера
    public const string ProjectMapHygiene = "project-map-hygiene";

    // Дефолты профилей. Переопределяются
    // Ollama:Profiles:{small|text|large}:{NumCtx|NumPredict|TimeoutMs|CloudTimeoutMs|CloudNumPredict}.
    // CloudTimeoutMs и CloudNumPredict растут с профилем: мелкой задаче на облаке хватает
    // общего дефолта раннера (120 с) и короткого ответа, тяжёлой нужно заметно больше —
    // планировщик на сильной модели с большим промптом отвечает до нескольких минут и
    // выдаёт многокилобайтный JSON.
    public static readonly IReadOnlyDictionary<CheapProfile, CheapProfileSpec> ProfileDefaults =
        new Dictionary<CheapProfile, CheapProfileSpec>
        {
            [CheapProfile.Small] = new(NumCtx: 4096, NumPredict: 256,
                TimeoutMs: 20_000, CloudTimeoutMs: 120_000, CloudNumPredict: 1024),
            [CheapProfile.Text] = new(NumCtx: 8192, NumPredict: 768,
                TimeoutMs: 45_000, CloudTimeoutMs: 180_000, CloudNumPredict: 4096),
            [CheapProfile.Large] = new(NumCtx: 16384, NumPredict: 1024,
                TimeoutMs: 90_000, CloudTimeoutMs: 300_000, CloudNumPredict: 8192),
        };

    private static readonly IReadOnlyList<LocalAction> Builtin =
    [
        // Агентные места (группа первая — в UI это самые важные назначения). Профиль у них
        // номинальный (для этих мест он не используется — цепочка локали не применяется).
        new(ChatNew, "Новый чат", "Чаты и персоны", CheapProfile.Large, DefaultLocal: false,
            Agentic: true, Tier: ModelTier.Strong),
        new(ChatPersona, "Чат с персоной (без своей модели)", "Чаты и персоны", CheapProfile.Large,
            DefaultLocal: false, Agentic: true, Tier: ModelTier.Strong),
        new(TasksExecutor, "Исполнитель задач", "Чаты и персоны", CheapProfile.Large,
            DefaultLocal: false, Agentic: true, Tier: ModelTier.Strong),
        new(SubagentConsultant, "Сабагенты-консультанты", "Чаты и персоны", CheapProfile.Large,
            DefaultLocal: false, Agentic: true, Tier: ModelTier.Medium),
        new(ModulesLlm, "LLM-канал внешних модулей", "Чаты и персоны", CheapProfile.Large,
            DefaultLocal: false, Agentic: true, Tier: ModelTier.Medium),
        // Голосовой режим: ходы разговора (Session.VoiceMode) без инструментов — прямой вызов
        // локальной модели мимо claude CLI (ответ за секунды, а не старт подпроцесса). Место
        // рулит ТОЛЬКО веткой «Локальная»: любой другой выбор (слот/модель) — обычный CLI-путь.
        // На создание чата место не влияет (не участвует в ResolveDefaultModel).
        new(ChatVoice, "Голосовой чат (разговор)", "Чаты и персоны", CheapProfile.Text,
            DefaultLocal: false),

        new(ActionRank, "Ранжир действий AI-хаба", "AI-хаб", CheapProfile.Small, DefaultLocal: true),
        new(NotesTags, "Теги заметок", "Заметки", CheapProfile.Small, DefaultLocal: true),
        new(NotesLinks, "Связи заметок", "Заметки", CheapProfile.Text, DefaultLocal: true),
        new(NotesDailySummary, "Конспект дня", "Заметки", CheapProfile.Large, DefaultLocal: true),
        new(NoteTitle, "Заголовок заметки", "Заметки", CheapProfile.Small, DefaultLocal: true),
        new(NoteToc, "Оглавление заметки", "Заметки", CheapProfile.Text, DefaultLocal: true),
        new(NoteTranslate, "Перевод заметки", "Заметки", CheapProfile.Large, DefaultLocal: true),
        // LLM-wiki (ADR-035 §7): Хранитель, два прохода по выдержке источника (утверждения,
        // затем план). Large: в промпт идут выдержка источника и каталог раздела — на Text
        // num_ctx молча обрезал бы хвост выдержки, и модель не увидела бы того, что должна
        // была назвать. Слот medium — явный, как задано в ADR-035 §7 (не из профиля).
        // DefaultLocal: true — ночной и явный разбор начинается с локали (политика A),
        // облако — только с согласия человека (решение 9).
        // Пер-местные локальные лимиты: профильный Large (окно 16384 / 1024 вывода / 90 с)
        // не вывозит разбор окна в 35k — вход обрезается по num_ctx (для llama-server/Strata
        // это бюджет обрезки промпта), ответ не влезает в потолок вывода, работа не
        // укладывается в профильное время. Значения только у этих мест, остальные
        // места Large — с профилем.
        // NumPredict 8192 (Q1-S14): законный ответ раздела — ≤ ~7k токенов, вырожденная
        // генерация держит GPU вдвое меньше; бюджет входа (NumCtx − NumPredict) от этого растёт.
        new(WikiIngest, "Разбор источника в вики", "Заметки", CheapProfile.Large,
            DefaultLocal: true, Tier: ModelTier.Medium,
            NumCtx: 65_536, NumPredict: 8_192, TimeoutMs: 600_000,
            FailOnInputOverflow: true),
        // Факт по заявке агента (wiki_add_fact): одно утверждение с дословной цитатой.
        // Text, а не Small: на Small num_ctx обрезал бы выдержку источника, и цитата
        // не сверялась бы QuoteMatcher-ом в отсечённой части. Слот weak — явный (ADR-035 §7).
        new(WikiFact, "Факт для вики", "Заметки", CheapProfile.Text,
            DefaultLocal: true, Tier: ModelTier.Weak),
        // Ночной разбор чатов (Ф2, ADR-035 решение 12): ночь разбирает дельту чата тем же
        // путём, что и кнопка «Разобрать». Large: на вход идёт дельта реплик человека —
        // меньший профиль молча обрезал бы хвост (num_ctx Ollama). Слот medium — явный.
        // Те же пер-местные локальные лимиты, что у wiki-ingest: та же семантика разбора
        // по большому окну (см. комментарий выше).
        // ParallelExecutors: true — единственное место, которое делит свою работу между
        // движками: ночь разбирает отобранные чаты параллельно (W1a → W2a). Остальные места —
        // одна работа за один проход цепочки.
        // NumPredict 16384 (02.12): потолок поднят с 8192 обратно. Ночь 02.12: из 36 чатов 12
        // отказов — «ответ не читается как JSON … вывод 8192 ток. из лимита 8192»: модель ровно
        // упёрлась в потолок, ответ обрезан, весь чат потерян (треть работы ночи). Посылка Q1-S14
        // «законный ответ ≤ ~7k» опровергнана: окна в 35k входа дают ответы длиннее 7k. На локали
        // потолок — только время, денег не стоит. Бюджет входа при этом УМЕНЬШИЛСЯ: 49152 ток.
        // = 147 200 симв. (LlamaServerClient.InputBudgetChars; было 171 776 при 8192). Худший
        // вход ночи при потолке страниц 4 000 ( CandidatePageMaxChars, снижен 02.12 по вердикту
        // a7547c04 с 8 000): окно 35k ток. ≈ 105 000 симв. (WikiChatSlicer) + каталог до
        // 14 000 (WikiIngestService.PromptCatalogMaxChars) + 5 страниц-кандидатов по 4 000
        // с меткой (5×(4000+21)+4×2 = 20 113) + инструкция и заголовки блоков ≈ 7 535
        // = 146 648 — влезает с запасом +552. Запас тонкий и держится на трёх допущениях:
        // окно не больше 35k токенов, каталог не больше 14 000, страниц не больше пяти; при
        // 8 000 тот же вход дал бы 166 648 (запас −19 448) — худший случай отказывался по
        // входу. Типичный вход — в бюджете: страницы реальных разделов меньше потолка. Без
        // потолка страниц подъём вывода обменивался бы на отказ окон по входу (доказано
        // тестом НагруженнаяНочь_* в WikiIngestSynthTests на окне 105 000). wiki-ingest
        // остаётся на 8192: его обрезок в данных ночи нет.
        new(WikiNightly, "Ночной разбор вики", "Заметки", CheapProfile.Large,
            DefaultLocal: true, Tier: ModelTier.Medium,
            NumCtx: 65_536, NumPredict: 16_384, TimeoutMs: 600_000,
            ParallelExecutors: true, FailOnInputOverflow: true),
        // Ступень 2 отбора чатов для вики (Ф2, ADR-035 решение 12а): вердикт «есть ли в чате
        // что-то стоящее» — вход готовит вызывающий (обрезанный отрезок чата), ответ —
        // маленький JSON. Слот weak — явный.
        new(WikiTriage, "Отбор чатов для вики", "Заметки", CheapProfile.Small,
            DefaultLocal: true, Tier: ModelTier.Weak),
        // Судья спорных правок вики (J-J1): по каждой спорной операции пакета вердикт
        // «применить / отклонить + почему» (промпт — WikiJudgePrompts, разбор — WikiJudgeVerdict).
        // Large: на вход идут текст страницы, формулировки операций и дословные цитаты —
        // меньший профиль обрезал бы их до отсечения, и судья судил бы по неполным данным.
        // DefaultLocal: false и явный Strong: локаль по умолчанию здесь не предлагается —
        // исполнителя для этого места выбирает админ в «Поставщиках моделей». Ночной синтез
        // (wiki-nightly) этой записи не касается: он остаётся только локальным.
        new(WikiJudge, "Судья спорных правок вики", "Заметки", CheapProfile.Large,
            DefaultLocal: false, Tier: ModelTier.Strong, FailOnInputOverflow: true),
        new(ChatTitle, "Заголовок чата", "Чаты", CheapProfile.Small, DefaultLocal: true),
        new(ChatRetitle, "Обновление названия чата", "Чаты", CheapProfile.Text, DefaultLocal: true),
        new(ChatExtractTasks, "Извлечение задач из чата", "Задачи", CheapProfile.Large, DefaultLocal: true),
        // Разбор промпта хода («что тут лишнее»): вызывается человеком по кнопке, не фоном.
        // Локаль по умолчанию выключена — разбор идёт по метаданным секций и требует
        // рассуждения, слабая модель выдаёт общие слова вместо конкретных сокращений.
        new(PromptAudit, "Разбор промпта хода", "Чаты", CheapProfile.Large,
            DefaultLocal: false, Tier: ModelTier.Medium),
        // Разбор инцидента: вызывается человеком по кнопке, не фоном. Large — в промпт
        // уходит всё досье (разрез, ходы, чаты, логи), на Small/Text num_ctx обрежет хвост
        // и модель досочинит причину. Локаль выключена по той же причине, что у разбора
        // промпта: нужно рассуждение по данным, а не пересказ.
        new(IncidentExplain, "Разбор инцидента", "Телеметрия", CheapProfile.Large,
            DefaultLocal: false),
        // Планировщик режима «Командная реализация»: декомпозиция вводной и подбор
        // исполнителей по компетенциям. Локаль намеренно выключена — слабая модель
        // раздаёт работу случайно, а весь смысл места в осмысленном выборе персоны.
        new(TeamImplementPlan, "Планировщик командной реализации", "Задачи", CheapProfile.Large,
            DefaultLocal: false, Tier: ModelTier.Strong),
        new(MemoryWriteResolve, "Резолвер записи памяти", "Память", CheapProfile.Small, DefaultLocal: true),
        new(PersonaMemoryAutolearn, "Автолёрн памяти персон", "Память", CheapProfile.Large, DefaultLocal: true),
        new(TeamMemoryAutolearn, "Автолёрн памяти команды", "Память", CheapProfile.Large, DefaultLocal: true),
        // Сжатие авто-записи памяти команды длиннее ~700 символов до сути (~500) — только
        // бесплатная цепочка (RunFreeAsync): при недоступности локали/адаптера — жёсткая
        // обрезка на стороне TeamMemoryService, платить claude за это не нужно.
        new(TeamMemoryCompress, "Сжатие авто-записи памяти команды", "Память", CheapProfile.Small, DefaultLocal: true),
        // Консолидации — Large, а не Text: на вход уходят десятки килобайт записей памяти,
        // и на профиле Text (4096 вывод / 8192 контекст) локальный фолбэк резал промпт вдвое,
        // теряя половину записей, которые должен был слить (прод 2026-09-22).
        // Пер-местный лимит вывода 16384 (вдвое выше профильного 8192): на 200+ записях
        // JSON merge-операций со сводным текстом ~1000 символов не влезал в профильный
        // потолок — облачная модель обрезала ответ на незакрытый массив, ExtractJsonArray
        // давал null, и весь merge был no-op (прод 22.09, MiniMax-M3). Калибровка: если
        // провайдер отбивает 16384 400-м — вернуть 8192 и добавить батчинг BuildPrompt.
        new(PersonaMemoryConsolidate, "Консолидация памяти персон", "Память", CheapProfile.Large,
            DefaultLocal: true, CloudNumPredict: 16_384),
        new(TeamMemoryConsolidate, "Консолидация памяти команды", "Память", CheapProfile.Large,
            DefaultLocal: true, CloudNumPredict: 16_384),
        new(AutomationGate, "Гейт проактивности персон", "Персоны", CheapProfile.Small, DefaultLocal: true),
        new(DocSummary, "Краткое содержание документа", "Документы", CheapProfile.Large, DefaultLocal: true),
        new(DocExtract, "Выжимка из документа", "Документы", CheapProfile.Large, DefaultLocal: true),
        new(DocTags, "Теги документа", "Документы", CheapProfile.Text, DefaultLocal: true),
        new(DocFormat, "Разметка Markdown при трансформации", "Документы", CheapProfile.Large, DefaultLocal: true),
        new(KbDescribe, "Описание базы знаний", "Знания", CheapProfile.Small, DefaultLocal: true),
        new(PersonaMatch, "Подбор персоны под задачу", "Персоны", CheapProfile.Small, DefaultLocal: true),
        new(TaskAi, "Описание и подзадачи задач", "Задачи", CheapProfile.Text, DefaultLocal: true),
        new(TaskClassify, "Приоритет и метки задач", "Задачи", CheapProfile.Small, DefaultLocal: true),
        new(TaskNormalizeTitle, "Нормализация заголовка задачи", "Задачи", CheapProfile.Small, DefaultLocal: true),
        new(TaskDedup, "Поиск дублей задач", "Задачи", CheapProfile.Small, DefaultLocal: true),
        // Резюме фичи (W4-ANB): Text — выжимка ≤4000 симв. и короткий ответ; Small не годится
        // (256 токенов вывода обрежут резюме), Large избыточен. Локаль по умолчанию — по
        // политике A: один дешёвый вызов по кнопке, облачный выбор остаётся правом админа.
        new(FeatureSummary, "Резюме фичи", "Задачи", CheapProfile.Text, DefaultLocal: true),
        // Рекоменд маршрута фичи (workflow §5): Large — в промпт идут описание эпика (≤8000 симв.)
        // и весь каталог шаблонов с Presence; на Text num_ctx молча обрезал бы хвост промпта,
        // то есть сам каталог, и модель выдумывала бы id. Ответ маленький (JSON с одной
        // фразой), потолок вывода профиля его покрывает. Локаль по умолчанию, как у резюме
        // фичи: предложение дешёвое и ничего не решает само — маршрут подтверждает человек (И7),
        // цена ошибочной рекомендации один отказ в диалоге
        new(FeatureWorkflowRecommend, "Рекоменд маршрута фичи", "Задачи", CheapProfile.Large,
            DefaultLocal: true),
        new(SkillSuggest, "Подбор навыка", "Навыки", CheapProfile.Small, DefaultLocal: true),
        new(SessionSummary, "Сводка сессии", "Сессии", CheapProfile.Large, DefaultLocal: true),
        // Сводка карточки архива: сырьё то же (транскрипт чата), а ответ — 2–3 предложения
        // для карточки списка, поэтому Small вместо Large «Сводки сессии»: переплачивать
        // профилем за три строки незачем
        new(ChatDigest, "Сводка карточки архива", "Сессии", CheapProfile.Small, DefaultLocal: true),
        new(CharacterSceneParse, "Разбор сюжета для подбора фото", "Персонажи", CheapProfile.Small, DefaultLocal: true),
        new(ImageRouteClassify, "Категория запроса для автовыбора модели картинок", "Картинки", CheapProfile.Small,
            DefaultLocal: true),
        // Места с картинками на входе: локаль слепая, поэтому DefaultLocal: false, Tier — слабая
        // (Small → weak по умолчанию). CheapTextRunner их не обслуживает
        new(CharacterPhotoAngle, "Ракурс фото персонажа", "Персонажи", CheapProfile.Small,
            DefaultLocal: false, Input: ActionInput.Images, FacePose: true),
        new(CharacterPhotoEmotion, "Выражение лица на фото", "Персонажи", CheapProfile.Small,
            DefaultLocal: false, Input: ActionInput.Images),
        // Темы чатов проекта: пачка чатов (название + реплики человека) → JSON назначений.
        // Text, а не Small: 256 токенов вывода Small — ~8 назначений без запаса на новую тему.
        // По умолчанию ходит в локальную модель (ChatSubjectSweeper зовёт RunLocalOrChosenAsync:
        // без облачного фолбэка, когда маршрут = локаль): реплики чатов в облако не уходят
        // молча. Явный выбор облака/слота/модели админом = согласие, цепочка полная;
        // без локали чаты остаются без темы.
        new(ChatSubjects, "Темы чатов проекта", "Сессии", CheapProfile.Text, DefaultLocal: true),
        // Карта плана: вход — markdown-план до 35 КБ, выход — структурный JSON, тот же класс
        // задачи, что у планировщика (прецедент в шапке профиля Large: потолок вывода на
        // облаке обрывал JSON плана на полуслове). DefaultLocal: false — разметка крупного
        // текста локальной моделью ненадёжна; исполнитель настраивается админом во вкладке
        // «Применение», переключение на локаль остаётся его правом. Tier из профиля — Medium
        new(PlanMap, "Карта плана", "Сессии", CheapProfile.Large, DefaultLocal: false),
        new(NotificationSummary, "Суть уведомления", "Уведомления", CheapProfile.Small, DefaultLocal: true),
        new(GitCommitMsg, "Commit-сообщения", "Git", CheapProfile.Text, DefaultLocal: true),
        new(GitStashName, "Названия стэшей", "Git", CheapProfile.Small, DefaultLocal: true),
        new(PersonaAiCondition, "Условие применения привязки", "Персоны", CheapProfile.Small, DefaultLocal: true),
        new(PersonaAiCharacter, "Характер персоны", "Персоны", CheapProfile.Text, DefaultLocal: true),
        new(PersonaAutomationSuggest, "Подсказка правил проактивности", "Персоны", CheapProfile.Text, DefaultLocal: true),
        new(PersonaBindingsSuggest, "Подбор привязок знаний", "Персоны", CheapProfile.Text, DefaultLocal: true),
        // Ниже — по умолчанию остаются на claude (лицо продукта / генерация артефактов),
        // но конфиг и админский тумблер поддерживают и их перевод на локаль при желании.
        new(SkillTranslate, "Перевод описаний навыков", "Навыки", CheapProfile.Small, DefaultLocal: false),
        new(SkillGenerate, "Генерация тела навыка", "Навыки", CheapProfile.Text, DefaultLocal: false),
        new(DailyBriefing, "Утренний бриф", "Продукт", CheapProfile.Large, DefaultLocal: false),
        new(PersonaQuickCreate, "Черновик персоны по промпту", "Персоны", CheapProfile.Text, DefaultLocal: false),
        // Голос персоны: сопоставить характер и тембр по описаниям голосов. Промпт крошечный
        // (15 строк каталога), но это выбор «по смыслу», а не механическая правка — уровнем
        // ниже Medium модель начинает возвращать имена, которых в списке нет
        new(PersonaVoice, "Голос персоны", "Персоны", CheapProfile.Small, DefaultLocal: false,
            Tier: ModelTier.Medium),
        new(PersonaAiTeam, "Состав команды персон", "Персоны", CheapProfile.Large, DefaultLocal: false),
        // Сводка «Что нового»: тяжелее прочих (много коммитов, до 12 пунктов JSON, свой большой
        // таймаут Changelog:TimeoutMs) — потребитель передаёт timeout/maxTokens поверх профиля.
        // Дефолт claude: на бесплатной модели показ стоимости отпадает (она 0), что корректно.
        new(Changelog, "Сводка «Что нового»", "Продукт", CheapProfile.Large, DefaultLocal: false),
        // Паспорта изменений: сырьё как у ChatExtractTasks (реплики хода целиком) — Large
        // обязателен, Text/Small молча обрежут хвост промпта (num_ctx Ollama) и дадут
        // выдуманную выжимку, ради борьбы с которой заведён отдельный флаг recall.
        new(DossierSummary, "Выжимка паспорта изменения", "Паспорта изменений", CheapProfile.Large, DefaultLocal: true),
        // Конспект обсуждения для ветки решений (ADR-004 §6): сырьё — лента чата ЦЕЛИКОМ
        // (до 40 000 символов) — больше, чем у выжимки паспорта (дельта одного коммита),
        // поэтому Large обязателен и острее: меньший профиль молча обрежет хвост промпта
        // (num_ctx Ollama) и конспект потеряет развязку обсуждения. DefaultLocal: false —
        // в отличие от паспорта конспект уезжает в git и уходит push'ом наружу/соседям по
        // общей папке, переписать опубликованное нельзя: «лицо продукта», как Changelog
        // и DailyBriefing. Явный Tier не нужен: Large → средний слот (EffectiveDefaultTier).
        new(DiscussionDigest, "Конспект обсуждения", "Паспорта изменений", CheapProfile.Large,
            DefaultLocal: false),
        // Фон проекта: 8–14 фигур дудла — это 2–4 КБ JSON, на Small/Text потолок вывода
        // обрежет ответ на полуслове и даст неотличимый от таймаута «bad-json». Локаль
        // выключена намеренно (решение владельца): рисование SVG не текстовая задача, а
        // DefaultLocal: false заодно убирает локаль из страховочного шага цепочки —
        // «сойдёт за успех» тут дороже честного отказа.
        new(ProjectBackground, "Фон проекта", "Проекты", CheapProfile.Large,
            DefaultLocal: false, Tier: ModelTier.Strong),
        // Значок проекта: Large — в промпт уходит весь белый список имён lucide, а на
        // Small/Text потолок контекста обрежет его и модель начнёт выдумывать
        // несуществующие имена. Локаль выключена по той же причине, что у фона:
        // рисование SVG — не текстовая задача. Тир Medium: после вырезания генерации
        // path'ов задача сводится к называнию имени из набора, Medium справляется
        // (Strong поднимался 2026-08-17 под рисование, ADR-009 §9).
        // Собственный лимит облака 180 с (прод 17.08): сильная модель отвечала 52–126 с,
        // а потолок профиля Large в 300 с оставлял зависший вызов висеть пять минут —
        // миграция значков на таком вызове стояла в полдня (Узбекистан/Общие вопросы,
        // no-model). 180 с покрывает наблюдаемые ответы с запасом и не трогает общий
        // потолок профиля для остальных Large-мест.
        new(ProjectIcon, "Значок проекта", "Проекты", CheapProfile.Large,
            DefaultLocal: false, Tier: ModelTier.Medium, CloudTimeoutMs: 180_000),
        // Уборка карты проекта: Large — отчёт сканера по крупной карте это ~800 токенов
        // плюс правила разбора, на Small/Text num_ctx срезал бы хвост списка фактов и
        // модель начала бы судить о находках, которых не видела. Локаль выключена:
        // продукт здесь и есть связный текст по-русски — «сойдёт за успех» дороже отказа.
        // Ответ намеренно ужат до { id, severity, modelSays }: потолок вывода локали у
        // профиля Large — 1024 токена, и полный объект с фактом и якорем в него не лезет,
        // то есть при «Локальной» фича ВСЕГДА падала бы в тихий фолбэк. Agentic не ставим:
        // ходить в файлы не нужно, все факты приносит сканер
        new(ProjectMapHygiene, "Уборка карты проекта", "Проекты", CheapProfile.Large,
            DefaultLocal: false, Tier: ModelTier.Medium),
    ];

    private static readonly Dictionary<string, LocalAction> ByKey =
        Builtin.ToDictionary(a => a.Key, StringComparer.OrdinalIgnoreCase);

    // Динамический слой: действия внешних модулей. Снимок заменяется целиком при регистрации
    // (мержем поверх прежнего — читатели никогда не видят полумутированного состояния).
    private static volatile Dictionary<string, LocalAction> _dynamic =
        new(StringComparer.OrdinalIgnoreCase);
    private static readonly Lock DynamicSync = new();

    /// <summary>
    /// Регистрация LLM-действий модулей (§10.1). Ключи ОБЯЗАНЫ нести неймспейс
    /// module:{id}:{key} — коллизии со встроенными и попытки без неймспейса отбрасываются
    /// (встроенный каталог модулю не перехватить). Вызывается ModuleRegistry на старте.
    /// </summary>
    public static void RegisterDynamic(IEnumerable<LocalAction> actions)
    {
        lock (DynamicSync)
        {
            var next = new Dictionary<string, LocalAction>(_dynamic, StringComparer.OrdinalIgnoreCase);
            foreach (var a in actions)
            {
                if (!a.Key.StartsWith("module:", StringComparison.Ordinal) || ByKey.ContainsKey(a.Key))
                    continue;
                next[a.Key] = a;
            }
            _dynamic = next;
        }
    }

    // Встроенные + модульные. Свойство, а не поле: динамический слой наполняется после
    // инициализации типа; порядок стабильный — встроенные первыми, модульные следом.
    public static IReadOnlyList<LocalAction> All
    {
        get
        {
            var dynamic = _dynamic;
            return dynamic.Count == 0 ? Builtin : [.. Builtin, .. dynamic.Values];
        }
    }

    public static LocalAction? Find(string key) =>
        ByKey.TryGetValue(key, out var a) ? a : (_dynamic.TryGetValue(key, out var d) ? d : null);

    public static bool IsKnown(string key) => Find(key) is not null;

    // Слот по умолчанию для места: явный Tier записи, иначе из профиля сложности —
    // мелочь и середина на слабой, тяжёлое на средней. Сильная по умолчанию только
    // у агентных мест (задаётся явно в записи).
    public static ModelTier EffectiveDefaultTier(LocalAction action) =>
        action.Tier ?? (action.Profile == CheapProfile.Large ? ModelTier.Medium : ModelTier.Weak);

    /// <summary>
    /// Дефолтный уровень места по ключу каталога. Нужен вызывающим PersonaModel: уровень
    /// места разворачивает матрицы персоны, когда ни у неё, ни у специальности своего
    /// уровня нет (иначе ячейка персоны молча не срабатывала). null — неизвестный ключ.
    /// </summary>
    public static ModelTier? DefaultTierOf(string key) =>
        Find(key) is { } action ? EffectiveDefaultTier(action) : null;
}

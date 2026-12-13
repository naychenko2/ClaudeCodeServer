using System.Text.Json.Serialization;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Memory;

namespace ClaudeHomeServer.Models;

// Зона контекста персоны: Global — доступ ко всем данным владельца (заметки/задачи/проекты),
// Project — только к своему проекту.
public enum PersonaScope { Global, Project, Sphere }

// Тип долгой памяти (таксономия 2026):
// Semantic — устойчивые факты/предпочтения; Episodic — резюме прошлых диалогов;
// Procedural — выученные приёмы/правила поведения.
public enum PersonaMemoryType { Semantic, Episodic, Procedural }

// Вид аватара: Initials — круг с инициалами на цветном фоне; Image — сгенерированная/загруженная картинка.
public enum PersonaAvatarKind { Initials, Image }

// Явный пол персоны. Unspecified = 0 — дефолт: System.Text.Json читает отсутствующее
// поле как 0, т.е. старый personas.json без gender-поля не меняет поведение (род не подставляется).
// Заданный Gender даёт сигнал рода в системном промпте (PersonaPromptBuilder) — маленькие
// модели иначе ошибаются в роде («Нашёл» вместо «Нашла»).
public enum PersonaGender { Unspecified = 0, Male = 1, Female = 2 }

// Тип привязки персоны к источнику знаний или правилу (фича persona-bindings):
// Project — проект целиком (файлы через workspace); ProjectPath — папка/файл проекта;
// Knowledge — Dify-датасет (база знаний проекта или заметок); Notes — источник заметок;
// Tool — рубильник инструмента (tasks/notes/web/…); Skill — глобальный скилл (~/.claude/skills);
// ProjectPersonas — команда ЧУЖОГО проекта (persona_ask/@упоминание, Target=projectId,
// Path=personaId сужает до одной персоны — пусто = вся команда); ProjectTasks — задачи
// ЧУЖОГО проекта (Target=projectId, Path="readonly" — только просмотр, пусто — полный доступ).
public enum PersonaBindingType
{
    Project, ProjectPath, Knowledge, Notes, Tool, Skill,
    ProjectPersonas, ProjectTasks
}

// Режим привязки: Auto — источник в индексе, персона подгружает по условию;
// Always — вдобавок выжимка из источника подмешивается в каждый ход; Off — выключена.
public enum PersonaBindingMode { Auto, Always, Off }

// Привязка персоны: «когда {Condition} — используй {Target}». Target по типам:
// Project/ProjectPath → projectId; Knowledge → datasetId; Notes → sourceKey
// ("personal" | projectId); Tool → ключ инструмента; Skill → имя скилла.
public class PersonaBinding
{
    public string Id { get; init; } = Guid.NewGuid().ToString();
    public PersonaBindingType Type { get; set; }
    public string Target { get; set; } = "";
    // Путь внутри цели: папка/файл проекта (ProjectPath) или папка источника заметок (Notes)
    public string? Path { get; set; }
    // Условие «когда применять источник» — попадает в индекс системного промпта
    public string Condition { get; set; } = "";
    public PersonaBindingMode Mode { get; set; } = PersonaBindingMode.Auto;
    public DateTime CreatedAt { get; init; } = DateTime.UtcNow;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}

// Состояние кропа загруженного аватара: масштаб и смещение центра окна
// от центра картинки (в пикселях исходника) — для «Перекроить» без перезагрузки файла.
public class AvatarCropState
{
    public double Scale { get; set; } = 1;
    public double OffsetX { get; set; }
    public double OffsetY { get; set; }
}

// Внешний вид персоны.
public class PersonaAvatar
{
    public PersonaAvatarKind Kind { get; set; } = PersonaAvatarKind.Initials;
    // Ключ цвета из палитры AGENT_COLORS фронта (yellow/orange/blue/green/purple/red/brown/cyan/pink)
    public string? Color { get; set; }
    // Имя файла картинки в data/personas/{id}/ (когда Kind == Image)
    public string? ImageFile { get; set; }
    // Оригинал загруженного файла (для перекропа); у сгенерированных аватаров — null
    public string? OriginalFile { get; set; }
    // Параметры кропа, которыми получен ImageFile из OriginalFile
    public AvatarCropState? Crop { get; set; }
}

// Персона — сущность с именем, внешностью, характером, своей памятью и зоной контекста.
// Не путать с .md-агентами Claude Code (.claude/agents) — те подключаются через Session.AgentName.
public class Persona
{
    public string Id { get; init; } = Guid.NewGuid().ToString();
    public string OwnerId { get; set; } = "";
    public string Name { get; set; } = "";
    // Роль персоны (главная в отображении: «Роль (Имя)»), напр. «Дизайнер», «PM». Опционально.
    public string? Role { get; set; }
    // Короткий slug (латиница/цифры/дефис) — @упоминания, роутинг сабагентов, Dify-датасет памяти.
    // Уникален В КОНТЕКСТЕ: проектные персоны — в рамках своего проекта, глобальные — глобально
    // (см. PersonaManager.MakeUniqueHandle).
    public string Handle { get; set; } = "";
    // Handle задан пользователем вручную — миграция и авто-переименования его не трогают
    public bool HandleCustom { get; set; }
    // Краткое «кто это» — для карточки в списке
    public string? Description { get; set; }
    // Характер/роль/стиль — тело персоны, инжектится в системный промпт сессии.
    // Legacy-поле: у персон с Contract != null игнорируется (источник правды — контракт)
    public string? SystemPrompt { get; set; }
    // Структурированный контракт (P1); null — legacy-режим с единым SystemPrompt
    public PersonaContract? Contract { get; set; }
    // Слой секций промпта персоны поверх секций её специальности (разрез 2, §2.2, Г4): null —
    // «всё как у специальности». Id — только из каталога SpecialtyPromptPresets; Enabled/Text
    // наследуются попараметрно (PromptSectionOverlay.Apply). Пишется только через
    // PersonaManager.Create/Update (нормализация там же); при реальной смене специальности
    // сбрасывается целиком (§2.3). У Specialty=None слой хранится, но не действует: секций
    // специальности нет. Аддитивное nullable-поле: старый personas.json читается без миграции,
    // BackupSchema.Version не растёт (§2.5).
    public List<PromptSectionOverride>? PromptSections { get; set; }
    // Модель CLI (алиас/id любого провайдера); null = дефолт сервера
    public string? Model { get; set; }
    // Уровень модели персоны по умолчанию (цепочка уровней резолва: задача/этап → персона →
    // специальность → дефолт места, ModelAssignmentResolver.PersonaModelDetailed).
    // null — наследование: уровень берётся от специальности или дефолта места; значение —
    // уровень персоны, разворачиваемый по её матрицам Tier*. Явная Model сильнее уровня.
    public ModelTier? ModelTier { get; set; }
    // Свои модели по уровням (ADR-007 §2): значение ячейки — id модели ИЛИ "preset:{id}".
    // Пустая ячейка = «спроси специальность, затем слоты владельца». Явная Model сильнее
    // любой ячейки; "tier:*" в ячейке запрещён валидацией (уровень уже выбран строкой).
    public string? TierStrong { get; set; }
    public string? TierMedium { get; set; }
    public string? TierWeak { get; set; }
    // Свои усилия по уровням (фича tier-effort): значение ячейки — усилие из шкалы
    // ModelCellRules.EffortScale (low/medium/high/xhigh/max). Пустая ячейка = «спроси
    // специальность, затем Effort ниже». Аддитивные nullable-поля: старый personas.json
    // читается без миграции.
    public string? EffortStrong { get; set; }
    public string? EffortMedium { get; set; }
    public string? EffortWeak { get; set; }
    // Усилие по умолчанию персоны (фолбэк, когда ни одна матрица усилия не дала ответа)
    public string? Effort { get; set; }
    // Специальность (функциональная роль) для оркестрации — брифинг, статус команды,
    // память команды. None — не задана. См. PersonaSpecialty.
    public PersonaSpecialty Specialty { get; set; } = PersonaSpecialty.None;
    // Ключ специальности-данных из реестра (ISpecialtyRegistry): своя специальность поверх
    // встроенного каталога. null — ключ выводится из Specialty (SpecialtyCatalog.KeyOf).
    // Аддитивное nullable-поле: старый personas.json читается без миграции, BackupSchema
    // не растёт. Поведение (секции промпта, права) при этом берётся от Base записи реестра.
    public string? SpecialtyKey { get; set; }
    public PersonaScope Scope { get; set; } = PersonaScope.Global;
    // Для Scope == Project — id проекта, к которому привязана персона
    public string? ProjectId { get; set; }
    // Для Scope == Sphere — id сферы (Project.GroupId), к которой привязана персона
    public string? SphereId { get; set; }
    public PersonaAvatar Avatar { get; set; } = new();
    // Два независимых источника наследования (эпик 95956633): название роли и
    // картинка аватара — каждое либо «как у специальности», либо своё. null —
    // признак никогда не выставлялся: запись читается как собственные значения
    // (миграция не делается). Аддитивное nullable-поле с WhenWritingNull:
    // старый personas.json читается без правок, форма его записей не меняется,
    // BackupSchema.Version не растёт (прецедент: Notice/AccessDiffCount)
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public PersonaInheritance? Inheritance { get; set; }
    // Явный пол (дефолт Unspecified — род в промпт не подставляется). Заданный Gender
    // добавляет сигнал рода в системный промпт, чтобы малые модели не ошибались в роде.
    public PersonaGender Gender { get; set; }
    // Как персона звучит в голосовом режиме; null — голосом инстанса из конфига.
    // Аддитивное nullable-поле: старый personas.json читается без миграции
    public PersonaVoice? Voice { get; set; }
    // Возможности персоны (ключи: tasks, notes, web). null — без ограничений
    // (как раньше, по фич-флагам владельца); список — только перечисленные.
    public List<string>? Tools { get; set; }
    // Привязки к источникам знаний и правилам (фича persona-bindings).
    // null — привязок нет (миграция стора не нужна, поведение как раньше).
    public List<PersonaBinding>? Bindings { get; set; }
    // Явный доступ ко ВСЕМ проектам владельца — текущим и будущим (только Scope == Global).
    // Разрывает связь «есть Project/ProjectPath-привязка → сужаем зону»: привязки типа
    // Project остаются подсказкой «когда каким пользоваться», но зону не сужают.
    // Заметки этого флага не касаются — они и так не сужаются по проекту (NotesService).
    public bool AllProjectsAccess { get; set; }
    // Правила автоматизации (событийно-управляемая проактивность): null — правил нет.
    // Конфигурация; runtime-состояние (LastFiredAt/счётчики/снапшоты) — в отдельном сторе.
    public List<PersonaAutomationRule>? AutomationRules { get; set; }
    // Профиль доступа (P6): Full/ReadOnly/Custom (см. PersonaAccessPolicy)
    public PersonaAccess Access { get; set; } = PersonaAccess.Full;
    // Свой список запрещённых инструментов — только при Access == Custom
    public List<string>? DisallowedTools { get; set; }
    // Права (Access/Tools/DisallowedTools) наследуются от специальности: при true PersonaManager
    // на каждой выдаче подставляет эффективный шаблон специальности, персистентные поля остаются
    // материализованными (откат кода видит последнее значение). false — поля персоны это её override.
    public bool InheritsAccess { get; set; }
    // Маркер разовой миграции прав к наследованию (A1b): дата, когда миграция РЕШИЛА эту
    // персону (значение совпало или нет — решение принято). Решённую миграция больше не
    // пересматривает: иначе следующий пуск вернул бы «свои» права, выбранные человеком после
    // миграции, или переписал бы наследование из-за изменившегося шаблона. Аддитивное
    // nullable-поле: старый personas.json читается без правок (null — решения ещё нет)
    public DateTime? InheritsAccessMigratedAt { get; set; }
    // Когда при выключении наследования (true → false) права скопированы со специальности (B09).
    // Хранимое поле: сбрасывается при повторном включении наследования. null — копии не было
    // (персона «своя» с создания или до появления поля). Аддитивное nullable-поле.
    public DateTime? AccessCopiedAt { get; set; }
    // Число отличий копии прав от ТЕКУЩЕГО шаблона специальности (профиль, инструменты, запрещённые:
    // 0..3) — поле ОТВЕТА, считает PersonaManager.Hydrate на копии, в personas.json не пишется.
    // null — копии нет или шаблона нет (сравнивать не с чем).
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? AccessDiffCount { get; set; }
    // Версия набора секций специальности, которую человек видел последней (B09, хеш
    // PersonaManager.SectionsVersion). Хранимое; null — базовая точка не отмечена, «изменено
    // админом» не считается. Обновляется POST {id}/sections-seen.
    public string? SectionsSeenVersion { get; set; }
    // Поля ОТВЕТА (не хранятся, ставит Hydrate на копии, только при заданном SectionsSeenVersion):
    // текущая версия набора и признак «админ менял секции специальности с момента SectionsSeenVersion».
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? SectionsVersion { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public bool? ChangedByAdminSince { get; set; }
    // Поверхностная копия: PersonaManager отдаёт её вместо записи кэша, когда подставляет права
    public Persona ShallowCopy() => (Persona)MemberwiseClone();
    // Первое приветственное сообщение при открытии чата (опционально)
    public string? Greeting { get; set; }
    // Ключ каталога пантеона OmO (omo-sisyphus…), если персона подключена из него:
    // идемпотентность подключения, бейдж происхождения, авто-обновление регламента
    public string? TemplateKey { get; set; }
    // SHA-256 инструкции, поставленной из каталога. Совпадает с текущей — пользователь
    // регламент не правил (нетронута) и её можно авто-обновлять вместе с каталогом
    public string? TemplateInstructionsHash { get; set; }
    public bool MemoryEnabled { get; set; } = true;
    // Облегчённый контекст: краткая карта проекта вместо полного CLAUDE.md, урезанные
    // инструменты и набор MCP (LlmProviderRegistry.LightProfileFor). null — решение ещё не
    // принято (персона из стора до появления поля): разовая миграция выставляет true тем,
    // чья модель уходит в провайдер с облегчённым профилем, остальным false; в рантайме
    // null читается как false. На локальной модели поле НЕ действует: её профиль применяется
    // всегда (ADR-042) — ход уезжает на неё мимо воли человека, а полный контекст в её окно
    // не влезает.
    public bool? LightContext { get; set; }
    // Строка о побочном эффекте последней правки — только для ответа REST/MCP (разрез 2, §2.3):
    // сейчас это единственный случай «свои секции промпта сброшены: сменилась специальность».
    // Поле ОТВЕТА, не хранения: его ставит PersonasCrudService на копии для ответа (ShallowCopy),
    // хранящаяся запись его не мутируется, поэтому в personas.json он не появляется
    // (WhenWritingNull — форма старых записей не меняется, прецедент проецируемых полей TaskItem).
    // Текст держит PersonaManager.PromptSectionsResetNotice — та же строка, что описывает саму
    // мутацию: ответ и действие не разъедутся.
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Notice { get; set; }
    public DateTime CreatedAt { get; init; } = DateTime.UtcNow;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}

// Рабочий фокус персоны (P3) — «что я сейчас делаю»: одна ячейка рабочей памяти.
// Живёт в persona-memory.json (MemState), НЕ является записью памяти и НЕ полем Persona;
// в recall подмешивается первым блоком без скоринга.
public class PersonaWorkingFocus
{
    // Чем занята персона (незавершённое дело)
    public string What { get; set; } = "";
    // Текущий статус дела
    public string Status { get; set; } = "";
    // Следующий шаг (опционально)
    public string? NextStep { get; set; }
    // Сессия, из которой фокус был выставлен (для трассировки)
    public string? SourceSessionId { get; set; }
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}

// Запись долгой памяти персоны. Хранится в data/persona-memory-{personaId}.json;
// семантическая часть дублируется в Dify-датасет для векторного retrieve.
public class PersonaMemoryEntry : IMemoryEntry<PersonaMemoryType>
{
    public string Id { get; init; } = Guid.NewGuid().ToString();
    public string PersonaId { get; set; } = "";
    public PersonaMemoryType Type { get; set; } = PersonaMemoryType.Semantic;
    public string Text { get; set; } = "";
    public List<string>? Tags { get; set; }
    // Значимость записи (0..1), влияет на скоринг при recall
    public double Salience { get; set; } = 1.0;
    // Сессия, из которой факт был запомнен (для трассировки)
    public string? SourceSessionId { get; set; }
    // Предложено autolearn и ждёт подтверждения пользователя (③-3.2): в recall не попадает,
    // пока не подтверждено. false у явно добавленных и у legacy-записей (миграция не нужна).
    public bool Pending { get; set; }
    public DateTime CreatedAt { get; init; } = DateTime.UtcNow;
    public DateTime LastAccessedAt { get; set; } = DateTime.UtcNow;
}

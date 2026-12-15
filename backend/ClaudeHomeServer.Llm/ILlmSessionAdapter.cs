using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Llm;

// Состояние делегирования идущего хода сессии — то, что бэкенду нужно знать, чтобы гейтить
// действия MCP-серверов, не трогая состав их инструментов (SessionManager.GetActiveTurnDelegation)
// RunOnly — делегированность держится лишь «липкой» частью прогона (живые фоновые агенты
// прошлого делегированного хода), а сам текущий ход — человека или авто глубины 0.
public readonly record struct TurnDelegationState(int AgentDepth, bool ExecutorSuppressed, bool RunOnly = false);

// Исход попытки уточнения идущего хода (TrySteerAsync): Unsupported — провайдер/адаптер не
// умеет уточнение либо транскрипта нет на сервере; Accepted — строка записана в stdin живого
// прогона; TurnEnded — хода уже нет (result пришёл, stdin закрыт); WriteFailed — запись в
// stdin сорвалась либо доставка явно отклонена (4xx: действие заведомо не состоялось).
// Unconfirmed — исход постановки НЕ доказан, и сверка не доказывает ни сторону (сверка
// недоступна либо сам канал сверки ненадёжен: негативный вердикт — не заключение). Потребитель
// обязан: ноль авто-повторов и ни одной записи в очередь (риск двойной доставки — постановка
// могла уже состояться), исход явится отправителю (блокер C-D-H4B).
// Unsupported — ПЕРВЫЙ член намеренно: default(SteerOutcome) = первый член, а Moq без Setup
// возвращает именно default — fail-closed обязан держать и в моках (замер 2026-11-28: при
// Accepted первым мок без Setup отвечал Accepted).
public enum SteerOutcome { Unsupported, Accepted, TurnEnded, WriteFailed, Unconfirmed }

// Fenced-шов уточнения идущего хода: добавка адресована КОНКРЕТНОМУ ходу по его номеру.
// Нужен там, где у идущего хода нет awaited-ожидателя (доказанный auto-ход исполнителя):
// старый двухаргументный TrySteerAsync привязывает добавку только к живому прогону, а прогон
// между ходами успевает принять следующий (или само добавление гоняется с result/следующим
// ходом) — и текст ушёл бы в чужой ход без доказательства, что он для этого. Реализующий
// обязан проверить expectedTurnSeq == SubmittedTurnSeq == run.LastTurnSeq непосредственно
// перед записью и под тем же локом, что и запись: проверка и запись неделимы относительно
// подачи следующего хода, а устаревший номер не пишет и отвечает TurnEnded.
// Unsupported — fence не поддерживается (адаптер/провайдер/транскрипт не на сервере):
// вызывающий идёт прежней очередью, старый двухаргументный метод при этом не зовётся.
public interface ITurnFencedSteeringAdapter
{
    Task<SteerOutcome> TrySteerAsync(string text, string steerId, long expectedTurnSeq);
}

// Контракт харнесса (фича «Сменные харнессы CCS», шаг H2C; разрез аудита ХАРН-1, принят).
// Харнесс — движок агентного цикла, исполняющий ход; провайдер (LlmProviderRegistry) — ось
// «модель × аккаунт». Оси независимы: смена движка не меняет пару/effort/аккаунт, смена
// провайдера не меняет движок. Ключи — согласование фабрики (LlmSessionAdapterFactory.
// FactoryRoute), адаптеров и будущего API выбора (H5B): на явно запрошенный неподдерживаемый
// выбор — отказ, а не незаметная подмена Claude.
//
// Согласование (что обязан соблюдать пилотный адаптер, матрица §5 заметки фичи):
// — Явные отказы: неподдерживаемая операция отвечает Unsupported/no-op (первый член SteerOutcome
//   — fail-closed и в моках), а не маскируется: очередь следующего хода ≠ уточнение идущего
//   хода, неизвестная родная сессия ≠ успешное восстановление, отсутствие прав ≠ согласие.
// — Подтверждение доставки: SteerOutcome.Accepted — только когда строка записана в stdin
//   живого прогона (fence — ITurnFencedSteeringAdapter); эхо (--replay-user-messages или
//   аналог) — быстрый сигнал «CLI взялся за строку», а не доказательство доставки (W3-JOURNAL:
//   доказательство — строка с uuid в точном пути транскрипта).
// — Штатные ServerMessage: события движка выдаются ТОЛЬКО через LlmSessionContext.OnMessage
//   (типы ServerMessage); сырые кадры не выходят из реализации, второго журнала расхода нет.
// — Ответы старой попытки отбрасываются: терминал один на ход/попытку, поздние кадры не
//   оживляют завершённый ход (корреляция — ClaudeSessionReplayEchoCorrelationTests).
public static class HarnessContract
{
    public const string ClaudeCode = "claude-code";   // эталонный движок и умолчание
    public const string QwenCode = "qwen-code";       // пилот 1 (H3A/H3B), за выключенным флагом
    public const string OpenCodeV2 = "opencode-v2";   // пилот 2 (H4A/H4B), за выключенным флагом
    public const string OpenCodeClaudeAgent = "opencode-claude-agent"; // OC-ISO: изолированный Claude Agent (OC-2C)

    // Версия контракта CCS↔харнесс: инкремент при несовместимом изменении состава событий
    // и команд (член ContractVersion адаптера отдаёт её наружу — в SessionStarted/паспорт).
    public const string Version = "1";

    public static bool IsKnown(string? key) =>
        key is ClaudeCode or QwenCode or OpenCodeV2 or OpenCodeClaudeAgent;
}

// Адаптер LLM-провайдера для одной сессии. Контракт — калька публичного API ClaudeSession:
// SessionManager владеет жизненным циклом и статусами, адаптер — только общением с моделью.
// Все события наружу адаптер шлёт через callback Func<ServerMessage, Task> (LlmSessionContext.OnMessage).
public interface ILlmSessionAdapter : IAsyncDisposable
{
    Session Info { get; }

    // Возможности провайдера — по ним SessionManager и фронт скрывают недоступное
    LlmCapabilities Capabilities { get; }

    // Ключ движка (харнесса) — кто исполняет агентный цикл (HarnessContract). Умолчание —
    // claude-code: эталонный движок и единственная продуктовая реализация до H3A/H4A
    // (пилотные адаптеры переопределяют). Фабрика сверяет ключ адаптера с выбранным
    // (FactoryRoute): несовпадение — отказ, а не тихая подмена.
    string HarnessKey => HarnessContract.ClaudeCode;

    // Версия контракта CCS↔харнесс (HarnessContract.Version): инкремент при несовместимом
    // изменении состава событий и команд.
    string ContractVersion => HarnessContract.Version;

    // Родной ID сессии внутри движка — непрозрачный строковый ключ, привязанный к движку
    // и чату (в стор его закрепит H2D). Это НЕ id чата CCS, между движками не взаимозаменяем
    // и НЕ является средством аутентификации. Умолчание: у claude-code родной ID — ровно
    // Info.ClaudeSessionId (его пишет сам claude CLI); пилоты отдают свой ID своего формата
    // (H3A/H4A) и не переиспользуют чужие.
    string? NativeSessionId => Info.ClaudeSessionId;

    // Глубина делегирования идущего хода (0 — обычный ход, >= 1 — ход пришёл через chats_send).
    // Между ходами — 0. По ней бэкенд гейтит действия MCP-серверов (DenyOnDelegatedTurnAttribute):
    // состав инструментов от хода зависеть не должен, иначе процесс CLI перезапускается.
    int CurrentTurnAgentDepth { get; }

    // Идущий ход — реакционный авто-ход постановщика на доклад делегированной задачи:
    // запуск исполнителя на нём запрещён даже при agentDepth = 0 (см. suppressTasksExecute).
    bool CurrentTurnSuppressTasksExecute { get; }

    // Есть ли у адаптера живой прогон CLI. По нему SessionManager отличает честно занятый
    // чат от зависшего в Working/Waiting без хода (см. Interrupt: реанимация мёртвого статуса).
    bool HasLiveTurn { get; }

    // Ход уже принят адаптером, но прогона ещё нет: он стоит в очереди или прямо сейчас
    // поднимает процесс CLI (это секунды). Такой чат НЕ зависший — без этого признака
    // «Стоп», нажатый сразу после отправки, выбрасывал адаптер из-под работающего хода,
    // и тот падал с ObjectDisposedException прямо в ленту (диагноз 2026-08-15).
    // Регулярное свойство, не DIM: Moq перехватывает его SetupGet'ом, как HasLiveTurn.
    bool HasQueuedTurn { get; }

    // Адаптер сейчас ведёт оркестрацию хода и НЕ готов принять следующий в свой процесс —
    // SessionManager гейтит этим форсированный разбор серверной очереди (dispatchNow): ход,
    // вернувшийся сюда из-под активной оркестрации (вместо прежнего байпаса в _inner), должен
    // дождаться завершения оркестрации в серверной Pending, а не крутить drain↔requeue цикл.
    // false у обычного адаптера (ClaudeSession); true у фолбэк-адаптера на время его _turn
    // (инцидент 2026-08-10 П3). Регулярное свойство, не DIM: Moq перехватывает его SetupGet'ом
    // для детерминированных тестов (DIM SetupGet игнорирует, что ломало gate в SessionManagerTests).
    bool OrchestrationActive { get; }

    // Доживающий прогон держит незавершённые фоновые задачи (run_in_background агенты, Workflow).
    // SessionManager гейтит этим terminus Active→Finished после result хода: пока фоновая работа
    // жива, статус нельзя менять на Finished — иначе UI «завершено» обманет пользователя, когда
    // синтез панели экспертов прилетит в ленту спустя минуты (P12/P15). Имя сознательно совпадает
    // с CliRun.HasPendingBg — это одно понятие, не плодим однокоренные. Регулярное свойство, не
    // DIM: Moq перехватывает его SetupGet'ом для детерминированных тестов (как OrchestrationActive
    // выше); default-реализация ломала бы gate в SessionManagerTests.
    bool HasPendingBg { get; }

    // Фоновые задачи, УЧТЁННЫЕ поимённо (без «видели запуск, но id не распознали») и при этом
    // агентские — Agent/Task с run_in_background и Workflow, но не Bash с run_in_background
    // (для CLI это тоже фоновая задача). Ровно то, о чём честно сказать человеку «здесь
    // работают агенты»: снимок присутствия для списка чатов берётся отсюда, а не из
    // HasPendingBg. Разделение неслучайно — HasPendingBg намеренно консервативен (лучше
    // подождать зря, чем убить живого агента и оборвать фоновую команду), и для картинки эта
    // консервативность оборачивается ложным значком при пустой панели агентов
    bool HasTrackedBg { get; }

    // Обратная половина: в чате жива фоновая КОМАНДА (Bash с run_in_background — дев-сервер,
    // watch, длинный скрипт), а не агент. Список чатов помечает такой чат тихим значком:
    // завершения она не присылает и может жить часами, поэтому свечение и «агенты работают»
    // ей не положены, но и молчать нельзя — иначе непонятно, почему чат держит живой процесс.
    bool HasTrackedCommandBg { get; }

    // У прогона остались живые фоновые АГЕНТЫ (Agent/Task с run_in_background, Workflow) —
    // или их ход-продолжение: они действуют от имени хода, который их запустил. По этому
    // признаку SessionManager держит делегированность прогона после result делегированного
    // хода (SessionEntry.RunDelegation) и снимает её, когда агентов не осталось. Fail-closed:
    // нераспознанный фоновый запуск считается агентом; фоновая КОМАНДА (Bash) — нет.
    // DIM с консервативным умолчанием (любая фоновая задача) — для адаптеров без своего учёта.
    bool HasLiveBgAgents => HasPendingBg;

    // Процесс завершил ход (result), но намеренно держат живым с открытым stdin: CLI ведёт
    // (ContinuationActive) или вот-вот начнёт (окно ContinuationStartGrace, см. ClaudeSession.
    // ResolveWatchdog) ход-продолжение — ответ на task_notification завершившегося фонового агента.
    // SessionManager гейтит этим sweep-terminus Active→Finished: после result ПЕРВОГО хода метка
    // LastTurnEndedAt стоит минуты, пока bg-агент дорабатывал, и к моменту старта продолжения grace
    // давно истёк — без этого признака sweep ставил бы Finished ровно тогда, когда CLI начинает
    // генерировать продолжение, и text_delta летели в «завершённый» чат (клиент по finished историю
    // хода не перечитывает — контент теряется, P16-сценарий). Терминус «висящий без работы процесс»
    // сохраняется: после ContinuationStartGrace ридер сам убьёт такой процесс, alive станет false.
    // Регулярное свойство, не DIM — Moq перехватывает SetupGet'ом для детерминированных тестов
    // (как HasPendingBg); default-false у фейков безопасно (sweep завершает idle-процесс).
    bool IsContinuationInFlight { get; }
    // Сквозной номер ходов, ОТДАННЫХ процессам CLI за жизнь адаптера (растёт на каждой подаче
    // хода прогону — новому процессу или живому через stdin). По нему фолбэк-оркестратор
    // привязывает попытку к прогону: exited с TurnSeq не больше снимка на начало попытки —
    // терминал ЧУЖОГО прогона (штатная смерть предыдущего), и попытку он не резолвит
    // (инцидент 2026-08-11). DIM: адаптеры без своих прогонов оставляют 0 — fail-open.
    long SubmittedTurnSeq => 0;

    // Снимок запуска устарел (D15-H6W, блокер вердикта C-H6W кандидат 9): у адаптера есть
    // снимок авторизации запечённых MCP-записей (отпечаток HarnessSeriesMcp.AuthFingerprint
    // — не секрет, а one-way его слепок; продуктовая идиома — AuthVersion в отпечатке
    // запуска, ClaudeSession.cs:1838-1840), и текущий отпечаток отличается от снимка на
    // старте процесса. SessionManager (TurnProcessHost.EnsureProcessCoreAsync) по этому признаку
    // помечает адаптер устаревшим (AdapterStale) и пересоздаёт его с новым снимком — иначе
    // истёкший baked-токен (OAuth-заголовок реестра, сервисный JWT 7 сут) оставил бы живой
    // процесс с 401 от MCP-вызовов до конца его жизни. Под живым ходом (HasLiveTurn/
    // HasQueuedTurn) хост не подменяет: прогон доживает на своём снимке, сверка — на
    // следующем ходу. Умолчание false: адаптеры без снимка авторизации (все продуктовые)
    // переиспользование не ограничивают. Значение в Moq-моках — default(bool)=false.
    bool LaunchSnapshotStale => false;

    Task StartAsync();
    // agentDepth > 0 — ход инициирован агентом из другой сессии (chats_send):
    // адаптер урезает инструменты делегирования на этот ход, чтобы не допустить рекурсию агентов.
    // suppressTasksExecute — реакционный авто-ход постановщика на доклад делегированной задачи:
    // действия, учитывающие этот признак, недоступны даже при agentDepth=0 (см. TaskExecutionService.ReportToDelegatorAsync)
    // turnModelOverride — явная модель ЭТОГО хода (голосовой ход на модели места chat-voice):
    // сильнее Info.Model и места, действует ровно на ход (сброс в finally). null — штатный резолв.
    Task SendMessageAsync(string text, IReadOnlyList<string>? attachedPaths = null, int agentDepth = 0,
        bool suppressTasksExecute = false, string? turnModelOverride = null);

    // Уточнение ИДУЩЕГО хода: строка подаётся в stdin живого прогона, НЕ через SendMessageAsync
    // (тот запускает новый ход). Успех — по исходу SteerOutcome, не по исключению.
    // steerId — ключ идемпотентности и повтора (uuid попытки). Эхо (--replay-user-messages) —
    // только быстрый сигнал; доказательство доставки — строка с этим uuid в точном пути
    // транскрипта (W3-JOURNAL), а не сам факт эха.
    // DIM fail-closed: адаптер без поддержки уточнения отвечает Unsupported — вызывающий
    // уходит на прежний путь (отправка в очередь следующего хода).
    Task<SteerOutcome> TrySteerAsync(string text, string steerId) => Task.FromResult(SteerOutcome.Unsupported);

    // Есть ли в потоке прогона эхо этой попытки (--replay-user-messages с этим steerId).
    // Быстрый сигнал «CLI принял строку»; не доказательство доставки: исход SteerOutcome
    // решают запись в stdin и строка с uuid в пути транскрипта (W3-JOURNAL), а не эхо.
    // DIM false: адаптер без поддержки уточнения не видел никакого эха.
    bool HasSteerEcho(string steerId) => false;

    // Сворачивание контекста; при !Capabilities.SupportsCompact — no-op
    Task CompactAsync();

    // behavior: allow | deny | allow_always
    void RespondPermission(string requestId, string behavior);

    // Ответ на AskUserQuestion; при отсутствии поддержки — no-op
    void AnswerQuestion(string toolUseId, string updatedInputJson);

    // Решение по плану (ExitPlanMode); при !Capabilities.SupportsPlanMode — no-op
    void RespondPlan(string requestId, bool approve, string? feedback);

    // Смена режима прав на лету у живого процесса (control-протокол set_permission_mode):
    // новый режим подхватывается уже идущим ходом. true — запрос отправлен живому процессу;
    // false — процесса нет, режим применится со следующего хода (пересоздание с --permission-mode).
    bool TrySetPermissionModeLive(ClaudeMode mode);

    // Смена модели на лету у живого процесса (control-протокол set_model): новая модель
    // применяется к последующим round-trip'ам идущего хода. Только родной Claude (для
    // сторонних провайдеров модель едет в env процесса — там смена лишь со следующего хода).
    // true — запрос отправлен живому процессу; false — процесса нет.
    bool TrySetModelLive(string model);

    void Interrupt();
}

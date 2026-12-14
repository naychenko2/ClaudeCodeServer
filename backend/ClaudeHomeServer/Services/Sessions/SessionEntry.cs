using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Turn;
using System.Text.Json.Serialization;

namespace ClaudeHomeServer.Services.Sessions;

// Запись реестра сессий: Session (персистентная часть) и живые рантайм-поля хода. Вынесена из
// SessionManager целиком (S3-1): локи и поля НЕ дробим по ролям — на ней пять локов, и их
// порядок сейчас верен (docs/research/session-manager-split-2026-11.md, «Чего не делать» п. 3).
// Здесь же контракт содержимого очереди (QueuedMessage / PendingKind, конец файла): на него
// смотрят поле Pending и ExpiredOnRestore этой записи — тип сообщения держат рядом с его
// хранителем (row «SessionEntry.cs (типы)» плана §1). UserTurnSnapshot остаётся вложенным
// типом фасада: его шаг переноса ещё не пройден.
internal sealed class SessionEntry
{
    public required Session Info;
    // Очередь рассылки и наблюдателей сессии (создаётся лениво первым сообщением хода)
    public SessionMessagePipeline? Pipeline;
    public ILlmSessionAdapter? Process;
    public TurnAccumulator? Accumulator;
    // Кэш последних workflow_progress для replay при подключении нового клиента
    public Dictionary<string, WorkflowProgressMessage> WorkflowProgress = new();
    // Последний манифест recall (F3) — как и workflow_progress, транзитное WS-событие;
    // без кэша клиент, открывший чат уже после хода (или переподключившийся), никогда
    // не увидит «использовано сейчас», хотя ход реально опирался на память/команду.
    public RecallManifestMessage? LastRecallManifest;
    // Текст ответа текущего хода — для поиска маркера завершения цикла «до готово».
    // StringBuilder не потокобезопасен: Append идёт из read-loop адаптера, а ToString/Clear —
    // из ContinueWorkLoopAsync (Task.Run) и SetWorkLoopAsync. Все доступы под LoopTurnLock.
    public System.Text.StringBuilder LoopTurnText = new();
    public readonly object LoopTurnLock = new();
    // Текст ответа текущего хода — для маркера эскалации координатора (Э4) и для стрижки
    // маркеров протокола в живой ленте. Копится в ЛЮБОМ чате: маркер молчания
    // `<no-reply/>` живёт вне штаба, да и сохранённая история чистится безусловно.
    // Отдельный буфер от LoopTurnText: у режимов разные потребители, и очистка одного
    // не должна съедать маркер другого (оба режима могут быть включены разом).
    public System.Text.StringBuilder TeamTurnText = new();
    public readonly object TeamTurnLock = new();
    // Сколько символов «очищенного от маркеров» текста текущего хода уже ушло
    // в живую трансляцию (волна 6): считаем от StripTeamProtocolMarkers(TeamTurnText),
    // а не от длины самого TeamTurnText — иначе диффом в дельту попал бы вырезанный
    // маркер. Живёт рядом с TeamTurnText, сбрасывается вместе с ним под TeamTurnLock.
    public int TeamTurnShownLength;
    // В тексте текущего хода уже встречался '<'. Пока не встречался, маркеру взяться
    // неоткуда — дельта транслируется как есть, без склейки и разбора всего хода
    // (стрижка идёт во всех чатах, и платить за неё на каждой дельте обычной прозы
    // незачем). Живёт рядом с TeamTurnText и чистится вместе с ним (под TeamTurnLock).
    public bool TurnSawAngleBracket;
    // В текущем ходу штаба координатор задал вопрос ASK-карточкой (Э8). Гард молчаливого
    // тупика по концу хода смотрит сюда: ход, закончившийся вопросами человеку, — это
    // работающее интервью, а не тупик, и карточка «вопросов не будет» там была бы враньём.
    // Живёт рядом с TeamTurnText и чистится вместе с ним (под TeamTurnLock).
    public bool TeamTurnAsked;
    // Осушенный текст хода штаба с ключом по TurnSeq — хранилище, через которое подписчик
    // turn/completed получит текст, не переносимый событием. Заполняется OnMessageAsync под
    // TeamTurnLock (там же, где осушается TeamTurnText); читается подписчиком по ключу
    // события. Первая запись по ключу выигрывает: повторная не затирает непустую (двойной
    // терминал одного хода, защита от потери маркера эскалации — тот же класс дефекта, что
    // «волна-призрак», ради которого TeamTurnText чистят при прерывании). Потолок
    // MaxLastTurnTextEntries защищает от роста при шторме терминалов; при превышении
    // вытесняется самая старая запись (минимальный TurnSeq), не свежая — иначе бы запись
    // свежего хода вытеснила ещё не прочитанную запись предыдущего. См.
    // docs/research/session-core-split-2026-09.md, «План шага 1 / Слот».
    // LastTurnTexts снят с шагом 1в: текст хода едет в LastTeamTurnEnds вместе с failed/asked.
    // Номер текущего хода, чей текст ляжет в LastTurnTexts по приходу result/error.
    // Обновляется на SessionStartedMessage: к этому моменту ClaudeSession уже инкрементировал
    // SubmittedTurnSeq в SubmitTurn (ClaudeSession.cs:2351), а SessionStartedMessage шлётся
    // ПОСЛЕ (ClaudeSession.cs:4099) — то есть чтение SubmittedTurnSeq через entry.Process
    // в OnMessageAsync даёт уже актуальный номер. volatile: путь SessionStartedMessage
    // (_onMessage → OnMessageAsync) и путь turn/completed (finally FallbackLlmSessionAdapter
    // после сброса _turn, FallbackLlmSessionAdapter.cs:943, 984) идут разными нитями, и без
    // барьера возможна перестановка. 0 — ход синтетический (local voice), turn/completed
    // по нему не публикуется, слот не пополняется.
    public volatile int LastTurnSeq;
    // Планировщик прямо сейчас строит план по вводной (StartTeamWorkAsync обернул
    // CreateTeamPlanAsync). Гард молчаливого тупика по концу хода смотрит сюда: пока
    // планирование живо, «Planning && волна == 0» — это работающий планировщик,
    // а не тупик координатора, и карточка «Координатор не понял вводную» была бы ложной
    // тревогой (прод 2026-08-04: тревога поднялась на живом планировании, а через 28 с
    // пришёл готовый план). Память, а не стор: рестарт сервера убивает сам планировщик,
    // и «планирование живо» после него неправда по определению.
    public volatile bool TeamPlanningInFlight;
    // Резерв публикации карточки молчаливого тупика (C1c, I5): атомарный pre-claim двух
    // путей публикации (хук BgAgentDoneMessage и конец хода) — под локом WithTeamState
    // (SessionStore.TryClaimSilentStall). Стадия с C1c вычисляется, резервировать её
    // нечем, поэтому резерв — рантайм-метка здесь: ставится claim'ом, снимается
    // RollbackSilentStallClaim (ОБОИХ исходов публикации: упал — гард снова открыт,
    // опубликовалась — гард закрыт фактом открытой карточки). Память, а не стор:
    // рестарт убивает и сам незавершённый claim (карточка не опубликована — гард
    // поднимет её заново по следующему концу хода).
    public bool SilentStallClaimed;
    // Резерв входа в планирование штаба (P1-1, дефект 5b72a084 — дубль планирования:
    // plan-задача InProgress даёт вычисляемой стадии Planning, а маркер работы в этой
    // стадии повторно звал планировщика): атомарный pre-claim ДВУХ входов в планирование
    // (маркер работы и правка плана кнопкой «Изменить план») — под локом WithTeamState
    // (SessionStore.TryClaimTeamPlanning). Образец — SilentStallClaimed выше: рантайм-метка,
    // а не стор; ставится claim'ом, снимается RollbackTeamPlanningClaim (в finally, при
    // любом исходе входа). Рестарт метку не воскрешает: она живёт в памяти процесса вместе
    // с незавершённым входом, а следующий вход после рестарта планирует как обычно.
    public bool TeamPlanningClaimed;
    // Резерв «раздача волны карточки {plan.Id} версии N начата» (SA1, инвариант I1 — волна
    // версии N раздаётся не больше одного раза; доработка R-SA1 B1): claim'ом берут ДВЕ
    // двери продолжения после согласования плана — хаб «Запустить» (RespondTeamPlanAsync,
    // Run) и REST-дверь «Согласовать» (TasksController.DecideStage →
    // ContinueAfterPlanApprovedAsync) — под локом WithTeamState (SessionStore.TryClaimTeamWave).
    // Ключ — КАРТОЧКА+версия, не чат+версия: каждая публикация плана (новая итерация,
    // перепланирование) даёт карточке новый plan.Id, и её v1 не конфликтует с резервом
    // прежней карточки — старый ключ «чат+версия» навсегда отвечал «already» плану v1
    // второй итерации в том же чате, и волна не раздавалась (блокер R-SA1 B1).
    // Резервы ЧУЖИХ карточек снимаются при claim'е новой — защита ТЕКУЩЕЙ раздачи не
    // снимается (её ключ — план+версия самой текущей карточки). Образец — TeamPlanningClaimed
    // выше: рантайм-метка, а не стор; рестарт метку не воскрешает. Снимается
    // RollbackTeamWaveClaim при любом исходе КРОМЕ успешной раздачи (сбой/пауза/бюджет —
    // повторный клик раздачи допустим, решение человека сохранено).
    public HashSet<(string PlanId, int Version)> TeamWaveDispatchClaimed = new();
    // Стадия, в которой координатору УЖЕ уходит видимый отказ маркера работы (AR1, пункт б):
    // защита от петли — не больше одного служебного хода на подряд идущие отказы одной
    // стадии (SessionStore.TryNotifyMarkerRejection, под локом WithTeamState). Смена стадии
    // сбрасывает право на ход сама собой: хранится именно стадия, а не флаг. Память, а не
    // стор: рестарт убивает и сам отказ (маркер придёт заново — уведомится снова).
    public string? MarkerRejectionNotifiedStage;
    // Момент, когда гард молчаливого тупика (TeamTurnCompletionService) ВПЕРВЫЕ увидел
    // подавление из-за живого async-субагента для текущего захода в stalledStage
    // (Interview или Planning && волна == 0). Задача b63fd8ea: без потолка длительности
    // подавление висело бессрочно — фоновый агент с heartbeat'ами мог не доводить
    // координатора до маркера часами. Метка сбрасывается, как только async-агент уходит
    // (HasPendingBg == false): следующий всплеск фоновой активности считается с нуля,
    // а не копит время от НЕсвязанного прошлого агента. Под TeamTurnLock (та же дисциплина,
    // что у TeamTurnText/TeamTurnShownLength/TurnSawAngleBracket/TeamTurnAsked рядом).
    public DateTime? AsyncAgentStallSince;
    // Текущий ход штаба поднят сообщением ЧЕЛОВЕКА (M7): авто-подтверждение добавочного
    // плана опирается на «вводная человека и есть точка контроля», поэтому инициатора
    // хода помечаем при запуске (SendDirectAsync / SendMessageAndWaitAsync) — классификация
    // агентской вводной как работы публикует план неподтверждённым и ждёт человека.
    public bool TeamTurnFromHuman;
    // Защёлка траты: текущий ход начал человек (1) или нет (0). Живёт один ход и в
    // sessions.json не попадает. Выставляется подачей (SendDirectAsync — по предикату
    // человеческого хода; chats_send — всегда 0), снимается на result текущего прогона
    // (Interlocked.Exchange): пока живы фоновые агенты, CLI сам начинает новые ходы без
    // подачи, и такой ход обязан уйти в учёт агентским; хвост доживающего процесса
    // (чужой runId) защёлку не снимает — иначе съел бы её у уже идущего хода человека
    // (ревью R-S-SPEND-ИНИЦ, п.3). Не TeamTurnFromHuman: у того предикат шире (тихие подачи
    // suppressTasksExecute) и своя семантика (M7), по result он не сбрасывается.
    public int TurnFromHuman;
    // Сабагент этого хода оборвался на середине (паспорт прогона с Truncated) — по концу
    // хода уходит добивание. Пишет приёмник паспортов (поток ватчера сабагентов), читает
    // обработчик result — отсюда volatile. null — обрывов не было либо уже добили.
    public volatile Llm.SubagentRunPassport? TruncatedSubagent;
    // Пометка координатору: ФОНОВЫЙ агент оборвался на tool_use, а CLI выдал координатору
    // его последнюю реплику за готовый результат. Своего хода на пометку не тратим (второй
    // systemDirective в идущий процесс слать нельзя) — она уезжает префиксом ближайшего
    // хода, см. BuildCliTurnText. null — пометки нет либо она уже уехала.
    public volatile Llm.SubagentRunPassport? TruncatedBgNote;
    // Прошлый ход остановил человек («Стоп» в чате или в трее рук): пометка едет префиксом
    // ближайшего хода (BuildCliTurnText). Транскрипт CLI убитого хода обрывается молча, и
    // без неё модель принимает обрыв за сбой и доделывает прерванное. Одноразовая.
    public volatile bool UserStopNote;
    // Сколько добиваний подряд отправлено ЗА ОДНОГО агента (потолок — MaxSubagentNudges).
    // Обнуляется штатным отчётом ТОГО ЖЕ агента и любым ходом человека: две попытки — на серию.
    public int SubagentNudges;
    // Агент, чью серию добиваний считает SubagentNudges. Без привязки к agentId потолок
    // не достигался вовсе: в ходе с двумя агентами штатный отчёт агента B обнулял счётчик
    // оборвавшегося агента A, и добивание уходило с attempt=1 по кругу.
    public volatile string? NudgeAgentId;
    // Ход завершился ошибкой (result error / error) — цикл не продолжаем
    public bool LoopTurnFailed;
    // Текущий ход нёс протокол цикла «до готово» (выставляет BuildCliTurnText):
    // продолжение цикла решается по result ИМЕННО этого хода, а не по exited —
    // после механики доживания exited приходит лишь со смертью прогона (до 30 мин
    // при живых фоновых агентах). Чужие ходы (REST-канал агентов, /compact,
    // ходы-продолжения CLI) протокола не несут и цикл не двигают.
    // (S3-7d) Все записи маркера — под entry.PendingLock, тем же замком, под которым его
    // читают в решающих гейтах (разбор очереди, начало ContinueWorkLoopAsync).
    public volatile bool LoopTurnInFlight;
    // Момент, когда result/error хода перевёл статус в Active (ход завершён, ждём exited для
    // финального Finished). Источник «зависшей» Active: exited приходит лишь со смертью
    // прогона, а прогон доживает фоновых агентов до BgLingerTimeout (30 мин) или вовсе не
    // выходит — статуса Finished нет, чат висит active. Sweep-terminus в SaveSessions по этой
    // метке отличает «зависший Active» (нужно довести до Finished) от «идущий ход» (Working/
    // Waiting метки не имеют). DateTime? — struct, доступ под PendingLock. null — хода нет.
    public DateTimeOffset? LastTurnEndedAt;
    // Разбор очереди (DrainNextPendingAsync) вне цикла идёт по одному сообщению за раз —
    // следующее уйдёт по result уже этого хода. Параллельные drain (выключение цикла из
    // SetWorkLoopAsync + штатный drain из OnMessageAsync по result) без этого флага
    // вытащили бы ДВА сообщения и послали два хода. Взводится атомарно с извлечением,
    // гасится по концу доставки — второй drain в окне видит его и уступает (сообщение
    // не теряется: по result хода отработает следующий drain).
    public volatile bool DrainInFlight;
    // Ожидающая карточка взаимодействия (разрешение/вопрос/план) — replay при
    // JoinSession: без него клиент после F5 видел бы «Claude печатает…» без
    // возможности ответить, а CLI ждал бы до часового таймаута
    public ServerMessage? PendingInteraction;
    // Попытка (идентификатор прогона), выдавшая висящую карточку (H2E TurnFence, фича
    // «Сменные харнессы CCS»): TurnCompletion пишет её при приёмке карточки из runId
    // замыкания OnMessage; ответ засчитывается, только если эта попытка ещё текущая
    // (entry.ProcessRunId — прогон ЖИВОГО процесса: отказ реплики или голосовой ход
    // двигают общий RunId, но не ProcessRunId, — карточка от них не «протухает»,
    // D-H2E, вердикт C-H2E блокер 3).
    // После смены процесса поздний кадр прежнего прогона
    // отклоняется — ответ на карточку умершего процесса не должен «разрешать» карточку нового.
    // Пишется и читается под тем же PendingLock, что и слот карточки (атомарность).
    // 0 — записи нет (вызовы без id прогона): сверка попытки пропускается, как currentRun
    // на терминале хода (TurnCompletion).
    public long PendingInteractionRun;
    // Карточка пришла ВНЕ пользовательского хода: её поднял фоновый агент или ход-продолжение
    // CLI после result (чат был свободен). Ответ на неё не должен ставить Working — result
    // продолжения ClaudeSession намеренно отбрасывает («между ходами», чтобы не закрыть им
    // будущий ход), и снять Working было бы некому: чат висел занятым до «Стопа».
    // Пишется при каждой карточке, пришедшей не в Waiting, — протухнуть не успевает.
    public volatile bool InteractionOutsideTurn;
    // Контекст адаптера устарел (смена собеседника / правка персоны) — убирается
    // ЛЕНИВО перед следующим ходом, чтобы не рвать активный ход и доживающих агентов
    public volatile bool AdapterStale;
    // Текущий ход идёт в чужом git worktree (session_started с TurnWorktree): правки
    // такого хода живут в другом дереве и пометку «зафиксировано в git»
    // (CommittedFilePaths) с путей КОРНЯ не снимают — зеркало гейта
    // SessionChangedPaths.Extract. Взводится/сбрасывается session_started,
    // сбрасывается сообщением пользователя (начало нового хода в основном дереве).
    public volatile bool TurnInWorktree;
    // Одиночный per-turn ожидатель хода (SendMessageAndWaitAsync): резолвится в
    // OnMessageAsync на result/error/exited и безусловно обнуляется (Interlocked)
    public TaskCompletionSource<TurnResult>? TurnWaiter;
    // Число сообщений истории до хода — чтобы взять реплику ответа именно этого хода
    public int TurnWaiterBaseline;
    // Сериализует ensure/dispose адаптера. Без него два конкурентных входа
    // (хаб + REST-агент/work-loop/compact) проходили бы check-then-act на Process/
    // AdapterStale и создавали два адаптера → два claude --resume на один транскрипт.
    public readonly SemaphoreSlim EnsureLock = new(1, 1);
    // Сообщения (агентов — chats_send, пользователя — «честная очередь»), пришедшие в
    // занятую сессию, и доставляемые по концу текущего хода. Пользовательские ход НЕ
    // прерывают (отправка ≠ остановка, как в claude CLI) — кроме случаев, когда ждать
    // нечего: ход стоит на вопросе человеку (Waiting) или идёт цикл «до готово».
    // Агентские (chats_send) прерывают обычный ход — ждущий их агент упрётся в таймаут, —
    // но ход в цикле «до готово» и в штабе не рушат: там они ждут конца цикла и штатного
    // конца хода соответственно. Явный перебой по кнопке — PreemptForPending.
    // Переживает рестарт: каждая мутация пишется в data/sessions/{ключ}/pending.json
    // (PendingQueue.Changed → PersistPending; смена QueueFrozen — явным PersistPending),
    // на старте очередь поднимается с диска, а чаты
    // без живого хода разбираются штатным DrainNextPendingAsync (DrainRestoredPendingAsync).
    // QueueFrozen — «Стоп» заморозил разбор: автодоставки нет до возобновления пользователем
    // (новое сообщение); заморозка тоже переживает рестарт.
    public readonly PendingQueue Pending = new();
    public readonly Lock PendingLock = new();
    // Замок видимости чата (S2d-7a): под ним И первое сообщение чата «занимает» чат
    // (ClaimFirstMessage), И тумблер видимости (SetChatVisibilityAsync) проверяет «сообщений
    // нет» и ставит PrivateToUserId. Без общего замка отправка и тумблер из соседних вкладок
    // дали бы приватный чат с сообщением, уже разосланным в группу проекта.
    public readonly Lock VisibilityLock = new();
    // Замок спикера (W3-B4b): смена собеседника пишет ПАРУ целиком — персону/агента и
    // модель/усилие персоны. Два конкурентных SetPersona одного чата без него смешивали бы
    // половины разных собеседников (персона одной, усилие другой). Под ним — SwitchSpeaker
    // (SetPersona, роутинг группового чата, состав участников); SaveSessions — вне замка
    // (под ним других замков записи нет, порядка «стор → спикер» нигде обратного нет).
    public readonly Lock SpeakerLock = new();
    // Отметка «чат занят» живёт в Session.MessageClaimed (переживает рестарт); читается и пишется
    // ТОЛЬКО под VisibilityLock.
    // Меняется только через PersistPending-места (FreezePending, возобновление человеком)
    public volatile bool QueueFrozen;
    // Сообщения старше срока годности, не оживлённые при загрузке: карточку «не доставлено»
    // в историю пишет DrainRestoredPendingAsync (на загрузке брокера и истории ещё нет).
    public List<QueuedMessage>? ExpiredOnRestore;
    // Очередь поднята с диска — чат кандидат на автодренаж после старта.
    public bool PendingRestored;
    // --- W2-INTAKE: уточнение идущего хода (mid-turn steering) ---
    // Занятые steerId восстановления: CAS «проверить + занять» выполняется вместе с постановкой
    // SteerRestore в Pending (под PendingLock), запись НЕ снимается при RemoveAt(0), отмене или
    // «Стоп». Реестр живёт с SessionEntry — поздний вердикт старого прогона не создаст вторую
    // доставку, даже если очередь к тому моменту уже разобрана.
    public readonly HashSet<string> ClaimedSteerIds = new(StringComparer.Ordinal);
    // Состояния приёма по steerId: приём хода (TurnIntake) заводит запись до TrySteerAsync,
    // TurnProcessHost завершает её (CompleteSteerIntakeAsync); restore, пришедший раньше конца
    // приёма, ждёт Completed — до этого он не публикует ни Pending, ни pending_messages.
    public readonly Dictionary<string, SteerIntakeState> SteerIntakes = new(StringComparer.Ordinal);

    // Уборка ЗАВЕРШЁННЫХ состояний приёма на финале хода (W5-BLOCKERS п.4, c988c208 §2-3):
    // к терминалу флаги завершённого состояния уже прочитаны участниками — поздний вердикт
    // адаптера (его RestoreSteer-вызов) всегда предшествует выпуску result, а ожедающий restore
    // держит ссылку на свой экземляр, — дальше такое состояние никем не читается и жило бы в
    // словаре сессии вечно. Незавершённые не трогаем: их CompleteSteerIntakeAsync ещё допишет,
    // и ожедающий restore не должен зависнуться на снятом состоянии. ClaimedSteerIds не
    // трогается: дедуп поздних вердиктов держит он, а не состояние.
    public void ClearFinishedSteerIntakes()
    {
        lock (PendingLock)
        {
            if (SteerIntakes.Count == 0) return;
            List<string>? done = null;
            foreach (var (id, state) in SteerIntakes)
                if (state.Finished)
                    (done ??= []).Add(id);
            if (done is null) return;
            foreach (var id in done) SteerIntakes.Remove(id);
        }
    }

    // Делегированность ПРОГОНА: глубина и «ход доклада» подач, чьи фоновые агенты ещё
    // живы. Признак хода у адаптера гаснет вместе с _turnLock, а фоновые агенты
    // делегированного хода (Agent run_in_background, Workflow) живут после result и ходят
    // в MCP с заголовком этого чата — по признаку хода они выглядели бы человеком. Поэтому
    // гейт берёт максимум из хода и прогона. Снимается, что раньше: подачей человека или
    // когда у прогона не осталось живых фоновых агентов (ILlmSessionAdapter.HasLiveBgAgents);
    // без фоновых действует ровно ход. Адаптера нет — живость не узнать, признак держится
    // (fail-closed). SubmitDelegation — собственный признак последней подачи: пока её ход
    // в полёте, он делегирован и тогда, когда адаптер ещё не взвёл свой признак.
    // Под PendingLock: читают его потоки MCP-вызовов.
    public TurnDelegationState RunDelegation;
    public TurnDelegationState SubmitDelegation;
    // Ф1 (orchestrator-guard): признаки хода-реакции на доклад задачи фичи. TaskId — задача,
    // по которой ход поднимался (едет через очередь: QueuedMessage.ReportTaskId); WindowStart —
    // момент постановки хода в очередь (QueuedMessage.EnqueuedAt), нижняя граница окна для
    // проверки «изменения задач фичи за время хода» по журналу фичи. Записывает NoteRunDelegation
    // при старте хода, читает и гасит TurnCompletion на терминале хода (публикация события
    // turn/delegator-reaction); на обычных ходах — null. Не персистится.
    public string? ReportReactionTaskId;
    public DateTime? ReportReactionWindowStart;
    // Актор хода (S2a-1): 1:1 с делегированием, те же замок и правила жизни. SubmitActor — актор
    // идущей подачи, RunActor — «липкий» актор прогона, пока живы его фоновые агенты. null —
    // не записан; UnknownActor — подача без инициатора (fail-closed). Под PendingLock.
    public string? SubmitActor;
    public string? RunActor;
    // Прогон, в котором идёт сворачивание контекста (/compact). Обычный ход, но обёртка
    // фолбэка его не оркеструет, а exited убитой компакции глотает — поэтому прерывать
    // компакцию нельзя (чат залип бы в Working навсегда). Хранится идентификатор прогона,
    // а не флаг (та же причина, что у DrainOnExitedRun): поздний терминал ЧУЖОГО
    // доживающего прогона иначе снял бы защиту с идущей компакции. 0 — компакции нет.
    public long CompactRun;
    // Идентификатор текущего прогона адаптера: колбэк КАЖДОГО прогона несёт свой,
    // поэтому exited доживающего процесса отличим от exited текущего (см. LoopTurnInFlight —
    // exited опаздывает до ~30 мин). Присваивается вместе с Process при его рождении,
    // НО НЕ ТОЛЬКО им: отказ реплики (TurnIntake.RefuseTurnAsync) и локальный голосовой ход
    // (LocalVoiceTurn.RunLocalVoiceTurnAsync) тоже двигают его БЕЗ смены процесса — по этой
    // метке смену процесса судить нельзя (D-H2E, вердикт C-H2E блокер 3). Идентичность
    // процесса — ProcessRunId ниже.
    public long RunId;
    // Идентификатор прогона ЖИВОГО процесса адаптера (D-H2E, вердикт C-H2E блокер 3):
    // присваивается ТОЛЬКО вместе с Process (TurnProcessHost.StartNewSessionAsync /
    // EnsureProcessCoreAsync — те же места, что entry.RunId) и не двигается отказом реплики
    // или голосовым ходом. Claim живой карточки (TurnProcessHost.ClaimInteractionAnswer)
    // сверяет с ним PendingInteractionRun: «процесс сменился» = сменился ИМЕННО этот
    // идентификатор. Прежняя сверка с общим RunId отклоняла ответ на ЖИВУЮ карточку после
    // отказа реплики/голосового хода (процесс тот же — CLI висел до часового таймаута).
    // 0 — процесса в этой записи ещё не было (карточки от него взять неоткуда): сверка
    // пропускается, как у PendingInteractionRun.
    public long ProcessRunId;
    // Прогон, прерванный ради доставки вставшего в очередь сообщения (enqueue + interrupt):
    // убитый процесс не шлёт result — только exited, поэтому разбор очереди по exited
    // включается этим полем (штатный триггер разбора висит на result/error). Хранится
    // именно идентификатор прогона, а не флаг: поздний exited ЧУЖОГО (доживающего)
    // прогона иначе увёл бы сообщение в SendDirectAsync на умирающий от interrupt
    // адаптер — из видимой очереди изъято, в семафоре адаптера потеряно. 0 — прерывания нет.
    public long DrainOnExitedRun;
    // Прогон, закрытый отказом реплики ДО принятия в переписку (RefuseTurnAsync). Его
    // карточка отказа и exited — не терминал хода: статуса чата они не двигают (хода не было —
    // ломать нечего) и status_changed по ним не рассылается. Result-кадра у него нет вовсе
    // (S-SRV-9, дефект 49464d80). Хранится
    // идентификатор прогона, а не флаг (та же причина, что у DrainOnExitedRun): поздний
    // error/result ЧУЖОГО доживающего прогона иначе прошёл бы по этой защите. 0 — в этой
    // сессии отказа ещё не было: после первого отказа поле не возвращается в 0 (сброса нет),
    // и защита привязана к id конкретного прогона, а не к факту отказа в чате — см.
    // TurnCompletion и контроль ПослеОтказа_ЧестнаяОшибка… в TurnIntakeRefusedOutcomeTests.
    public long RefusedRun;
    // Снимок последнего ПОЛЬЗОВАТЕЛЬСКОГО сообщения, ушедшего в работу: по «Стоп» его
    // копия возвращается в композер (как в десктопном Claude). null — ход авто/агентский.
    public volatile UserTurnSnapshot? CurrentTurnSnapshot;
    // Длина цепочки автоматических отчётов, приведшей в этот чат: доклад исполнителя
    // ставит сюда «своя глубина + 1». Гасит лавину «отчёт → реакция → отчёт выше»:
    // человек в переписке её не создаёт, поэтому его ход счётчик обнуляет.
    public volatile int ReportChainDepth;
    // Живой локальный голосовой ход (место chat-voice на «Локальная»): отмена для
    // «Стоп». Ставится RunLocalVoiceTurnAsync, гасится в её finally. volatile:
    // Interrupt читает из другого потока. null — локального хода нет.
    public volatile CancellationTokenSource? LocalVoiceCts;
    // Сколько локальных голосовых ходов прошло с последнего CLI-хода: при возврате
    // на CLI BuildCliTurnText допишет сводку разговора (транскрипт CLI этих реплик
    // не знает). Не персистится — рестарт сервера сводку теряет (v1, редкий кейс).
    public int LocalTurnsSinceCli;

    // Этап 4 / шаг 1в: план вызова HandleTeamTurnEndAsync на сессии с ключом по TurnSeq.
// OnMessageAsync кладёт план при терминале (ResultMessage/ErrorMessage) хода штаба,
// подписчик turn/completed забирает план и зовёт HandleTeamTurnEndAsync асинхронно.
// Текст+asked едут в записи, потому что шина их не несёт (публикатор — адаптер, текст
// ему недоступен); failed пишется сюда, чтобы двойной терминал одного хода (ErrorMessage
// + ResultMessage) давал один план по первой записи и дедуп SkipNextTeamTurnEnd в
// OnMessageAsync стал не нужен. Правила симметричны прежнему LastTurnTexts (1а):
// первая запись выигрывает, повторная не затирает непустую, потолок с вытеснением самой
// старой записи. turnSeq <= 0 — невалидный ключ (синтетические ходы local voice),
// turn/completed по ним не публикуется.

    // Этап 4 / шаг 1б: факт вызова старого пути HandleTeamTurnEndAsync — нужен теневому
    // подписчику turn/completed, чтобы свериться, что его симуляция совпадает с реально
    // отработавшим вызовом (тот же TurnSeq, тот же failed, тот же asked). Первая запись
    // выигрывает — повторная не затирает непустую (двойной терминал одного хода), и
    // правило симметрично LastTurnTexts. Потолок — больше, чем у LastTurnTexts: запись
    // живёт до прихода turn/completed, а подписчик может задержаться (fire-and-forget
    // PublishAsync в finally FallbackLlmSessionAdapter). 8 — запас на случай шторма
    // терминалов, после которого шина подтянется не сразу.
    public const int MaxLastTeamTurnEndEntries = 8;

    // Этап 4 / шаг 1в: план вызова HandleTeamTurnEndAsync. OnMessageAsync кладёт план при
    // терминале хода штаба, подписчик turn/completed изымает и асинхронно зовёт
    // HandleTeamTurnEndAsync. Текст+asked едут в записи, потому что шина их не несёт
    // (публикатор — адаптер, текст ему недоступен); failed пишется сюда, чтобы двойной
    // терминал одного хода давал один план по первой записи и дедуп SkipNextTeamTurnEnd
    // в OnMessageAsync стал не нужен. Правила симметричны прежнему LastTurnTexts (1а).
    public readonly struct TeamTurnEndCall
    {
        public string? Text { get; init; }
        public bool Failed { get; init; }
        public bool Asked { get; init; }
    }

    public readonly Dictionary<int, TeamTurnEndCall> LastTeamTurnEnds = new();

    // Положить план вызова HandleTeamTurnEndAsync по ключу turnSeq (text/failed/asked — все три
    // аргумента HandleTeamTurnEndAsync). Первая запись выигрывает, повторная не затирается
    // (двойной терминал одного хода). turnSeq <= 0 — невалидный ключ.
    public void RecordTeamTurnEnd(int turnSeq, string? text, bool failed, bool asked)
    {
        if (turnSeq <= 0) return;
        lock (TeamTurnLock)
        {
            if (LastTeamTurnEnds.ContainsKey(turnSeq)) return;
            while (LastTeamTurnEnds.Count >= MaxLastTeamTurnEndEntries)
            {
                int oldest = int.MaxValue;
                foreach (var k in LastTeamTurnEnds.Keys)
                    if (k < oldest) oldest = k;
                if (oldest == int.MaxValue) break;
                LastTeamTurnEnds.Remove(oldest);
            }
            LastTeamTurnEnds[turnSeq] = new TeamTurnEndCall { Text = text, Failed = failed, Asked = asked };
        }
    }

    // Изъять план по ключу turnSeq. Возвращает true и заполняет text + call (Failed, Asked),
    // если ключ найден (запись при этом удаляется). Чтение и удаление атомарны.
    public bool TryTakeTeamTurnEnd(int turnSeq, out string? text, out TeamTurnEndCall? call)
    {
        lock (TeamTurnLock)
        {
            if (LastTeamTurnEnds.TryGetValue(turnSeq, out var existing))
            {
                LastTeamTurnEnds.Remove(turnSeq);
                text = existing.Text;
                call = existing;
                return true;
            }
        }
        text = null;
        call = null;
        return false;
    }
}

// Контракт содержимого очереди занятого чата. Перенесён из вложенных типов фасада дословно,
// вместе с комментариями (S3-1, план §1, row «SessionEntry.cs (типы)»): публичные сигнатуры
// фасада (SendOrEnqueueAsync, SessionManager.cs:1314; GetPending, SessionManager.cs:1381)
// называют этот тип, поэтому он public — как был. Ссылки ядра
// (PendingQueueService, TurnIntake, TurnProcessHost, TurnRecovery) идут к нему напрямую, без
// alias через фасад. Хранители данных очереди (коллекция PendingQueue и формат pending.json
// PendingQueueFile) — тоже в ядре, Services/Sessions/PendingQueue.cs (хвост S3): пока они
// стояли в корне, на них смотрели allow-list сторожа формы ядра и допуск root-сторожа.
// Снаружи остались только вызывающие контракта: ChatHistoryService (читает и пишет
// pending.json), TaskExecutionService (передаёт фасаду константу PendingKind.Report),
// SessionMessagesController (читает Kind для ответа /pending) — они в allow-list правила 4
// сторожа формы ядра, TaskExecutionService к тому же в точечном допуске RootSubsystemBoundaryTests.

// Ожидающее доставки сообщение. Kind: User — сообщение человека из «честной очереди»
// (доставляется со своими вложениями и режимом, как при обычной отправке); Agent —
// chats_send/серверные отправки; Report — доклад о завершении делегированной задачи
// (TaskExecutionService.ReportToDelegatorAsync): ход-реакция постановщика. Report ждёт
// конца хода, как Agent, НО при активном цикле «до готово» гейт разбора очереди пропускает
// его СРАЗУ (наравне с User) — иначе цикл жжёт итерации, не видя доклада. SenderOrigin
// заполняется, только если отправитель из ДРУГОГО места (иной проект / вне проектов) —
// получателю показываем чип-источник, чтобы было видно, откуда прилетело.
//
// Silent — ход-реакция, чей текст уже виден в ленте отдельной репликой (доклад
// исполнителя): призрак дублировал бы её служебным промптом.
// SuppressTasksExecute — обязателен для доклада: без него постановщик мог бы
// самозапустить новую задачу и закольцевать A↔B.
// SenderChatName — имя чата-отправителя: подпись карточки, когда персоны у него нет
// («Входящее сообщение» ни о чём не говорит, а имя чата отвечает на вопрос «кто пишет»).
// StaffNote — служебный ход механики штаба: в ленте рисуется плашкой-разделителем
// с этой подписью, а не пузырём «Автоматически» (см. StoredUserMessage.StaffNote).
public record QueuedMessage(
    string Id, string Text, string? SenderPersonaId, string? SenderOrigin,
    int AgentDepth, DateTime EnqueuedAt, bool Silent = false, bool SuppressTasksExecute = false,
    string? SenderChatName = null, PendingKind Kind = PendingKind.Agent,
    IReadOnlyList<string>? AttachedPaths = null, string? Mode = null, string? StaffNote = null,
    string? SenderUserId = null,
    // W2-INTAKE: ключ идемпотентности восстановления уточнения (SteerRestore) и два независимых
    // признака его приёма: HistoryRecorded — «продуктовая история уже записана при приёме»,
    // LivePublished — «live-баллон реально доставлен (успешный await рассылки)». Replay
    // пропускает историю только по HistoryRecorded, а live/OnUserMessage — только по
    // LivePublished: попытка рассылки доставкой не считается. SenderConnectionId — соединение
    // исходного отправителя: повторный live идёт ему ИСКЛЮЧАЯ, чтобы не дублировать его
    // оптимистичный баллон. Прежние значения не сдвигаются — новые поля дописаны в конец.
    string? SteerId = null, bool HistoryRecorded = false, bool LivePublished = false,
    string? SenderConnectionId = null,
    // W3-REGRESS (дефект b585f956): должен ли этот restore дать ходу новый прогон модели.
    // true — владелец доказательства (адаптер) сказал, что доставка не доказана: replay несёт
    // текст модели новым обычным ходом. false — restore поставил сам сервер, потому что приём
    // закончился с незаписанной историей/недоставленным live, а о доставке ничего не известно:
    // модель не трогается, доставка лишь дописывает то, чего приём не дописал (дефект был именно
    // здесь: доказанная доставка оставляла дыру в истории навсегда). Поздний restore адаптера
    // поднимает такую запись до true — под PendingLock, второй записи той же пары нет.
    bool SteerModelReplay = false,
    // W6-REPAIR (дефект 51114522): метка приёма этого текста (userTs) — та же, что ушла в
    // продуктовую историю при приёме. Дописывающая доставка (RepairSteerAsync) не вправе
    // снимать новую: при записанной истории дописанный баллон разъехался бы с ней на F5.
    // 0 — метка приёма неизвестна (записи прежнего формата): дописка берёт своё время.
    long IntakeTimestampMs = 0,
    // Ф1 (orchestrator-guard): задача, по которой поднимался ход-реакция на доклад. Ставит
    // TaskExecutionService.ReportToDelegatorAsync, доставляет DeliverPendingAsync — признак
    // доезжает до старта хода (NoteRunDelegation) и до его конца (публикация события
    // turn/delegator-reaction). null — не ход-реакция. null у старых pending.json читается
    // как раньше: поле дописано в конец формата, совместимо.
    string? ReportTaskId = null,
    // D1 (FINAL-3, дефект fc57b013): ход-решение «Завести фичу» в чате без штаба —
    // метка обсуждения доезжает из очереди до точки доставки хода (SendDirectAsync):
    // на своём конце ход пройдёт разбор исхода (фича не запущена — карточка поднимется).
    // false у старых pending.json читается как раньше: поле дописано в конец формата.
    bool DiscussionTurn = false)
{
    // Допуск записи к перебою по id («Прервать и отправить», B1): ровно виды Agent | User |
    // Report и не скрытая запись. ОДНА точка правды — её читают и маппер очереди
    // (PendingMessageDto.Preemptable для клиента), и PreemptForPending (отказ NotPreemptable):
    // иначе кнопка появлялась бы там, где сервер откажет, и наоборот. Восстановление уточнения
    // (SteerRestore/AgentSteerRestore) — не самостоятельный ход очереди, Silent — служебная
    // подача без карточки; кнопки на них нет. В pending.json не пишется (JsonIgnore): это
    // вычисляемое поле, и хранимый формат записи очереди от B3 не меняется.
    [JsonIgnore]
    public bool Preemptable => !Silent && Kind is PendingKind.Agent or PendingKind.User or PendingKind.Report;
}

// Вид ожидающего сообщения. Report отделён от Agent: при активном цикле «до готово» Report
// будит ждущий цикл (как User), а обычные Agent-сообщения посторонних агентов продолжают
// ждать конца ВСЕГО цикла — иначе координатор сбивался бы посреди итерации. Решение
// владельца 2026-09-01: посторонний агент не должен сбивать координатора.
// SteerRestore (W2-INTAKE) — восстановление недоставленного уточнения идущего хода: для
// человека это его же реплика (kind="user"), для доставки — обычный новый ход, но с признаками
// HistoryRecorded/LivePublished. Прежние значения не сдвигаются — дописан в конец.
// AgentSteerRestore (AG-4) — то же восстановление, но агентского уточнения (AG-3): для UI и
// доставки это агентская реплика (kind="agent", QueueAgent/agent replay), а не реплика
// человека: HumanMessageAccepted нет, в композер по «Стоп» не возвращается, цикл «до готово»
// человеком не продолжает (ждёт конца цикла, как Agent). Прежние значения не сдвигаются —
// дописан в конец.
public enum PendingKind { Agent, User, Report, SteerRestore, AgentSteerRestore }

// Исход перебоя хода ради конкретной ожидающей записи (кнопка «Прервать и отправить»).
// Не bool: контроллеру и клиенту нужно различить «прервали», «уже взведено» и честные отказы —
// у каждого свой машинный код (already_delivered / loop_active / not_preemptable /
// nothing_to_preempt), а не одна общая 409.
public enum PendingPreemptOutcome
{
    // Ход прерван; запись стоит в голове очереди, её разберёт exited того же прогона.
    Preempted,
    // Запись уже в голове и разбор уже взведён на текущий прогон — повторный клик
    // второй Interrupt не делает (он убил бы уже следующий ход).
    AlreadyArmed,
    // Запись переставлена в голову, но прогон между снимком и прерыванием успел смениться:
    // Interrupt не делается, запись уйдёт следующим штатным разбором.
    Promoted,
    // Записи уже нет в Pending: доставлена, отменена или ждёт устройство (DeviceWaitQueue).
    AlreadyDelivered,
    // Активен цикл «до готово»: User/Report разбор подхватывает как следующие итерации цикла,
    // агентские — пропускает до конца ВСЕГО цикла. Отдельным ходом «сейчас» перебой не доставил
    // бы запись ни одного из этих видов — только убил бы итерацию. (Уже снятая запись получает
    // AlreadyDelivered — поиск идёт раньше этой проверки.)
    LoopActive,
    // Запись перебивать нельзя: восстановление уточнения (SteerRestore/AgentSteerRestore)
    // или скрытая (Silent) запись.
    NotPreemptable,
    // Прерывать нечего: нет живого прогона, очередь пуста, идёт компакция или очередь
    // заморожена «Стопом».
    NothingToPreempt,
}

// Состояние приёма одного уточнения (W2-INTAKE), живёт на SessionEntry по steerId.
// Completed публикуется, когда приём ЗАКОНЧИЛСЯ: история записана (Recorded) и live реально
// доставлен (LivePublished — только после успешного await рассылки), либо что-то из этого
// сорвалось (replay допишет недостающее сам), либо адаптер отказал (Failed=true — сообщение
// уходит прежней очередью, поздний restore не дублирует его). Ожидание TCS — ВСЕГДА вне
// PendingLock; поля состояния меняются под ним. Состояние удаляется из реестра после отказа
// и после чтения restore; ClaimedSteerIds при этом не трогается — дедуп поздних вердиктов
// держит именно он.
// internal: состояние живёт на internal SessionEntry и читается только внутри сборки и
// тестов (InternalsVisibleTo); публичной поверхности ему не нужно.
internal sealed class SteerIntakeState
{
    // AG-4: состояние приёма несёт полную атрибуцию подачи — те же имена, глубину и источник,
    // что были в вызове. Состояние — единственный носитель атрибуции между приёмом и
    // постановкой restore: без него начальный приём, restore, repair и model replay не могли
    // бы использовать одно и то же авторство, и агентский стир превращался бы в человеческий
    // SteerRestore. Имена человека — null (их отрезает предикат допуска), агента — заполнены.
    // AG-4-REWORK (ревью 67c7e869): источник — обязательный параметр: kind восстановления
    // выбирается по нему, а не по глубине (предикат AG-3 пропускает «персона ИЛИ глубина»,
    // и persona-only подача с agentDepth = 0 остаётся агентской). Каждый конструктор обязан
    // назвать свой источник — умолчания нет.
    public SteerIntakeState(string steerId, string text, TurnIntake.SteerSource source,
        string? senderConnectionId = null,
        string? senderPersonaId = null, string? senderOrigin = null, string? senderChatName = null,
        string? senderUserId = null, int agentDepth = 0)
    {
        SteerId = steerId;
        Text = text;
        Source = source;
        SenderConnectionId = senderConnectionId;
        SenderPersonaId = senderPersonaId;
        SenderOrigin = senderOrigin;
        SenderChatName = senderChatName;
        SenderUserId = senderUserId;
        AgentDepth = agentDepth;
    }

    public string SteerId { get; }
    // Текст принятого уточнения (W3-REGRESS): собственный restore сервера (приём закончился с
    // незаписанной историей/недоставленным live) ставится этим текстом — он известен с момента
    // приёма и не ждёт вызова адаптера. Текст той же строки в журнале адаптера — тот же самый.
    public string Text { get; }
    // Соединение исходного отправителя (W3-REGRESS): переносится в SteerRestore, чтобы
    // повторный live не дублировал его оптимистичный баллон.
    public string? SenderConnectionId { get; }
    // AG-4: имена отправителя (персона/источник/имя чата) и id инициатора — доезжают до
    // QueuedMessage, истории, live и model replay без потерь (тот же состав полей, что у
    // прямой подачи).
    public string? SenderPersonaId { get; }
    public string? SenderOrigin { get; }
    public string? SenderChatName { get; }
    public string? SenderUserId { get; }
    public int AgentDepth { get; }
    // AG-4-REWORK (ревью 67c7e869): признак «реплика агента» — источник приёма (SteerSource),
    // а не глубина: допуск AG-3 принимает агентскую подачу по «персоне ИЛИ глубине», поэтому
    // persona-only стир с agentDepth = 0 — тоже агент. Им выбирается kind постановки
    // (AgentSteerRestore/SteerRestore) и путь доставки (QueueAgent/agent replay против
    // human replay). Глубина (AgentDepth) остаётся отдельной атрибуцией подачи и на выбор
    // kind не влияет: прежний ViaAgent = AgentDepth >= 1 удалён — его единственный
    // потребитель (TurnProcessHost) читает Source.
    public TurnIntake.SteerSource Source { get; }

    // RunContinuationsAsynchronously: ожидающий restore не должен продолжать внутри замка/потока
    // завершившего приём.
    public TaskCompletionSource<bool> Completed { get; } =
        new(TaskCreationOptions.RunContinuationsAsynchronously);

    public bool Finished { get; set; }
    public bool Recorded { get; set; }
    // Live реально доставлен другим устройствам: true ТОЛЬКО после успешного await рассылки,
    // попытка, бросившая исключение, доставкой не считается.
    public bool LivePublished { get; set; }
    // Приём не принят: адаптер вернул Unsupported/TurnEnded/WriteFailed либо детский/зонный
    // вердикт отправил текст прежней очередью.
    public bool Failed { get; set; }
    // Restore адаптера пришёл до конца приёма: сам факт «доставка не доказана». Постановку
    // сделает CompleteSteerIntakeAsync уже после IntakeCompleted — текстом Text.
    // W3-REGRESS: RestoreRequested — единственный признак, что текст ещё должен модели:
    // его ставит только её владелец (RestoreSteerCoreAsync из журнала адаптера).
    public bool RestoreRequested { get; set; }
    // W6-REPAIR (дефект 51114522): метка приёма (userTs), снятая один раз в Accepted-ветке
    // и ушедшая в историю. Состояние приёма — единственный носитель метки между приёмом и
    // постановкой restore: дописка обязана нести ту же метку, что уже лежит в истории.
    // 0 — Accepted-ветка не дошла до метки (отказ приёма): restore своей метки не несёт.
    public long UserTs { get; set; }
}

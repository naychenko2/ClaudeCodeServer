// Wire-модели живого канала (SignalR `/hubs/session`, событие `message`).
//
// Источник правды — backend/ClaudeHomeServer.Core/Protocol/ServerMessage.cs; здесь только
// поля, нужные CLI. Дискриминатор живого канала — `type`; у истории дискриминатор другой
// (`kind`, см. storedMessages.ts), и объединять эти два union нельзя.
//
// Неизвестный тип — не ошибка: сервер и веб-морда живут быстрее CLI, и разбор не должен
// ронять REPL. Такой кадр отдаётся UnknownLiveMessage с одним исходным типом — без payload
// (в --verbose печатается только тип). Веб-специфичные события (terminal_output,
// preview_status, локальные метрики и прочее) для CLI — ровно этот же случай.

export type UnknownLiveMessage = { type: 'unknown'; originalType: string };

export type McpServerInfo = { name: string; status: string };
export type TurnWorktreeInfo = { path: string; name: string };

export type SessionStartedLiveMessage = {
  type: 'session_started';
  sessionId: string;
  claudeSessionId: string;
  isResume: boolean;
  model: string;
  mode: string;
  cwd: string | null;
  toolCount: number;
  mcpServers: McpServerInfo[] | null;
  provider: string;
  // Возможности провайдера CLI в MVP не разбирает — поле едет, но не типизируется.
  capabilities: unknown;
  turnWorktree: TurnWorktreeInfo | null;
};

export type TurnStartPhaseLiveMessage = { type: 'turn_start_phase'; sessionId: string; phase: string };

export type StatusChangedLiveMessage = {
  type: 'status_changed';
  sessionId: string;
  status: string;
  lastMessage: string | null;
  messageCount: number;
};

export type TextDeltaLiveMessage = { type: 'text_delta'; sessionId: string; text: string };
export type ThinkingDeltaLiveMessage = { type: 'thinking_delta'; sessionId: string; text: string };

export type ToolUseLiveMessage = {
  type: 'tool_use';
  sessionId: string;
  id: string;
  name: string;
  input: unknown;
  parentToolUseId: string | null;
  startedAt: number | null;
};

export type ToolStartedLiveMessage = {
  type: 'tool_started';
  sessionId: string;
  toolUseId: string;
  startedAt: number | null;
};

export type ToolProgressLiveMessage = {
  type: 'tool_progress';
  sessionId: string;
  toolUseId: string;
  stage: string | null;
  label: string | null;
  percent: number | null;
  queuePosition: number | null;
  etaSeconds: number | null;
  lastTool: string | null;
  toolUses: number | null;
  durationMs: number | null;
  exact: boolean | null;
  // Этапы и итоги прогона тестов — форма для CLI-статуса не нужна, едет как есть.
  stages: unknown[] | null;
  totals: unknown;
};

export type ToolResultLiveMessage = {
  type: 'tool_result';
  sessionId: string;
  toolUseId: string;
  content: string;
  isError: boolean;
  finishedAt: number | null;
};

export type PermissionRequestLiveMessage = {
  type: 'permission_request';
  sessionId: string;
  requestId: string;
  toolName: string;
  toolInput: unknown;
};

export type InteractionResolvedLiveMessage = {
  type: 'interaction_resolved';
  sessionId: string;
  kind: string;
  id: string;
  answers: unknown;
  decision: string | null;
  approved: boolean | null;
  feedback: string | null;
};

export type UserMessageLiveMessage = {
  type: 'user_message';
  sessionId: string;
  text: string;
  attachedPaths: string[] | null;
  senderPersonaId: string | null;
  auto: boolean;
  senderOrigin: string | null;
  senderChatName: string | null;
  staffNote: string | null;
  timestamp: number | null;
  delegationTaskId: string | null;
  senderUserId: string | null;
};

export type GuestTextLiveMessage = {
  type: 'guest_text';
  sessionId: string;
  text: string;
  personaId: string;
  timestamp: number | null;
  delegationTaskId: string | null;
};

export type PendingMessage = {
  id: string;
  text: string;
  senderPersonaId: string | null;
  senderOrigin: string | null;
  enqueuedAt: string;
  senderChatName: string | null;
  kind: string;
  attachedPaths: string[] | null;
  mode: string | null;
  waitingForDevice: boolean;
  senderUserId: string | null;
};

export type PendingMessagesLiveMessage = {
  type: 'pending_messages';
  sessionId: string;
  items: PendingMessage[];
};

// «Стоп» вернул прерванное пользовательское сообщение в композер (фича «честная очередь»,
// ServerMessage.cs:71 ComposerRestoreMessage). text=null — восстанавливать нечего (прерван
// авто/агентский ход, своих в очереди не было): клиент ничего не подставляет и не печатает.
// attachedPaths/mode — то же, что у сообщения очереди; в терминальном предзаполнении строки
// участвует только text (вложения и режим — состояние веб-композера, терминал их не держит).
export type ComposerRestoreLiveMessage = {
  type: 'composer_restore';
  sessionId: string;
  text: string | null;
  attachedPaths: string[] | null;
  mode: string | null;
};

export type ResultLiveMessage = {
  type: 'result';
  sessionId: string;
  subtype: string;
  durationMs: number;
  numTurns: number;
  usage: unknown;
  totalCostUsd: number | null;
  apiErrorStatus: string | null;
  permissionDenials: string[] | null;
  contextTokens: number | null;
  usageModel: string | null;
  durationApiMs: number | null;
  promptCache: unknown;
  upstreamProvider: string | null;
  upstreamModel: string | null;
};

export type ErrorLiveMessage = {
  type: 'error';
  sessionId: string;
  text: string;
  expectResultFollows: boolean;
  details: string | null;
  action: string | null;
};

// У exited единственное полезное клиенту поле — сам факт (TurnSeq сервер на провод не отдаёт).
export type ExitedLiveMessage = { type: 'exited'; sessionId: string };

export type ChatDeletedLiveMessage = { type: 'chat_deleted'; sessionId: string };
export type ChatRenamedLiveMessage = {
  type: 'chat_renamed';
  sessionId: string;
  name: string;
  topic: string | null;
};

// События видимости списка (CLI-TUI-3 §5): их читает каталог, не лента. Архив ПРЯЧЕТ чат,
// а не удаляет — локально направление не угадывается: каталог инвалидирует затронутый
// scope и сверяет его с REST. В ленту эти кадры не попадают.
export type ChatArchivedLiveMessage = { type: 'chat_archived'; sessionId: string; archived: boolean };
export type ChatVisibilityChangedLiveMessage = { type: 'chat_visibility_changed'; sessionId: string; private: boolean };

// Интерактивные типы, которые CLI обязан распознать (§4.2 разреза), но в MVP не отвечает
// автоматически: их разбор — S3b. Провод же фиксируем здесь.
export type AskQuestionLiveMessage = {
  type: 'ask_question';
  sessionId: string;
  toolUseId: string;
  input: unknown;
};

export type PlanReviewLiveMessage = {
  type: 'plan_review';
  sessionId: string;
  requestId: string;
  plan: string;
};

// Кнопка карточки остановки: id — wire-токен решения (порядок задаёт бэкенд,
// TeamEscalationActions.For), label — подпись для человека. Свой текст CLI не придумывает.
export type TeamEscalationAction = { id: string; label: string };

// Под-задача плана — единица раздачи (по ней S3b показывает состав и правит исполнителя).
export type TeamImplementSubtask = {
  id: string;
  title: string;
  goal: string;
  executorPersonaId: string | null;
  executorRationale: string;
  files: string[];
  wave: number;
  doneCriteria: string;
};

// Структурный план командной реализации (TeamImplementPlan на бэке). Разбирается то, чем
// карточка говорит «что делаем и в каком порядке»; вычисляемые на бэке waveCount/
// executorCount и решение человека (approved — уже в самом событии) здесь не дублируются.
export type TeamImplementPlan = {
  id: string;
  request: string;
  summary: string;
  version: number;
  assumptions: string[];
  changes: string[];
  intent: string;
  planFilePath: string | null;
  subtasks: TeamImplementSubtask[];
};

export type TeamPlanLiveMessage = {
  type: 'team_plan';
  sessionId: string;
  planId: string;
  plan: TeamImplementPlan;
  resolved: boolean;
  approved: boolean | null;
  supersededBy: number | null;
};

export type TeamEscalationLiveMessage = {
  type: 'team_escalation';
  sessionId: string;
  escalationId: string;
  kind: string;
  title: string;
  details: string;
  actions: TeamEscalationAction[];
  taskId: string | null;
  wave: number;
  resolved: boolean;
  chosenActionId: string | null;
  personaId: string | null;
  resolutionNote: string | null;
  taskTitle: string | null;
};

export type ProviderFallbackOption = {
  key: string;
  displayName: string;
  model: string;
  kind: string;
  tierLabel: string | null;
  utilization: number | null;
};

export type ProviderLimitLiveMessage = {
  type: 'provider_limit';
  sessionId: string;
  resetsAt: string | null;
  providers: ProviderFallbackOption[];
};

export type LiveMessage =
  | SessionStartedLiveMessage
  | TurnStartPhaseLiveMessage
  | StatusChangedLiveMessage
  | TextDeltaLiveMessage
  | ThinkingDeltaLiveMessage
  | ToolUseLiveMessage
  | ToolStartedLiveMessage
  | ToolProgressLiveMessage
  | ToolResultLiveMessage
  | PermissionRequestLiveMessage
  | InteractionResolvedLiveMessage
  | UserMessageLiveMessage
  | GuestTextLiveMessage
  | PendingMessagesLiveMessage
  | ComposerRestoreLiveMessage
  | ResultLiveMessage
  | ErrorLiveMessage
  | ExitedLiveMessage
  | ChatDeletedLiveMessage
  | ChatRenamedLiveMessage
  | ChatArchivedLiveMessage
  | ChatVisibilityChangedLiveMessage
  | AskQuestionLiveMessage
  | PlanReviewLiveMessage
  | TeamPlanLiveMessage
  | TeamEscalationLiveMessage
  | ProviderLimitLiveMessage
  | UnknownLiveMessage;

export type LiveMessageType = Exclude<LiveMessage['type'], 'unknown'>;

// Поле не той формы → сообщение не разбирается как известное и уходит в unknown.
class MalformedPayload extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class Fields {
  readonly #raw: Record<string, unknown>;

  constructor(raw: Record<string, unknown>) {
    this.#raw = raw;
  }

  str(key: string): string {
    const value = this.#raw[key];
    if (typeof value !== 'string') throw new MalformedPayload(key);
    return value;
  }

  optStr(key: string): string | null {
    const value = this.#raw[key];
    return typeof value === 'string' ? value : null;
  }

  num(key: string): number {
    const value = this.#raw[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new MalformedPayload(key);
    return value;
  }

  optNum(key: string): number | null {
    const value = this.#raw[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  bool(key: string): boolean {
    const value = this.#raw[key];
    if (typeof value !== 'boolean') throw new MalformedPayload(key);
    return value;
  }

  optBool(key: string): boolean | null {
    const value = this.#raw[key];
    return typeof value === 'boolean' ? value : null;
  }

  any(key: string): unknown {
    const value = this.#raw[key];
    if (value === undefined) throw new MalformedPayload(key);
    return value;
  }

  optAny(key: string): unknown {
    return this.#raw[key] ?? null;
  }

  array(key: string): unknown[] {
    const value = this.#raw[key];
    if (!Array.isArray(value)) throw new MalformedPayload(key);
    return value;
  }

  optArray(key: string): unknown[] | null {
    const value = this.#raw[key];
    return Array.isArray(value) ? value : null;
  }

  optStringArray(key: string): string[] | null {
    const value = this.#raw[key];
    if (value === null || value === undefined) return null;
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
      throw new MalformedPayload(key);
    }
    return value as string[];
  }
}

function pendingItem(value: unknown): PendingMessage {
  if (!isRecord(value)) throw new MalformedPayload('pending_messages.items');
  const f = new Fields(value);
  return {
    id: f.str('id'),
    text: f.str('text'),
    senderPersonaId: f.optStr('senderPersonaId'),
    senderOrigin: f.optStr('senderOrigin'),
    enqueuedAt: f.str('enqueuedAt'),
    senderChatName: f.optStr('senderChatName'),
    kind: f.str('kind'),
    attachedPaths: f.optStringArray('attachedPaths'),
    mode: f.optStr('mode'),
    waitingForDevice: f.bool('waitingForDevice'),
    senderUserId: f.optStr('senderUserId'),
  };
}

function providerOption(value: unknown): ProviderFallbackOption {
  if (!isRecord(value)) throw new MalformedPayload('provider_limit.providers');
  const f = new Fields(value);
  return {
    key: f.str('key'),
    displayName: f.str('displayName'),
    model: f.str('model'),
    kind: f.str('kind'),
    tierLabel: f.optStr('tierLabel'),
    utilization: f.optNum('utilization'),
  };
}

function mcpServer(value: unknown): McpServerInfo {
  if (!isRecord(value)) throw new MalformedPayload('session_started.mcpServers');
  const f = new Fields(value);
  return { name: f.str('name'), status: f.str('status') };
}

function turnWorktree(value: unknown): TurnWorktreeInfo | null {
  if (!isRecord(value)) return null;
  const f = new Fields(value);
  return { path: f.str('path'), name: f.str('name') };
}

function escalationAction(value: unknown): TeamEscalationAction {
  if (!isRecord(value)) throw new MalformedPayload('team_escalation.actions');
  const f = new Fields(value);
  return { id: f.str('id'), label: f.str('label') };
}

function planSubtask(value: unknown): TeamImplementSubtask {
  if (!isRecord(value)) throw new MalformedPayload('team_plan.plan.subtasks');
  const f = new Fields(value);
  return {
    id: f.str('id'),
    title: f.optStr('title') ?? '',
    goal: f.optStr('goal') ?? '',
    executorPersonaId: f.optStr('executorPersonaId'),
    executorRationale: f.optStr('executorRationale') ?? '',
    files: f.optStringArray('files') ?? [],
    wave: f.optNum('wave') ?? 1,
    doneCriteria: f.optStr('doneCriteria') ?? '',
  };
}

// Состав плана читается по умолчаниюм самого TeamImplementPlan (пустые строки и списки
// вместо null): отсутствующее поле — не поломка карточки, а старая или пустая версия.
// Обязательны только id плана и форма под-задачи: без id не на что отвечать.
function implementPlan(value: unknown): TeamImplementPlan {
  if (!isRecord(value)) throw new MalformedPayload('team_plan.plan');
  const f = new Fields(value);
  return {
    id: f.str('id'),
    request: f.optStr('request') ?? '',
    summary: f.optStr('summary') ?? '',
    version: f.optNum('version') ?? 1,
    assumptions: f.optStringArray('assumptions') ?? [],
    changes: f.optStringArray('changes') ?? [],
    intent: f.optStr('intent') ?? '',
    planFilePath: f.optStr('planFilePath'),
    subtasks: (f.optArray('subtasks') ?? []).map(planSubtask),
  };
}

// Служебный маркер реплики человека: бэкенд (ClaudeSession.WithHumanTextMarker, шаг 1 сжатия)
// ставит его первой строкой перед СЫРЫМ текстом — он нужен модели для дословной защиты реплики,
// человеку в ленте не нужен. По контракту бэкенда (ShouldMarkHumanText) маркер бывает только на
// прозе человека: ни auto-доклады, ни директивы, ни реплики персон его не несут. На живом стенде
// наблюдался путь, где размеченный текст приходит живым user_message (доставка из очереди после
// упавшего хода): здесь, на единственном входе живого канала (hub/client.ts зовёт parseLiveMessage
// для каждого кадра), маркер и снимается — дальше по слоям идёт чистый текст, без размазывания по
// печати, дедупу и очереди. Форма — формат маркера бэкенда (HumanTextMarkerFormat) с допуском
// пробелов и регистра hex; произвольное HTML-комментирование в тексте реплики не трогается.
const HUMAN_TEXT_MARKER = /^<!--\s*ccs:human-text\s+chars=\d+\s+sha=[0-9a-f]{8}\s*-->\r?\n?/;

// Разбор одного кадра события `message`. Никогда не бросает: незнакомый тип и кривой
// payload одинаково безопасны — UnknownLiveMessage без содержимого.
export function parseLiveMessage(raw: unknown): LiveMessage {
  if (!isRecord(raw) || typeof raw.type !== 'string') {
    return { type: 'unknown', originalType: '' };
  }
  const type = raw.type;
  // SessionId — общее поле базового ServerMessage, и сервер отдаёт его всегда; у событий
  // конкретного чата оно заполнено (SessionStore.cs:925-964, SessionHub.cs:182-201), у
  // групповых рассылок (project_/user_-группы) — пустая строка по контракту
  // (ServerMessage.cs:9, комментарий к нему же: «у копий для project/user-групп SessionId
  // пуст»). Поэтому '' здесь — не потеря контекста чата, а отметка «это не про чат»:
  // читатель обязан сравнивать его со своим id, а не считать '' своим.
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : '';
  const f = new Fields(raw);

  try {
    switch (type) {
      case 'session_started':
        return {
          type,
          sessionId,
          claudeSessionId: f.str('claudeSessionId'),
          isResume: f.bool('isResume'),
          model: f.str('model'),
          mode: f.str('mode'),
          cwd: f.optStr('cwd'),
          toolCount: f.optNum('toolCount') ?? 0,
          mcpServers: f.optArray('mcpServers')?.map(mcpServer) ?? null,
          provider: f.optStr('provider') ?? 'claude',
          capabilities: f.optAny('capabilities'),
          turnWorktree: turnWorktree(raw.turnWorktree),
        };
      case 'turn_start_phase':
        return { type, sessionId, phase: f.str('phase') };
      case 'status_changed':
        return {
          type,
          sessionId,
          status: f.str('status'),
          lastMessage: f.optStr('lastMessage'),
          messageCount: f.optNum('messageCount') ?? 0,
        };
      case 'text_delta':
        return { type, sessionId, text: f.str('text') };
      case 'thinking_delta':
        return { type, sessionId, text: f.str('text') };
      case 'tool_use':
        return {
          type,
          sessionId,
          id: f.str('id'),
          name: f.str('name'),
          input: f.optAny('input'),
          parentToolUseId: f.optStr('parentToolUseId'),
          startedAt: f.optNum('startedAt'),
        };
      case 'tool_started':
        return { type, sessionId, toolUseId: f.str('toolUseId'), startedAt: f.optNum('startedAt') };
      case 'tool_progress':
        return {
          type,
          sessionId,
          toolUseId: f.str('toolUseId'),
          stage: f.optStr('stage'),
          label: f.optStr('label'),
          percent: f.optNum('percent'),
          queuePosition: f.optNum('queuePosition'),
          etaSeconds: f.optNum('etaSeconds'),
          lastTool: f.optStr('lastTool'),
          toolUses: f.optNum('toolUses'),
          durationMs: f.optNum('durationMs'),
          exact: f.optBool('exact'),
          stages: f.optArray('stages'),
          totals: f.optAny('totals'),
        };
      case 'tool_result':
        return {
          type,
          sessionId,
          toolUseId: f.str('toolUseId'),
          content: f.str('content'),
          isError: f.bool('isError'),
          finishedAt: f.optNum('finishedAt'),
        };
      case 'permission_request':
        return {
          type,
          sessionId,
          requestId: f.str('requestId'),
          toolName: f.str('toolName'),
          toolInput: f.any('toolInput'),
        };
      case 'interaction_resolved':
        return {
          type,
          sessionId,
          kind: f.str('kind'),
          id: f.str('id'),
          answers: f.optAny('answers'),
          decision: f.optStr('decision'),
          approved: f.optBool('approved'),
          feedback: f.optStr('feedback'),
        };
      case 'user_message': {
        // Маркер реплики снимается здесь (см. HUMAN_TEXT_MARKER выше), а не в печати: текст
        // дальше используется и для дедупа доставки, и для снятия элемента очереди — везде
        // нужен чистым. Маркер по контракту несёт только прозу человека (см. HUMAN_TEXT_MARKER):
        // пришедший с ним флаг auto (доставка из очереди после упавшего хода) противоречит
        // самому маркеру — автором такой реплики человек и остаётся.
        const rawText = f.str('text');
        const marked = HUMAN_TEXT_MARKER.test(rawText);
        return {
          type,
          sessionId,
          text: marked ? rawText.replace(HUMAN_TEXT_MARKER, '') : rawText,
          attachedPaths: f.optStringArray('attachedPaths'),
          senderPersonaId: f.optStr('senderPersonaId'),
          auto: marked ? false : f.optBool('auto') ?? false,
          senderOrigin: f.optStr('senderOrigin'),
          senderChatName: f.optStr('senderChatName'),
          staffNote: f.optStr('staffNote'),
          timestamp: f.optNum('timestamp'),
          delegationTaskId: f.optStr('delegationTaskId'),
          senderUserId: f.optStr('senderUserId'),
        };
      }
      case 'guest_text':
        return {
          type,
          sessionId,
          text: f.str('text'),
          personaId: f.str('personaId'),
          timestamp: f.optNum('timestamp'),
          delegationTaskId: f.optStr('delegationTaskId'),
        };
      case 'pending_messages':
        return { type, sessionId, items: f.array('items').map(pendingItem) };
      case 'composer_restore':
        return { type, sessionId, text: f.optStr('text'), attachedPaths: f.optStringArray('attachedPaths'), mode: f.optStr('mode') };
      case 'result':
        return {
          type,
          sessionId,
          subtype: f.str('subtype'),
          durationMs: f.num('durationMs'),
          numTurns: f.num('numTurns'),
          usage: f.optAny('usage'),
          totalCostUsd: f.optNum('totalCostUsd'),
          apiErrorStatus: f.optStr('apiErrorStatus'),
          permissionDenials: f.optStringArray('permissionDenials'),
          contextTokens: f.optNum('contextTokens'),
          usageModel: f.optStr('usageModel'),
          durationApiMs: f.optNum('durationApiMs'),
          promptCache: f.optAny('promptCache'),
          upstreamProvider: f.optStr('upstreamProvider'),
          upstreamModel: f.optStr('upstreamModel'),
        };
      case 'error':
        return {
          type,
          sessionId,
          text: f.str('text'),
          expectResultFollows: f.optBool('expectResultFollows') ?? false,
          details: f.optStr('details'),
          action: f.optStr('action'),
        };
      case 'exited':
        return { type, sessionId };
      case 'chat_deleted':
        return { type, sessionId };
      case 'chat_renamed':
        return { type, sessionId, name: f.str('name'), topic: f.optStr('topic') };
      case 'chat_archived':
        return { type, sessionId, archived: f.bool('archived') };
      case 'chat_visibility_changed':
        return { type, sessionId, private: f.bool('private') };
      case 'ask_question':
        return { type, sessionId, toolUseId: f.str('toolUseId'), input: f.any('input') };
      case 'plan_review':
        return { type, sessionId, requestId: f.str('requestId'), plan: f.str('plan') };
      case 'team_plan':
        return {
          type,
          sessionId,
          planId: f.str('planId'),
          plan: implementPlan(f.any('plan')),
          resolved: f.bool('resolved'),
          approved: f.optBool('approved'),
          supersededBy: f.optNum('supersededBy'),
        };
      case 'team_escalation':
        return {
          type,
          sessionId,
          escalationId: f.str('escalationId'),
          kind: f.str('kind'),
          title: f.str('title'),
          details: f.str('details'),
          actions: f.array('actions').map(escalationAction),
          taskId: f.optStr('taskId'),
          wave: f.num('wave'),
          resolved: f.bool('resolved'),
          chosenActionId: f.optStr('chosenActionId'),
          personaId: f.optStr('personaId'),
          resolutionNote: f.optStr('resolutionNote'),
          taskTitle: f.optStr('taskTitle'),
        };
      case 'provider_limit':
        return {
          type,
          sessionId,
          resetsAt: f.optStr('resetsAt'),
          providers: f.array('providers').map(providerOption),
        };
      default:
        return { type: 'unknown', originalType: type };
    }
  } catch (err) {
    if (err instanceof MalformedPayload) return { type: 'unknown', originalType: type };
    throw err;
  }
}

export function isUnknownLiveMessage(message: LiveMessage): message is UnknownLiveMessage {
  return message.type === 'unknown';
}

// Wire-модели истории чата (`GET …/history`).
//
// Источник правды — backend/ClaudeHomeServer.Core/Protocol/StoredMessage.cs. Дискриминатор
// истории — `kind`, и он НЕ совпадает с дискриминатором живого канала (`type`). Это два
// отдельных union: смешивать их нельзя, а живое событие, поданное на разбор истории,
// отклоняется явной ошибкой — иначе лента молча потеряла бы запись или показала её дважды.
//
// Незнакомый `kind` — не поломка: история переживает обновления сервера, поэтому такая
// запись отдаётся UnknownStoredMessage с одним исходным видом, без полезной нагрузки.

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

export type UnknownStoredMessage = { kind: 'unknown'; originalKind: string };

export type StoredImageSnapshot = { revision: string; attached: boolean };
export type StoredTurnWorktreeInfo = { path: string; name: string };

export type StoredUserMessage = {
  kind: 'user_message';
  text: string;
  attachedPaths: string[] | null;
  viaAgent: boolean | null;
  senderPersonaId: string | null;
  systemDirective: boolean | null;
  auto: boolean | null;
  senderOrigin: string | null;
  senderChatName: string | null;
  staffNote: string | null;
  timestamp: number | null;
  delegationTaskId: string | null;
  senderUserId: string | null;
  promptSnapshotId: string | null;
  imageSnapshot: StoredImageSnapshot | null;
};

export type StoredSessionStartedMessage = {
  kind: 'session_started';
  model: string;
  mode: string;
  turnWorktree: StoredTurnWorktreeInfo | null;
};

export type StoredTextMessage = {
  kind: 'text';
  text: string;
  personaId: string | null;
  parentToolUseId: string | null;
  timestamp: number | null;
  delegationTaskId: string | null;
  model: string | null;
};

export type StoredThinkingMessage = {
  kind: 'thinking';
  text: string;
  parentToolUseId: string | null;
};

export type StoredToolUseMessage = {
  kind: 'tool_use';
  id: string;
  name: string;
  input: unknown;
  result: string | null;
  isError: boolean;
  parentToolUseId: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  started: boolean | null;
  stages: unknown[] | null;
  totals: unknown;
};

export type StoredAskQuestionMessage = {
  kind: 'ask_question';
  toolUseId: string;
  input: unknown;
  resolved: boolean;
  answers: unknown;
};

export type StoredPlanReviewMessage = {
  kind: 'plan_review';
  requestId: string;
  plan: string;
  resolved: boolean;
  approved: boolean | null;
  feedback: string | null;
};

export type StoredTeamPlanMessage = {
  kind: 'team_plan';
  planId: string;
  plan: unknown;
  resolved: boolean;
  approved: boolean | null;
  supersededBy: number | null;
  personaId: string | null;
};

export type StoredTeamEscalationMessage = {
  kind: 'team_escalation';
  escalationId: string;
  escalation: unknown;
};

export type StoredFileChangedMessage = {
  kind: 'file_changed';
  path: string;
  added: number;
  removed: number;
  external: boolean;
};

export type StoredResultMessage = {
  kind: 'result';
  subtype: string;
  durationMs: number;
  numTurns: number;
  usage: unknown;
  totalCostUsd: number | null;
  apiErrorStatus: string | null;
  permissionDenials: string[] | null;
  contextTokens: number | null;
  durationApiMs: number | null;
  transcriptTailUuid: string | null;
  promptCache: unknown;
};

export type StoredErrorMessage = {
  kind: 'error';
  text: string;
  details: string | null;
  action: string | null;
  timestamp: number | null;
};

export type StoredFalCostMessage = {
  kind: 'fal_cost';
  requestId: string;
  endpointId: string | null;
  costUsd: number;
  outputUnits: number | null;
  unitPrice: number | null;
};

export type StoredGlifCostMessage = {
  kind: 'glif_cost';
  jobId: string;
  outputType: string | null;
  mediaCount: number;
  credits: number | null;
  model: string | null;
};

export type StoredCompactBoundaryMessage = {
  kind: 'compact_boundary';
  trigger: string;
  preTokens: number | null;
  postTokens: number | null;
};

// На проводе вид карточки — `pruneKind`, а не `kind`: `kind` занят дискриминатором
// (StoredMessage.cs, StoredContextPrunedMessage).
export type StoredContextPrunedMessage = {
  kind: 'context_pruned';
  pruneKind: string;
  eventId: string | null;
  tokensBefore: number;
  tokensAfter: number;
  blocks: number;
  resultBlocks: number;
  inputBlocks: number;
  thinkingBlocks: number;
  prefillSeconds: number | null;
  cacheReadTokens: number | null;
  promptTokens: number | null;
  imageBlocks: number;
  imageTokens: number;
};

export type StoredWorkflowProgressMessage = {
  kind: 'workflow_progress';
  toolUseId: string;
  isDone: boolean;
  aborted: boolean | null;
  agents: unknown[] | null;
};

export type StoredWorkLoopStoppedMessage = { kind: 'work_loop_stopped'; reason: string; text: string };

export type StoredModelSwitchedMessage = {
  kind: 'model_switched';
  model: string;
  previousModel: string;
  reason: string | null;
  details: string | null;
};

export type StoredBranchedFromMessage = {
  kind: 'branched_from';
  sourceSessionId: string;
  sourceName: string;
  timestamp: number | null;
};

export type StoredInterruptedMessage = { kind: 'interrupted'; timestamp: number | null };

export type StoredImageLaunchMessage = {
  kind: 'image_launch';
  by: string;
  prompt: string;
  provider: string;
  model: string;
  count: number;
  estimate: unknown;
  jobId: string;
  timestamp: number | null;
};

export type StoredImageFileMovedMessage = {
  kind: 'image_file_moved';
  from: string;
  to: string;
  timestamp: number | null;
};

export type StoredModuleRecord = {
  kind: 'module_record';
  module: string;
  recordType: string;
  data: unknown;
  fallback: string;
  timestamp: number | null;
};

export type StoredMessage =
  | StoredUserMessage
  | StoredSessionStartedMessage
  | StoredTextMessage
  | StoredThinkingMessage
  | StoredToolUseMessage
  | StoredAskQuestionMessage
  | StoredPlanReviewMessage
  | StoredTeamPlanMessage
  | StoredTeamEscalationMessage
  | StoredFileChangedMessage
  | StoredResultMessage
  | StoredErrorMessage
  | StoredFalCostMessage
  | StoredGlifCostMessage
  | StoredCompactBoundaryMessage
  | StoredContextPrunedMessage
  | StoredWorkflowProgressMessage
  | StoredWorkLoopStoppedMessage
  | StoredModelSwitchedMessage
  | StoredBranchedFromMessage
  | StoredInterruptedMessage
  | StoredImageLaunchMessage
  | StoredImageFileMovedMessage
  | StoredModuleRecord
  | UnknownStoredMessage;

export type StoredMessageKind = Exclude<StoredMessage['kind'], 'unknown'>;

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

  optAny(key: string): unknown {
    return this.#raw[key] ?? null;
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

function imageSnapshot(value: unknown): StoredImageSnapshot | null {
  if (!isRecord(value)) return null;
  const f = new Fields(value);
  return { revision: f.str('revision'), attached: f.bool('attached') };
}

function turnWorktree(value: unknown): StoredTurnWorktreeInfo | null {
  if (!isRecord(value)) return null;
  const f = new Fields(value);
  return { path: f.str('path'), name: f.str('name') };
}

/**
 * Разбор одной записи истории. Живое событие (дискриминатор `type`) — ошибка, а не запись:
 * два протокола не смешиваются. Незнакомый `kind` и кривой payload известной записи
 * деградируют в UnknownStoredMessage, чтобы одна испорченная запись не роняла всю историю.
 */
export function parseStoredMessage(raw: unknown): StoredMessage {
  if (!isRecord(raw)) throw new ProtocolError('Запись истории — не объект JSON.');
  // Живой канал и история — два разных протокола. Запись истории с полем type — уже
  // смешение: у неё есть свой дискриминатор kind, и подменять его нельзя.
  if (typeof raw.type === 'string') {
    throw new ProtocolError(
      `Запись истории не может нести живой дискриминатор type=«${raw.type}»: у истории дискриминатор kind.`,
    );
  }
  if (typeof raw.kind !== 'string') {
    throw new ProtocolError('Запись истории без дискриминатора kind.');
  }
  const kind = raw.kind;
  const f = new Fields(raw);

  try {
    switch (kind) {
      case 'user_message':
        return {
          kind,
          text: f.str('text'),
          attachedPaths: f.optStringArray('attachedPaths'),
          viaAgent: f.optBool('viaAgent'),
          senderPersonaId: f.optStr('senderPersonaId'),
          systemDirective: f.optBool('systemDirective'),
          auto: f.optBool('auto'),
          senderOrigin: f.optStr('senderOrigin'),
          senderChatName: f.optStr('senderChatName'),
          staffNote: f.optStr('staffNote'),
          timestamp: f.optNum('timestamp'),
          delegationTaskId: f.optStr('delegationTaskId'),
          senderUserId: f.optStr('senderUserId'),
          promptSnapshotId: f.optStr('promptSnapshotId'),
          imageSnapshot: imageSnapshot(raw.imageSnapshot),
        };
      case 'session_started':
        return {
          kind,
          model: f.str('model'),
          mode: f.str('mode'),
          turnWorktree: turnWorktree(raw.turnWorktree),
        };
      case 'text':
        return {
          kind,
          text: f.str('text'),
          personaId: f.optStr('personaId'),
          parentToolUseId: f.optStr('parentToolUseId'),
          timestamp: f.optNum('timestamp'),
          delegationTaskId: f.optStr('delegationTaskId'),
          model: f.optStr('model'),
        };
      case 'thinking':
        return { kind, text: f.str('text'), parentToolUseId: f.optStr('parentToolUseId') };
      case 'tool_use':
        return {
          kind,
          id: f.str('id'),
          name: f.str('name'),
          input: f.optAny('input'),
          result: f.optStr('result'),
          isError: f.optBool('isError') ?? false,
          parentToolUseId: f.optStr('parentToolUseId'),
          startedAt: f.optNum('startedAt'),
          finishedAt: f.optNum('finishedAt'),
          started: f.optBool('started'),
          stages: f.optArray('stages'),
          totals: f.optAny('totals'),
        };
      case 'ask_question':
        return {
          kind,
          toolUseId: f.str('toolUseId'),
          input: f.optAny('input'),
          resolved: f.optBool('resolved') ?? false,
          answers: f.optAny('answers'),
        };
      case 'plan_review':
        return {
          kind,
          requestId: f.str('requestId'),
          plan: f.str('plan'),
          resolved: f.optBool('resolved') ?? false,
          approved: f.optBool('approved'),
          feedback: f.optStr('feedback'),
        };
      case 'team_plan':
        return {
          kind,
          planId: f.str('planId'),
          plan: f.optAny('plan'),
          resolved: f.optBool('resolved') ?? false,
          approved: f.optBool('approved'),
          supersededBy: f.optNum('supersededBy'),
          personaId: f.optStr('personaId'),
        };
      case 'team_escalation':
        return { kind, escalationId: f.str('escalationId'), escalation: f.optAny('escalation') };
      case 'file_changed':
        return {
          kind,
          path: f.str('path'),
          added: f.num('added'),
          removed: f.num('removed'),
          external: f.optBool('external') ?? false,
        };
      case 'result':
        return {
          kind,
          subtype: f.str('subtype'),
          durationMs: f.num('durationMs'),
          numTurns: f.num('numTurns'),
          usage: f.optAny('usage'),
          totalCostUsd: f.optNum('totalCostUsd'),
          apiErrorStatus: f.optStr('apiErrorStatus'),
          permissionDenials: f.optStringArray('permissionDenials'),
          contextTokens: f.optNum('contextTokens'),
          durationApiMs: f.optNum('durationApiMs'),
          transcriptTailUuid: f.optStr('transcriptTailUuid'),
          promptCache: f.optAny('promptCache'),
        };
      case 'error':
        return {
          kind,
          text: f.str('text'),
          details: f.optStr('details'),
          action: f.optStr('action'),
          timestamp: f.optNum('timestamp'),
        };
      case 'fal_cost':
        return {
          kind,
          requestId: f.str('requestId'),
          endpointId: f.optStr('endpointId'),
          costUsd: f.num('costUsd'),
          outputUnits: f.optNum('outputUnits'),
          unitPrice: f.optNum('unitPrice'),
        };
      case 'glif_cost':
        return {
          kind,
          jobId: f.str('jobId'),
          outputType: f.optStr('outputType'),
          mediaCount: f.num('mediaCount'),
          credits: f.optNum('credits'),
          model: f.optStr('model'),
        };
      case 'compact_boundary':
        return {
          kind,
          trigger: f.str('trigger'),
          preTokens: f.optNum('preTokens'),
          postTokens: f.optNum('postTokens'),
        };
      case 'context_pruned':
        return {
          kind,
          pruneKind: f.str('pruneKind'),
          eventId: f.optStr('eventId'),
          tokensBefore: f.num('tokensBefore'),
          tokensAfter: f.num('tokensAfter'),
          blocks: f.num('blocks'),
          resultBlocks: f.num('resultBlocks'),
          inputBlocks: f.num('inputBlocks'),
          thinkingBlocks: f.num('thinkingBlocks'),
          prefillSeconds: f.optNum('prefillSeconds'),
          cacheReadTokens: f.optNum('cacheReadTokens'),
          promptTokens: f.optNum('promptTokens'),
          imageBlocks: f.optNum('imageBlocks') ?? 0,
          imageTokens: f.optNum('imageTokens') ?? 0,
        };
      case 'workflow_progress':
        return {
          kind,
          toolUseId: f.str('toolUseId'),
          isDone: f.optBool('isDone') ?? false,
          aborted: f.optBool('aborted'),
          agents: f.optArray('agents'),
        };
      case 'work_loop_stopped':
        return { kind, reason: f.str('reason'), text: f.str('text') };
      case 'model_switched':
        return {
          kind,
          model: f.str('model'),
          previousModel: f.str('previousModel'),
          reason: f.optStr('reason'),
          details: f.optStr('details'),
        };
      case 'branched_from':
        return {
          kind,
          sourceSessionId: f.str('sourceSessionId'),
          sourceName: f.str('sourceName'),
          timestamp: f.optNum('timestamp'),
        };
      case 'interrupted':
        return { kind, timestamp: f.optNum('timestamp') };
      case 'image_launch':
        return {
          kind,
          by: f.str('by'),
          prompt: f.str('prompt'),
          provider: f.str('provider'),
          model: f.str('model'),
          count: f.num('count'),
          estimate: f.optAny('estimate'),
          jobId: f.str('jobId'),
          timestamp: f.optNum('timestamp'),
        };
      case 'image_file_moved':
        return {
          kind,
          from: f.str('from'),
          to: f.str('to'),
          timestamp: f.optNum('timestamp'),
        };
      case 'module_record':
        return {
          kind,
          module: f.str('module'),
          recordType: f.str('recordType'),
          data: f.optAny('data'),
          fallback: f.str('fallback'),
          timestamp: f.optNum('timestamp'),
        };
      default:
        return { kind: 'unknown', originalKind: kind };
    }
  } catch (err) {
    if (err instanceof MalformedPayload) return { kind: 'unknown', originalKind: kind };
    throw err;
  }
}

/** Разбор ответа `GET …/history`: массив записей с дискриминатором `kind`. */
export function parseStoredHistory(raw: unknown): StoredMessage[] {
  if (!Array.isArray(raw)) throw new ProtocolError('История чата — не массив.');
  return raw.map(parseStoredMessage);
}

/**
 * Ответ history-ручки без параметров пагинации — полный плоский массив
 * (SessionsController.GetHistory:345-347, ChatsController.GetHistory:778).
 * Ответ с after/before/limit — объект-страница { reset, messages, anchorIndex, anchorFp }
 * (ChatsController.GetHistory:780-788, ChatHistoryTail), а не массив. CLI её не запрашивает
 * (§4.4: полный снимок — api/client.ts:83-104 без параметров пагинации), поэтому разбора
 * конверта здесь нет. Если страница всё же придёт — это явная ошибка, а не молчаливая
 * потеря записей: ApiClient.readHistory (api/client.ts:128-131) отказывает «не списком»,
 * parseStoredHistory — ProtocolError «не массив». Разбор конверта заведётся вместе с
 * выборкой истории, а не заранее.
 */
export function isStoredMessageArray(payload: unknown): payload is StoredMessage[] {
  return Array.isArray(payload);
}

export function isUnknownStoredMessage(message: StoredMessage): message is UnknownStoredMessage {
  return message.kind === 'unknown';
}

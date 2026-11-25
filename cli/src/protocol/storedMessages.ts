// DTO истории чата — отдельный протокол с дискриминатором `kind`, а не `type`
// ( зеркало серверного Protocol/StoredMessage.cs: [JsonPolymorphic] + JsonDerivedType).
// Живой ServerMessage (live-union) здесь не появляется: объединять их нельзя (§4.2 разреза).
//
// Тип намеренно неполный: описаны ровно записи и поля, которые рисует /history.
// Записи, которых нет в типе (ask_question, plan_review, team_*, file_changed, fal_cost,
// glif_cost, compact_boundary, context_pruned, workflow_progress, work_loop_stopped,
// model_switched, branched_from, image_*, module_record), приходят как UnknownStoredMessage:
// они не ошибка и не роняют REPL (§4.2).

export type StoredUserMessage = { kind: 'user_message'; text?: string; auto?: boolean | null; viaAgent?: boolean | null; timestamp?: number | null };
export type StoredSessionStartedMessage = { kind: 'session_started'; model?: string; mode?: string };
export type StoredTextMessage = { kind: 'text'; text?: string; personaId?: string | null };
export type StoredThinkingMessage = { kind: 'thinking' };
export type StoredToolUseMessage = { kind: 'tool_use'; name?: string; isError?: boolean };
export type StoredResultMessage = { kind: 'result'; subtype?: string };
export type StoredErrorMessage = { kind: 'error'; text?: string };
export type StoredInterruptedMessage = { kind: 'interrupted' };

/** Всё, чего нет в списке выше: неизвестный kind — не ошибка. */
export type UnknownStoredMessage = { kind: string };

export type StoredMessageDto =
  | StoredUserMessage
  | StoredSessionStartedMessage
  | StoredTextMessage
  | StoredThinkingMessage
  | StoredToolUseMessage
  | StoredResultMessage
  | StoredErrorMessage
  | StoredInterruptedMessage
  | UnknownStoredMessage;

/**
 * Ответ history-ручки без параметров пагинации — полный плоский массив
 * (SessionsController.GetHistory:345-347, ChatsController.GetHistory:778).
 * Ответ с after/before/limit — объект-страница; CLI его не запрашивает (§4.4: полный снимок).
 */
export function isStoredMessageArray(payload: unknown): payload is StoredMessageDto[] {
  return Array.isArray(payload);
}

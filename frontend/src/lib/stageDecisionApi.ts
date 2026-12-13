// REST-обёртка решения по результату этапа (S-AP): ЕДИНЫЙ шов POST /api/tasks/{id}/stage-decision
// для карточки в чате (StageResultCard) и плашки на странице фичи (FeaturePlansTab) — обе
// поверхности вызывают именно submitStageDecision, один POST, один разбор ответов.
// Классификация — по контракту двери TasksController.DecideStage:
//   200 { task, outcome: applied|unchanged, continuation, continuationReason } —
//        состояние берём из task ответа, исход продолжения (SA1) — из полей ниже;
//   409 { code: 'stale_version' } без task — версия устарела: клиент сверяется с задачей
//        (GET /api/tasks/{id}) и перерисовывается;
//   403 { code: 'feature_owner_only' } — решение принимает только владелец проекта;
//   400 / 403 без кода / иное — текст ошибки из тела (err.error).
// Чистая логика сверки (гард версий, resolveCardState) — в ./stageDecision.

import type { Task } from '../features/tasks/types';
import { api } from './api';

// Исход продолжения после согласования (SA1-контракт двери, PlanContinuationOutcomes /
// PlanContinuationReasons в TeamDecisionService):
//   started  — волна роздана ЭТИМ вызовом (раздача задач, не запуск исполнителей);
//   already  — параллельный вызов уже начал раздачу этой пары карточка+версия;
//   refused  — продолжение не состоялось (причина: stopped | budget | failed);
//   none     — продолжения не было и не предпринималось (не plan-артефакт, нет штаба
//              и нечего будить — none/no_chat, явная пара с SA2).
export type StageContinuation = 'started' | 'already' | 'refused' | 'none';
export type StageContinuationReason =
  | 'stopped' | 'budget' | 'failed' | 'not_plan' | 'no_staff' | 'no_chat';

// Итог отправки решения, классифицированный по контракту двери
export type StageDecisionResult =
  | {
    kind: 'ok'; task: Task; outcome: 'applied' | 'unchanged';
    continuation: StageContinuation; continuationReason: StageContinuationReason | null;
  }
  | { kind: 'stale'; error: string }
  | { kind: 'owner-only'; error: string }
  | { kind: 'error'; error: string };

// Разбор wire-полей continuation/continuationReason. Транспортный тип features/tasks/api.ts
// сужен намеренно («здесь только транспорт»): незнакомые поля читаются через unknown.
// Неизвестное, пустое или отсутствующее continuation — обычный none без причины (старый
// сервер, ответ без полей); причина значима только при известном continuation — явную пару
// none/no_chat так и отличаем от ответа, где полей нет вовсе.
const CONTINUATIONS: readonly string[] = ['started', 'already', 'refused', 'none'];
const REASONS: readonly string[] = ['stopped', 'budget', 'failed', 'not_plan', 'no_staff', 'no_chat'];

function parseContinuation(wire: { continuation?: unknown; continuationReason?: unknown }): {
  continuation: StageContinuation; continuationReason: StageContinuationReason | null;
} {
  const known = typeof wire.continuation === 'string' && CONTINUATIONS.includes(wire.continuation);
  if (!known)
    return { continuation: 'none', continuationReason: null };
  const cont = wire.continuation as StageContinuation;
  const reason = typeof wire.continuationReason === 'string' && REASONS.includes(wire.continuationReason)
    ? (wire.continuationReason as StageContinuationReason)
    : null;
  // Явная пара none/no_chat — только когда сам continuation прислан явно: одиночная
  // причина без continuation (полуответ) — тот же обычный none без причины
  if (cont === 'none')
    return { continuation: 'none', continuationReason: reason === 'no_chat' ? 'no_chat' : null };
  return { continuation: cont, continuationReason: reason };
}

// Отправка решения по результату этапа. comment обязателен при decision='returned'
// (1–4000 символов — валидирует бэк, TaskManager.DecideStageResult).
export async function submitStageDecision(
  taskId: string,
  body: { version: number; decision: string; comment?: string },
): Promise<StageDecisionResult> {
  try {
    const res = await api.tasks.stageDecision(taskId, body);
    return {
      kind: 'ok', task: res.task, outcome: res.outcome === 'unchanged' ? 'unchanged' : 'applied',
      // SA1: исход продолжения — отдельные wire-поля ответа (transport-тип сужен, читаем через unknown)
      ...parseContinuation(res as { continuation?: unknown; continuationReason?: unknown }),
    };
  } catch (e) {
    const err = e as { status?: number; body?: { error?: string; code?: string } };
    if (err?.status === 409 && err.body?.code === 'stale_version')
      return { kind: 'stale', error: err.body?.error ?? '' };
    if (err?.status === 403 && err.body?.code === 'feature_owner_only')
      return { kind: 'owner-only', error: err.body?.error ?? '' };
    return { kind: 'error', error: err?.body?.error ?? (e instanceof Error ? e.message : String(e)) };
  }
}

// Свежий снимок задачи для перерисовки после 409 stale_version (или вне сценария отправки).
// Ошибку не гасим молча: вызывающий показывает текст (карточка остаётся в прежнем состоянии).
export async function fetchStageTask(taskId: string): Promise<Task> {
  return api.tasks.get(taskId);
}
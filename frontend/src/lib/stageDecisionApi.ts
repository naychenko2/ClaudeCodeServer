// REST-обёртка решения по результату этапа (S-AP): ЕДИНЫЙ шов POST /api/tasks/{id}/stage-decision
// для карточки в чате (StageResultCard) и плашки на странице фичи (FeaturePlansTab) — обе
// поверхности вызывают именно submitStageDecision, один POST, один разбор ответов.
// Классификация — по контракту двери TasksController.DecideStage:
//   200 { task, outcome: applied|unchanged } — состояние берём из task ответа;
//   409 { code: 'stale_version' } без task — версия устарела: клиент сверяется с задачей
//        (GET /api/tasks/{id}) и перерисовывается;
//   403 { code: 'feature_owner_only' } — решение принимает только владелец проекта;
//   400 / 403 без кода / иное — текст ошибки из тела (err.error).
// Чистая логика сверки (гард версий, resolveCardState) — в ./stageDecision.

import type { Task } from '../features/tasks/types';
import { api } from './api';

// Итог отправки решения, классифицированный по контракту двери
export type StageDecisionResult =
  | { kind: 'ok'; task: Task; outcome: 'applied' | 'unchanged' }
  | { kind: 'stale'; error: string }
  | { kind: 'owner-only'; error: string }
  | { kind: 'error'; error: string };

// Отправка решения по результату этапа. comment обязателен при decision='returned'
// (1–4000 символов — валидирует бэк, TaskManager.DecideStageResult).
export async function submitStageDecision(
  taskId: string,
  body: { version: number; decision: string; comment?: string },
): Promise<StageDecisionResult> {
  try {
    const res = await api.tasks.stageDecision(taskId, body);
    return { kind: 'ok', task: res.task, outcome: res.outcome === 'unchanged' ? 'unchanged' : 'applied' };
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
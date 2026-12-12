// Решение по результату этапа (S-AP/S-DL): ЧИСТАЯ логика сверки — без REST и React,
// её импортирует и редьюсер ленты, и карточка, и плашка страницы фичи. Здесь живут:
//   • словарь состояний решения (зеркало StageDecisionStates бэка);
//   • гард конкурентности — состояние применяется, только если версия больше текущей
//     или та же при текущем pending (запоздалое vN не откатывает vN+1 и решение другой
//     поверхности);
//   • сверка карточки с задачей: снимок state в истории после решения НЕ обновляется,
//     источник правды — TaskItem.ResultVersion / TaskItem.StageDecision.
// REST-обёртка (submitStageDecision — ЕДИНЫЙ шов POST для карточки и плашки) — в
// ./stageDecisionApi, чтобы чистый редьюсер не тянул lib/api.
// Бэк не трогается: контракт — TasksController.DecideStage + TaskManager.DecideStageResult.

import type { ChatItem } from '../types';
import type { Task } from '../features/tasks/types';

// Состояния решения по результату этапа (зеркало StageDecisionStates, TaskItem.cs)
export const STAGE_PENDING = 'pending';
export const STAGE_APPROVED = 'approved';
export const STAGE_RETURNED = 'returned';
export const STAGE_SUPERSEDED = 'superseded';

// Снимок решения задачи (TaskItem.StageDecision): version — версия результата, на которую
// принято решение; state — словарь выше; by — кто принял (id человека | "auto" | "human-input");
// at — момент решения (ISO); comment — комментарий («На доработку» обязателен при returned).
export interface StageDecisionSnapshot {
  version: number;
  state: string;
  by: string | null;
  at: string | null;
  comment: string | null;
}

// Гард конкурентности: новое состояние применяется, только если его версия БОЛЬШЕ текущей
// или ТА ЖЕ, а текущее состояние — pending. Запоздалый ответ/событие vN не откатывает
// vN+1 и не перетирает решение, принятое другой поверхностью (страница фичи, другое
// устройство): их версия выше либо та же, но состояние уже не pending.
export function canApplyStageState(
  currentVersion: number, currentState: string, nextVersion: number,
): boolean {
  if (nextVersion > currentVersion) return true;
  return nextVersion === currentVersion && currentState === STAGE_PENDING;
}

// Снимок состояния задачи для сверки карточки: resultVersion (null — легаси-артефакт без
// версии, сверять не с чем) + решение (null — решения нет: легаси-маршрут без Approval).
export function stageDecisionSnapshotOf(
  task: Pick<Task, 'resultVersion' | 'stageDecision'>,
): { resultVersion: number | null; decision: StageDecisionSnapshot | null } {
  const d = task.stageDecision;
  return {
    resultVersion: task.resultVersion ?? null,
    decision: d
      ? { version: d.version, state: d.state, by: d.by || null, at: d.at ?? null, comment: d.comment ?? null }
      : null,
  };
}

// Эффективное состояние карточки: элемент ленты — база, снимок задачи (стор по task_changed
// либо ответ POST/GET) накладывается поверх через тот же гард. Версия задачи выше версии
// карточки — карточку вытеснила новая версия (superseded, указываем на неё); та же версия —
// решение применяется, только пока карточка pending; задача ниже — снимок запоздал, не трогаем.
export interface StageCardView {
  version: number;
  state: string;
  decidedBy: string | null;
  comment: string | null;
  supersededBy: number | null;
}

// Форма элемента ленты, нужная сверке (подмножество stage_result-карточки): Pick по union
// ChatItem не выводится, поэтому тип явный — элемент ленты его удовлетворяет.
export interface StageCardItem {
  version: number;
  state: string;
  decidedBy?: string | null;
  comment?: string | null;
  supersededBy?: number | null;
}

export function resolveCardState(
  item: StageCardItem,
  taskSnap: { resultVersion: number | null; decision: StageDecisionSnapshot | null } | null,
): StageCardView {
  const base: StageCardView = {
    version: item.version,
    state: item.state,
    decidedBy: item.decidedBy ?? null,
    comment: item.comment ?? null,
    supersededBy: item.supersededBy ?? null,
  };
  if (!taskSnap || taskSnap.resultVersion == null) return base;
  const rv = taskSnap.resultVersion;
  if (rv > base.version) {
    // У задачи уже есть версия выше: карточку вытеснила новая версия результата
    return { ...base, state: STAGE_SUPERSEDED, supersededBy: rv };
  }
  if (rv === base.version && base.state === STAGE_PENDING && taskSnap.decision) {
    const d = taskSnap.decision;
    return { ...base, state: d.state, decidedBy: d.by, comment: d.comment, supersededBy: null };
  }
  return base;
}

// Применить состояние задачи (resultVersion, stageDecision) к карточкам stage_result ленты
// по taskId. Возвращает новый массив или null — если применять нечего (карточек нет,
// состояние не меняется). Гард тот же, что у карточки: запоздалый vN не откатывает vN+1.
export function applyStageDecisionToItems(
  items: ChatItem[],
  taskId: string,
  resultVersion: number | null | undefined,
  decision: StageDecisionSnapshot | null | undefined,
): ChatItem[] | null {
  if (resultVersion == null) return null;
  if (!items.some(it => it.kind === 'stage_result' && it.taskId === taskId)) return null;
  let changed = false;
  const next = items.map(it => {
    if (it.kind !== 'stage_result' || it.taskId !== taskId) return it;
    if (it.version < resultVersion) {
      // Карточка старше текущей версии задачи: вытеснена новой версией
      if (it.state === STAGE_SUPERSEDED && (it.supersededBy ?? null) === resultVersion) return it;
      changed = true;
      return { ...it, state: STAGE_SUPERSEDED, supersededBy: resultVersion };
    }
    if (it.version > resultVersion) return it; // лента впереди задачи — запоздалый снимок, не трогаем
    const nextVersion = decision?.version ?? resultVersion;
    const nextState = decision?.state ?? '';
    if (!canApplyStageState(it.version, it.state, nextVersion)) return it;
    const by = decision?.by ?? null;
    const comment = decision?.comment ?? null;
    if (it.state === nextState && (it.decidedBy ?? null) === by && (it.comment ?? null) === comment) return it;
    changed = true;
    return { ...it, state: nextState, decidedBy: by, comment, supersededBy: null };
  });
  return changed ? next : null;
}


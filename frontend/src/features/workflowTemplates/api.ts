// Домен «Шаблоны процесса фичи» (feature-workflows, C1a): тонкая обёртка над живым REST.
// Контракт — WorkflowTemplatesController.cs (B1c): ключ шаблона — (scope, projectId, id);
// id для PUT/DELETE — из маршрута, id тела игнорируется; PUT требует expectedVersion
// (версию редактор получил из последнего чтения), устаревшую версию сервер отвечает 409.
// Область определяется наличием projectId: параметра нет — глобальная, есть — проектная.
// Отказ возвращается как есть: промис с ошибкой request() (Error с .status/.body) —
// 409 различим по status; обёртку «перечитать и править снова» делает экран (C1b), не здесь.
// recommendWorkflow/confirmWorkflow — ручки B4b (разрез §5), вызывает их блок подтверждения
// маршрута (C2); recommend разворачивает серверный ответ { proposal } здесь (см. ниже).
import { request } from '../../lib/offline';
// ConfirmedRoute — тип подтверждённого маршрута, он же поле epic.workflow агрегата
// (types/featureRun.ts импортирует его оттуда же): ответ confirm даёт тот же набор полей,
// поэтому переводить их некуда.
import type { ConfirmedRoute, RecommendAnswer } from '../../components/feature/FeatureWorkflowConfirmModel';
import type {
  ConfirmWorkflowBody, MandateIssueBody, WorkflowChangeRequest, WorkflowMandate,
  WorkflowProposal, WorkflowRouteState, WorkflowTemplate, WorkflowTemplateEntry,
} from './types';
import type { ReportHintPreviewRequest, ReportHintPreviewResponse } from './reportHintPreview';

// Строка запроса области: без параметра — глобальная, с параметром — проектная (ScopeOf на бэке).
function scopeQs(projectId?: string): string {
  return projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
}

export const workflowTemplatesApi = {
  // Список: глобальные; с projectId — глобальные плюс проектные этого проекта.
  // Сервер отдаёт обёртки { scope, projectId, template } — раскрываем их здесь,
  // область каждой строки берёт вызывающий из entry.scope.
  listTemplates: (projectId?: string) =>
    request<WorkflowTemplateEntry[]>(`/workflow-templates${scopeQs(projectId)}`),

  // Сохранение. Новый шаблон (version 0 — ещё не лежал в сторе) → POST с expectedVersion: 0:
  // существующий id сервер отказывает 409, а не тихой перезаписью.
  // Правка (version > 0) → PUT по id с expectedVersion = последней прочитанной версии:
  // параллельная правка становится 409, а не затиранием чужого.
  // Ответ — сохранённый шаблон с новой version: вызывающий продолжает с ним.
  saveTemplate: (tpl: WorkflowTemplate, projectId?: string) => {
    const body = JSON.stringify({ ...tpl, expectedVersion: tpl.version });
    return tpl.version > 0
      ? request<WorkflowTemplate>(
          `/workflow-templates/${encodeURIComponent(tpl.id)}${scopeQs(projectId)}`,
          { method: 'PUT', body },
        )
      : request<WorkflowTemplate>(`/workflow-templates${scopeQs(projectId)}`, { method: 'POST', body });
  },

  // Удаление по id из маршрута. Встроенный стор не отдаёт (403): его можно только сбросить.
  deleteTemplate: (id: string, projectId?: string) =>
    request<void>(`/workflow-templates/${encodeURIComponent(id)}${scopeQs(projectId)}`, { method: 'DELETE' }),

  // Сброс встроенного пресета к коду (Version+1) — только admin, глобальная область:
  // ключ пресета сервер берёт из builtInKey шаблона, id — id шаблона (builtin-*).
  resetBuiltIn: (id: string) =>
    request<WorkflowTemplate>(`/workflow-templates/${encodeURIComponent(id)}/reset`, { method: 'POST' }),

  // Предпросмотр подсказки оркестратору после доклада (фича 446f75cc, контракт v1 §5):
  // сервер строит тот же блок, что и реакция на доклад, — на синтетической задаче из
  // тела. Ответ — ЦЕЛИКОМ (text, outcome, source, deliveryEnabled, truncated,
  // goalsShown/goalsTotal, noTurnReason): исход, источник и числа подписывает сервер,
  // клиент их не вычисляет. Ничего не пишет: ни шаблон, ни журнал, ни задача, ни ход.
  // Тело — из черновика (buildPreviewRequest), отказ приходит как есть (промис с
  // ошибкой request()), разбор — на экране (раннер reportHintPreview.ts), не здесь.
  reportHintPreview: (req: ReportHintPreviewRequest) =>
    request<ReportHintPreviewResponse | null>(
      '/workflow-templates/report-hint-preview', { method: 'POST', body: JSON.stringify(req) },
    ),

  // Подбор маршрута (B4b, с B3 — разрез 6c51a42a): запускает рекомендатель. Сервер отвечает
  // состоянием эпика на момент вызова { proposal, confirmed } (TaskWorkflowController.WorkflowState):
  // при включённой оси авто-выбора это может быть записанный маршрут (model/default), а не
  // предложение. Разворачиваем обёртку здесь, на границе: вызывающий видит только RecommendAnswer.
  // {state:'none'} — «модель не предложила»: предложением не считается, но confirmed в ответе
  // может быть (default-выбор) — его не выбрасываем.
  // Модель может ждать десятки секунд — сигнал вызывающего (отмена при уходе со страницы, C2)
  // уходит в request() как есть, он объединяет его со своим таймаутом.
  recommendWorkflow: async (epicId: string, signal?: AbortSignal): Promise<RecommendAnswer> => {
    const resp = await request<{ proposal?: WorkflowProposal | null; confirmed?: ConfirmedRoute | null }>(
      `/tasks/${encodeURIComponent(epicId)}/workflow/recommend`, { method: 'POST', signal });
    const raw = resp?.proposal ?? null;
    const proposal = raw?.state && raw.state !== 'proposed' ? null : raw;
    return { proposal, confirmed: resp?.confirmed ?? null };
  },

  // Подтверждение маршрута (B4b): единственный писатель epic.Workflow, только человек (И7).
  // Ответ — подтверждённый маршрут таким, каким его записал сервер: обёртка { confirmed }
  // (ConfirmedDto, TaskWorkflowController.cs:136). Её разворачиваем на границе, как обёртку
  // recommend: вызывающий применяет записанную версию сразу (Ф-2.15), а не ждёт штатный
  // task_changed. Старый сервер тела не даёт — null: вызывающий остаётся на прежнем виде.
  confirmWorkflow: async (epicId: string, body: ConfirmWorkflowBody): Promise<ConfirmedRoute | null> => {
    const resp = await request<{ confirmed?: ConfirmedRoute | null }>(
      `/tasks/${encodeURIComponent(epicId)}/workflow/confirm`, { method: 'POST', body: JSON.stringify(body) });
    return resp?.confirmed ?? null;
  },

  // «Оставить vN» (B03): отказ от обновления маршрута до версии templateVersion; маршрут не меняется,
  // предупреждение не возвращается до следующей версии. Состояние придёт штатным task_changed.
  keepVersion: (epicId: string, templateVersion: number) =>
    request<void>(`/tasks/${encodeURIComponent(epicId)}/workflow/keep-version`, { method: 'POST', body: JSON.stringify({ templateVersion }) }),

  // ─── Мандат агентской смены маршрута (M3, разрез 6fa30f10 §2): ручки только для человека ───
  // Отказы приходят как есть (промис с ошибкой request(): 409 route_changed/not_pending/
  // not_last_change, 400, 403, 404) — разбор на экране, не здесь.

  // Текущее состояние маршрута без запуска подбора: предложение, подтверждённый маршрут и
  // поля механизма смены (mandate, pendingRequest, history НОВЫЕ ПЕРВЫМИ, lastChange).
  // Контракт после любой записи: перечитать это, не полагаться на старый снимок.
  getWorkflowState: (epicId: string) =>
    request<WorkflowRouteState>(`/tasks/${encodeURIComponent(epicId)}/workflow`),

  // Выдача мандата агентской смены маршрута. Ответ — выданный мандат (null не бывает).
  issueMandate: (epicId: string, body: MandateIssueBody) =>
    request<{ mandate: WorkflowMandate | null }>(
      `/tasks/${encodeURIComponent(epicId)}/workflow/mandate`,
      { method: 'POST', body: JSON.stringify(body) },
    ),

  // Отзыв активного мандата. Идемпотентен: отзыва не было — тот же 200 с mandate=null.
  revokeMandate: (epicId: string) =>
    request<{ mandate: WorkflowMandate | null }>(
      `/tasks/${encodeURIComponent(epicId)}/workflow/mandate`, { method: 'DELETE' },
    ),

  // Одобрение заявки агентом: сервис применяет ЕЁ от имени человека (CAS по её отпечатку;
  // проигравший гонку — 409 route_changed).
  approveRequest: (epicId: string, requestId: string) =>
    request<{ workflow?: unknown; changeId?: string }>(
      `/tasks/${encodeURIComponent(epicId)}/workflow/requests/${encodeURIComponent(requestId)}/approve`,
      { method: 'POST' },
    ),

  // Отклонение заявки: reason человека по бюджету ≤200 принимается, но в модели не хранится.
  rejectRequest: (epicId: string, requestId: string, reason?: string | null) =>
    request<{ request?: WorkflowChangeRequest }>(
      `/tasks/${encodeURIComponent(epicId)}/workflow/requests/${encodeURIComponent(requestId)}/reject`,
      { method: 'POST', body: JSON.stringify({ reason: reason ?? null }) },
    ),

  // Откат к последнему маршруту из журнала: только ПОСЛЕДНЯЯ запись (иначе 409 not_last_change).
  rollbackRoute: (epicId: string, changeId: string) =>
    request<{ workflow?: unknown; changeId?: string }>(
      `/tasks/${encodeURIComponent(epicId)}/workflow/rollback`,
      { method: 'POST', body: JSON.stringify({ changeId }) },
    ),
};

import { request } from '../../lib/offline';
import type { ModelUnavailableMark, PlanKind, PlanUpsertDto, PlanVersionBody, PlansResponse, ProviderBillingSetBody, ProviderBillingSliceDto, ReminderResponse, SpendBadgeResponse, SpendOverviewResponse, SpendPivotResponse, SpendTaskPromptResponse, SpendTurnDetailResponse, SpendTurnsResponse, SpendWidgetResponse, UsageResponse } from './types';

// Методы REST расхода токенов и лимитов подписок; lib/api.ts подмешивает их в объект api
// spread'ом (адреса api.usage / api.spend остаются прежними).
export const spendApi = {
  usage: {
    get: () => request<UsageResponse>('/usage'),
    // Лёгкий ответ для шапки чата (перф-3 B6): только последний снимок на окно, без истории —
    // в десятки раз меньше; тип тот же UsageResponse (проекция той же службы, не второй источник)
    getLimits: () => request<UsageResponse>('/usage?scope=limits'),
    // Снять пометку «модель недоступна на этой подписке» досрочно (кнопка «Проверить
    // сейчас», только админ). Модель — ровно в том виде, в каком пришла в выдаче: в именах
    // встречаются точки и суффикс окна «[1m]», поэтому она в теле, а не в пути. В ответе —
    // обновлённый список, повторный запрос /usage не нужен
    clearModelAvailability: (key: string, model: string) =>
      request<{ unavailableModels: ModelUnavailableMark[] }>(
        `/usage/subscriptions/${encodeURIComponent(key)}/model-availability/clear`,
        { method: 'POST', body: JSON.stringify({ model }) }),
  },

  // Аналитика расхода токенов (Spend Analytics v2). query — готовая строка
  // из spendQuery() (период/скоуп/фильтры), чтобы не дублировать сборку параметров.
  spend: {
    overview: (query: string) => request<SpendOverviewResponse>(`/spend/overview${query}`),
    pivot: (query: string) => request<SpendPivotResponse>(`/spend/pivot${query}`),
    turns: (query: string) => request<SpendTurnsResponse>(`/spend/turns${query}`),
    // query — строка из spendQuery(); паспорт несёт только tokens: режим меняет веса
    // хода и соседей, а период/скоуп на конкретный ход не влияют
    turn: (id: string, query = '') => request<SpendTurnDetailResponse>(`/spend/turns/${encodeURIComponent(id)}${query}`),
    taskPrompt: (taskId: string) =>
      request<SpendTaskPromptResponse>(`/spend/tasks/${encodeURIComponent(taskId)}/prompt`),
    widget: () => request<SpendWidgetResponse>('/spend/widget'),
    // Суммарные токены за жизнь чата: значение устойчивое (не счётчик «сейчас»), поэтому
    // в офлайне показываем последнее известное — по-чатовой класс кэша.
    badge: (sessionId: string) => request<SpendBadgeResponse>(`/spend/sessions/${encodeURIComponent(sessionId)}/badge`, { chatScope: sessionId }),
  },

  // Планы провайдеров и подписок (вариант Г, UsagePlansController): админские маршруты,
  // ответов без плановых полей в /api/usage нет. Каждый mutating-маршрут возвращает
  // обновлённый срез целиком — повторный list после записи не нужен. Ключ — часть пути
  // (ключи аккаунтов не схлопываются, но кодируются как сегмент). Конфликт версии —
  // 409 { error: "plan_conflict" } или { error: "billing_conflict" }: правку перечитывают
  // с серверных версий, а не перезаписывают вслепую. Все mutating-тела несут обе версии:
  // updatedAt плана и modelUpdatedAt настройки (вердикт F2 §1) — при выбранной модели запрос
  // без версии настройки даёт 409.
  plans: {
    list: () => request<PlansResponse>('/usage/plans'),
    // Лёгкий ответ для глобальной полосы-напоминания (Б5): только строки «платим в
    // ближайшие сутки», без прогноза, балансов и кандидатов — полоса висит на каждом
    // экране и должна быть дешёвой (прецедент /usage?scope=limits)
    reminder: () => request<ReminderResponse>('/usage/plans?scope=reminder'),
    save: (kind: PlanKind, key: string, body: PlanUpsertDto) =>
      request<PlansResponse>(`/usage/plans/${encodeURIComponent(kind)}/${encodeURIComponent(key)}`,
        { method: 'PUT', body: JSON.stringify(body) }),
    // Тело — PlanVersionBody (обе версии): при выбранной модели запрос без modelUpdatedAt
    // даёт 409 billing_conflict (вердикт F2 §1); нормализация в null — здесь, чтобы сервер
    // всегда читал обе версии явно
    remove: (kind: PlanKind, key: string, body: PlanVersionBody) =>
      request<PlansResponse>(`/usage/plans/${encodeURIComponent(kind)}/${encodeURIComponent(key)}`,
        { method: 'DELETE', body: JSON.stringify({ updatedAt: body.updatedAt ?? null, modelUpdatedAt: body.modelUpdatedAt ?? null }) }),
    closePeriod: (kind: PlanKind, key: string, body: PlanVersionBody) =>
      request<PlansResponse>(`/usage/plans/${encodeURIComponent(kind)}/${encodeURIComponent(key)}/close-period`,
        { method: 'POST', body: JSON.stringify({ updatedAt: body.updatedAt ?? null, modelUpdatedAt: body.modelUpdatedAt ?? null }) }),
  },

  // Модель оплаты провайдера (волна 2, ProviderBillingController): админский срез
  // «кто по подписке, кто по расходу» и запись выбора по ключу. Тот же контракт
  // конкуренции, что у планов: PUT несёт updatedAt хранимой записи (первый выбор —
  // без него), 409 billing_conflict без изменения; mutating-ответ — свежий срез целиком.
  providerBilling: {
    get: () => request<ProviderBillingSliceDto>('/usage/provider-billing'),
    set: (key: string, body: ProviderBillingSetBody) =>
      request<ProviderBillingSliceDto>(`/usage/provider-billing/${encodeURIComponent(key)}`,
        { method: 'PUT', body: JSON.stringify(body) }),
  },
};

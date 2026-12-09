import { request } from '../../lib/offline';
import type {
  HygieneCleanResult, HygieneHistory, HygienePlan, HygieneScanResult, HygieneSnapshot,
} from './types';

// Потолок ожидания долгих операций: план перепроверяет каждое дерево, скан обходит
// диск всех серверных проектов, чистка исполняет план в бюджете прохода — все три
// могут идти минуты. Дефолтный таймаут (30 с в lib/offline) оборвал бы запрос
// раньше сервера, и админ увидел бы «нет связи» поверх идущей уборки (тот же
// аргумент, что у REMOTE_COMMAND_TIMEOUT_MS в features/hostControl/api.ts).
// Все три ручки ходят С ЭТОЙ константой — магического числа в трёх местах нет.
const LONG_OP_TIMEOUT_MS = 300_000;

// Шесть ручек админ-REST гигиены (S4, HygieneController): все под
// [Authorize(Roles="admin")] — не-админ получит 403, но входа у него нет вовсе
// (гейт — isAvailable манифеста и каталога панелей).
// GET-снимок и история — live: важны сами факты («диск кончился», «проход был»),
// подставленный из офлайн-кэша ответ врал бы поверх уже изменившегося диска.
export const hygieneApi = {
  status: () => request<HygieneSnapshot>('/admin/hygiene', { cache: 'no-store', live: true }),
  history: (days = 30) =>
    request<HygieneHistory>(`/admin/hygiene/history?days=${days}`, { cache: 'no-store', live: true }),
  scan: () =>
    request<HygieneScanResult>('/admin/hygiene/scan', { method: 'POST', timeoutMs: LONG_OP_TIMEOUT_MS }),
  plan: (projectIds?: string[]) =>
    request<HygienePlan>('/admin/hygiene/plan', {
      method: 'POST', body: JSON.stringify({ projectIds: projectIds ?? null }),
      timeoutMs: LONG_OP_TIMEOUT_MS,
    }),
  clean: (planId: string) =>
    request<HygieneCleanResult>('/admin/hygiene/clean', {
      method: 'POST', body: JSON.stringify({ planId }), timeoutMs: LONG_OP_TIMEOUT_MS,
    }),
  settings: (body: { mode?: string; pauseUntil?: string | null }) =>
    request<{ mode: string; pauseUntil: string | null }>('/admin/hygiene/settings', {
      method: 'PUT', body: JSON.stringify(body),
    }),
  // Сброс к конфигу (S12/S13): удалить файл настроек и оверрайд — снова действует
  // конфиг. Ответ — тот же, что у PUT settings.
  resetSettings: () =>
    request<{ mode: string; pauseUntil: string | null }>('/admin/hygiene/settings', { method: 'DELETE' }),
};

// Тело 409-конфликта гигиены: { error, detail } — error и есть код
// (plan_stale / plan_used / plan_not_found / mode_not_on / paused).
// Отличаем plan_stale от прочих конфликтов: только он лечится «составьте план заново».
export function hygieneConflictCode(e: unknown): string | null {
  const err = e as { status?: number; body?: { error?: string } } | null;
  return err?.status === 409 && typeof err.body?.error === 'string' ? err.body.error : null;
}
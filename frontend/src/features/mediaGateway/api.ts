// Домен «Шлюз медиа» (К8): выпуск, отзыв и лимиты ключей инсталляций через админ-REST К2.
// Ручки — только JWT+admin: ключ шлюза их не открывает, пользователь без роли admin
// получит 403 (секция MediaGatewaySection рендерится только админу).
import { request } from '../../lib/offline';
import type {
  MediaGatewayInstallation, MediaGatewayInstallationsResponse,
  MediaGatewayIssueResponse, MediaGatewayLimitsPatch,
} from './types';

// Методы домена; lib/api.ts подмешивает их в объект api spread'ом
// (api.mediaGateway.* — образец imageGenerationApi)
export const mediaGatewayApi = {
  mediaGateway: {
    // М2б: ответ — объект { installations, stand }, не массив. На общей версии
    // фронта и бэка старый парсер (массив) ломал список ключей целиком
    installations: () => request<MediaGatewayInstallationsResponse>('/admin/media-gateway/installations'),
    // Ключ приходит ровно один раз — в этом ответе; повторить его нечем.
    // Лимит частоты уходит ТЕМ ЖЕ запросом (решение 16 спецификации ключей медиа):
    // отдельный PUT после выпуска оставлял бы окно, где ключ работает без значений,
    // и терял бы их молча при сбое второго шага. undefined — продуктовое умолчание
    // сервера (300 запросов/мин, InstallationStore.DefaultMaxRequestsPerMinute)
    issue: (name: string, maxRequestsPerMinute?: number) =>
      request<MediaGatewayIssueResponse>('/admin/media-gateway/installations', {
        method: 'POST',
        body: JSON.stringify({ name, maxRequestsPerMinute: maxRequestsPerMinute ?? null }),
      }),
    revoke: (id: string) =>
      request<{ ok: boolean }>(`/admin/media-gateway/installations/${id}/revoke`, { method: 'POST' }),
    // PUT, а не PATCH: так заделал К2 (SetLimits контроллера)
    setLimits: (id: string, patch: MediaGatewayLimitsPatch) =>
      request<MediaGatewayInstallation>(`/admin/media-gateway/installations/${id}/limits`,
        { method: 'PUT', body: JSON.stringify(patch) }),
  },
};

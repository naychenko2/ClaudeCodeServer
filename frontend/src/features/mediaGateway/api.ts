// Домен «Шлюз медиа» (К8): выпуск, отзыв и лимиты ключей инсталляций через админ-REST К2.
// Ручки — только JWT+admin: ключ шлюза их не открывает, пользователь без роли admin
// получит 403 (секция MediaGatewaySection рендерится только админу).
import { request } from '../../lib/offline';
import type { MediaGatewayInstallation, MediaGatewayIssueResponse, MediaGatewayLimitsPatch } from './types';

// Методы домена; lib/api.ts подмешивает их в объект api spread'ом
// (api.mediaGateway.* — образец imageGenerationApi)
export const mediaGatewayApi = {
  mediaGateway: {
    installations: () => request<MediaGatewayInstallation[]>('/admin/media-gateway/installations'),
    // Ключ приходит ровно один раз — в этом ответе; повторить его нечем
    issue: (name: string) =>
      request<MediaGatewayIssueResponse>('/admin/media-gateway/installations', { method: 'POST', body: JSON.stringify({ name }) }),
    revoke: (id: string) =>
      request<{ ok: boolean }>(`/admin/media-gateway/installations/${id}/revoke`, { method: 'POST' }),
    // PUT, а не PATCH: так заделал К2 (SetLimits контроллера)
    setLimits: (id: string, patch: MediaGatewayLimitsPatch) =>
      request<MediaGatewayInstallation>(`/admin/media-gateway/installations/${id}/limits`,
        { method: 'PUT', body: JSON.stringify(patch) }),
  },
};

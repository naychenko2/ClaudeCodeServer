// Домен «Поставщик медиа» (ADR-043): просмотр режима поставщика и проверка связи со шлюзом
// через админ-REST К4. Ручки — только JWT+admin: пользователь без роли admin получит 403
// (секция LocalMediaProviderSection рендерится только админу).
import { request } from '../../lib/offline';
import type { LocalMediaCheckResult, LocalMediaProviderSettingsView } from './types';

// Методы домена; lib/api.ts подмешивает их в объект api spread'ом
// (api.localMedia.* — образец mediaGatewayApi)
export const localMediaApi = {
  localMedia: {
    // GET /api/admin/local-media/settings: режим, адрес шлюза и маска ключа (не сам ключ)
    settings: () => request<LocalMediaProviderSettingsView>('/admin/local-media/settings'),
    // POST /api/admin/local-media/check: HTTP 200 и при ok:false — причина в поле reason
    check: () => request<LocalMediaCheckResult>('/admin/local-media/check', { method: 'POST' }),
  },
};

// Домен «Шлюз медиа» (К8): инсталляции и ключи шлюза, админ-REST К2
// (api/admin/media-gateway/*, только JWT+admin). Форма — Describe() контроллера
// (MediaGatewayAdminController.cs): camelCase JSON поверх Installation (InstallationStore).

export interface MediaGatewayLimits {
  maxRequestsPerMinute: number;
  maxConcurrentRequests: number;
}

export interface MediaGatewayInstallation {
  id: string;
  name: string;
  createdAt: string;          // ISO
  revokedAt: string | null;   // ISO, отозванные — надгробия в списке
  revoked: boolean;
  limits: MediaGatewayLimits;
}

// Ответ выпуска: ключ существует ТОЛЬКО в этом ответе — на диске SHA-256 хеш,
// повторить его нечем (InstallationStore.Issue). Фронт показывает его один раз.
export interface MediaGatewayIssueResponse {
  installation: MediaGatewayInstallation;
  key: string;
}

// Частичная правка лимитов: null/не прислано — оставить нынешнее значение
// (LimitsRequest контроллера); GET-форму фронт всегда шлёт целиком
export interface MediaGatewayLimitsPatch {
  maxRequestsPerMinute?: number;
  maxConcurrentRequests?: number;
}

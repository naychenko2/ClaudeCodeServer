// Домен «Шлюз медиа» (К8): инсталляции и ключи шлюза, админ-REST К2
// (api/admin/media-gateway/*, только JWT+admin). Форма — Describe() контроллера
// (MediaGatewayAdminController.cs): camelCase JSON поверх Installation (InstallationStore).
// Поля §Д2: prefix (метка ключа), usage (статистика), limits.allowedKinds (типы моделей).

export interface MediaGatewayLimits {
  maxRequestsPerMinute: number;
  maxConcurrentRequests: number;
  // Разрешённые типы моделей ключа (wire-типы протокола: image/video/audio).
  // v1 исполняет только image; video/audio зарезервированы — шлюз их отвергает
  allowedKinds: string[];
}

// Статистика ключа (§Д2): источник — журнал истории медиа по владельцу gw:<installId>.
// «Генерация» — успешно завершённый прогон; отмены и ошибки не считаются. Окно суток —
// half-open [now − 24 ч, now), скользящее: отдельного сброса счётчика нет.
export interface MediaGatewayUsage {
  totalRuns: number;
  runsLast24Hours: number;
  // Прогоны по типам моделей: { image: N, video: 0, audio: 0 }
  runsByKind: Record<string, number>;
  runsLast24HoursByKind: Record<string, number>;
  // Среднее время завершённого прогона в секундах; null — ещё нечего считать
  averageRunSeconds: number | null;
  lastUsedAt: string | null;   // ISO
}

export interface MediaGatewayInstallation {
  id: string;
  name: string;
  // Метка ключа «mgw_<id8>» — синтетический префикс, не срез секрета.
  // null — ключ выпущен до §Д2, метки у него не было (маска «mgw_…» без хвоста)
  prefix: string | null;
  createdAt: string;          // ISO
  revokedAt: string | null;   // ISO, отозванные — надгробия в списке
  revoked: boolean;
  limits: MediaGatewayLimits;
  usage: MediaGatewayUsage;
}

// Ответ выпуска: ключ существует ТОЛЬКО в этом ответе — на диске SHA-256 хеш,
// повторить его нечем (InstallationStore.Issue). Фронт показывает его один раз.
export interface MediaGatewayIssueResponse {
  installation: MediaGatewayInstallation;
  key: string;
}

// Частичная правка лимитов: null/не прислано — оставить нынешнее значение
// (LimitsRequest контроллера); GET-форму фронт всегда шлёт целиком.
// allowedKinds: null — не менять, [] — не разрешено ничего; дубли схлопываются,
// неизвестное значение — 400 до записи
export interface MediaGatewayLimitsPatch {
  maxRequestsPerMinute?: number;
  maxConcurrentRequests?: number;
  allowedKinds?: string[];
}

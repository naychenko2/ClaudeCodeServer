// Домен «Поставщик медиа» (ADR-043): режим поставщика картинок площадки.
// Ручки — GET/POST api/admin/local-media/* контроллера LocalMediaAdminController (К4),
// только JWT + роль admin. Редактирования в v1 нет (ADR-043 §2: режим и ключ правятся
// в файлах на сервере площадки) — секция показывает значения и проверяет связь.

// Текущие настройки поставщика. keyMasked — ТОЛЬКО маска (хвост ключа): сам ключ
// наружу не выезжает ни здесь, ни в логах тихого клиента (К4).
export interface LocalMediaProviderSettingsView {
  // 'off' | 'comfy' | 'gateway' — константы LocalMediaProviderSettings на бэке
  mode: string;
  gatewayUrl: string;
  // «••••» + до 4 последних символов; null — ключ не задан
  keyMasked: string | null;
}

// POST api/admin/local-media/check: health + capabilities шлюза. HTTP всегда 200 —
// это не ошибка запроса админа, а результат проверки: ok:false с reason по-русски.
export interface LocalMediaCheckResult {
  ok: boolean;
  mode: string;
  gatewayUrl: string;
  // Только при ok:true: версия протокола шлюза и каталог
  version?: string;
  models?: string[];
  ops?: string[];
  // Только при ok:false: причина по-русски (401/403 — «ключ отозван или неверен»,
  // сеть/таймаут/5xx — «медиа-сервер недоступен», 429 — «очередь шлюза занята»)
  reason?: string;
}

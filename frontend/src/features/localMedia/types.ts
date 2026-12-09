// Домен «Поставщик медиа» (ADR-044): режим поставщика картинок площадки.
// Ручки — GET/PUT api/admin/local-media/settings и POST .../check контроллера
// LocalMediaAdminController (К4, запись — К11), только JWT + роль admin.

// Текущие настройки поставщика. keyMasked — ТОЛЬКО маска (хвост ключа): сам ключ
// наружу не выезжает ни здесь, ни в логах тихого клиента (К4).
export interface LocalMediaProviderSettingsView {
  // 'off' | 'comfy' | 'gateway' — константы LocalMediaProviderSettings на бэке
  mode: string;
  gatewayUrl: string;
  // «••••» + до 4 последних символов; null — ключ не задан
  keyMasked: string | null;
}

// Тело PUT /settings: полный снимок режима и адреса; ключ — триада «пусто = не менять /
// непусто = сохранить / clearKey = сбросить» (фронт текущий ключ не знает). key и clearKey
// вместе не отправляются — бэк отвечает 400 на противоречие
export interface LocalMediaProviderSettingsUpdate {
  mode: string;
  gatewayUrl: string;
  key?: string;
  clearKey?: boolean;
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
  // сеть/таймаут/5xx — «медиа-сервер недоступен», 429 busy — «очередь шлюза занята»,
  // 429 rate_limited — «лимит частоты шлюза: повторите через N с»)
  reason?: string;
  // Только при ok:false и лимите частоты (429 rate_limited): через сколько секунд повторять.
  // Шлюз при этом ответил — связь есть, дело в окне запросов, а не в сети
  retryAfterSeconds?: number;
  // §Д2: готовность движка — отдельный факт. Шлюз может ответить при лежащем движке:
  // тогда ok:false, engineOnline:false, reason «Шлюз ответил, но движок медиа недоступен»,
  // а version/models уже есть — связь видна. У «лёгкого» шлюза (исключение) version нет
  engineOnline?: boolean;
  // Время круга проверки в миллисекундах — есть у любого исхода, включая отказ
  latencyMs?: number;
}

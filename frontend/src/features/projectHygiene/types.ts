// Типы данных админ-панели «Гигиена диска» — зеркало REST-контракта S4
// (backend/ClaudeHomeServer/Controllers/HygieneController.cs). Имена полей — camelCase:
// так их сериализует ASP.NET Core. Фронт ничего не персистит: снимок живёт в сторе
// хука useHygieneSnapshot и обновляется опросом, пока скан в работе.

// Режим уборки: Off — выключена, DryRun — только считает, On — чистит в ночь
export type HygieneMode = 'Off' | 'On' | 'DryRun';

// Диск: свободное и полный объём на корне бэкенда, порог тревоги и признак нехватки
export interface HygieneDisk {
  freeBytes: number;
  totalBytes: number;
  minFreeGb: number;
  belowThreshold: boolean;
}

// Категория хвостов в снимке: число объектов, объём, режим
// (Auto/ByButton/Observe/NotOurs) и точность размера («точно»/«оценка»)
export interface HygieneCategoryEntry {
  id: number;
  name: string;
  mode: string;
  count: number;
  bytes: number;
  sizePrecision: string;
}

// Дерево в снимке: путь, HEAD, решение планировщика (Skip/CleanArtifacts/RemoveWorktree)
// с причиной, размер с точностью, признаки «основное» и «вложено в каталог основного»,
// простой дерева (ISO-время; null — у висячей записи, каталога нет)
export interface HygieneTreeEntry {
  path: string;
  head: string | null;
  decision: string;
  reason: string;
  sizeBytes: number;
  sizePrecision: string;
  isPrimary: boolean;
  nested: boolean;
  lastActivityUtc: string | null;
}

// Проект в снимке: деревья с решениями. Error — текст ошибки (список деревьев не
// получен), тогда Trees пуст и панель показывает проект плашкой.
// OwnerName — имя владельца (DisplayName, иначе Username; неизвестный владелец — null);
// бэк отдаёт его с S9.
export interface HygieneProjectEntry {
  projectId: string;
  projectName: string;
  ownerName?: string | null;
  error: string | null;
  trees: HygieneTreeEntry[];
}

// Состояние скана в снимке: бэк S4 отдаёт его в ответе POST /scan; в GET-снимок
// пока не входит — поле опционально, опрос ведётся только пока state === 'running'
export interface HygieneScanState {
  state?: string;
  trigger?: string;
}

// Снимок статуса (GET /api/admin/hygiene)
export interface HygieneSnapshot {
  mode: string;
  disk: HygieneDisk | null;
  lastPass: HygienePassRecord | null;
  nextPass: string | null;
  pauseUntil: string | null;
  categories: HygieneCategoryEntry[];
  projects: HygieneProjectEntry[];
  scan?: HygieneScanState | null;
  // Источник режима и паузы (бэк S12): configMode — режим из конфига;
  // modeSource — откуда действует режим (config — из конфига, panel — из файла
  // панели, disabled — Enabled=false в конфиге); pauseSource — источник паузы
  // (config — из конфига, panel — из файла панели, null — паузы нет);
  // settingsUpdatedAt/By — когда и кто писал файл настроек (ISO-время; null —
  // файла нет). Поля опциональны: бэк до S12 их не отдавал.
  configMode?: string;
  modeSource?: 'config' | 'panel' | 'disabled';
  pauseSource?: 'config' | 'panel' | null;
  settingsUpdatedAt?: string | null;
  settingsUpdatedBy?: string | null;
  // Порог возраста /tmp в часах (бэк S18): чистка /tmp ГЛОБАЛЬНАЯ — белый список
  // проектов её не ограничивает. Поле опционально: бэк до S18 его не отдавал,
  // тогда строка охвата в панели не рисуется.
  tmpMaxAgeHours?: number;
}

// Ответ POST /api/admin/hygiene/scan: свежий снимок инвентаря (без режима, диска
// и истории — они в GET-снимке)
export interface HygieneScanResult {
  scannedAt: string;
  state: string;
  trigger: string;
  categories: HygieneCategoryEntry[];
  projects: HygieneProjectEntry[];
}

// Элемент плана чистки (POST /plan): решение по одному дереву
export interface HygienePlanItem {
  projectId: string;
  ownerId: string | null;
  rootPath: string;
  treePath: string;
  head: string | null;
  action: string;
  reason: string;
}

// Охват плана (хвост R-S17-д, п.1): что покрывает план. 'all' — весь парк
// (OnlyProjects пуст) — подтверждение чистки явное; 'whitelist' — белый
// список конфига; 'selected' — сужение projectIds. Поле опционально: бэк
// до этой доработки scope не отдавал.
export interface HygienePlanScope {
  kind: 'all' | 'whitelist' | 'selected';
  projects: number;
}

// План чистки: planId живёт час (старше — 409 plan_stale на clean).
// source/scannedAt (дефект «Почистить не даёт отклика»): 'snapshot' — план построен
// по снимку инвентаря (быстрый путь), 'collect' — полный обход проектов (снимка
// ещё нет); scannedAt — возраст снимка. Поля опциональны: бэк до этой доработки
// их не отдавал.
export interface HygienePlan {
  planId: string;
  createdAt: string;
  scope?: HygienePlanScope | null;
  items: HygienePlanItem[];
  source?: string;
  scannedAt?: string | null;
}

// Итог исполнения плана (POST /clean): удалённые пути, очищенные артефакты
// (дерево живо), пропуски с причинами, прерывание, освобождённые байты.
// cleaned — опционально: бэк его отдаёт, тип дополнен зеркально.
export interface HygieneCleanResult {
  removed: string[];
  cleaned?: string[];
  skipped: { path: string; reason: string }[];
  aborted: string | null;
  freedBytes: number;
  planId: string;
}

// Запись одного прохода (журнал passes.jsonl)
export interface HygienePassRecord {
  atUtc: string;
  trigger: string;
  mode: string;
  scanned: number;
  cleaned: number;
  removed: number;
  skipped: number;
  freedBytes: number;
  tmpRemoved: number;
  tmpFailed: number;
  aborted: string | null;
  errors?: { projectId: string; projectName: string; message: string }[] | null;
  categories?: { id: number; name: string; count: number; bytes: number }[] | null;
  projects?: { projectId: string; projectName: string; scanned: number; error: string | null }[] | null;
}

// Ответ GET /api/admin/hygiene/history
export interface HygieneHistory {
  passes: HygienePassRecord[];
}
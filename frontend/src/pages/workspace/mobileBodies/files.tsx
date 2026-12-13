// M2-W2F (фича b1bbcf43, шаг M2-W2F): адаптер мобильных панелей «Файлы» и
// «Изменения» проектной области — шов для интегратора W3. Реестры K1/K2
// (mobilePanels.ts, mobilePanelBodies.tsx) и подключение в этом шаге НЕ правятся:
// модуль только экспортирует адаптер. Тела панелей в реестре уже есть
// (mobilePanelBodies.tsx: FileExplorer isMobile, ChangesPanelMobile) — W3 сверит
// ключи и подключит сюда же гейты и потоки.
//
// Что делает шаг: на телефоне пройти от файла до образца и явного выбора объекта,
// от изменений до отдельной публикации (proposal.md:71,78,106):
//   • files.tsx потоки createFilesFlow/createChangesFlow — поверхности с явными
//     вызовами API (по одному на действие), гонками filesRace и правами записи;
//   • образец и явный выбор — штатный стор контекста чата (lib/chatContext/store):
//     «В контекст · образец» (attachRef, роль 'reference') основной объект НЕ
//     меняет, явный выбор (setPrimary) меняет его один раз — те же двери, что у
//     контекстного меню файлов (якорь useFileContextMenu.tsx:43);
//   • публикация отделена от коммита: при выключенной автопубликации коммит
//     выбранного не публикует ничего, «Отправить» — отдельное действие (образец
//     переключателя push — GitCommitView.tsx:730, 838).
//
// Пути к инварианту «запрет записи» (сверены поиском, гейты зеркалятся в
// filesWriteRights — новые обходы здесь не заводятся):
//   • FileExplorer.tsx:811 (FileExplorerBody): can('POST files/create'|'mkdir'|
//     'upload'|'rename', 'DELETE files') && canWriteContent(project, дверь) —
//     FileExplorer.tsx:823-832;
//   • FileViewer.tsx:916 (handleRestoreVersion → gitRestoreFile): гейт
//     can('POST git/commits/{sha}/restore-file') && canWriteContent('git.restoreVersion')
//     — FileViewer.tsx:587;
//   • useFileContextMenu.tsx:43 (fileContextItems): pick/attach — только при
//     открытом чате и связи (on = !!chat && online — useFileContextMenu.tsx:37);
//   • GitCommitView.tsx:473 (ChangesPanelMobile): гейт Me.isChild на любой git
//     (GitController без [ChildAllowed], решение 77) — GitCommitView.tsx:484-497,
//     GitChangesRail.tsx:467-472; коммит/revert на бэке под ProjectRight.Write
//     (GitController.cs:515,279; ProjectAccess.cs:127 — reader только Read).
// Маршруты (сервер/агент/ретранслятор/личный) — routeSupports/projectFilesRoute
// (projectCapabilities.ts:157-177): у ретранслятора записи нет вовсе
// (RELAY_ROUTES, deviceAgentRoutes.ts:124-138), upload/save-from-url у агента нет
// (DEVICE_AGENT_UNSUPPORTED), push/checkout/branches у агента нет.
//
// Контракты соседей:
//   • ключ: область + проект/чат + дерево + путь (filesScopeKey + (tree, path)
//     в гонке);
//   • события: прежние onOpenDiff/onOpenCommit (панель «Изменения» ведёт в них
//     хозяин шторки) и выбор контекста по sessionId — потоки работают от явного
//     sessionId, не подхватывая активный чат сами;
//   • лимиты: действующие возможности проекта (матрица isFeatureAvailable —
//     ADR-016 §4), ретранслятор читает, запись на устройстве лишь напрямую;
//     личная область (псевдо-проект personal-files:{чат}) — часть M2-W1L: этот
//     адаптер не выдаёт ни целей, ни проектных запросов.
// Мобила (proposal.md:71,78,106): цели ≥40×40 на 360 — раскладка тел реестра
// (строки 56); «этот чат» — отдельный скоуп от дерева; папка и позиция при
// возврате из файла сохраняются (наваигация потоков files).
//
// Конкурентность (filesRace): createFilesRace — двойной тап блокируется по паре
// (ключ, действие): ключ = [область+проект/чат, дерево, путь]. При смене области
// (enter, A→B) поколение растёт: запоздалый ответ A и его завершение не меняют B
// (проверка поколения ДО применения — как personalRace, personal.tsx:134).
// Ошибку поток возвращает причиной (ok:false — показать вызывающему), ввод
// (черновик сообщения, выбор, наваигация) не трогает, исключения перехватываются.
import type {
  Project, FileEntry, GitStatus, GitBranchInfo, GitLogEntry, GitCommitDetail, ChangedBySession,
} from '../../../types';
// ProjectFeature — значение (ре-экспорт features/projects/types), не тип: отдельным value-импортом
import { ProjectFeature } from '../../../types';
import {
  isFeatureAvailable, projectFilesRoute, deviceOfflineLabel, routeSupports,
  RELAY_ROUTE_REASON, type DevicePresence,
} from '../../../lib/projectCapabilities';
import type { ProjectRoute } from '../../../lib/deviceAgentRoutes';
import { canWriteContent } from '../../../features/projects/members/contentRights';
import { isPersonalFilesId } from '../../../features/files/personalFiles';
import { fileMatchesChatFilter } from '../../../lib/gitFormat';
import type { MobilePanelScope } from '../mobilePanels';
import { filesApi } from '../../../features/files/api';
import { gitApi } from '../../../features/git/api';
import {
  attachRef as storeAttachRef, setPrimary as storeSetPrimary, getChatContextState,
} from '../../../lib/chatContext/store';
import type { ContextRefInput } from '../../../lib/chatContext/types';

// ── Ключи и цели (K1-строки → цели адаптера) ──────────────────────────────────

// Ключи проектной области, которые обрабатывает этот адаптер. Прочие строки
// (chatContext, plan, team, …) — тела других шагов волны, адаптер их игнорирует.
export const FILES_KEYS = ['files', 'changes'] as const;
export type FilesGateKey = (typeof FILES_KEYS)[number];

// Заголовки целей — тот же вывод, что у каталога (panelCatalog.ts:129,150)
const TITLES: Record<FilesGateKey, string> = {
  files: 'Файлы',
  changes: 'Изменения',
};

// Строка разрешённого набора K1 (MobilePanelEntry резолвера достаточно: ключ +
// причина временной недоступности — устройство не в сети)
export type FilesGateRow = { key: string; unavailableReason?: string };

// Цель адаптера: ключ, projectId и (если панель сейчас временна недоступна)
// причина — строка остаётся в шторке с причиной, а не исчезает (K1: «устройство
// не в сети» — файловая группа остаётся с причиной, mobilePanels.ts:151-160)
export interface FilesGateTarget {
  key: FilesGateKey;
  projectId: string;
  title: string;
  unavailableReason?: string;
}

// Адаптер разрешённых строк K1 → цели. Допуск НЕ расширяет: в цели попадают
// только строки проектной области (scope.kind === 'project' — у личной области
// проектных ключей нет вовсе, файлы Л — M2-W1L) и только при доступной
// возможности проекта (матрица — ADR-016 §4, та же isFeatureAvailable, которой
// резолвер K1 и панели). Порядок — исходный порядок строк; дубли схлопываются.
export function filesGate(rows: readonly FilesGateRow[], scope: MobilePanelScope): FilesGateTarget[] {
  if (scope.kind !== 'project') return [];
  const project = scope.project;
  const out: FilesGateTarget[] = [];
  const seen = new Set<FilesGateKey>();
  for (const row of rows) {
    const key = row?.key as FilesGateKey | undefined;
    if (!key || !(FILES_KEYS as readonly string[]).includes(key) || seen.has(key)) continue;
    const feature = key === 'files' ? ProjectFeature.Files : ProjectFeature.Git;
    if (!isFeatureAvailable(project, feature)) continue;
    seen.add(key);
    out.push({
      key,
      projectId: project.id,
      title: TITLES[key],
      ...(row.unavailableReason ? { unavailableReason: row.unavailableReason } : {}),
    });
  }
  return out;
}

// Цель по ключу (сохранённая раскладка, REVEAL): точное совпадение, отката на
// первую цель нет (тот же принцип, что personalGateTarget, personal.tsx:100)
export function filesGateTarget(
  targets: readonly FilesGateTarget[],
  key: string | null,
): FilesGateTarget | null {
  if (!key) return null;
  return targets.find(t => t.key === key) ?? null;
}

// Ключ области потока: проект + активный чат (null — чат не выбран). Часть
// ключа гонки и кэша состояния: в другом чате «этот чат»-скоуп и выбор
// контекста не восстанавливаются
export function filesScopeKey(projectId: string, sessionId: string | null): string {
  return sessionId === null ? `project:${projectId}` : `project:${projectId}@chat:${sessionId}`;
}

// ── Права записи (пути к инварианту: fileWrite/restore/pick/gitWrite) ─────────

// Что знает адаптер о зрителе: ребёнок (Me.isChild — 0 git-запросов,
// GitCommitView.tsx:484), активный чат (двери pick/attach) и связь
// (useOnline: офлайн — контекст не пишется, useFileContextMenu.tsx:37)
export interface FilesViewerInfo {
  isChild: boolean;
  sessionId: string | null;
  online?: boolean;
}

// Полная раскладка прав: чтение — всем ролям (в т.ч. читателю), если маршрут
// есть; запись — маршрут + право роли (contentRights.ts / ProjectRight.Write);
// git — ещё и не ребёнку. Зеркалит четыре якоря записи (шапка файла), новых
// дверей не выдумывает.
export interface FilesWriteRights {
  // Чтение (маршрут): дерево, поиск, содержимое, скачивание
  canRead: boolean; canSearch: boolean; canOpen: boolean; canDownload: boolean;
  // Git-чтение (status/diff) — читателю можно смотреть, ребёнку нельзя вовсе
  canGitRead: boolean;
  // fileWrite (якорь FileExplorer.tsx:811)
  canCreate: boolean; canMkdir: boolean; canUpload: boolean; canRename: boolean;
  canDelete: boolean; canDeleteDir: boolean; canSave: boolean;
  // restore версии файла (якорь FileViewer.tsx:916)
  canRestore: boolean;
  // pick/attach контекста (якорь useFileContextMenu.tsx:43)
  canPick: boolean; canAttach: boolean;
  // gitWrite (якорь GitCommitView.tsx:473)
  canGitWrite: boolean; canBranchMenu: boolean; canPublish: boolean; canRevert: boolean;
  // Причина, почему ЗАПИСЬ недоступна (null — запись возможна): текст для
  // вызывающего. Читается старшим срабатыванием: ретранслятор → устройство не
  // в сети → роль (личная область отвечает своим текстом раньше). Причина
  // ребёнка потоки докладывают сами: refusal ?? «Детский режим…»
  refusal: string | null;
}

const READER_REFUSAL = 'Роль «Чтение»: запись в проект недоступна';
const CHILD_GIT_REFUSAL = 'Детский режим: изменения проекта недоступны';

export function filesWriteRights(
  project: Project,
  viewer: FilesViewerInfo,
  presence: DevicePresence = 'unknown',
): FilesWriteRights {
  const route = projectFilesRoute(project, presence);
  const can = (r: ProjectRoute): boolean => routeSupports(route, r);
  // Личная псевдо-область (personal-files:{чат}) — часть M2-W1L: ни целей, ни
  // проектных запросов из этого адаптера
  if (isPersonalFilesId(project.id)) {
    return {
      canRead: false, canSearch: false, canOpen: false, canDownload: false, canGitRead: false,
      canCreate: false, canMkdir: false, canUpload: false, canRename: false,
      canDelete: false, canDeleteDir: false, canSave: false, canRestore: false,
      canPick: false, canAttach: false,
      canGitWrite: false, canBranchMenu: false, canPublish: false, canRevert: false,
      refusal: 'Личная область: файлы ведёт личный адаптер (M2-W1L)',
    };
  }
  const role = project.myRole;
  const isReader = role === 'reader';
  // ProjectRight.Write (бэк): владелец и редактор; у личного проекта myRole нет — все двери
  const gitWriteRole = !isReader;
  const offline = deviceOfflineLabel(project);

  // Запись целиком закрыта — причина по старшинству
  const refusal: string | null =
    route === 'relay' ? RELAY_ROUTE_REASON
    : offline ? offline
    : isReader ? READER_REFUSAL
    : null;

  const writeDoor = (door: Parameters<typeof canWriteContent>[1], routeName: ProjectRoute): boolean =>
    can(routeName) && !isReader && canWriteContent(project, door);

  return {
    // Чтение — всем ролям, если маршрут есть (у ретранслятора есть GET files*)
    canRead: can('GET files'),
    canSearch: can('GET files/search'),
    canOpen: can('GET files/content'),
    canDownload: can('GET files/stream'),
    canGitRead: can('GET git/status') && can('GET git/diff') && !viewer.isChild,
    // fileWrite (FileExplorer.tsx:823-832 — те же маршрут+дверь)
    canCreate: writeDoor('file.create', 'POST files/create'),
    canMkdir: writeDoor('file.mkdir', 'POST files/mkdir'),
    // upload у агента отсутствует (DEVICE_AGENT_UNSUPPORTED) — can() это учитывает
    canUpload: writeDoor('file.upload', 'POST files/upload'),
    canRename: writeDoor('file.rename', 'POST files/rename'),
    canDelete: writeDoor('file.delete', 'DELETE files'),
    canDeleteDir: writeDoor('dir.delete', 'DELETE files'),
    canSave: writeDoor('file.save', 'PUT files/content'),
    // restore (FileViewer.tsx:587): маршрут + дверь 'git.restoreVersion'
    // (редактору закрыта на бэке — contentRights.ts:26); restore — git, ребёнку нет
    canRestore: can('POST git/commits/{sha}/restore-file') && !isReader
      && canWriteContent(project, 'git.restoreVersion') && !viewer.isChild,
    // pick/attach (useFileContextMenu.tsx:37): чат открыт и связь есть
    canPick: viewer.sessionId !== null && viewer.online !== false,
    canAttach: viewer.sessionId !== null && viewer.online !== false,
    // gitWrite (GitCommitView.tsx:473): маршрут + не читатель + не ребёнок
    canGitWrite: can('POST git/commit') && gitWriteRole && !viewer.isChild,
    // Меню веток (образец GitChangesRail.tsx:467): list+checkout+create — все
    // три у агента отсутствуют, у ретранслятора нет записи; ребёнку закрыто
    canBranchMenu: can('GET git/branches') && can('POST git/checkout')
      && can('POST git/branches') && gitWriteRole && !viewer.isChild,
    // Отдельная публикация: push у агента отсутствует (DEVICE_AGENT_UNSUPPORTED)
    canPublish: can('POST git/push') && gitWriteRole && !viewer.isChild,
    // Откат: файла — restore-дверь выше; коммита/дискард — маршрут+роль
    canRevert: (can('POST git/commits/{sha}/revert') || can('POST git/discard'))
      && gitWriteRole && !viewer.isChild,
    refusal,
  };
}

// ── Гонка (filesRace) ─────────────────────────────────────────────────────────

// Гонка проектных операций (образец createPersonalRace, personal.tsx:134 —
// расширен деревом и действием):
//   • двойной тап блокируется по паре (ключ, действие): ключ = [область,
//     дерево, путь] — два разных действия над одним файлом не мешают друг
//     другу, повтор того же — нет;
//   • enter (A→B) поднимает поколение: запоздалый ответ A и его завершение
//     (finish) не меняют B — проверка поколения ДО применения; возврат в ту же
//     область (A→B→A) поколение НЕ откатывает;
//   • отказ (apply ok=false) операцию освобождает: причина показывается
//     вызывающим, повтор возможен, ввод не теряется.
export interface FilesRace {
  // Смена области (проект/чат): новое поколение; прежние операции недействительны
  enter(scopeKey: string): number;
  generation(): number;
  // Начало операции: null — дубль в полёте (та же пара ключ+действие) или чужая область
  begin(scopeKey: string, tree: string, path: string, action: string): number | null;
  // Применение ответа: true — только в ТЕКУЩЕМ поколении, текущей области и
  // пока операция в полёте; ok=false — отказ (операция освобождена)
  apply(gen: number, scopeKey: string, tree: string, path: string, action: string, ok: boolean): boolean;
  // Завершение без ответа (отмена/закрытие вьюера): операция освобождается.
  // Поколение сверяется: поздний finish прежнего поколения НЕ трогает запись
  // свежего поколения (иначе свежая операция теряется и дедуп исчезает)
  finish(scopeKey: string, tree: string, path: string, action: string, gen: number): void;
}

const raceKey = (scopeKey: string, tree: string, path: string, action: string): string =>
  JSON.stringify([scopeKey, tree, path, action]);

export function createFilesRace(): FilesRace {
  let generation = 0;
  let current: string | null = null;
  const inflight = new Map<string, number>();
  return {
    enter(scopeKey) {
      generation += 1;
      current = scopeKey;
      return generation;
    },
    generation: () => generation,
    begin(scopeKey, tree, path, action) {
      if (scopeKey !== current) return null;
      const k = raceKey(scopeKey, tree, path, action);
      // Двойной тап: первая цель ещё в полёте ТЕКУЩЕГО поколения — вторая не
      // получает; записи прежнего поколения замещаются свежей целью
      if (inflight.get(k) === generation) return null;
      inflight.set(k, generation);
      return generation;
    },
    apply(gen, scopeKey, tree, path, action, ok) {
      // Поколение и область проверяются ДО применения: поздний A после A→B не
      // доходит до B, прежнее поколение после A→B→A — не оживает
      if (gen !== generation) return false;
      if (scopeKey !== current) return false;
      const k = raceKey(scopeKey, tree, path, action);
      if (inflight.get(k) !== gen) return false;
      inflight.delete(k);
      return ok;
    },
    finish(scopeKey, tree, path, action, gen) {
      const k = raceKey(scopeKey, tree, path, action);
      if (inflight.get(k) !== gen) return;
      inflight.delete(k);
    },
  };
}

// ── Поверхности API (инъекция; дефолты — реальные модули) ─────────────────────

// Результат действия потока: ok:false — причина показывается вызывающим (тост
// или место у входа), ввод не тронут; value — у давших результат действий
export interface FilesFlowResult<T = void> {
  ok: boolean;
  reason?: string;
  value?: T;
}

// Файловая поверхность (дефолт — filesApi.files, features/files/api.ts)
export interface FilesApiSurface {
  search(projectId: string, q: string): Promise<FileEntry[]>;
  getContent(projectId: string, path: string, featureId?: string): Promise<unknown>;
  downloadUrl(projectId: string, path: string): string;
  createFile(projectId: string, path: string, content?: string): Promise<unknown>;
  mkdir(projectId: string, path: string): Promise<unknown>;
  upload(projectId: string, file: File, targetPath?: string): Promise<unknown>;
  rename(projectId: string, oldPath: string, newPath: string): Promise<unknown>;
  delete(projectId: string, path: string): Promise<unknown>;
}

// Поверхность контекста чата (дефолт — штатный стор lib/chatContext/store)
export interface FilesContextSurface {
  getState(sessionId: string): { primary: unknown; refs: readonly { kind: string; ref: Record<string, unknown>; role: string | null }[] };
  attachRef(sessionId: string, input: ContextRefInput): Promise<unknown>;
  setPrimary(sessionId: string, input: { kind: string; ref: Record<string, unknown> }): Promise<unknown>;
}

// Git-поверхность (дефолт — gitApi.git, features/git/api.ts)
export interface GitApiSurface {
  status(projectId: string): Promise<GitStatus>;
  diff(projectId: string, path: string, staged?: boolean): Promise<{ diff: string | null }>;
  commitFileDiff(projectId: string, sha: string, path: string): Promise<{ diff: string | null }>;
  fileLog(projectId: string, path: string, limit?: number): Promise<GitLogEntry[]>;
  log(projectId: string, limit?: number, branch?: string): Promise<GitLogEntry[]>;
  branches(projectId: string): Promise<GitBranchInfo[]>;
  commitDetail(projectId: string, sha: string): Promise<GitCommitDetail>;
  checkout(projectId: string, branch: string): Promise<unknown>;
  stage(projectId: string, path: string): Promise<unknown>;
  unstage(projectId: string, path: string): Promise<unknown>;
  commit(projectId: string, message: string, amend?: boolean): Promise<unknown>;
  push(projectId: string): Promise<unknown>;
  discard(projectId: string, path: string): Promise<unknown>;
  revertCommit(projectId: string, sha: string): Promise<unknown>;
}

// Kind файлов проекта в контексте — тот же literal, что PROJECT_FILE_KIND
// (useFileContextMenu.tsx:20); не импортируется оттуда: файл тянет UI-кит
const PROJECT_FILE_KIND = 'project-file';

// Роль «образец» (roleLabels.ts:14 — 'reference: образец'): добавление образцом
// не трогает основной объект
const SAMPLE_ROLE = 'reference';

// Поверхность контекста по умолчанию — штатный стор (те же двери, что у
// контекстного меню файлов); тесты внедряют свою
const defaultContext: FilesContextSurface = {
  getState: getChatContextState,
  attachRef: storeAttachRef,
  setPrimary: storeSetPrimary,
};

// ── Поток файлов (от файла до образца и явного выбора) ────────────────────────

export interface FilesFlowDeps {
  project: Project;
  viewer: FilesViewerInfo;
  presence?: DevicePresence;
  files?: FilesApiSurface;
  context?: FilesContextSurface;
  // Ключ области (дефолт — filesScopeKey(project.id, viewer.sessionId))
  scopeKey?: string;
}

// Состояние потока — снимок для тестов и хоста: наваигация (папка+позиция),
// открытые результаты поиска, путь открытого файла
export interface FilesFlowState {
  nav: { dir: string; position: number };
  openedPath: string | null;
  searchResults: FileEntry[] | null;
}

export interface FilesFlow {
  race: FilesRace;
  rights(): FilesWriteRights;
  // Смена области (A→B): состояние сбрасывается, запоздалые ответы A не применяются
  enter(scopeKey: string): void;
  state(): FilesFlowState;
  // Навигация: переход в папку (позиция — 0), позиция прокрутки/выбора
  goto(dir: string): void;
  setPosition(position: number): void;
  // Действия: search/open/download/create/mkdir/upload/move/remove/addSample/pick
  search(q: string): Promise<FilesFlowResult<FileEntry[]>>;
  open(path: string): Promise<FilesFlowResult>;
  download(path: string): Promise<FilesFlowResult<string>>;
  create(path: string, content?: string): Promise<FilesFlowResult>;
  mkdir(path: string): Promise<FilesFlowResult>;
  upload(file: File, dir?: string): Promise<FilesFlowResult>;
  move(oldPath: string, newPath: string): Promise<FilesFlowResult>;
  remove(path: string): Promise<FilesFlowResult>;
  // Образец: attachRef с ролью 'reference' — основной объект НЕ меняется;
  // отвергнутая мутация стора ('conflict' — 409) — не успех: ok:false с причиной
  addSample(path: string): Promise<FilesFlowResult>;
  // Явный выбор объекта: setPrimary — объект меняется один раз; 'conflict' —
  // тоже не успех
  pick(path: string): Promise<FilesFlowResult>;
  // Возврат из файла: папка и позиция прежние (снимок, снятый на open/download)
  back(): { dir: string; position: number } | null;
}

// Общие тексты отказов
const R_BUSY = 'Операция уже выполняется';
const R_STALE = 'Область сменилась — ответ отброшен';
const R_NO_CHAT = 'Чат не выбран — контекст хода недоступен';
// Коммит недоступен в скоупах истории (ветка, коммит): их строки — файлы
// истории, индекс к ним не относится (M2-W2Fд-2)
const R_HISTORY_READONLY = 'Коммит недоступен в истории: переключитесь на рабочее дерево или «этот чат»';

export function createFilesFlow(deps: FilesFlowDeps): FilesFlow {
  const race = createFilesRace();
  const projectId = deps.project.id;
  const files: FilesApiSurface = deps.files ?? filesApi.files;
  const context: FilesContextSurface = deps.context ?? defaultContext;
  const scopeKey = deps.scopeKey ?? filesScopeKey(projectId, deps.viewer.sessionId);
  const navStack: { dir: string; position: number }[] = [];
  const state: FilesFlowState = { nav: { dir: '', position: 0 }, openedPath: null, searchResults: null };
  let area = scopeKey;
  race.enter(area);

  const rights = (): FilesWriteRights => filesWriteRights(deps.project, deps.viewer, deps.presence);

  // Единый каркас действия: право → гонка → вызов → применение под поколением.
  // Исключение перехватывается: ok:false с причиной, ввод не тронут
  async function run<T>(
    action: string,
    tree: string,
    path: string,
    permitted: boolean,
    refusal: string | null,
    run_: () => Promise<T>,
    onApplied?: (value: T) => void,
  ): Promise<FilesFlowResult<T>> {
    if (!permitted) return { ok: false, reason: refusal ?? 'Действие недоступно' };
    const gen = race.begin(area, tree, path, action);
    if (gen === null) return { ok: false, reason: R_BUSY };
    try {
      const value = await run_();
      // Поколение и область — ДО записи состояния: поздний A не меняет B
      if (!race.apply(gen, area, tree, path, action, true)) return { ok: false, reason: R_STALE };
      onApplied?.(value);
      return { ok: true, value };
    } catch (e) {
      // Отказ операцию освобождает: повтор возможен, причина — у вызывающего
      race.apply(gen, area, tree, path, action, false);
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
  }

  // Снимок наваигации перед уходом в файл (открыть/скачать): «назад» вернёт
  // в ту же папку и на ту же позицию
  const snapshotNav = (): void => { navStack.push({ ...state.nav }); };

  const flow: FilesFlow = {
    race,
    rights,
    enter(next: string) {
      area = next;
      race.enter(next);
      // Состояние новой области — с чистого листа (папка, позиция, результаты)
      state.nav = { dir: '', position: 0 };
      state.openedPath = null;
      state.searchResults = null;
      navStack.length = 0;
    },
    state: () => ({ nav: { ...state.nav }, openedPath: state.openedPath, searchResults: state.searchResults }),
    goto(dir: string) {
      state.nav = { dir, position: 0 };
    },
    setPosition(position: number) {
      state.nav = { ...state.nav, position };
    },
    async search(q: string) {
      const r = rights();
      return run<FileEntry[]>('search', 'search', q, r.canSearch, r.refusal,
        () => files.search(projectId, q),
        entries => { state.searchResults = entries; });
    },
    open(path: string) {
      snapshotNav();
      const r = rights();
      return run<void>('open', state.nav.dir, path, r.canOpen, r.refusal,
        async () => { await files.getContent(projectId, path); },
        () => { state.openedPath = path; });
    },
    download(path: string) {
      snapshotNav();
      const r = rights();
      return run<string>('download', state.nav.dir, path, r.canDownload, r.refusal,
        async () => files.downloadUrl(projectId, path));
    },
    create(path: string, content?: string) {
      const r = rights();
      return run<void>('create', state.nav.dir, path, r.canCreate, r.refusal,
        async () => { await files.createFile(projectId, path, content); });
    },
    mkdir(path: string) {
      const r = rights();
      return run<void>('mkdir', state.nav.dir, path, r.canMkdir, r.refusal,
        async () => { await files.mkdir(projectId, path); });
    },
    upload(file: File, dir?: string) {
      const r = rights();
      const target = dir ?? state.nav.dir;
      return run<void>('upload', target, target, r.canUpload, r.refusal,
        async () => { await files.upload(projectId, file, target); });
    },
    move(oldPath: string, newPath: string) {
      const r = rights();
      return run<void>('move', state.nav.dir, oldPath, r.canRename, r.refusal,
        async () => { await files.rename(projectId, oldPath, newPath); });
    },
    remove(path: string) {
      const r = rights();
      return run<void>('delete', state.nav.dir, path, r.canDelete, r.refusal,
        async () => { await files.delete(projectId, path); });
    },
    // Образец: роль 'reference' (образец) — основной объект не меняется.
    // Уже подключён — идемпотентно ok без второго вызова
    async addSample(path: string) {
      const r = rights();
      if (!r.canAttach) return { ok: false, reason: r.refusal ?? R_NO_CHAT };
      const sessionId = deps.viewer.sessionId;
      if (sessionId === null) return { ok: false, reason: R_NO_CHAT };
      const already = context.getState(sessionId).refs.some(
        ref => ref.kind === PROJECT_FILE_KIND
          && (ref.ref as { path?: string } | undefined)?.path === path
          && ref.role === SAMPLE_ROLE,
      );
      if (already) return { ok: true };
      const input: ContextRefInput = { kind: PROJECT_FILE_KIND, ref: { path }, role: SAMPLE_ROLE };
      return run<void>('sample', 'context', path, true, null, async () => {
        const res = await context.attachRef(sessionId, input);
        // Стор возвращает MutateResult ('ok'|'conflict'|'failed', store.ts:104):
        // мутация реально применена только при 'ok'. 'conflict' — 409: мутация
        // ОТВЕРГНУТА (стор применил свежее состояние) — это не успех
        // (M2-W2Fд-4), идемпотентная проверка выше её за применённую не
        // считает; 'failed' — отказ (причина — тост стора)
        if (res === 'conflict') throw new Error('Контекст сменился в другом месте — образец не добавлен');
        if (res !== 'ok') throw new Error('Не удалось добавить образец в контекст');
      });
    },
    // Явный выбор объекта: setPrimary — объект меняется ровно один раз
    async pick(path: string) {
      const r = rights();
      if (!r.canPick) return { ok: false, reason: r.refusal ?? R_NO_CHAT };
      const sessionId = deps.viewer.sessionId;
      if (sessionId === null) return { ok: false, reason: R_NO_CHAT };
      return run<void>('pick', 'context', path, true, null, async () => {
        const res = await context.setPrimary(sessionId, { kind: PROJECT_FILE_KIND, ref: { path } });
        // 'conflict' (409) — мутация отвергнута, это не успех (M2-W2Fд-4)
        if (res === 'conflict') throw new Error('Контекст сменился в другом месте — объект не выбран');
        if (res !== 'ok') throw new Error('Не удалось выбрать объект');
      });
    },
    back() {
      const prev = navStack.pop();
      if (!prev) return null;
      state.nav = prev;
      return { ...prev };
    },
  };
  return flow;
}

// ── Поток изменений (от изменений до отдельной публикации) ───────────────────

// Скоуп «Изменений»: что показывает список и какие действия к чему привязаны.
// «Только этот чат» — ОТДЕЛЬНЫЙ скоуп от дерева (proposal.md:78); ветка и
// коммит — свои области истории/сравнения
export type ChangesScope =
  | { kind: 'working' }
  | { kind: 'chat' }
  | { kind: 'branch'; branch: string }
  | { kind: 'commit'; sha: string };

// Строка списка изменений (та же сводка staged+unstaged+untracked, что
// mergeChanges в GitCommitView.tsx:448 — на телефоне список плоский)
export interface ChangeRow {
  path: string;
  status: string;
  staged: boolean;
  added: number | null;
  deleted: number | null;
}

function mergeChanges(status: GitStatus | null): ChangeRow[] {
  if (!status) return [];
  const map = new Map<string, ChangeRow>();
  const put = (f: { path: string; status: string; added?: number | null; deleted?: number | null }, staged: boolean) => {
    const prev = map.get(f.path);
    if (prev) {
      prev.status = f.status;
      prev.staged = prev.staged || staged;
      prev.added ??= f.added ?? null;
      prev.deleted ??= f.deleted ?? null;
    } else {
      map.set(f.path, { path: f.path, status: f.status, staged, added: f.added ?? null, deleted: f.deleted ?? null });
    }
  };
  for (const f of status.staged) put(f, true);
  for (const f of status.unstaged) put(f, false);
  for (const f of status.untracked) put(f, false);
  return [...map.values()].sort((a, b) => a.path.localeCompare(b.path));
}

export interface ChangesFlowDeps {
  project: Project;
  viewer: FilesViewerInfo;
  presence?: DevicePresence;
  git?: GitApiSurface;
  scopeKey?: string;
  // Автопубликация (документный режим: remote.autoPush — GitChangesRail.tsx:440,
  // GitRemoteInfo.autoPush). Выключена — коммит выбранного НЕ публикует ничего,
  // публикация — отдельное действие publish()
  autoPublish?: boolean;
  // Данные «только этот чат»: changedBy-карта и пути чата (lowercase) — как
  // фильтр GitChangesRail (fileMatchesChatFilter, gitFormat.ts:85)
  chatData?: { changedBy: Map<string, ChangedBySession[]>; sessionFiles: Set<string> };
}

export interface ChangesFlowState {
  scope: ChangesScope;
  status: GitStatus | null;
  // Файлы скоупа-коммита (commitDetail) — для строк списка
  commitFiles: ChangeRow[] | null;
  // Выбранный файл (сравнение/история — по нему)
  selected: string | null;
  // Выключение у коммита (флажки: по умолчанию выбраны все — GitCommitView.tsx:646)
  unchecked: string[];
  // Черновик сообщения: переживает ошибку коммита (ввод не теряется)
  message: string;
  // Откат, ждущий подтверждения: target (file|commit) и что откатывать
  revertPending: { kind: 'file'; path: string } | { kind: 'commit'; sha: string } | null;
  branches: GitBranchInfo[] | null;
  // Публикаций (push) с создания потока — счётчик для «отдельной публикации»
  publishes: number;
}

export interface ChangesFlow {
  race: FilesRace;
  rights(): FilesWriteRights;
  enter(scopeKey: string): void;
  state(): ChangesFlowState;
  // Статус дерева (gate: ребёнку — 0 git-запросов, читателю — можно)
  load(): Promise<FilesFlowResult<GitStatus>>;
  // Скоупы: setScope('chat') — «только этот чат», отдельно от дерева
  setScope(scope: ChangesScope): void;
  // Скоуп-коммит: файлы из commitDetail (область истории/сравнения); ответ
  // применяется, только пока скоуп не сменился (смена скоупа поколение гонки
  // не поднимает)
  openCommitScope(sha: string): Promise<FilesFlowResult<GitCommitDetail>>;
  // Список строк текущей области
  rows(): ChangeRow[];
  // Выбор файла (сравнение/история показывают ВЫБРАННОЕ)
  select(path: string | null): void;
  // Флажки коммита: выбран по умолчанию, снятие — явное
  toggleCommitSelection(path: string): void;
  // Черновик сообщения (переживает ошибку)
  setMessage(message: string): void;
  // Сравнение заданной области: commit → commitFileDiff(sha, selected);
  // остальное → diff(selected) рабочего дерева
  compare(): Promise<FilesFlowResult<string | null>>;
  // История заданной области: branch → log(branch); иначе → fileLog(selected)
  history(): Promise<FilesFlowResult<GitLogEntry[]>>;
  // Меню веток (образец GitChangesRail.tsx:467): ленивая загрузка при открытии
  openBranches(): Promise<FilesFlowResult<GitBranchInfo[]>>;
  branchesList(): GitBranchInfo[] | null;
  // Переключение на другую ветку (своё действие, gate как у меню веток)
  checkout(branch: string): Promise<FilesFlowResult>;
  // Откат с подтверждением: requestRevert — 0 вызовов, confirmRevert — 1
  requestRevert(): Promise<FilesFlowResult>;
  confirmRevert(): Promise<FilesFlowResult>;
  cancelRevert(): void;
  // Коммит выбранного: индекс приводится к выбору → commit → push ТОЛЬКО при
  // автопубликации; ошибка push не делает созданный коммит ошибкой —
  // публикация сообщается отдельно. Разрешён только в рабочем/чатовом скоупе.
  // Ошибка — черновик цел, причина — в результате
  commit(): Promise<FilesFlowResult>;
  // Отдельная публикация (кнопка «Отправить»): ровно один push
  publish(): Promise<FilesFlowResult>;
}

export function createChangesFlow(deps: ChangesFlowDeps): ChangesFlow {
  const race = createFilesRace();
  const projectId = deps.project.id;
  const git: GitApiSurface = deps.git ?? gitApi.git;
  const scopeKey = deps.scopeKey ?? filesScopeKey(projectId, deps.viewer.sessionId);
  const state: ChangesFlowState = {
    scope: { kind: 'working' },
    status: null,
    commitFiles: null,
    selected: null,
    unchecked: [],
    message: '',
    revertPending: null,
    branches: null,
    publishes: 0,
  };
  let area = scopeKey;
  race.enter(area);

  const rights = (): FilesWriteRights => filesWriteRights(deps.project, deps.viewer, deps.presence);

  async function run<T>(
    action: string,
    tree: string,
    path: string,
    permitted: boolean,
    refusal: string | null,
    run_: () => Promise<T>,
    onApplied?: (value: T) => void,
  ): Promise<FilesFlowResult<T>> {
    if (!permitted) return { ok: false, reason: refusal ?? 'Действие недоступно' };
    const gen = race.begin(area, tree, path, action);
    if (gen === null) return { ok: false, reason: R_BUSY };
    try {
      const value = await run_();
      if (!race.apply(gen, area, tree, path, action, true)) return { ok: false, reason: R_STALE };
      onApplied?.(value);
      return { ok: true, value };
    } catch (e) {
      race.apply(gen, area, tree, path, action, false);
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
  }

  // Метка дерева для ключа гонки: область+выбор
  const treeOf = (): string => {
    const s = state.scope;
    return s.kind === 'commit' ? `commit:${s.sha}` : s.kind === 'branch' ? `branch:${s.branch}` : s.kind;
  };

  const flow: ChangesFlow = {
    race,
    rights,
    enter(next: string) {
      area = next;
      race.enter(next);
      state.scope = { kind: 'working' };
      state.status = null;
      state.commitFiles = null;
      state.selected = null;
      state.unchecked = [];
      state.revertPending = null;
      state.branches = null;
    },
    state: () => ({
      scope: state.scope,
      status: state.status,
      commitFiles: state.commitFiles,
      selected: state.selected,
      unchecked: [...state.unchecked],
      message: state.message,
      revertPending: state.revertPending,
      branches: state.branches,
      publishes: state.publishes,
    }),
    load() {
      const r = rights();
      return run<GitStatus>('status', 'git', 'status', r.canGitRead, r.refusal ?? CHILD_GIT_REFUSAL,
        () => git.status(projectId),
        status => { state.status = status; });
    },
    setScope(scope: ChangesScope) {
      // Смена области — выбор файла и откат-подтверждение сбрасываются: в
      // другой области они не значимы
      state.scope = scope;
      state.selected = null;
      state.revertPending = null;
      if (scope.kind === 'commit') state.commitFiles = null;
    },
    openCommitScope(sha: string) {
      const r = rights();
      return run<GitCommitDetail>('commit-detail', 'git', sha, r.canGitRead, r.refusal ?? CHILD_GIT_REFUSAL,
        () => git.commitDetail(projectId, sha),
        detail => {
          // Применять, только пока скоуп не сменился: setScope поколение гонки
          // не поднимает, и запоздалый ответ sha1 может прийти уже под скоупом
          // sha2 — запись показала бы файлы sha1 под областью sha2, а откат и
          // сравнение ушли бы по невидимому sha (M2-W2Fд-1, инвариант
          // «запоздалый ответ не меняет текущую область»)
          const s = state.scope;
          if (!(s.kind === 'commit' && s.sha === sha)) return;
          state.commitFiles = mergeChanges({
            isRepo: true, branch: null, upstream: null, ahead: 0, behind: 0, detached: false,
            staged: detail.files, unstaged: [], untracked: [], isWorktree: false,
          });
        });
    },
    rows() {
      const s = state.scope;
      if (s.kind === 'commit') return state.commitFiles ?? [];
      const base = mergeChanges(state.status);
      if (s.kind === 'chat') {
        // «Только этот чат» — отдельный скоуп от дерева: фильтр по авторству
        // правки (та же ось, что у GitChangesRail, gitFormat.ts:85)
        const chat = deps.chatData;
        if (!chat) return [];
        return base.filter(f => fileMatchesChatFilter(f.path, chat.changedBy, chat.sessionFiles, 'mine'));
      }
      return base;
    },
    select(path: string | null) {
      state.selected = path;
    },
    toggleCommitSelection(path: string) {
      state.unchecked = state.unchecked.includes(path)
        ? state.unchecked.filter(p => p !== path)
        : [...state.unchecked, path];
    },
    setMessage(message: string) {
      state.message = message;
    },
    compare() {
      const r = rights();
      const path = state.selected;
      if (path === null) return Promise.resolve({ ok: false, reason: 'Файл не выбран' });
      const s = state.scope;
      const tree = treeOf();
      // Скоуп-коммит: сравнение версии файла в коммите; остальное — diff
      // выбранного файла рабочего дерева (текущая область)
      const fetchDiff = s.kind === 'commit'
        ? async () => (await git.commitFileDiff(projectId, s.sha, path)).diff
        : async () => (await git.diff(projectId, path)).diff;
      return run('compare', tree, path, r.canGitRead, r.refusal ?? CHILD_GIT_REFUSAL, fetchDiff);
    },
    history() {
      const r = rights();
      const s = state.scope;
      const tree = treeOf();
      if (s.kind === 'branch') {
        return run('history', tree, s.branch, r.canGitRead, r.refusal ?? CHILD_GIT_REFUSAL,
          () => git.log(projectId, 100, s.branch));
      }
      const path = state.selected;
      if (path === null) return Promise.resolve({ ok: false, reason: 'Файл не выбран' });
      return run('history', tree, path, r.canGitRead, r.refusal ?? CHILD_GIT_REFUSAL,
        () => git.fileLog(projectId, path));
    },
    // Меню веток (образец GitChangesRail.tsx:467): ленивая загрузка при
    // открытии — свежий список каждый раз, ветки меняются и мимо UI;
    // ребёнку меню не открывается
    openBranches() {
      const r = rights();
      return run('branches', 'git', 'branches', r.canBranchMenu, r.refusal ?? CHILD_GIT_REFUSAL,
        () => git.branches(projectId),
        list => { state.branches = list; });
    },
    branchesList: () => state.branches,
    checkout(branch: string) {
      const r = rights();
      return run<void>('checkout', 'git', branch, r.canBranchMenu, r.refusal ?? CHILD_GIT_REFUSAL,
        async () => { await git.checkout(projectId, branch); });
    },
    // Откат с подтверждением (proposal.md:106): запрос — 0 вызовов,
    // подтверждение — 1
    requestRevert() {
      const r = rights();
      if (!r.canRevert) return Promise.resolve({ ok: false, reason: r.refusal ?? CHILD_GIT_REFUSAL });
      const s = state.scope;
      if (s.kind === 'commit') {
        state.revertPending = { kind: 'commit', sha: s.sha };
      } else {
        const path = state.selected;
        if (path === null) return Promise.resolve({ ok: false, reason: 'Файл не выбран' });
        state.revertPending = { kind: 'file', path };
      }
      return Promise.resolve({ ok: true });
    },
    confirmRevert() {
      const r = rights();
      const pending = state.revertPending;
      if (!pending) return Promise.resolve({ ok: false, reason: 'Откат не запрошен' });
      if (!r.canRevert) return Promise.resolve({ ok: false, reason: r.refusal ?? CHILD_GIT_REFUSAL });
      const tree = treeOf();
      return run<void>(pending.kind === 'commit' ? 'revert-commit' : 'revert-file', tree,
        pending.kind === 'commit' ? pending.sha : pending.path, true, null, async () => {
          if (pending.kind === 'commit') await git.revertCommit(projectId, pending.sha);
          else await git.discard(projectId, pending.path);
          // ожидание снимается ТОЛЬКО после применения под поколением:
          // поздний ответ прежней области не гасит состояние новой
        }, () => { state.revertPending = null; });
    },
    cancelRevert() {
      state.revertPending = null;
    },
    // Коммит выбранного: индекс приводится к выбору (выбранные → stage, снятые
    // → unstage — GitCommitView.tsx:721-724), затем commit; push ТОЛЬКО при
    // включённой автопубликации — ошибка push не делает созданный коммит
    // ошибочным. Разрешён только в рабочем/чатовом скоупе. Ошибка — черновик
    // и выбор целы
    commit() {
      const r = rights();
      const message = state.message.trim();
      if (!message) return Promise.resolve({ ok: false, reason: 'Пустое сообщение коммита' });
      // Коммит разрешён только в рабочем/чатовом скоупе: строки commit-скоупа
      // — файлы ИСТОРИИ (commitDetail), снятый флажок разстейджил бы реальный
      // индекс, а commit закоммитил бы рабочие изменения; branch-скоуп —
      // область истории, тоже только чтение (M2-W2Fд-2, инвариант
      // «коммит из истории не трогает индекс»)
      const s = state.scope;
      if (s.kind === 'commit' || s.kind === 'branch') {
        return Promise.resolve({ ok: false, reason: R_HISTORY_READONLY });
      }
      const rows = flow.rows();
      if (rows.length === 0) return Promise.resolve({ ok: false, reason: 'Нет файлов для коммита' });
      const unchecked = new Set(state.unchecked);
      const selectedPaths = rows.filter(f => !unchecked.has(f.path)).map(f => f.path);
      if (selectedPaths.length === 0) return Promise.resolve({ ok: false, reason: 'Не выбран ни один файл' });
      let pushed = false;
      return run<void>('commit', treeOf(), message, r.canGitWrite, r.refusal ?? CHILD_GIT_REFUSAL, async () => {
        for (const f of rows) {
          if (unchecked.has(f.path)) { if (f.staged) await git.unstage(projectId, f.path); }
          else if (!f.staged) await git.stage(projectId, f.path);
        }
        await git.commit(projectId, message);
        // Коммит создан — список устарел: статус сброшен, повтор не закоммитит
        // те же файлы заново («нечего коммитить»/дубль закрыты, M2-W2Fд-3)
        state.status = null;
        // Автопубликация: выключена — коммит не публикует ничего (0 push).
        // Ошибка push НЕ делает коммит ошибочным — он уже создан; эталон
        // GitCommitView.tsx:730-731: push в catch — «push не отменил коммит»
        if (deps.autoPublish === true) {
          try {
            await git.push(projectId);
            pushed = true;
          } catch { /* публикация не отменила коммит */ }
        }
        // счётчик публикаций растёт только после применения под поколением и
        // только при успешном push
      }, () => {
        if (pushed) state.publishes += 1;
      });
    },
    // Отдельная публикация — ровно один push
    publish() {
      const r = rights();
      return run<void>('publish', 'git', 'push', r.canPublish, r.refusal ?? CHILD_GIT_REFUSAL,
        async () => { await git.push(projectId); },
        () => { state.publishes += 1; });
    },
  };
  return flow;
}
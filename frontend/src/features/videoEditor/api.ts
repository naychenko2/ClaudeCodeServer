// Клиент REST модуля «Видео» (ADR-022, раздел «Контракты»): ручки VideoEditorController (проект,
// /projects/{projectId}/video-editor) и PersonalVideoEditorController (личный чат,
// /video-editor/chats/{sessionId}), плюс SignalR-события video_*. Типы — зеркало записей
// бэкенда (Contracts/*.cs): camelCase, даты — ISO UTC, null не выводится (поля необязательные),
// статусы — строки в нижнем регистре.
//
// Ручки фильма и «Сохранить сцену» (блок 2 бэкенда) описаны здесь же по контракту, но на момент
// написания живого сервера у них нет: фронт ходит в них через videoApi, а тесты и e2e — на моках.

import { onMessage, readStoredToken, request, type MediaFormatCaps, type MediaFormatWish, type ResolvedFormat } from 'aihome_shell/kit';
import { chatBase, PERSONAL_SCOPE, videoBase } from './scope';
import type { LocalGpuQueueInfo } from '../../types/localGpuQueue';

// ── Кадры и настройки сцены ──

export type FrameRef =
  // initiator — кто создал версию, на которую кадр перешёл (нет у старых данных)
  | { kind: 'image'; threadId: string; versionId: string; follow?: boolean; initiator?: 'human' | 'agent' }
  // fileName — человеческое имя загруженного «С компьютера» файла: подпись вместо пути рабочей папки
  | { kind: 'file'; path: string; fileName?: string };

// Рамка подрезки кадров A/B под формат сцены (ADR-025): по умолчанию по центру; top/bottom сервер понимает,
// но интерфейс по записке даёт только «Слева · По центру · Справа»
export type FrameAnchor = 'left' | 'center' | 'right' | 'top' | 'bottom';

export interface VideoSceneSettings {
  frameA?: FrameRef;
  frameB?: FrameRef;
  text: string;
  provider?: string;
  model?: string;
  durationSec?: number;
  // Зеркало format.aspect: его читает старый клиент и FilmSceneSaver, пишем оба
  aspect?: string;
  sound?: boolean;
  count?: number;
  // Желание «Формата» (ADR-025): хранится желание, действующий формат считает сервер
  format?: MediaFormatWish;
  frameFit?: { anchor: FrameAnchor };
}

export interface VideoCost { currency: 'usd' | 'credits' | 'local'; amount: number }

export interface VideoInputsSnapshot { text: string; frameA?: string; frameB?: string }

export type VideoInitiator = 'human' | 'agent';

export interface VideoClipVersion {
  versionId: string;
  number: number;
  jobId: string;
  variant: number;
  provider: string;
  model: string;
  durationSec: number;
  sizeBytes: number;
  hasSound: boolean;
  license?: string;
  cost?: VideoCost;
  initiator: VideoInitiator;
  inputs: VideoInputsSnapshot;
  createdAt: string;
  // Размер ролика, если драйвер его знает (local — всегда)
  width?: number;
  height?: number;
  // «Макс» local H3: увеличение не удалось или отменено, версия — съёмка 768p как есть
  upscaleError?: string;
  // Увеличение отменил человек (у сбоя поля нет): отличать по тексту upscaleError нельзя
  upscaleCancelled?: boolean;
  // Версия получена действием «Увеличить» (RelayVSR, локально): 2 или 4; у обычной съёмки поля нет. width×height — уже увеличенные
  enhanceScale?: number;
}

export type VideoLaunchStatus = 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';

export interface VideoLaunch {
  jobId: string;
  at: string;
  status: VideoLaunchStatus;
  interrupted: boolean;
  initiator: VideoInitiator;
  provider: string;
  model: string;
  count: number;
  prompt?: string;
  license?: string;
  error?: string;
}

export interface VideoSceneStale { text: boolean; frameA: boolean; frameB: boolean; versionId?: string }
export interface VideoSavedFile { versionId: string; path: string }
export interface VideoFilmRef { path: string; position: number }

// Замок формата: сцена фильма на позиции > 0 следует пропорциям фильма (их задала сцена 1)
export interface VideoFilmLock { filmPath: string; aspect: string }
// Кадры последней съёмки подрезали под формат сцены; frameA/frameB — пропорции исходных кадров, null — не подрезался
export interface VideoFramesCropped { aspect: string; frameA: string | null; frameB?: string | null; anchor: FrameAnchor }

export interface VideoScene {
  sceneId: string;
  name: string;
  folder: string;
  settings: VideoSceneSettings;
  versions: VideoClipVersion[];
  currentVersionId?: string;
  launches: VideoLaunch[];
  stale?: VideoSceneStale;
  savedFiles: VideoSavedFile[];
  filmRef?: VideoFilmRef;
  createdAt: string;
  lockedBy?: VideoFilmLock;
  // Пропорции сцены не совпадают с фильмом: при склейке пойдут чёрные полосы
  formatMismatch?: boolean;
  framesCropped?: VideoFramesCropped;
}

export interface VideoFocus { sceneId?: string; filmPath?: string }

export interface VideoThreadsState { focus: VideoFocus; revision: number; scenes: VideoScene[] }

export const EMPTY_THREADS: VideoThreadsState = { focus: {}, revision: 0, scenes: [] };

// ── Каталог и префы ──

export interface VideoModelInfo {
  id: string;
  label: string;
  durations: number[];
  aspects: string[];
  sound: boolean;
  lastFrame: boolean;
  license?: string;
  // Ступени и пропорции «Формата»; нет — «Как у модели»
  format?: MediaFormatCaps;
  // Экспериментальная: «Авто» и умолчания её не берут, только ручной выбор
  experimental?: boolean;
  // Снимает и по одному тексту, и по кадру A (кадра B нет)
  firstFrameOptional?: boolean;
  // Модель только по тексту: кадры A и B не принимает — уберите кадры или выберите другую модель
  textOnly?: boolean;
  // Что модель даёт и чем хуже соседей
  hint?: string;
}

export interface VideoProvider {
  key: string;
  label: string;
  priceUnit: string;
  // Недоступный остаётся в списке серым с причиной
  available: boolean;
  reason?: string;
  models: VideoModelInfo[];
}

export interface VideoCatalog { providers: VideoProvider[]; autoModelId: string; maxCount: number; autoProviders: string[] }

export interface VideoPrefs {
  provider?: string;
  model?: string;
  durationSec?: number;
  aspect?: string;
  sound?: boolean;
  count?: number;
  format?: MediaFormatWish;
}

export interface VideoState { threads: VideoThreadsState; catalog: VideoCatalog; prefs: VideoPrefs }

// ── Котировка и задачи ──

export interface VideoQuoteRequest {
  sessionId: string;
  sceneId: string;
  provider?: string;
  model?: string;
  count?: number;
  durationSec?: number;
  aspect?: string;
  sound?: boolean;
  // Желание «Формата»: сервер возвращает по нему действующий формат и цену со временем ступени. У котировки by и at
  // необязательны и игнорируются: она ничего не пишет, ступень спрашивают без автора и времени
  format?: Omit<MediaFormatWish, 'by' | 'at'>;
  frameFit?: { anchor: FrameAnchor };
  // Ревизия контекста чата (ADR-023 §Д2.1): сцену и кадры сервер берёт из стора, sceneId может быть пустым
  contextRevision?: number;
}

export interface VideoPrice {
  amount?: number;
  unit: 'usd' | 'credits' | 'free';
  approx: boolean;
  source: string;
  eta?: number;
  queueLength?: number;
  // «Макс» local H3: часть eta, которую занимает увеличение следом за съёмкой; postStep = 'upscale'
  upscaleEta?: number;
  // Часть eta на саму съёмку (только при postStep): разность eta − upscaleEta на клиенте не считается
  shotEta?: number;
  postStep?: string;
}

export interface VideoQuote {
  quoteId: string;
  provider: string;
  model: string;
  count: number;
  durationSec: number;
  price: VideoPrice;
  license: string;
  heavy: boolean;
  expiresAt: string;
  // Действующий формат сцены по желанию: размер, подмена и пояснение
  format?: ResolvedFormat;
}

export interface RetryQuote { provider: string; model: string; quote: VideoQuote; reason: string }

export interface VideoLaunchRequest {
  quoteId: string; sessionId: string; sceneId: string; params?: Record<string, unknown>; seed?: number;
  contextRevision?: number;
}

export interface VideoLaunchResult { jobId?: string; errorCode?: string; error?: string; retry?: RetryQuote }

export type VideoJobStatus = 'queued' | 'running' | 'upscaling' | 'downloading' | 'completed' | 'failed' | 'cancelled';

export interface VideoJob {
  jobId: string;
  scopeKey: string;
  status: VideoJobStatus;
  provider: string;
  model: string;
  count: number;
  variants: number[];
  cost?: VideoCost;
  outcome?: string;
  charged?: boolean;
  error?: string;
  queuePosition?: number;
  etaSeconds?: number;
  createdAt: string;
  chatSessionId?: string;
  sceneId?: string;
  initiator: VideoInitiator;
  license: string;
  // Время увеличения «Макс» local H3, пока идёт съёмка («следом · ~15 мин»)
  upscaleEtaSeconds?: number;
  // Снимок очереди GPU ComfyUI (шаг 30): локальные задачи; null — ключ не пишется
  gpu?: LocalGpuQueueInfo | null;
}

// ── Фильм (блок 2) ──

export type FilmCutType = 'butt' | 'dissolve' | 'fade';

export interface FilmSceneSnapshot {
  text: string;
  frameA?: string;
  frameB?: string;
  provider?: string;
  model?: string;
  durationSec?: number;
}

export interface FilmItem { file: string; trim: [number, number]; scene?: FilmSceneSnapshot }
export interface FilmCut { type: FilmCutType; sec: number }
export interface FilmMusic { file: string; volume: number; fadeOut: number }
export interface FilmBuild { file: string; sourceHash: string; at: string }

export interface FilmDocument {
  schema: number;
  aspect: string;
  items: FilmItem[];
  cuts: FilmCut[];
  music?: FilmMusic;
  builds: FilmBuild[];
}

export interface FilmSummary { path: string; name: string; itemCount: number; durationSec: number; stale: boolean; valid: boolean }

export interface FilmSpent { usd: number; credits: number; gpuSeconds: number }

// «✦ Claude» (claude), «● обновлена» (updated), «переснять» (stale)
export interface FilmItemMark { index: number; claude: boolean; updated: boolean; stale: boolean; formatMismatch?: boolean }

export type FilmBuildState = 'waiting' | 'running' | 'done' | 'failed' | 'cancelled';

export interface FilmBuildStatus { state: FilmBuildState; progress: number; file?: string; error?: string; startedAt?: string }

export interface FilmState {
  path: string;
  revision: string;
  document: FilmDocument;
  spent: FilmSpent;
  marks: FilmItemMark[];
  build?: FilmBuildStatus;
  // Фильм изменён после последней сборки (или не собирался, а строки есть) — признак сервера, тот же, что у списка
  stale?: boolean;
}

export type FilmPatchOp =
  | { op: 'add'; file: string; index?: number; scene?: FilmSceneSnapshot }
  | { op: 'remove'; index: number }
  | { op: 'move'; from: number; to: number }
  | { op: 'cut'; index: number; cutType: FilmCutType; sec?: number }
  | { op: 'trim'; index: number; trim: [number, number] }
  | { op: 'music'; music: FilmMusic | null };

export interface FilmPatch { expectedRevision: string; ops: FilmPatchOp[] }

// Длина заготовки музыки: durationSec — длина фильма, actualDurationSec — что придёт на самом деле (модели музыки
// не короче minDurationSec); durationNote — причина расхождения; styleText — стиль по текстам сцен
export interface FilmMusicDraft {
  threadId: string;
  durationSec?: number;
  minDurationSec?: number;
  actualDurationSec?: number;
  durationNote?: string | null;
  styleText?: string | null;
}

export interface SaveSceneRequest { sessionId: string; sceneId: string; versionId?: string; folder?: string; filmPath?: string; fileName?: string }
export interface SaveSceneResult { path: string; framePaths: string[]; addedToFilm: boolean }

// ── События SignalR (Contracts/VideoEditorEvents.cs); базовый sessionId — чат события ──

interface VideoEventBase { sessionId: string; scopeKey: string }

export interface VideoThreadChangedEvent extends VideoEventBase { type: 'video_thread_changed'; revision: number; state: VideoThreadsState }
export interface VideoFilmChangedEvent extends VideoEventBase { type: 'video_film_changed'; path: string; state: FilmState }
export interface VideoProgressEvent extends VideoEventBase {
  type: 'video_edit_progress';
  jobId: string;
  sceneId: string;
  // upscaling — вторая тяжёлая задача GPU: увеличение «Макс» local H3 после съёмки, свои etaSeconds и percent
  stage: 'queued' | 'running' | 'upscaling' | 'downloading';
  queuePosition?: number;
  etaSeconds?: number;
  // Во время съёмки того же запуска: сколько займёт увеличение следом
  upscaleEtaSeconds?: number;
  // Доля готовности варианта 0..1 от поставщика; нет поля — клиент считает по времени
  percent?: number;
  variant: number;
  count: number;
  initiator: VideoInitiator;
  // Снимок очереди GPU ComfyUI (шаг 30): локальные задачи; null — ключ не пишется
  gpu?: LocalGpuQueueInfo | null;
}
export interface VideoCompletedEvent extends VideoEventBase {
  type: 'video_edit_completed';
  jobId: string;
  sceneId: string;
  variants: number[];
  cost?: VideoCost;
  error?: string;
  initiator: VideoInitiator;
}
export interface VideoFailedEvent extends VideoEventBase {
  type: 'video_edit_failed';
  jobId: string;
  sceneId: string;
  charged?: boolean;
  error?: string;
  retryQuote?: RetryQuote;
  initiator: VideoInitiator;
}

export interface VideoPrefsChangedEvent { type: 'video_prefs_changed'; scopeKey: string; prefs: VideoPrefs }

export type VideoEvent =
  | VideoPrefsChangedEvent | VideoThreadChangedEvent | VideoFilmChangedEvent | VideoProgressEvent | VideoCompletedEvent | VideoFailedEvent;

export const VIDEO_EVENTS: ReadonlySet<string> = new Set([
  'video_thread_changed', 'video_film_changed', 'video_prefs_changed', 'video_edit_progress', 'video_edit_completed', 'video_edit_failed',
]);

// ── Коды ошибок (VideoEditorErrors) ──

export const ERR = {
  nameTaken: 'name_taken',
  revisionConflict: 'revision_conflict',
  dspUnavailable: 'dsp_unavailable',
  // Личная область: папку «Личного» создать нельзя (нет домашней папки, нет места)
  personalFolderUnavailable: 'personal_scope_no_films',
  projectLocal: 'project_local_unsupported',
  outsideFolders: 'outside_allowed_folders',
  filmInvalid: 'film_invalid',
  filmSchema: 'film_schema_unsupported',
  providerUnavailable: 'provider_unavailable',
  quoteNotFound: 'quote_not_found',
  tooManyJobs: 'too_many_jobs',
  heavyBusy: 'heavy_busy',
  frameUnavailable: 'frame_unavailable',
  filmFormatLocked: 'film_format_locked',
  upscaleRetryUnavailable: 'upscale_retry_unavailable',
} as const;

// recordType карточек ленты (module_record, module «videoeditor»)
export const RECORD = {
  scene: 'video_scene',
  launchVersions: 'video_launch_versions',
  saved: 'video_saved',
  filmBuilt: 'video_film_built',
  note: 'video_note',
} as const;

// ── Подрезка кадров A/B (dryRun) ──

export interface VideoFramesPreviewRequest { sessionId: string; sceneId: string; aspect?: string; anchor?: FrameAnchor }
export interface VideoFramePreview {
  sourceWidth: number; sourceHeight: number; sourceAspect: string; cropped: boolean;
  resultWidth: number; resultHeight: number; x: number; y: number; w: number; h: number;
}
export interface VideoFramesPreview { aspect: string; anchor: FrameAnchor; frameA?: VideoFramePreview; frameB?: VideoFramePreview }

// «Повторить увеличение»: новая задача `jobId` со стадией upscaling; прежняя версия 768p остаётся как была
export interface VideoUpscaleRetryResult { jobId: string; sourceVersionId: string }

// «Увеличить ×2/×4» версии (RelayVSR, local): варианты до запуска — время по замеру (нет числа — «не замерено»), размер результата
export interface VideoEnhanceOption { scale: 2 | 4; available: boolean; reason?: string; etaSeconds?: number; width?: number; height?: number }
export interface VideoEnhanceQuote { versionId: string; options: VideoEnhanceOption[] }
// 202: новая задача `jobId` со стадией upscaling; итог — новая версия с enhanceScale, исходная остаётся
export interface VideoEnhanceResult { jobId: string; sourceVersionId: string; scale: number; etaSeconds?: number }

// Тело 409 film_format_locked: замок держит сервер, «Всё равно» — повтор с force
export interface VideoFormatLocked { error: string; code: 'film_format_locked'; lockedBy: VideoFilmLock }

// ── Запросы ──

const json = <T>(url: string, body: unknown, method = 'POST', timeoutMs?: number) =>
  request<T>(url, { method, body: JSON.stringify(body), ...(timeoutMs ? { timeoutMs } : {}) });

const sceneUrl = (scope: string, sessionId: string, sceneId: string) =>
  `${chatBase(scope, sessionId)}/scenes/${encodeURIComponent(sceneId)}`;

const filmQuery = (path: string, sessionId: string) => new URLSearchParams({ path, sessionId });

const withToken = (url: string, extra: Record<string, string> = {}) => {
  const q = new URLSearchParams(extra);
  const token = readStoredToken();
  if (token) q.set('access_token', token);
  const qs = q.toString();
  return qs ? `${url}?${qs}` : url;
};

// scope — ключ области (videoScope), sessionId — чат: личной области он нужен в каждом маршруте
export const videoApi = {
  state: (scope: string, sessionId: string) =>
    request<VideoState>(`${chatBase(scope, sessionId)}/state`, { live: true }),
  catalog: (scope: string, sessionId: string | null) =>
    request<VideoCatalog>(`${videoBase(scope, sessionId)}/catalog`, { live: true }),
  prefs: (scope: string, sessionId: string | null) =>
    request<VideoPrefs>(`${videoBase(scope, sessionId)}/prefs`, { live: true }),
  putPrefs: (scope: string, sessionId: string | null, prefs: VideoPrefs) =>
    json<VideoPrefs>(`${videoBase(scope, sessionId)}/prefs`, prefs, 'PUT'),
  quote: (scope: string, sessionId: string | null, req: VideoQuoteRequest) =>
    json<VideoQuote>(`${videoBase(scope, sessionId)}/quote`, req, 'POST', 60_000),
  // 202 с jobId либо тело с errorCode и retry (409 provider_unavailable) — разбирает вызывающий
  startJob: (scope: string, sessionId: string | null, req: VideoLaunchRequest) =>
    json<VideoLaunchResult>(`${videoBase(scope, sessionId)}/jobs`, req, 'POST', 120_000),
  getJob: (scope: string, sessionId: string | null, jobId: string) =>
    request<VideoJob>(`${videoBase(scope, sessionId)}/jobs/${encodeURIComponent(jobId)}`, { live: true }),
  cancelJob: (scope: string, sessionId: string | null, jobId: string) =>
    request<VideoJob>(`${videoBase(scope, sessionId)}/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' }),

  scenes: (scope: string, sessionId: string) =>
    request<VideoThreadsState>(`${chatBase(scope, sessionId)}/scenes`, { live: true }),
  addScene: (scope: string, sessionId: string, body: { folder?: string; settings?: VideoSceneSettings; name?: string; revision: number }) =>
    json<VideoThreadsState>(`${chatBase(scope, sessionId)}/scenes`, body),
  focus: (scope: string, sessionId: string, focus: VideoFocus, revision: number) =>
    json<VideoThreadsState>(`${chatBase(scope, sessionId)}/scenes/focus`, { focus, revision }, 'PUT'),
  removeScene: (scope: string, sessionId: string, sceneId: string, revision: number) =>
    request<VideoThreadsState>(`${sceneUrl(scope, sessionId, sceneId)}?revision=${revision}`, { method: 'DELETE' }),
  // force — «Всё равно 9:16»: замок формата фильма снимается для этого запроса
  settings: (scope: string, sessionId: string, sceneId: string, settings: VideoSceneSettings, revision: number, force?: boolean) =>
    json<VideoThreadsState>(`${sceneUrl(scope, sessionId, sceneId)}/settings`, { settings, revision, ...(force ? { force: true } : {}) }, 'PUT'),
  // dryRun подрезки кадров A/B: тот же расчёт, что у съёмки, ничего не пишет и не тратит
  framesPreview: (scope: string, sessionId: string, req: VideoFramesPreviewRequest) =>
    json<VideoFramesPreview>(`${videoBase(scope, sessionId)}/frames/preview`, req),
  // Повторить увеличение версии с upscaleError (ADR-022): 202 с новым jobId; 409 upscale_retry_unavailable — переснимите сцену
  retryUpscale: (scope: string, sessionId: string, sceneId: string, versionId: string) =>
    json<VideoUpscaleRetryResult>(`${sceneUrl(scope, sessionId, sceneId)}/versions/${encodeURIComponent(versionId)}/upscale`, {}),
  // «Увеличить ×2/×4»: GET — варианты и время до запуска, POST — запуск (202 с jobId; отказы 400/409/429 с текстом в теле)
  enhanceQuote: (scope: string, sessionId: string, sceneId: string, versionId: string) =>
    request<VideoEnhanceQuote>(`${sceneUrl(scope, sessionId, sceneId)}/versions/${encodeURIComponent(versionId)}/enhance`),
  enhance: (scope: string, sessionId: string, sceneId: string, versionId: string, scale: 2 | 4) =>
    json<VideoEnhanceResult>(`${sceneUrl(scope, sessionId, sceneId)}/versions/${encodeURIComponent(versionId)}/enhance`, { scale }),
  // Отменить только увеличение «Макс» local H3: съёмка 768p остаётся версией с пометкой
  cancelUpscale: (scope: string, sessionId: string | null, jobId: string) =>
    request<VideoJob>(`${videoBase(scope, sessionId)}/jobs/${encodeURIComponent(jobId)}/upscale`, { method: 'DELETE' }),
  current: (scope: string, sessionId: string, sceneId: string, versionId: string, revision: number) =>
    json<VideoThreadsState>(`${sceneUrl(scope, sessionId, sceneId)}/current`, { versionId, revision }, 'PUT'),
  // URL клипа для <video src>: токен через ?access_token=, тег заголовков не шлёт
  versionFileUrl: (scope: string, sessionId: string, sceneId: string, versionId: string, download = false) =>
    withToken(`/api${sceneUrl(scope, sessionId, sceneId)}/versions/${encodeURIComponent(versionId)}/file`, download ? { download: 'true' } : {}),
  // Сохранить в проект; у личного чата — в «Личное»: без filmPath/folder плоский клип Personal/video/,
  // с filmPath или folder = video/<фильм> — в фильм (ADR-040 Ф2-3/Ф2-6)
  save: (scope: string, sessionId: string, sceneId: string, req: Omit<SaveSceneRequest, 'sessionId' | 'sceneId'>) =>
    json<SaveSceneResult>(`${sceneUrl(scope, sessionId, sceneId)}/save`, { ...req, sessionId, sceneId }),

  // Фильмы: проект — ручки проекта (FilmController), личный чат — те же ручки на чате (PersonalFilmController).
  // У личного чата без «Личного» список пуст (200), состояние/правка/сборка — 404 file_not_found, статус сборки — 404 job_not_found
  films: (scope: string, sessionId: string) =>
    request<FilmSummary[]>(`${videoBase(scope, sessionId)}/films`, { live: true }),
  filmState: (scope: string, sessionId: string, path: string) =>
    request<FilmState>(`${videoBase(scope, sessionId)}/films/state?${new URLSearchParams({ path })}`, { live: true }),
  // sessionId в query — чат-вызыватель: без него бэкенд не пишет строку ленты у человека
  patchFilm: (scope: string, sessionId: string, path: string, patch: FilmPatch) =>
    json<FilmState>(`${videoBase(scope, sessionId)}/films?${filmQuery(path, sessionId)}`, patch, 'PATCH'),
  // contextRevision — сборка по ревизии контекста: основной объект обязан быть этим фильмом (409 context_changed)
  buildFilm: (scope: string, sessionId: string, path: string, contextRevision?: number) => {
    const q = filmQuery(path, sessionId);
    if (contextRevision !== undefined) q.set('contextRevision', String(contextRevision));
    return json<FilmBuildStatus>(`${videoBase(scope, sessionId)}/films/build?${q}`, {});
  },
  buildStatus: (scope: string, sessionId: string, path: string) =>
    request<FilmBuildStatus>(`${videoBase(scope, sessionId)}/films/build?${filmQuery(path, sessionId)}`, { live: true }),
  cancelBuild: (scope: string, sessionId: string, path: string) =>
    request<FilmBuildStatus>(`${videoBase(scope, sessionId)}/films/build?${filmQuery(path, sessionId)}`, { method: 'DELETE' }),
  // Загрузка кадра «С компьютера» в личном чате: файл ложится в рабочую папку чата, ответ — FrameRef
  uploadFrame: (sessionId: string, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return request<FrameRef>(`${videoBase(PERSONAL_SCOPE, sessionId)}/frames/upload`, { method: 'POST', body: form, timeoutMs: 120_000 });
  },
  // «Новый фильм»: пустой .film, занятое имя — 409 name_taken. У личной области создаёт папку «Личного»
  createFilm: (scope: string, sessionId: string, path: string, aspect?: string) =>
    json<FilmState>(`${videoBase(scope, sessionId)}/films`, { path, ...(aspect ? { aspect } : {}) }),
  // Превью кадра личного чата: байты из рабочей папки (путь кадра — frames/<id>.<ext>)
  frameFileUrl: (sessionId: string, path: string) =>
    withToken(`/api${videoBase(PERSONAL_SCOPE, sessionId)}/frames/${encodeURIComponent(path.replace(/^frames\//, ''))}`),
  // «Сочинить под фильм…»: сервер заводит черновик звука в чате и ждёт его первую версию — она встанет
  // музыкой фильма сама (FilmMusicComposer), и при запуске человеком, и агентом
  composeMusic: (scope: string, sessionId: string, path: string) =>
    json<FilmMusicDraft>(`${videoBase(scope, sessionId)}/films/music?${new URLSearchParams({ path })}`, { sessionId }),

  subscribe: (handler: (e: VideoEvent) => void) => onMessage(msg => {
    const m = msg as unknown as { type?: string };
    if (m.type && VIDEO_EVENTS.has(m.type)) handler(m as unknown as VideoEvent);
  }),
};

// ── Разбор ошибок ──

interface ApiErr { status?: unknown; message?: unknown; body?: { code?: unknown; error?: unknown; state?: unknown; retry?: unknown; suggestion?: unknown } }

export const errorCode = (e: unknown): string | null => {
  const c = (e as ApiErr | null)?.body?.code;
  return typeof c === 'string' ? c : null;
};

// Актуальное состояние нитей из тела 409 revision_conflict — перечитывать не нужно
export function conflictState(e: unknown): VideoThreadsState | null {
  const err = e as ApiErr | null;
  if (err?.status !== 409) return null;
  const st = err.body?.state as VideoThreadsState | undefined;
  return st && Array.isArray(st.scenes) ? st : null;
}

// 409 revision_conflict у фильма: ревизия файла устарела, в теле — свежий FilmState (если сервер его приложил)
export function filmConflict(e: unknown): { state: FilmState | null } | null {
  const err = e as ApiErr | null;
  if (err?.status !== 409 || errorCode(e) !== ERR.revisionConflict) return null;
  const st = err.body?.state as FilmState | undefined;
  return { state: st && st.document ? st : null };
}

// Сосед при отказе поставщика (409 provider_unavailable): кнопка «Повторить через …»
export function retryOf(e: unknown): RetryQuote | null {
  const r = (e as ApiErr | null)?.body?.retry as RetryQuote | undefined;
  return r && r.quote && typeof r.quote.quoteId === 'string' ? r : null;
}

// Тело 409 film_format_locked: замок формата фильма
export function filmLocked(e: unknown): VideoFormatLocked | null {
  const err = e as ApiErr | null;
  if (err?.status !== 409 || errorCode(e) !== ERR.filmFormatLocked) return null;
  const b = err.body as Partial<VideoFormatLocked> | undefined;
  return b?.lockedBy ? { error: typeof b.error === 'string' ? b.error : '', code: 'film_format_locked', lockedBy: b.lockedBy } : null;
}

// Отказ «Повторить увеличение» понятным текстом по статусу и коду: 409 — тикет съёмки погас, 429 — GPU занята,
// 400 — причина из тела; остальное — общий текст
export function upscaleRetryError(e: unknown): string {
  const err = e as ApiErr | null;
  if (err?.status === 409 && errorCode(e) === ERR.upscaleRetryUnavailable) return 'Повторить увеличение уже нельзя — переснимите сцену';
  if (err?.status === 429) return 'Видеокарта занята';
  if (err?.status === 400 && typeof err.body?.error === 'string' && err.body.error) return err.body.error;
  return 'Не удалось повторить увеличение';
}

export const errorText = (e: unknown, fallback = 'Не удалось'): string => {
  const err = e as ApiErr | null;
  if (typeof err?.body?.error === 'string') return err.body.error;
  return typeof err?.message === 'string' && err.message ? err.message : fallback;
};

// Свободное имя из тела 409 name_taken
export function nameTakenSuggestion(e: unknown): string | null {
  const err = e as ApiErr | null;
  if (err?.status !== 409 || err.body?.code !== ERR.nameTaken) return null;
  return typeof err.body.suggestion === 'string' && err.body.suggestion ? err.body.suggestion : null;
}

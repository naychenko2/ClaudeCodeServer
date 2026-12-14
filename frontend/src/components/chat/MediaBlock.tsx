import { useState, useRef, useContext, useEffect } from 'react';
import { getExplorerCreateInDir } from '../FileExplorer';
import { api } from '../../lib/api';
import { C, FONT, R, SHADOW, SP } from '../../lib/design';
import { getEffectiveTheme } from '../../lib/themeMode';
import { useIsMobile } from '../../lib/breakpoints';
import { IMAGE_HASH_PREFIX } from '../../lib/tabStack';
import { beginSelfNav } from '../../lib/selfNav';
import { Download, Eye, Save } from 'lucide-react';
import { ICON_SIZE, ICON_STROKE } from '../ui/icons';
import { ImageLightbox, Modal, ModalActions } from '../ui';
import { proxyUrl } from './MarkdownContent';
import { ChatProjectContext, ChatSessionContext } from './contexts';
import { fmtCredits } from './glifStats';
import { NO_AUTOFILL } from '../../lib/noAutofill';
import { readStoredToken } from '../../lib/offline';
import { canWriteContent } from '../../features/projects/members/contentRights';
import { personalFilesId, personalFilesProject } from '../../features/files/personalFiles';

export function mediaLabel(items: MediaItem[]): string {
  const imgCount = items.filter(m => m.kind === 'image').length;
  const vidCount = items.filter(m => m.kind === 'video').length;
  const fmt = (n: number, one: string, few: string, many: string) =>
    n === 1 ? `1 ${one}` : n < 5 ? `${n} ${few}` : `${n} ${many}`;
  const parts = [];
  if (vidCount > 0) parts.push(fmt(vidCount, 'видео', 'видео', 'видео'));
  if (imgCount > 0) parts.push(fmt(imgCount, 'изображение', 'изображения', 'изображений'));
  return parts.join(' + ');
}


export type MediaItem =
  | { kind: 'image'; url: string; width?: number; height?: number; fileName?: string }
  | { kind: 'video'; url: string; width?: number; height?: number; duration?: number; fileName?: string }
  | { kind: 'audio'; url: string; duration?: number; fileName?: string };

// Домены glif-медиа (подтверждены живым токеном; синхронно с AllowedHosts бэкенд-прокси):
// медиа без типа с них считаем изображением (как fal.media). res.cloudinary.com — их CDN
// для части выдачи. glif.app/glif.xyz здесь нет: там страницы, а не медиа-файлы.
const GLIF_HOSTS = ['glifusercontent.com', 'res.cloudinary.com'];
// Специфичные для glif хосты — по ним определяем источник генерации (cloudinary —
// общий CDN, для детекта источника не используем, только для классификации типа)
const GLIF_SPECIFIC_HOSTS = ['glifusercontent.com'];

function hostMatches(url: string, hosts: string[]): boolean {
  try {
    const h = new URL(url).hostname;
    return hosts.some(x => h === x || h.endsWith('.' + x));
  } catch { return false; }
}

// Медиа локальных моделей (MCP local-media) лежат в самом проекте и отдаются same-origin
// эндпоинтом стриминга файлов. Единственная форма относительного URL, которую принимаем:
// строгий префикс `/api/projects/{id}/files/stream?path=`; id — без `/` и `.`, чтобы
// `..`/`//` не увели путь за пределы эндпоинта. Через /api/proxy их не гоняем: localhost
// в прокси = SSRF.
const LOCAL_STREAM_RE = /^\/api\/projects\/[A-Za-z0-9_-]+\/files\/stream\?path=[^\s"'<>#]+$/;

export function isLocalStreamUrl(url: string): boolean {
  return LOCAL_STREAM_RE.test(url);
}

// Имя файла из параметра path локального URL (для «Скачать» и подписи)
function localFileName(url: string): string | undefined {
  const path = new URLSearchParams(url.slice(url.indexOf('?') + 1)).get('path');
  return path?.split('/').pop() || undefined;
}

// src медиа: локальные — напрямую с access_token (как ChatImage), внешние — через прокси
export function mediaSrc(url: string): string {
  if (!isLocalStreamUrl(url)) return proxyUrl(url);
  const token = readStoredToken();
  return token ? `${url}&access_token=${encodeURIComponent(token)}` : url;
}

// «Сохранить в Личное» (Ф-8, вердикт Р-Ф-8): бэк принимает только пути, начинающиеся
// с медиальной папки (PersonalFilesController.MediaKindOf: первый сегмент images|audio|video,
// PersonalMediaFolders.Resolve отсекает '.'/'..'). Панель «Файлы» может быть закрыта
// (стора нет — '') или открыта в не-медиальной папке: такой путь бэк отвергает
// invalid_path. Значит для личной записи медиальная папка типа медиа — предложение,
// когда папка панели не медиальная; диалог показывает ровно то, что уйдёт в запрос.
const PERSONAL_MEDIA_KIND_DIR: Record<'image' | 'video' | 'audio', 'images' | 'video' | 'audio'> = {
  image: 'images', video: 'video', audio: 'audio',
};

// Чистая функция предложения папки (экспортирована для теста, как mediaLabel/isLocalStreamUrl
// выше): папка панели используется только если она медиальная (с вложенностью), иначе —
// медиальная папка типа медиа
export function personalSaveDir(kind: MediaItem['kind'], explorerDir: string): string {
  const dir = explorerDir.replace(/\\/g, '/');
  const first = dir.split('/')[0];
  const isMediaDir = first === 'images' || first === 'audio' || first === 'video';
  return isMediaDir ? dir : PERSONAL_MEDIA_KIND_DIR[kind];
}

// JSON из результатов MCP-инструментов (fal/glif): форма заранее неизвестна и
// не описывается контрактом, поэтому обходим её с проверками на каждом шаге
// (unknown-глубь вместо any).
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

// Значение — JSON-объект (не массив и не примитив)?
function asObj(v: Json | undefined): { [key: string]: Json } | null {
  return v != null && typeof v === 'object' && !Array.isArray(v) ? v : null;
}

// Строка, если значение — строка; иначе пустая строка
function str(v: Json | undefined): string {
  return typeof v === 'string' ? v : '';
}

export function classifyUrl(item: Json | undefined): 'image' | 'video' | 'audio' | null {
  const obj = asObj(item);
  if (!obj) return null;
  const url = obj.url ?? obj.uri ?? obj.result_url;
  if (typeof url !== 'string') return null;
  // Явный тип элемента: glif assets — type:"image"|"video"|"audio",
  // glif view_media media[] — kind с теми же значениями
  const t: string = typeof obj.type === 'string' ? obj.type
    : typeof obj.kind === 'string' && ['image', 'video', 'audio'].includes(obj.kind) ? obj.kind
    : '';
  if (t === 'video') return 'video';
  if (t === 'audio') return 'audio';
  if (t === 'image') return 'image';
  // MIME: fal — content_type; glif (MCP resource_link / assets) — mimeType/contentType;
  // запасной вариант — формат файла (glif assets: metadata.format = "png"/"mp4"/…)
  const ct = str(obj.content_type ?? obj.mimeType ?? obj.contentType);
  const metaFmt = asObj(obj.metadata)?.format;
  const fmt = typeof metaFmt === 'string' ? `.${metaFmt.toLowerCase()}` : '';
  if (ct.startsWith('video/') || /\.(mp4|webm|mov|avi|mkv)(\?|$)/i.test(url) || /\.(mp4|webm|mov|avi|mkv)$/.test(fmt)) return 'video';
  if (ct.startsWith('audio/') || /\.(mp3|wav|ogg|flac|aac|m4a|opus|weba)(\?|$)/i.test(url) || /\.(mp3|wav|ogg|flac|aac|m4a|opus|weba)$/.test(fmt)) return 'audio';
  if (ct.startsWith('image/') || /\.(png|jpg|jpeg|gif|webp|svg|avif)(\?|$)/i.test(url) || /\.(png|jpg|jpeg|gif|webp|svg|avif)$/.test(fmt)) return 'image';
  // fal.media без content_type — по умолчанию изображение (совместимость)
  if (url.includes('fal.media') || url.includes('fal.run')) return 'image';
  // glif-хост без mimeType — тоже изображение
  if (hostMatches(url, GLIF_HOSTS)) return 'image';
  return null;
}

// Маркерная строка сплющенного CLI tool_result: `[Resource link: name] <url>`.
// Боевой формат: CLI плющит content-блоки resource_link в текст, JSON-хвост идёт следом —
// целиком такая строка не JSON, поэтому маркеры вытаскиваем regex'ом независимо от JSON.
const RESOURCE_LINK_RE = /\[Resource link:\s*([^\]]+)\]\s*(https?:\/\/\S+)/g;

// Голый URL в свободном тексте (Higgsfield job_status: ссылка — не в JSON и не маркером,
// а строкой в тексте). Стопим на пробел/кавычки/скобки, чтобы markdown-`](url)` не
// захватил закрывающую скобку.
const BARE_URL_RE = /https?:\/\/[^\s"'<>()]+/g;

// Хосты, которые кладут готовую ссылку на медиа СТРОКОЙ в свободный текст tool-результата
// (не в JSON, не маркером). Пока — только Higgsfield: точный distribution его CDN
// (не суффикс cloudfront.net, чтобы не стать открытым на чужой контент). fal/glif/cloudinary
// сюда НЕ входят: их URL живёт в JSON/маркерах, и именно там фильтруются входные референсы
// (source=uploaded, glifchat-image-input-production) — голым {url} этот контекст теряется
// и входная картинка «оживала» дублем.
const BARE_TEXT_MEDIA_HOSTS = ['d8j0ntlcm91z4.cloudfront.net'];

// Толерантный разбор результата: целиком JSON — отлично; нет — пробуем хвост от первой
// фигурной скобки до последней (сплющенный боевой формат «мусор + {json}»).
// На мусоре не падаем — вернём undefined, медиа из маркеров всё равно покажутся.
// JSON.parse по определению даёт JSON — каст к Json и есть проверка на границе.
function parseLoose(text: string): Json | undefined {
  try { return JSON.parse(text) as Json; } catch { /* не чистый JSON */ }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try { return JSON.parse(text.slice(start, end + 1)) as Json; } catch { return undefined; }
}

// Извлекает изображения, видео и аудио из результата MCP-инструмента.
// Форматы: fal-ai (массивы images/videos/audio_files в корне/result/data/output,
// одиночные video/audio) и glif (MCP-блоки resource_link/resource в content, assets из
// get_project, media[] из view_media, JSON внутри text-блоков, маркерные строки
// `[Resource link: …] url` сплющенного CLI). Один и тот же файл, пришедший разными
// путями (маркер + media[] + assets), показывается один раз — дедуп по URL.
// Входные референсы пользователя (source="uploaded", glifchat-image-input-production
// в пути) — не результат генерации, не показываем.
export function extractMediaFromResult(result: string): MediaItem[] {
  const items: MediaItem[] = [];

  const push = (item: Json | undefined) => {
    const obj = asObj(item);
    if (!obj) return;
    const url = obj.url ?? obj.uri ?? obj.result_url;
    if (typeof url !== 'string') return;
    // Только абсолютные http(s) и строгий локальный stream-URL — никаких иных относительных
    const isStream = isLocalStreamUrl(url);
    if (!isStream && !/^https?:\/\//i.test(url)) return;
    // Входные изображения пользователя (uploaded) — не выход генерации
    if (obj.source === 'uploaded' || url.includes('glifchat-image-input-production')) return;
    const kind = classifyUrl(obj);
    if (!kind) return;
    if (items.some(m => m.url === url)) return;
    const fileNameRaw = obj.file_name ?? obj.fileName ?? obj.filename ?? obj.name ?? obj.title;
    const fileName = typeof fileNameRaw === 'string' ? fileNameRaw : isStream ? localFileName(url) : undefined;
    // Размеры: fal кладёт в корень элемента, glif assets — в metadata.{width,height};
    // в view_media media[] размеров нет — блок рендерится без них, это ок
    const meta = asObj(obj.metadata);
    const widthRaw = obj.width ?? meta?.width;
    const heightRaw = obj.height ?? meta?.height;
    const width = typeof widthRaw === 'number' ? widthRaw : undefined;
    const height = typeof heightRaw === 'number' ? heightRaw : undefined;
    const duration = typeof obj.duration === 'number' ? obj.duration : undefined;
    if (kind === 'audio') items.push({ kind: 'audio', url, duration, fileName });
    else items.push({ kind, url, width, height, fileName, ...(kind === 'video' ? { duration } : {}) } as MediaItem);
  };

  const scan = (value: Json, depth: number) => {
    if (!value || typeof value !== 'object' || depth > 3) return;
    if (Array.isArray(value)) {
      // Массив MCP-блоков контента (glif): resource_link / resource
      for (const b of value) {
        const block = asObj(b);
        if (!block) continue;
        if (block.type === 'resource_link') push(block);
        else if (block.type === 'resource') push(block.resource);
      }
      return;
    }
    // Массивы медиа (fal + glif assets + glif view_media media[] + higgsfield jobs/results)
    for (const arr of [value.images, value.videos, value.audio_files, value.audios, value.assets, value.media, value.jobs, value.results]) {
      if (Array.isArray(arr)) for (const item of arr) push(item);
    }
    // Задания со вложенными медиа: local_jobs_wait кладёт images/videos внутрь jobs[i],
    // у самого задания url нет (у Higgsfield он прямо в элементе — его взял push выше)
    for (const arr of [value.jobs, value.results]) {
      if (Array.isArray(arr)) for (const item of arr) scan(item, depth + 1);
    }
    // Одиночные объекты
    for (const key of ['video', 'audio', 'audio_file', 'image'] as const) push(value[key]);
    // MCP CallToolResult: content-блоки; text-блоки могут нести JSON (glif-хвосты)
    if (Array.isArray(value.content)) {
      scan(value.content, depth + 1);
      for (const b of value.content) {
        const block = asObj(b);
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trimStart().startsWith('{')) {
          try { scan(JSON.parse(block.text) as Json, depth + 1); } catch { /* обычный текст */ }
        }
      }
    }
    for (const key of ['result', 'data', 'output', 'project', 'structuredContent'] as const) scan(value[key], depth + 1);
  };

  // 1. Маркерные строки боевого формата — независимо от того, парсится ли JSON-хвост
  for (const m of result.matchAll(RESOURCE_LINK_RE)) {
    push({ name: m[1].trim(), url: m[2] });
  }
  // 2. JSON целиком или хвостом — fal-формат и glif structuredContent
  const parsed = parseLoose(result);
  if (parsed) scan(parsed, 0);

  // 3. Голые URL в свободном тексте — строго по белому списку хостов, не «любым ссылкам»:
  //    иначе в ленте рисовалось бы всё, что случайно попало в текст. Higgsfield job_status
  //    отдаёт готовую ссылку строкой (не в JSON), fal/glif сюда не попадают — у них URL в
  //    JSON. Тип — classifyUrl по расширению; дедуп по URL в push: повторный опрос задания
  //    не нарисует картинку дважды. Проход идёт ПОСЛЕДНИМ: JSON-версия с метаданными
  //    (width/height) выигрывает, голый URL лишь дополняет то, что JSON не дал.
  for (const m of result.matchAll(BARE_URL_RE)) {
    if (!hostMatches(m[0], BARE_TEXT_MEDIA_HOSTS)) continue;
    push({ url: m[0] });
  }

  return items;
}

// local — медиа локальных моделей (MCP local-media), лежат в проекте
export type MediaSource = 'fal' | 'glif' | 'higgsfield' | 'local';

export interface MediaMeta {
  model?: string;
  inferenceTime?: number;
  // Источник генерации: fal (request_id/endpoint_id) или glif (_meta.glif, project_id+job_id,
  // медиа с glif-хоста). В футере метку показываем только для glif — рендер fal не меняется.
  source?: MediaSource;
  outputType?: string;
  // jobId генерации glif — ключ сопоставления с glif_cost (кредиты с backend, GlifCostContext)
  jobId?: string;
  // Стоимость, если доехала в самом tool_result (glif _meta.billing telemetry).
  // Точная стоимость fal берётся отдельно — с backend (см. FalCostContext).
  costUsd?: number;
}

// Поля _meta.glif, в которых billing telemetry несёт сумму. Только точные имена —
// спекулятивные (cost/total/price/…) убраны: чужое одноимённое поле давало фантомную цену.
// Нет поля → нет цены (для glif «считается…» не показываем).
const BILLING_COST_KEYS = ['costUsd', 'cost_usd'];

function findGlifBillingCost(glif: { [key: string]: Json } | null | undefined): number | undefined {
  if (!glif) return undefined;
  for (const bag of [asObj(glif.billing), asObj(glif.billingTelemetry), asObj(glif.billing_telemetry), asObj(glif.telemetry), glif]) {
    if (!bag) continue;
    for (const k of BILLING_COST_KEYS) {
      const v = Number(bag[k]);
      if (Number.isFinite(v) && v > 0) return v;
    }
  }
  return undefined;
}

// Признаки glif-результата: _meta.glif / meta.glif; пара project_id+job_id (get_job_status)
// или camelCase projectId (боевой view_media — без job_id) в корне / structuredContent /
// JSON-хвосте text-блока; outputType вида media_*; либо медиа с glif-хоста
function detectGlif(parsed: Json | undefined, media: MediaItem[]): { glifMeta?: { [key: string]: Json }; isGlif: boolean; outputType?: string } {
  // JSON не разобрался (битый хвост) — источник всё равно определяем по хостам медиа
  if (!parsed || typeof parsed !== 'object')
    return { isGlif: media.some(m => hostMatches(m.url, GLIF_SPECIFIC_HOSTS)) };
  const root = Array.isArray(parsed) ? null : parsed;
  const glifMeta = asObj(asObj(root?._meta)?.glif) ?? asObj(asObj(root?.meta)?.glif);
  if (glifMeta) return { glifMeta, isGlif: true };
  // Кандидатные объекты: сам результат и его structuredContent (хвост view_media)
  const bags = [root, asObj(root?.structuredContent), asObj(root?.result)];
  const isGlifBag = (o: { [key: string]: Json } | null) =>
    typeof o?.projectId === 'string' || // camelCase без job_id — боевой view_media
    (typeof o?.project_id === 'string' && typeof o?.job_id === 'string') ||
    (typeof o?.outputType === 'string' && o.outputType.startsWith('media_'));
  for (const bag of bags) {
    if (bag && isGlifBag(bag)) return { isGlif: true, outputType: typeof bag.outputType === 'string' ? bag.outputType : undefined };
  }
  const blocks: Json[] = Array.isArray(parsed) ? parsed
    : root && Array.isArray(root.content) ? root.content
    : [];
  for (const b of blocks) {
    const block = asObj(b);
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trimStart().startsWith('{')) {
      try { if (isGlifBag(asObj(JSON.parse(block.text) as Json))) return { isGlif: true }; } catch { /* не JSON */ }
    }
  }
  if (media.some(m => hostMatches(m.url, GLIF_SPECIFIC_HOSTS))) return { isGlif: true };
  return { isGlif: false };
}

// Извлекает метаданные генерации (источник, модель, время, стоимость из JSON) из
// результата MCP-инструмента. media — уже извлечённые элементы (extractMediaFromResult),
// чтобы не парсить результат дважды; без него посчитаются внутри.
export function extractMediaMeta(result: string, media?: MediaItem[]): MediaMeta {
  try {
    const parsed = parseLoose(result);
    const root = asObj(parsed);
    // Имя модели: endpoint_id → короткое имя после / (fal); higgsfield: model в jobs[]/results[]
    const endpointId = typeof root?.endpoint_id === 'string' ? root.endpoint_id : undefined;
    const hfArrays: Json[][] = [root?.jobs, root?.results].filter((v): v is Json[] => Array.isArray(v));
    const hfModel: string | undefined = hfArrays
      .flat()
      .map(j => { const o = asObj(j); return o?.model; })
      .find((v): v is string => typeof v === 'string');
    const model = endpointId ? endpointId.split('/').pop() : hfModel;
    // Время генерации: ищем в нескольких местах
    const r = asObj(root?.result) ?? root;
    const inferenceTimeRaw =
      asObj(r?.timings)?.inference ??
      asObj(r?.metrics)?.inference_time ??
      asObj(root?.timings)?.inference ??
      asObj(root?.metrics)?.inference_time;

    const items = media ?? extractMediaFromResult(result);
    const { glifMeta, isGlif, outputType: bagOutputType } = detectGlif(parsed, items);
    // Higgsfield: host d8j0ntlcm91z4.cloudfront.net или jobs[]/results[] с result_url
    const isHiggsfield = items.some(m => hostMatches(m.url, ['d8j0ntlcm91z4.cloudfront.net']))
      || hfArrays.some(arr => arr.some(j => { const o = asObj(j); return o != null && typeof o.result_url === 'string'; }));
    // jobId glif-генерации: в _meta.glif или в одном из «мешков» результата (snake/camel)
    const jobId: string | undefined = [glifMeta, root, asObj(root?.structuredContent), asObj(root?.result)]
      .map(b => b?.jobId ?? b?.job_id)
      .find((v): v is string => typeof v === 'string');
    const source: MediaMeta['source'] = items.some(m => isLocalStreamUrl(m.url))
      ? 'local'
      : isGlif
      ? 'glif'
      : isHiggsfield
        ? 'higgsfield'
        : (root?.request_id || endpointId || items.some(m => m.url.includes('fal.media') || m.url.includes('fal.run')))
          ? 'fal'
          : undefined;
    const outputType = glifMeta?.outputType ?? glifMeta?.output_type ?? (isGlif ? bagOutputType ?? root?.outputType : undefined);

    return {
      model: model || undefined,
      inferenceTime: inferenceTimeRaw ? Number(inferenceTimeRaw) : undefined,
      source,
      outputType: typeof outputType === 'string' ? outputType : undefined,
      jobId: isGlif ? jobId : undefined,
      costUsd: findGlifBillingCost(glifMeta),
    };
  } catch {
    return {};
  }
}

// Один медиа-блок (изображение или видео).
// Футер: метаданные (размер, модель, время, цена) + кнопки «Скачать» и «В проект»
// (в личном чате без проекта — «Сохранить в Личное», Ф-8).
// Тач-устройства: тап по изображению открывает лайтбокс с навигацией назад.
export function MediaBlock({
  m,
  filename,
  model,
  inferenceTime,
  costUsd,
  costPending,
  credits,
  source,
  outputType,
  online = true,
}: {
  m: MediaItem;
  filename: string;
  model?: string;
  inferenceTime?: number;
  costUsd?: number;
  costPending?: boolean;
  // Списанные кредиты glif (с backend по jobId через GlifCostContext); нет — не показываем
  credits?: number;
  source?: MediaSource;
  outputType?: string;
  online?: boolean;
}) {
  const project = useContext(ChatProjectContext);
  const sessionId = useContext(ChatSessionContext);
  // Личный чат (Ф-8, требование Андрея 15.11): проекта нет, но есть личная область —
  // тот же псевдо-проект, что у панели «Файлы» личного чата (features/files/personalFiles.ts).
  // Им становится только чат без проекта: в проектном чате кнопка остаёт проектной
  const personalId = !project && sessionId ? personalFilesId(sessionId) : null;
  // Дверь 'file.saveFromUrl' (S2c-F4i): редактору и читателю не обещаем то, что бэк
  // откажет (на бэке save-from-url остаётся на Write). Кнопка — единственный вход
  // в диалог и doSave: закрытая прячет всю цепочку записи, а не только себя.
  // У личной области ролей нет: бэк отдаёт личный чат только его владельцу
  // (PersonalFilesController.TryChat) — дверь открыта тому же canWriteContent
  // по псевдо-проекту без myRole
  const canSaveFromUrl = !!project
    ? canWriteContent(project, 'file.saveFromUrl')
    : !!sessionId && canWriteContent(personalFilesProject(sessionId), 'file.saveFromUrl');
  // Адрес кнопки и диалога: id проекта или псевдо-id личных файлов чата
  const saveTarget = canSaveFromUrl ? (project ? project.id : personalId) : null;
  const [lightbox, setLightbox] = useState(false);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [saveDialog, setSaveDialog] = useState<{ baseName: string; ext: string } | null>(null);
  const [dlHov, setDlHov] = useState(false);
  const [saveHov, setSaveHov] = useState(false);
  // Ч6: мобильная раскладка — превью на ширину, действия целями 40, тап по картинке —
  // экраном без таббара (screens-chat.md «Картинка экраном»)
  const mobile = useIsMobile();

  // Определяем тач-устройство один раз при монтировании
  const isTouch = useRef(
    typeof window !== 'undefined' &&
    ('ontouchstart' in window || window.matchMedia('(pointer: coarse)').matches)
  );

  // Ч6: тап по картинке — экран без таббара. Hash #/image/{адрес} гасит таббар
  // (shouldHideTabbar, App слушает hashchange); закрытие — history.back() на прежний
  // адрес (тот же приём, что у #/new-project В3). На десктопе hash не ставим: там
  // таббара нет, а история навигации не нужна.
  const openImageScreen = () => {
    setLightbox(true);
    if (mobile) window.location.hash = IMAGE_HASH_PREFIX + encodeURIComponent(m.url);
  };
  const closeImageScreen = () => {
    setLightbox(false);
    if (mobile && window.location.hash.startsWith(IMAGE_HASH_PREFIX)) {
      beginSelfNav(window.location.hash); // M2-E2д-5: собственный обход — popstate не отменяет незавершённый вход
      window.history.back();
    }
  };

  // Ч6д: внешняя смена hash (системный back) закрывает экран — тот же рецепт, что у
  // ReaderMobileScreen: сверяем с адресом своего экрана. Собственная смена
  // (openImageScreen) ставит ровно этот адрес, поэтому слушатель её игнорирует.
  useEffect(() => {
    if (!lightbox || !mobile) return;
    const target = IMAGE_HASH_PREFIX + encodeURIComponent(m.url);
    const onHash = () => {
      if (window.location.hash !== target) setLightbox(false);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [lightbox, mobile, m.url]);

  const handleImageClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (mobile || isTouch.current) {
      e.preventDefault();
      openImageScreen();
    }
  };

  // Папка сохранения — один источник для диалога и doSave (показанное = отправленное).
  // Проект — папка панели, как раньше (у проектного бэка медиального ограничения нет);
  // личная область — папка панели, только если она медиальная, иначе медиальная папка
  // типа медиа (контракт бэка, см. PERSONAL_MEDIA_KIND_DIR выше)
  const resolveSaveDir = (target: string): string => {
    const dir = getExplorerCreateInDir(target);
    if (project) return dir;
    return personalSaveDir(m.kind, dir);
  };

  const doSave = async (customName: string) => {
    if (!saveTarget) return;
    const dir = resolveSaveDir(saveTarget);
    const path = dir ? `${dir}/${customName}` : customName;
    setSaveState('saving');
    try {
      // Личная область — личный вариант записи: бэк принимает только медиальные папки
      // «Личного» (images/|audio/|video/); когда папка панели не медиальная (или панели
      // нет), resolveSaveDir подставляет медиальную папку типа медиа
      if (project) await api.files.saveFromUrl(project.id, m.url, path);
      else await api.files.saveFromUrlPersonal(saveTarget, m.url, path);
      setSaveState('saved');
      setTimeout(() => setSaveState('idle'), 3000);
    } catch {
      setSaveState('error');
      setTimeout(() => setSaveState('idle'), 3000);
    }
  };

  const openSaveDialog = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!saveTarget || saveState === 'saving') return;
    const dotIdx = filename.lastIndexOf('.');
    const baseName = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
    const ext = dotIdx > 0 ? filename.slice(dotIdx) : '';
    setSaveDialog({ baseName, ext });
  };

  // Строка метаданных
  const metaParts: string[] = [];
  // Метка источника: glif и higgsfield; fal-рендер исторически без метки, не меняем
  if (source === 'glif') metaParts.push(outputType ? `glif · ${outputType}` : 'glif');
  if (source === 'higgsfield') metaParts.push(model ? `higgsfield · ${model}` : 'higgsfield');
  if (source === 'local') metaParts.push('Локальные модели');
  if (m.kind !== 'audio' && m.width && m.height) metaParts.push(`${m.width}×${m.height}`);
  if ((m.kind === 'video' || m.kind === 'audio') && m.duration) metaParts.push(`${m.duration.toFixed(1)}с`);
  if (inferenceTime) metaParts.push(`${inferenceTime.toFixed(1)}с`);
  if (model && source !== 'higgsfield') metaParts.push(model);
  // Стоимость: fal — точная, с backend (billing-events, «считается…» пока ждём);
  // glif — если доехала в JSON; higgsfield — не в JSON, «считается…» не показываем.
  if (costUsd) metaParts.push(costUsd < 0.01 ? `$${costUsd.toFixed(4)}` : `$${costUsd.toFixed(2)}`);
  else if (costPending && source !== 'higgsfield') metaParts.push('считается…');
  // Кредиты glif — с backend по jobId (glif_cost); нет данных — ничего не добавляем
  if (credits !== undefined) metaParts.push(fmtCredits(credits));

  const btnBase: React.CSSProperties = {
    display: 'inline-flex', alignItems: 'center', gap: 4,
    padding: '4px 10px', borderRadius: 6,
    fontSize: 11, fontFamily: FONT.sans, fontWeight: 500,
    lineHeight: 1, cursor: 'pointer', textDecoration: 'none',
    border: `1px solid ${C.border}`,
    boxShadow: SHADOW.card,
    transition: 'background 0.15s, color 0.15s, border-color 0.15s',
  };

  const saveBtnLabel =
    saveState === 'saved' ? '✓ Сохранено'
    : saveState === 'error' ? '✗ Ошибка'
    : project ? 'Добавить в проект' : 'Сохранить в Личное';

  // Ч6: мобильный ряд действий — цели 40 (screens-chat.md gen: «кнопки снизу с переносом —
  // на 360 ничего не уезжает за край»). Иконка 18 в цели 40×40. «Открыть» — только у
  // картинки: открывает экран редактора (лайтбокс + hash #/image/).
  const mobileActionStyle = (dark: boolean): React.CSSProperties => ({
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    minHeight: 40, minWidth: 40, padding: 0,
    borderRadius: R.lg,
    border: `1px solid ${dark ? 'rgba(255,255,255,0.25)' : C.border}`,
    background: dark ? 'rgba(255,255,255,0.15)' : C.bgPanel,
    color: dark ? C.onDark : C.textSecondary,
    cursor: 'pointer', textDecoration: 'none',
    opacity: online ? 1 : 0.4,
  });

  const renderMobileActions = (dark = false) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, flexShrink: 0 }}>
      {m.kind === 'image' && (
        <button type="button" aria-label="Открыть" title="Открыть" onClick={openImageScreen} style={mobileActionStyle(dark)}>
          <Eye size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
        </button>
      )}
      <a
        href={online ? mediaSrc(m.url) : undefined}
        download={online ? filename : undefined}
        aria-label="Скачать"
        title="Скачать"
        onClick={e => { if (!online) { e.preventDefault(); return; } e.stopPropagation(); }}
        style={mobileActionStyle(dark)}
      >
        <Download size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
      </a>
      {/* Локальное медиа уже лежит в проекте — копировать его через save-from-url некуда */}
      {canSaveFromUrl && !isLocalStreamUrl(m.url) && (
        <button
          type="button"
          aria-label={saveBtnLabel}
          title={saveBtnLabel}
          onClick={openSaveDialog}
          disabled={!online || saveState === 'saving'}
          style={{ ...mobileActionStyle(dark), cursor: online && saveState !== 'saving' ? 'pointer' : 'not-allowed' }}
        >
          <Save size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
        </button>
      )}
    </div>
  );

  const renderButtons = (dark = false) => (
    <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
      <a
        href={online ? mediaSrc(m.url) : undefined}
        download={online ? filename : undefined}
        onClick={e => { if (!online) { e.preventDefault(); return; } e.stopPropagation(); }}
        onMouseEnter={() => { if (online) setDlHov(true); }}
        onMouseLeave={() => setDlHov(false)}
        style={dark
          ? { ...btnBase, background: 'rgba(255,255,255,0.15)', color: C.onDark, borderColor: 'rgba(255,255,255,0.25)', opacity: online ? 1 : 0.4, cursor: online ? 'pointer' : 'not-allowed' }
          : { ...btnBase, background: online && dlHov ? C.accent : 'rgba(237,231,218,0.92)', color: online && dlHov ? C.onAccent : C.textPrimary, borderColor: online && dlHov ? C.accent : C.border, opacity: online ? 1 : 0.4, cursor: online ? 'pointer' : 'not-allowed' }
        }
      >
        ↓ Скачать
      </a>
      {/* Локальное медиа уже лежит в проекте — копировать его через save-from-url некуда */}
      {canSaveFromUrl && !isLocalStreamUrl(m.url) && (
        <button
          onClick={openSaveDialog}
          disabled={!online || saveState === 'saving'}
          onMouseEnter={() => { if (online) setSaveHov(true); }}
          onMouseLeave={() => setSaveHov(false)}
          style={dark
            ? { ...btnBase, background: saveState === 'saved' ? C.success : saveState === 'error' ? C.danger : 'rgba(255,255,255,0.15)', color: C.onDark, borderColor: 'rgba(255,255,255,0.25)', opacity: (!online || saveState === 'saving') ? 0.4 : 1, cursor: online ? 'pointer' : 'not-allowed' }
            : { ...btnBase, background: saveState === 'saved' ? C.success : saveState === 'error' ? C.danger : (online && saveHov ? C.accent : 'rgba(237,231,218,0.92)'), color: (saveState === 'saved' || saveState === 'error' || (online && saveHov)) ? C.onAccent : C.textPrimary, borderColor: saveState === 'saved' ? C.success : saveState === 'error' ? C.danger : (online && saveHov ? C.accent : C.border), opacity: (!online || saveState === 'saving') ? 0.4 : 1, cursor: online ? 'pointer' : 'not-allowed' }
          }
        >
          {saveState === 'saving'
            ? <><div className="tool-spinner" style={{ width: 10, height: 10, borderWidth: '1.5px' }} /><span style={{ marginLeft: 3 }}>Копируется…</span></>
            : saveBtnLabel}
        </button>
      )}
    </div>
  );

  return (
    <div>
      {m.kind === 'audio' ? (
        /* Аудиоплеер — карточка в стиле дизайн-системы */
        <div style={{
          background: C.bgPanel, borderRadius: 10, border: `1px solid ${C.border}`,
          padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8,
          minWidth: 260, maxWidth: 400,
        }}>
          {/* Шапка: иконка + имя файла */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <span style={{ fontSize: 16, lineHeight: 1, flexShrink: 0 }}>🎵</span>
            <span style={{
              fontFamily: FONT.mono, fontSize: 12, color: C.textPrimary,
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1,
            }}>{filename}</span>
          </div>
          {/* Нативный плеер — обёртка с overflow:hidden обрезает углы shadow DOM */}
          <div style={{ borderRadius: 6, overflow: 'hidden' }}>
            <audio controls style={{ width: '100%', height: 36, outline: 'none', display: 'block' }}>
              <source src={mediaSrc(m.url)} />
            </audio>
          </div>
          {/* Метаданные + кнопки */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ flex: 1, fontSize: 10, color: C.textMuted, fontFamily: FONT.mono, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {metaParts.join(' · ')}
            </span>
            {mobile ? renderMobileActions(getEffectiveTheme() === 'dark') : renderButtons(getEffectiveTheme() === 'dark')}
          </div>
        </div>
      ) : (
        <>
          {/* Ч6: на мобиле превью на ширину (screens-chat.md gen: «тело во всю ширину») */}
          <div style={mobile ? { display: 'block', width: '100%' } : { display: 'inline-block', maxWidth: '100%' }}>
            {m.kind === 'image' ? (
              <a href={mediaSrc(m.url)} target="_blank" rel="noopener noreferrer"
                 style={{ display: 'block' }} onClick={handleImageClick}>
                <img src={mediaSrc(m.url)} alt="" loading="lazy"
                  style={{ maxWidth: '100%', height: 'auto', display: 'block',
                    borderRadius: 8, border: `1px solid ${C.border}`, cursor: 'pointer' }} />
              </a>
            ) : (
              <video controls style={{ maxWidth: '100%', height: 'auto', display: 'block',
                borderRadius: 8, border: `1px solid ${C.border}` }}>
                <source src={mediaSrc(m.url)} />
              </video>
            )}
          </div>

          {/* Футер: метаданные слева (flex:1, обрезается), кнопки прижаты вправо */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 5 }}>
            <span style={{ flex: 1, fontSize: 10, color: C.textMuted, fontFamily: FONT.mono, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {metaParts.join(' · ')}
            </span>
            {mobile ? renderMobileActions(getEffectiveTheme() === 'dark') : renderButtons(getEffectiveTheme() === 'dark')}
          </div>
        </>
      )}

      {/* Лайтбокс — только тач/мобайл, pop-up с кнопкой закрытия. Ч6: на мобиле это
          экран без таббара (hash #/image/), закрытие — history.back() */}
      {lightbox && (
        <ImageLightbox src={mediaSrc(m.url)} onClose={closeImageScreen}>
          {mobile ? renderMobileActions(true) : renderButtons(true)}
        </ImageLightbox>
      )}

      {/* Диалог «Добавить в проект» / «Сохранить в Личное» (личный чат) */}
      {saveDialog && saveTarget && (
        <Modal
          title={project ? 'Добавить в проект' : 'Сохранить в Личное'}
          onClose={() => setSaveDialog(null)}
          footer={
            <ModalActions
              confirmLabel="Сохранить"
              cancelLabel="Отмена"
              onCancel={() => setSaveDialog(null)}
              onConfirm={() => {
                const name = (saveDialog.baseName.trim() + saveDialog.ext);
                if (!saveDialog.baseName.trim()) return;
                setSaveDialog(null);
                doSave(name);
              }}
              confirmDisabled={!saveDialog.baseName.trim()}
            />
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {/* Split-input: редактируемое имя + залоченное расширение */}
            <div style={{
              display: 'flex', alignItems: 'stretch',
              border: `1.5px solid ${C.border}`, borderRadius: 8,
              overflow: 'hidden', background: C.bgMain,
            }}>
              <input
                {...NO_AUTOFILL}
                value={saveDialog.baseName}
                onChange={e => setSaveDialog({ ...saveDialog, baseName: e.target.value })}
                placeholder="имя файла"
                // Автофокус осознанный: диалог сохранения сразу ждёт ввода имени файла
                autoFocus
                onKeyDown={e => {
                  if (e.key === 'Enter' && saveDialog.baseName.trim()) {
                    setSaveDialog(null);
                    doSave(saveDialog.baseName.trim() + saveDialog.ext);
                  }
                }}
                style={{
                  flex: 1, padding: '9px 10px', border: 'none', outline: 'none',
                  fontFamily: FONT.sans, fontSize: 14, background: 'transparent',
                  color: C.textPrimary, minWidth: 0,
                }}
              />
              {saveDialog.ext && (
                <div style={{
                  padding: '9px 11px', background: C.bgPanel,
                  color: C.textMuted, fontFamily: FONT.mono, fontSize: 13,
                  borderLeft: `1px solid ${C.border}`, userSelect: 'none',
                  flexShrink: 0, display: 'flex', alignItems: 'center',
                }}>
                  {saveDialog.ext}
                </div>
              )}
            </div>
            {(() => {
              // Личная область: dir здесь всегда медиальный (resolveSaveDir) — строка
              // видна всегда; проект: как раньше — только когда панель открыта в папке
              const dir = resolveSaveDir(saveTarget);
              return dir ? (
                <span style={{ fontSize: 11, color: C.textMuted, fontFamily: FONT.mono }}>
                  Папка: {dir}/
                </span>
              ) : null;
            })()}
          </div>
        </Modal>
      )}
    </div>
  );
}

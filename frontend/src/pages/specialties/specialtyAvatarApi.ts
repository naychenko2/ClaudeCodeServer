// REST редактора аватара специальности (эпик 95956633): admin-эндпоинты из шага 3
// (upload/recrop/generate/select/reset, коммит 9e48600ef) и контракт свежести
// картинки `?v=<file>` из шага 2 (коммит 21c6e9f50). Прецедент формы вызовов —
// аватар персоны (features/personas/api.ts): токен в <img> уходит через
// ?access_token= (заголовок Authorization браузерный <img> не шлёт), multipart —
// FormData (request() не ставит Content-Type, boundary от браузера), генерации —
// таймаут под серверный бюджет.
//
// Свежесть: имя файла переопределения меняется при каждой записи, поэтому URL
// картинки строится с ?v=<file> — после выбора/сброса/загрузки браузер не покажет
// старый immutable-кадр. Сброс (onChanged(key, null)) снимает переопределение —
// карточка возвращается на штатный комплект фронта (assets/specialties).
import { cachedToken, readStoredToken, request } from '../../lib/offline';

// Состояние админского переопределения (AvatarStateDto бэкенда 9e48600ef):
// file — имя текущего файла картинки, hasOriginal — есть ли исходник для перекропа.
export interface SpecialtyAvatarStateDto {
  key: string;
  custom: true;
  file: string;
  hasOriginal: boolean;
}

// Параметры кропа — тот же формат, что у аватара персоны ({scale, offsetX, offsetY};
// бэкенд разбирает через ImageAssetHelper.ParseCrop, SpecialtyAvatarService).
export interface SpecialtyCropParams {
  scale: number;
  offsetX: number;
  offsetY: number;
}

// Базовый адрес ручки аватара (request() сам добавляет префикс /api).
const avatarBase = (key: string) => `/specialties/${encodeURIComponent(key)}/avatar`;

// URL текущей картинки для браузерного <img>: переопределение с ?v=<file>
// (кэш-бастинг — имя файла уникально для содержимого, сервер отдаёт этот же файл).
export function specialtyAvatarUrl(key: string, file: string): string {
  const token = cachedToken();
  const params = new URLSearchParams();
  if (token) params.set('access_token', token);
  params.set('v', file);
  return `/api${avatarBase(key)}?${params}`;
}

// URL исходника загруженного аватара (превью для перекропа) — ручка admin-only.
export function specialtyAvatarOriginalUrl(key: string): string {
  const token = readStoredToken();
  const params = new URLSearchParams();
  if (token) params.set('access_token', token);
  return `/api${avatarBase(key)}/original?${params}`;
}

// URL кандидата генерации (галерея выбора) — admin-only; file — сегмент пути.
export function specialtyAvatarCandidateUrl(key: string, file: string): string {
  const token = readStoredToken();
  const params = new URLSearchParams();
  if (token) params.set('access_token', token);
  return `/api${avatarBase(key)}/candidate/${encodeURIComponent(file)}?${params}`;
}

// Таймауты под серверный бюджет: кроп — локальная обработка, генерация — вызов
// генератора картинок (прецедент — generateAvatar персоны, 400 с).
const CROP_TIMEOUT_MS = 60_000;
const GENERATE_TIMEOUT_MS = 400_000;

// Загрузка своего аватара: оригинал + кропнутый квадрат + параметры кропа.
// Возвращает новое состояние — с новым именем файла (свежесть ?v=).
export function uploadSpecialtyAvatar(
  key: string, original: File, cropped: Blob, crop: SpecialtyCropParams,
): Promise<SpecialtyAvatarStateDto> {
  const form = new FormData();
  form.append('original', original, original.name || 'original');
  form.append('cropped', cropped, 'avatar.jpg');
  form.append('crop', JSON.stringify(crop));
  return request<SpecialtyAvatarStateDto>(`${avatarBase(key)}/upload`, {
    method: 'POST', body: form, timeoutMs: CROP_TIMEOUT_MS,
  });
}

// Перекроп сохранённого оригинала (без повторной загрузки файла).
export function recropSpecialtyAvatar(
  key: string, cropped: Blob, crop: SpecialtyCropParams,
): Promise<SpecialtyAvatarStateDto> {
  const form = new FormData();
  form.append('cropped', cropped, 'avatar.jpg');
  form.append('crop', JSON.stringify(crop));
  return request<SpecialtyAvatarStateDto>(`${avatarBase(key)}/recrop`, {
    method: 'POST', body: form, timeoutMs: CROP_TIMEOUT_MS,
  });
}

// Явная генерация кандидатов: состояние аватара не меняется до выбора.
// Потолок и дефолт — 4 (бэкенд GenerateSpecialtyAvatarRequest.Count).
export function generateSpecialtyAvatarCandidates(
  key: string, opts?: { prompt?: string; count?: number },
): Promise<{ candidates: string[] }> {
  return request<{ candidates: string[] }>(`${avatarBase(key)}/generate`, {
    method: 'POST',
    body: JSON.stringify({
      prompt: opts?.prompt?.trim() || undefined,
      count: opts?.count,
    }),
    timeoutMs: GENERATE_TIMEOUT_MS,
  });
}

// Выбор кандидата: он становится аватаром специальности.
export function selectSpecialtyAvatar(
  key: string, file: string,
): Promise<SpecialtyAvatarStateDto> {
  return request<SpecialtyAvatarStateDto>(`${avatarBase(key)}/select`, {
    method: 'POST', body: JSON.stringify({ file }),
  });
}

// Сброс к штатной картинке: состояние снимается, файлы специальности удаляются.
// Тела запроса у ручки нет; ответ {key, custom:false} дублирует то, что знает
// вызывающий, — потребителю достаточно успеха, состояние в UI обнуляется им же.
export function resetSpecialtyAvatar(key: string): Promise<{ key: string; custom: false }> {
  return request<{ key: string; custom: false }>(`${avatarBase(key)}/reset`, { method: 'POST' });
}
// REST-слой редактора аватара специальности: адреса ручек admin-API (шаг 3,
// 9e48600ef), контракт свежести ?v=<file> (шаг 2, 21c6e9f50), форма multipart
// (original/cropped/crop) и таймауты под серверный бюджет.
//
// Мутации, на которых краснеют кейсы:
// — specialtyAvatarUrl теряет параметр v → freshness-кейсы падают;
// — upload кладёт crop не-JSON-строкой или теряет поле original → multipart-кейсы падают;
// — generate уходит без count/с пустым prompt вместо undefined → body-кейсы падают.
import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('../../../lib/offline', () => ({
  request: vi.fn(),
  cachedToken: () => 'tok123',
  readStoredToken: () => 'tok123',
}));

import { request } from '../../../lib/offline';
import {
  generateSpecialtyAvatarCandidates, recropSpecialtyAvatar, resetSpecialtyAvatar,
  selectSpecialtyAvatar, specialtyAvatarCandidateUrl, specialtyAvatarOriginalUrl,
  specialtyAvatarUrl, uploadSpecialtyAvatar,
} from '../specialtyAvatarApi';

const req = vi.mocked(request);

const CROP = { scale: 1.25, offsetX: 3, offsetY: -4 };

const mkFile = (name = 'orig.jpg') =>
  new File([new Uint8Array([1, 2, 3])], name, { type: 'image/jpeg' });

beforeEach(() => { req.mockReset(); });

describe('specialtyAvatarApi · URL картинок', () => {
  it('текущая картинка: адрес /specialties/{key}/avatar с ?v=<file> и токеном', () => {
    const url = specialtyAvatarUrl('designer', 'avatar-2.jpg');
    expect(url).toContain('/api/specialties/designer/avatar?');
    // Свежесть по контракту шага 2: версия-имя файла в URL
    expect(url).toContain('v=avatar-2.jpg');
    expect(url).toContain('access_token=tok123');
  });

  it('смена файла меняет ?v= (кэш-бастинг после выбора)', () => {
    const a = specialtyAvatarUrl('designer', 'avatar-1.jpg');
    const b = specialtyAvatarUrl('designer', 'avatar-2.jpg');
    expect(a).not.toBe(b);
    expect(b).toContain('v=avatar-2.jpg');
  });

  it('исходник и кандидат: admin-ручки, файл кандидата — encoded-сегмент пути', () => {
    expect(specialtyAvatarOriginalUrl('my_editor')).toContain('/api/specialties/my_editor/avatar/original?');
    const cand = specialtyAvatarCandidateUrl('designer', 'cand 1.jpg');
    expect(cand).toContain('/api/specialties/designer/avatar/candidate/cand%201.jpg?');
    expect(cand).toContain('access_token=tok123');
  });
});

describe('specialtyAvatarApi · операции', () => {
  it('upload: multipart original+cropped+crop, POST, таймаут 60с', async () => {
    req.mockResolvedValue({ key: 'designer', custom: true, file: 'new.jpg', hasOriginal: true });
    const file = mkFile('photo.png');
    const cropped = new Blob(['jpeg'], { type: 'image/jpeg' });
    await uploadSpecialtyAvatar('designer', file, cropped, CROP);

    expect(req).toHaveBeenCalledTimes(1);
    const [url, init] = req.mock.calls[0]!;
    expect(url).toBe('/specialties/designer/avatar/upload');
    expect(init?.method).toBe('POST');
    expect(init?.timeoutMs).toBe(60_000);
    const form = init?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect((form.get('original') as File).name).toBe('photo.png');
    expect((form.get('cropped') as File).name).toBe('avatar.jpg');
    expect(form.get('crop')).toBe(JSON.stringify(CROP));
  });

  it('recrop: только cropped+crop (исходник уже на сервере)', async () => {
    req.mockResolvedValue({ key: 'designer', custom: true, file: 'new2.jpg', hasOriginal: true });
    await recropSpecialtyAvatar('designer', new Blob(['jpeg']), CROP);
    const [url, init] = req.mock.calls[0]!;
    expect(url).toBe('/specialties/designer/avatar/recrop');
    const form = init?.body as FormData;
    expect(form.get('original')).toBeNull();
    expect(form.get('crop')).toBe(JSON.stringify(CROP));
  });

  it('generate: prompt пустой → поля нет, count=4, таймаут 400с', async () => {
    req.mockResolvedValue({ candidates: [] });
    await generateSpecialtyAvatarCandidates('designer', { prompt: '  ', count: 4 });
    const [url, init] = req.mock.calls[0]!;
    expect(url).toBe('/specialties/designer/avatar/generate');
    expect(init?.timeoutMs).toBe(400_000);
    expect(JSON.parse(init?.body as string)).toEqual({ count: 4 });
  });

  it('generate: prompt с обрезкой пробелов уходит как есть', async () => {
    req.mockResolvedValue({ candidates: [] });
    await generateSpecialtyAvatarCandidates('designer', { prompt: ' кисти в стакане ' });
    expect(JSON.parse(req.mock.calls[0]![1]?.body as string)).toEqual({ prompt: 'кисти в стакане' });
  });

  it('select: тело {file}, POST', async () => {
    req.mockResolvedValue({ key: 'designer', custom: true, file: 'chosen.jpg', hasOriginal: false });
    await selectSpecialtyAvatar('designer', 'chosen.jpg');
    const [url, init] = req.mock.calls[0]!;
    expect(url).toBe('/specialties/designer/avatar/select');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(init?.body as string)).toEqual({ file: 'chosen.jpg' });
  });

  it('reset: POST без тела', async () => {
    req.mockResolvedValue({ key: 'designer', custom: false });
    await resetSpecialtyAvatar('designer');
    const [url, init] = req.mock.calls[0]!;
    expect(url).toBe('/specialties/designer/avatar/reset');
    expect(init?.method).toBe('POST');
    expect(init?.body).toBeUndefined();
  });
});
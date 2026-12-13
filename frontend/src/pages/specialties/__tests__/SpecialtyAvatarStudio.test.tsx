// Админский редактор аватара специальности — все 6 действий (coverage.md §2,
// строка «Камера»): файл+кроп (загрузка), перекроп исходника, генерация
// 4 кандидатов, выбор кандидата, сброс к штатной картинке; после каждого
// успешного действия onChanged получает новое состояние (freshness ?v=<file>
// строит SpecialtyAvatarFace — здесь проверяется контракт onChanged).
// Окружение node: fakeDom (createRoot + act); AvatarCropDialog подменён —
// canvas-кроп проверяет штатный диалог персоны, не этот редактор.
// Контент редактора — портал Modal в document.body: поиск идёт от body,
// а не от контейнера монтирования; root-ы размонтируются в afterEach,
// иначе порталы предыдущего теста красили бы последующие.
//
// Мутации, на которых краснеют кейсы:
// — плитка кандидата не зовёт setChosen либо «Применить» не шлёт select →
//   кейсы выбора/сброса падают;
// — generate уходит без count → кейс «4 кандидата» падает (тело запроса);
// — upload теряет crop-параметры → multipart-кейс падает;
// — после сброса onChanged не зовётся с null → карточка не вернулась бы
//   к штатной картинке, кейс сброса падает.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import type { SpecialtyAvatarStateDto } from '../specialtyAvatarApi';

vi.mock('../../../lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/breakpoints')>();
  return { ...orig, useIsMobile: () => false };
});

vi.mock('../specialtyAvatarApi', () => ({
  specialtyAvatarUrl: (k: string, f: string) => `/api/specialties/${k}/avatar?access_token=t&v=${f}`,
  specialtyAvatarOriginalUrl: (k: string) => `/api/specialties/${k}/avatar/original?access_token=t`,
  specialtyAvatarCandidateUrl: (k: string, f: string) =>
    `/api/specialties/${k}/avatar/candidate/${encodeURIComponent(f)}?access_token=t`,
  uploadSpecialtyAvatar: vi.fn(),
  recropSpecialtyAvatar: vi.fn(),
  generateSpecialtyAvatarCandidates: vi.fn(),
  selectSpecialtyAvatar: vi.fn(),
  resetSpecialtyAvatar: vi.fn(),
}));

vi.mock('../../../features/personas/AvatarCropDialog', async () => {
  const { createElement: h } = await import('react');
  return {
    AvatarCropDialog: (props: {
      onApply: (r: { blob: Blob; crop: { scale: number; offsetX: number; offsetY: number } }) => void;
      onClose: () => void;
    }) =>
      h('div', { 'data-testid': 'crop-dialog' },
        h('button', {
          'data-testid': 'crop-apply',
          onClick: () => props.onApply({
            blob: new Blob(['jpeg-bytes'], { type: 'image/jpeg' }),
            crop: { scale: 1.25, offsetX: 3, offsetY: -4 },
          }),
        }, 'применить кроп'),
        h('button', { 'data-testid': 'crop-close', onClick: props.onClose }, 'закрыть кроп')),
  };
});

const { installFakeDom, mount, reactProps, findNodeByAttr, uninstallFakeDom, textNodes } =
  await import('../../../components/chat/__tests__/fakeDom');
const apiMod = await import('../specialtyAvatarApi');
const { SpecialtyAvatarStudio } = await import('../SpecialtyAvatarStudio');

const KEY = 'designer';
const STATE_NEW: SpecialtyAvatarStateDto = { key: KEY, custom: true, file: 'new-9.jpg', hasOriginal: true };

const CANDIDATES = ['cand-1.jpg', 'cand-2.jpg', 'cand-3.jpg', 'cand-4.jpg'];

type WalkNode = {
  nodeType: number;
  nodeName: string;
  childNodes: WalkNode[];
  getAttribute(n: string): string | null;
};

// Тело документа: порталы Modal живут здесь (document в fakeDom — глобаль)
function bodyRoot(): WalkNode {
  return (globalThis as unknown as { document: { body: WalkNode } }).document.body;
}

// Где искать контент: порталы Modal — в document.body; ветка кадрирования
// (заглушка AvatarCropDialog, не модалка) — прямо в контейнере монтирования
let mountRoot: WalkNode | null = null;
function searchRoots(): WalkNode[] {
  return [bodyRoot(), ...(mountRoot ? [mountRoot] : [])];
}

// Все узлы с data-testid (findNodeByAttr находит только первый)
function collect(testid: string, attr?: [string, string]): WalkNode[] {
  const out: WalkNode[] = [];
  const walk = (x: WalkNode) => {
    if (x.nodeType === 1 && x.getAttribute('data-testid') === testid
      && (!attr || x.getAttribute(attr[0]) === attr[1])) out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  for (const r of searchRoots()) walk(r);
  return out;
}

// src первого <img> в portals-дереве (лицо аватара; в редакторе оно одно)
function findSrc(): string {
  let found = '';
  const walk = (x: WalkNode) => {
    if (x.nodeType === 1 && x.nodeName === 'IMG') found = x.getAttribute('src') ?? '';
    for (const c of x.childNodes) walk(c);
  };
  for (const r of searchRoots()) walk(r);
  return found;
}

function find(testid: string): WalkNode | null {
  for (const r of searchRoots()) {
    const hit = findNodeByAttr(r as never, 'data-testid', testid);
    if (hit) return hit as unknown as WalkNode;
  }
  return null;
}

function texts(): string[] {
  return searchRoots().flatMap(r => textNodes(r as never));
}

async function flush() {
  await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
}

async function click(node: WalkNode) {
  const props = reactProps(node as never);
  await act(async () => { (props?.onClick as () => void)?.(); });
  await flush();
}

let onChanged: ReturnType<typeof vi.fn>;
let roots: { unmount: () => void }[] = [];

function mountStudio(avatar: SpecialtyAvatarStateDto | null) {
  onChanged = vi.fn();
  const m = mount(createElement(SpecialtyAvatarStudio, {
    roleKey: KEY,
    label: 'Дизайнер',
    avatar,
    onChanged,
    onClose: vi.fn(),
  }));
  roots.push(m.root);
  mountRoot = m.container as unknown as WalkNode;
  return m;
}

beforeEach(() => {
  installFakeDom();
  vi.mocked(apiMod.uploadSpecialtyAvatar).mockReset();
  vi.mocked(apiMod.recropSpecialtyAvatar).mockReset();
  vi.mocked(apiMod.generateSpecialtyAvatarCandidates).mockReset();
  vi.mocked(apiMod.selectSpecialtyAvatar).mockReset();
  vi.mocked(apiMod.resetSpecialtyAvatar).mockReset();
});
afterEach(() => {
  // Размонтируем: порталы Modal уходят из document.body, следующий тест
  // не видит чужого контента
  for (const r of roots) act(() => { r.unmount(); });
  roots = [];
  uninstallFakeDom();
});

describe('SpecialtyAvatarStudio · текущий вариант', () => {
  it('переопределение: лицо по ?v=<file>, есть перекроп и сброс', () => {
    mountStudio({ key: KEY, custom: true, file: 'old-3.jpg', hasOriginal: true });
    // <img> лица: src строится specialtyAvatarUrl → содержит версию-имя файла
    expect(findSrc()).toContain('v=old-3.jpg');
    expect(find('avatar-recrop')).not.toBeNull();
    expect(find('avatar-reset')).not.toBeNull();
  });

  it('штатная картинка: ни перекропа, ни сброса; подпись «Штатная картинка»', () => {
    mountStudio(null);
    expect(find('avatar-recrop')).toBeNull();
    expect(find('avatar-reset')).toBeNull();
    expect(texts().some(t => t.includes('Штатная картинка комплекта'))).toBe(true);
  });
});

describe('SpecialtyAvatarStudio · файл и кроп (загрузка)', () => {
  it('выбор файла → окно кадрирования → apply → upload(original, cropped, crop)', async () => {
    vi.mocked(apiMod.uploadSpecialtyAvatar).mockResolvedValue(STATE_NEW);
    mountStudio(null);

    const input = find('avatar-file-input')!;
    const file = new File([new Uint8Array([1])], 'photo.png', { type: 'image/png' });
    await act(async () => {
      (reactProps(input as never)?.onChange as (e: unknown) => void)({ target: { files: [file], value: 'x' } });
    });
    expect(find('crop-dialog')).not.toBeNull();

    await click(find('crop-apply')!);
    expect(apiMod.uploadSpecialtyAvatar).toHaveBeenCalledTimes(1);
    const [key, orig, , crop] = vi.mocked(apiMod.uploadSpecialtyAvatar).mock.calls[0]!;
    expect(key).toBe(KEY);
    expect((orig as File).name).toBe('photo.png');
    expect(crop).toEqual({ scale: 1.25, offsetX: 3, offsetY: -4 });
    // Успех: карточка узнала о новом состоянии (свежий файл → новый ?v=)
    expect(onChanged).toHaveBeenCalledWith(KEY, STATE_NEW);
  });

  it('перекроп исходника → recrop без повторной загрузки файла', async () => {
    vi.mocked(apiMod.recropSpecialtyAvatar).mockResolvedValue(STATE_NEW);
    mountStudio({ key: KEY, custom: true, file: 'old-3.jpg', hasOriginal: true });

    await click(find('avatar-recrop')!);
    expect(find('crop-dialog')).not.toBeNull();
    await click(find('crop-apply')!);
    expect(apiMod.recropSpecialtyAvatar).toHaveBeenCalledTimes(1);
    expect(apiMod.uploadSpecialtyAvatar).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledWith(KEY, STATE_NEW);
  });
});

describe('SpecialtyAvatarStudio · генерация, выбор, сброс', () => {
  it('генерация: 4 кандидата видны, tiles выбирают, «Применить» шлёт select', async () => {
    vi.mocked(apiMod.generateSpecialtyAvatarCandidates).mockResolvedValue({ candidates: CANDIDATES });
    vi.mocked(apiMod.selectSpecialtyAvatar).mockResolvedValue(STATE_NEW);
    mountStudio(null);

    await click(find('avatar-generate')!);
    // Тело запроса: count=4 (и prompt-строка пустая → не уходит)
    const genCall = vi.mocked(apiMod.generateSpecialtyAvatarCandidates).mock.calls[0]!;
    expect(genCall[0]).toBe(KEY);
    expect(genCall[1]?.count).toBe(4);

    const tiles = collect('candidate-tile');
    expect(tiles).toHaveLength(4);

    const tile2 = tiles.find(t => t.getAttribute('data-file') === 'cand-2.jpg')!;
    await click(tile2);
    expect(tile2.getAttribute('aria-pressed')).toBe('true');

    await click(find('avatar-apply')!);
    expect(apiMod.selectSpecialtyAvatar).toHaveBeenCalledWith(KEY, 'cand-2.jpg');
    expect(onChanged).toHaveBeenCalledWith(KEY, STATE_NEW);
  });

  it('ошибка генерации: 503-текст показан, галереи нет', async () => {
    vi.mocked(apiMod.generateSpecialtyAvatarCandidates)
      .mockRejectedValue(new Error('Подсистема генерации изображений выключена'));
    mountStudio(null);
    await click(find('avatar-generate')!);
    expect(find('avatar-error')).not.toBeNull();
    expect(texts().some(t => t.includes('Подсистема генерации изображений выключена'))).toBe(true);
    expect(collect('candidate-gallery')).toHaveLength(0);
  });

  it('сброс: reset → onChanged(key, null), карточка вернётся к штатной картинке', async () => {
    vi.mocked(apiMod.resetSpecialtyAvatar).mockResolvedValue({ key: KEY, custom: false });
    mountStudio({ key: KEY, custom: true, file: 'old-3.jpg', hasOriginal: true });
    await click(find('avatar-reset')!);
    expect(apiMod.resetSpecialtyAvatar).toHaveBeenCalledWith(KEY);
    expect(onChanged).toHaveBeenCalledWith(KEY, null);
  });

  it('ошибка сброса показана, состояние не меняется', async () => {
    vi.mocked(apiMod.resetSpecialtyAvatar).mockRejectedValue(new Error('Сервер отказал'));
    mountStudio({ key: KEY, custom: true, file: 'old-3.jpg', hasOriginal: true });
    await click(find('avatar-reset')!);
    expect(onChanged).not.toHaveBeenCalled();
    expect(texts().some(t => t.includes('Сервер отказал'))).toBe(true);
  });
});
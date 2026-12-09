// Аудит «mounted-реф с пустым setup» (задача e22f6485): StrictMode-жизнь mounted-рефов.
// CharacterFacePhotos: исход добавления фото гейтится alive (setPending/setError в
// finally) — под дефектом после StrictMode-remount «Загружаем…» висит навсегда, а
// причина сбоя не показывается. Мутация «вернуть пустой setup» — тест красный.
// Окружение — node + linkedom, как в ProjectChatsSegment.test.tsx.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: (q: string) => ({
    matches: q.includes('max-width'),
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
  innerWidth: 360,
  innerHeight: 740,
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// shrinkPhoto в node не работает (нет Image/canvas): подменяем детерминированным сбоем,
// чтобы alive-гейт в finally получил реальную причину для setError
vi.mock('./photos', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./photos')>();
  return { ...orig, shrinkPhoto: vi.fn(async () => { throw new Error('Не удалось открыть f.jpg'); }) };
});

const { act, createElement, StrictMode } = await import('react');
const { createRoot } = await import('react-dom/client');
const { CharacterFacePhotos } = await import('./CharacterFacePhotos');

type MutableRef = { current: ((files: File[]) => Promise<void>) | null };

const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];
let addRef: MutableRef;

async function renderStrict(): Promise<HTMLElement> {
  addRef = { current: null };
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted.push({ root, host });
  await act(async () => {
    // strict — как на проде: main.tsx оборачивает всё в StrictMode, и в dev React
    // прогоняет эффекты дважды (смонтировало → размонтировало → снова)
    root.render(createElement(StrictMode, null, createElement(CharacterFacePhotos, {
      photos: [], onAdd: async () => {}, onRemove: async () => {},
      addRef: addRef as never,
    })));
  });
  await act(async () => { await Promise.resolve(); });
  return host as HTMLElement;
}

afterEach(() => {
  for (const { root, host } of mounted.splice(0, mounted.length)) {
    act(() => { root.unmount(); });
    host.remove();
  }
  vi.restoreAllMocks();
});

const checkbox = (): HTMLElement | null =>
  doc.querySelector('[role="checkbox"]') as HTMLElement | null;
const bodyText = (): string => doc.body.textContent ?? '';

describe('CharacterFacePhotos · StrictMode-жизнь mounted-рефа (аудит e22f6485)', () => {
  it('сбой загрузки: после remount pending снят, причина показана', async () => {
    await renderStrict();
    // Согласие — предусловие addFiles: без галочки путь до alive-гейта не доходит
    expect(checkbox()).toBeTruthy();
    await act(async () => { checkbox()!.click(); });
    const file = { name: 'f.jpg', type: 'image/jpeg' } as File;
    expect(addRef.current, 'вход addFiles не опубликован в addRef').toBeTruthy();
    await act(async () => { await addRef.current!([file]); });
    // Под дефектом alive-гейт в finally мёртв: «Загружаем…» висит, причина не показана
    expect(bodyText(), 'pending не снят — «Загружаем…» висит').not.toContain('Загружаем…');
    expect(bodyText(), 'причина сбоя загрузки не показана').toContain('Не удалось открыть f.jpg');
  });
});

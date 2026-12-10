// Сетка карточек сервисов в блоке «Картинки» вкладки «Применение» (дефект 7cf380c2:
// четвёртая карточка «Локальные модели (ComfyUI)» вылезала за правый край контейнера).
// Раньше колонок было ровно столько, сколько сервисов (repeat(servers+1, 1fr)), и сумма
// минимальных ширин карточек превышала контейнер. Теперь число колонок — от ширины окна:
// телефон — одна, планшет — две, десктоп — auto-fit с переносом.
//
// Окружение — node + linkedom (как MediaGatewaySection.test.tsx): matchMedia и innerWidth
// отвечают на «ширину окна» теста, чтобы проверить ту же раскладку, что увидит человек.
//
// Мутации этого прогона (вывод — в отчёте задачи):
// (1) вернуть genGridColumns к `repeat(4, 1fr)` → краснеют проверки 1440/1024/768/360;
// (2) вернуть заголовку карточки whiteSpace:nowrap → краснеет «заголовок не обрезается»;
// (3) убрать onClick у GenCard → краснеет «выбор сохраняется и подсвечивается».

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { parseHTML } from 'linkedom';
import type { ImageGenerationSettings, ImageGeneratorInfo, ImagePlaceSettings } from '../../../types';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');

// «Ширина окна» теста: её читают useWindowWidth (innerWidth) и useIsMobile (matchMedia).
// linkedom не даёт innerWidth по умолчанию — задаём writable-свойством.
Object.defineProperty(win, 'innerWidth', { value: 1440, writable: true, configurable: true });
const matchesWidth = (query: string): boolean => {
  const m = /max-width:\s*(\d+)px/.exec(query);
  return m ? (win.innerWidth as number) <= Number(m[1]) : false;
};
Object.assign(win, {
  matchMedia: (query: string) => ({
    media: query, matches: matchesWidth(query),
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// api мокаем целиком: секция знает только imageGeneration-ручки
const m = vi.hoisted(() => ({
  get: vi.fn<() => Promise<unknown>>(),
  savePlace: vi.fn<(place: string, patch: { provider: string }) => Promise<unknown>>(),
}));
vi.mock('../../../lib/api', () => ({ api: { imageGeneration: {
  get: () => m.get(),
  savePlace: (place: string, patch: { provider: string }) => m.savePlace(place, patch),
} } }));

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ImageGenSection, genGridColumns, withPlaceProvider } = await import('../ImageGenSection');

const provider = (key: string, displayName: string): ImageGeneratorInfo =>
  ({ key, displayName, enabled: true, models: [] });

const place = (key: string, title: string): ImagePlaceSettings => ({
  key, title, provider: 'auto', activeProvider: 'fal', enabled: true, model: null,
  models: { fal: null, glif: null, local: null },
});

const settings: ImageGenerationSettings = {
  providers: [
    provider('fal', 'fal.ai'),
    provider('glif', 'glif.app'),
    provider('local', 'Локальные модели (ComfyUI)'),
  ],
  places: [place('persona-avatar', 'Аватар персоны'), place('image-editor', 'Редактор картинок')],
};

const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

async function renderSection(width: number): Promise<HTMLElement> {
  win.innerWidth = width;
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host);
  mounted.push({ root, host });
  await act(async () => {
    root.render(createElement(ImageGenSection, { isAdmin: true, titleStyle: {} }));
  });
  // Ответ GET приходит эффектом — доводим до отрисованной секции
  await act(async () => { await Promise.resolve(); });
  return host;
}

afterEach(() => {
  for (const { root, host } of mounted.splice(0, mounted.length)) {
    act(() => { root.unmount(); });
    host.remove();
  }
  vi.clearAllMocks();
});

beforeEach(() => {
  m.get.mockImplementation(async () => settings);
  m.savePlace.mockImplementation(async (placeKey, patch) =>
    withPlaceProvider(settings, placeKey, patch.provider));
});

const styleOf = (el: Element) => el.getAttribute('style') ?? '';
const colStyle = (el: Element) => {
  const st = el as unknown as { style?: { getPropertyValue?: (k: string) => string } };
  return st.style?.getPropertyValue?.('grid-template-columns') ?? '';
};
// Карточка по ЗАГОЛОВКУ (span), а не по всему textContent: подпись «Сейчас пойдёт glif.app»
// у «Автоматически» тоже содержит имя сервиса и перебивала бы поиск после выбора.
const cardByTitle = (host: HTMLElement, title: string) =>
  Array.from(host.querySelectorAll('button')).find(b =>
    Array.from(b.querySelectorAll('span')).some(s => (s.textContent ?? '').trim() === title));
const gridsIn = (host: HTMLElement) => Array.from(host.querySelectorAll('[data-testid="image-place-grid"]'));

describe('genGridColumns — колонки от ширины окна', () => {
  it('телефон 360 — одна колонка', () => {
    expect(genGridColumns(360)).toBe('1fr');
    expect(genGridColumns(600)).toBe('1fr');
  });

  it('планшет 768 и 1024 — две колонки', () => {
    expect(genGridColumns(768)).toBe('repeat(2, minmax(0, 1fr))');
    expect(genGridColumns(1024)).toBe('repeat(2, minmax(0, 1fr))');
  });

  it('десктоп 1440 — auto-fit: карточки переносятся, а не вылезают', () => {
    expect(genGridColumns(1440)).toContain('auto-fit');
    expect(genGridColumns(1440)).toContain('minmax(');
  });
});

describe('сетка в секции «Картинки»', () => {
  it('на 1440 и 1024 все четыре карточки каждого места — в сетке без фиксированного числа колонок', async () => {
    for (const width of [1440, 1024]) {
      const host = await renderSection(width);
      const gs = gridsIn(host);
      expect(gs).toHaveLength(2); // оба места: аватар и редактор картинок
      for (const g of gs) {
        expect(colStyle(g)).toBe(width >= 1200
          ? 'repeat(auto-fit, minmax(150px, 1fr))'
          : 'repeat(2, minmax(0, 1fr))');
        expect(g.querySelectorAll('button')).toHaveLength(4); // Авто + три сервиса
      }
    }
  });

  it('на 768 — две колонки, на 360 — одна', async () => {
    const wide = await renderSection(768);
    expect(colStyle(gridsIn(wide)[0])).toBe('repeat(2, minmax(0, 1fr))');

    const narrow = await renderSection(360);
    expect(colStyle(gridsIn(narrow)[0])).toBe('1fr');
  });

  it('заголовок «Локальные модели (ComfyUI)» переносится, а не обрезается', async () => {
    const host = await renderSection(1440);
    const title = Array.from(host.querySelectorAll('span'))
      .find(s => (s.textContent ?? '').trim() === 'Локальные модели (ComfyUI)');
    expect(title).toBeTruthy();
    const st = styleOf(title!);
    expect(st).not.toContain('white-space');
    expect(st).not.toContain('text-overflow');
  });

  it('выбор карточки сохраняется и подсвечивается', async () => {
    const host = await renderSection(1440);
    const glif = cardByTitle(host, 'glif.app')!;
    expect(glif).toBeTruthy();
    expect(styleOf(glif)).not.toContain('var(--c-accent)');
    await act(async () => { glif.click(); });
    await act(async () => { await Promise.resolve(); });
    expect(m.savePlace).toHaveBeenCalledWith('persona-avatar', { provider: 'glif' });
    expect(styleOf(cardByTitle(host, 'glif.app')!)).toContain('var(--c-accent)');
    expect(styleOf(cardByTitle(host, 'Автоматически')!)).not.toContain('var(--c-accent)');
  });
});

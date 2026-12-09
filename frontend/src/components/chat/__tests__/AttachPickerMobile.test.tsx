// Ф2д (карточка 2000ae21), проба Major 2 из вердикта R-Ф2 (b73400fe): пикер вложений —
// самый частый потребитель шторки с cardStyle (maxHeight 70vh). Прежняя связка
// top+bottom+maxHeight прижимала карточку к ВЕРХУ (CSS 2.1 §10.6.4), под ней ~30vh
// пустого затемнения. Теперь лист прижат к низу (bottom:0, без top), cardStyle —
// потолок листа. Мобильную ветку Modal включаем флагом мока hooks/useMediaQuery
// (в linkedom ширину 360/390 не выставить). Окружение — node + linkedom.
import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Мобильная ветка Modal: useIsMobileModal читает hooks/useMediaQuery — флаг из кейса
const modalState = vi.hoisted(() => ({ mobile: false }));
vi.mock('../../../hooks/useMediaQuery', () => ({
  useMediaQuery: () => modalState.mobile,
}));

// Пикер зовёт только api.files.search — реальный REST не нужен
const searchMock = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/api', () => ({
  api: { files: { search: searchMock } },
}));

const { AttachPicker } = await import('../AttachPicker');

// Портал шторки в doc.body; стиль карточки — по attr, как в MobileSheet.test.tsx
const sheet = () => doc.querySelector('.cc-sheet-card') as HTMLElement | null;
const styleOf = (el: Element | null): string => (el ? el.getAttribute('style') ?? '' : '');
const stylePairs = (style: string): Map<string, string> =>
  new Map(style.split(';').map(p => {
    const i = p.indexOf(':');
    return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
  }).filter(([k]) => k.length > 0));

const roots: { unmount: () => void }[] = [];

async function renderPicker() {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  searchMock.mockResolvedValue([
    { name: 'a.ts', path: 'src/a.ts', isDirectory: false, modified: '', isModified: false },
    { name: 'b.ts', path: 'src/b.ts', isDirectory: false, modified: '', isModified: false },
  ]);
  const onClose = vi.fn();
  await act(async () => {
    root.render(createElement(AttachPicker, {
      projectId: 'p1', selected: [], onToggle: () => {}, onClose,
    }));
  });
  // Список грузится по эффекту с setTimeout 0 — даём загрузке доехать
  await act(async () => {
    await new Promise(r => setTimeout(r, 10));
  });
  roots.push({ unmount: () => root.unmount() });
  return { onClose };
}

afterEach(() => {
  modalState.mobile = false;
  for (const r of roots.splice(0)) {
    try { r.unmount(); } catch { /* размонтирование не должно ронять кейс */ }
  }
});

describe('AttachPicker на мобиле: карточка у низа (Ф2д c2)', () => {
  it('cardStyle 70vh — потолок листа, карточка прижата к низу (bottom:0, без top)', async () => {
    modalState.mobile = true;
    await renderPicker();
    const s = sheet();
    expect(s, 'мобильная ветка Modal рисует шторку').toBeTruthy();
    const pairs = stylePairs(styleOf(s!));
    // Потолок — из cardStyle пикера (maxHeight: '70vh'); наш ключ перезаписан spread'ом
    expect(pairs.get('max-height'), `style="${styleOf(s!)}"`).toBe('70vh');
    // Привязка к низу: bottom:0 и top отсутствует → под карточкой нет пустого затемнения
    expect(pairs.get('bottom')).toBe('0');
    expect(pairs.has('top'), `top отсутствует: ${styleOf(s!)}`).toBe(false);
    // Содержимое пикера на месте
    expect(s!.textContent ?? '').toContain('Прикрепить файлы');
  });
});

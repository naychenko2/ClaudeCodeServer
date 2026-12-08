// Хвосты ревью R-P4 (коммит c0fc8d5d8): мобильный FileViewer. Кейсы на то, что
// реально изменилось:
//   • п.2 — MobileCodeView рендерится окном: первые 1000 строк + «показать ещё».
//     Мутация «снять ограничение окна» (lines.map вместо lines.slice) краснит
//     тест «окно в действии»;
//   • R-P4х M1 — совпадение поиска за окном НЕ расширяет окно (потолок рендера
//     инвариант): кнопка «показать совпадение» открывает окно вокруг совпадения;
//   • п.3 — отказ для бинарника на мобиле возвращает имя и размер в текст;
//   • п.6 — урезание зафиксировано: у .md на мобиле нет панели «Поиск по файлу»
//     (осознанно, см. комментарий у mobilePlainCode в FileViewer.tsx);
//   • контракт П4 — поиск по файлу со счётчиком совпадений.
//
// Окружение — node + fakeDom, как в FileViewer.test.ts. MarkdownViewer заглушён:
// тесту п.6 нужен факт ОТСУТСТВИЯ панели поиска, не рендер документа.

import { act } from 'react';
import { createElement } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FileViewer } from '../FileViewer';
import { api } from '../../lib/api';
import type { Project } from '../../types';
import { installFakeDom, uninstallFakeDom, mount, findNodeByAttr, textNodes, reactProps } from '../chat/__tests__/fakeDom';

vi.mock('../MarkdownViewer', () => ({ MarkdownViewer: () => null }));
vi.mock('../../lib/toast', () => ({ showToast: () => {} }));
vi.mock('../../hooks/useOnline', () => ({ useOnline: () => true }));
vi.mock('../../lib/signalr', () => ({
  getConnection: () => ({ start: async () => {}, on: () => {}, stop: async () => {} }),
  onMessage: () => () => {},
  onPreviewMessage: () => () => {},
  onFilesChanged: () => () => {},
  onGitStatusChanged: () => () => {},
  onLocalModelMessage: () => () => {},
  onReconnected: () => () => {},
  joinUser: async () => {},
}));

const project: Project = {
  id: 'p1', name: 'Проект', rootPath: '/home/an/proj',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z',
};

function wireWindow() {
  const win = globalThis as any;
  const doc = (globalThis as any).document;
  if (!win.window.addEventListener) {
    const listeners: Record<string, Set<Function>> = {};
    win.window.addEventListener = (t: string, f: Function) => { (listeners[t] ??= new Set()).add(f); };
    win.window.removeEventListener = (t: string, f: Function) => { listeners[t]?.delete(f); };
    win.window.dispatchEvent = (e: { type: string }) => { listeners[e.type]?.forEach(f => f(e)); return true; };
    win.__winListeners = listeners;
  }
  if (!doc.querySelector) doc.querySelector = () => null;
  return { win, doc };
}

function mountViewer(isMobile: boolean, filePath = 'docs/readme.txt', extra: Record<string, unknown> = {}) {
  installFakeDom();
  wireWindow();
  const { root, container } = mount(createElement(FileViewer, {
    project, filePath, onClose: vi.fn(), isMobile, ...extra,
  }));
  return { root, container };
}

async function flush() {
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
}

let contentSpy: { mockResolvedValue: (v: unknown) => void; mock: { calls: unknown[][] } } | null = null;

function setupMocks() {
  vi.useFakeTimers();
  const store: Record<string, string> = {};
  (globalThis as any).localStorage = {
    getItem: (k: string) => (k in store ? store[k] : null),
    setItem: (k: string, v: string) => { store[k] = String(v); },
    removeItem: (k: string) => { delete store[k]; },
    clear: () => { for (const k of Object.keys(store)) delete store[k]; },
    key: () => null, get length() { return Object.keys(store).length; },
  };
  (globalThis as any).sessionStorage = (globalThis as any).localStorage;
  contentSpy = vi.spyOn(api.files, 'getContent').mockResolvedValue({
    content: 'hello world', isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 11,
  }) as never;
  vi.spyOn(api.files, 'getDiff').mockResolvedValue({ diff: null });
  vi.spyOn(api.files, 'fileUrl').mockReturnValue('http://localhost:5000/files/x');
}

function teardown() {
  vi.useRealTimers();
  uninstallFakeDom();
  vi.restoreAllMocks();
  contentSpy = null;
}

// Ввод в поле «Поиск по файлу»: React держит onChange в reactProps input'а
function typeInFind(container: unknown, value: string) {
  const input = findNodeByAttr(container as never, 'placeholder', 'Поиск по файлу');
  expect(input, 'поле «Поиск по файлу» на мобиле').not.toBeNull();
  const onChange = (reactProps(input as never) ?? {}) as { onChange?: (e: { target: { value: string } }) => void };
  return act(async () => { onChange.onChange!({ target: { value } }); });
}

const nLines = (n: number) =>
  Array.from({ length: n }, (_, i) => `line-${String(i + 1).padStart(4, '0')}`).join('\n');

describe('FileViewer мобильный (хвосты R-P4)', () => {
  beforeEach(setupMocks);
  afterEach(teardown);

  // п.2: окно 1000 строк + «показать ещё». Мутация «снять ограничение окна»
  // (lines.map вместо lines.slice(0, visibleCount)) → 'line-1001' есть сразу → red.
  it('п.2: MobileCodeView рендерит первые 1000 строк, «показать ещё» расширяет окно', async () => {
    contentSpy!.mockResolvedValue({ content: nLines(1500), isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 1 });
    const { container } = mountViewer(true);
    await flush();
    const text = textNodes(container as never).join('\n');
    expect(text, 'строка 1000 в окне').toContain('line-1000');
    expect(text, 'строка за окном не отрендерена').not.toContain('line-1001');
    const more = findNodeByAttr(container, 'data-testid', 'mobile-code-more');
    expect(more, 'кнопка «показать ещё» на месте').not.toBeNull();
    expect(textNodes(more as never).join(''), 'в кнопке остаток строк').toContain('500');
    const onClick = (reactProps(more as never) ?? {}) as { onClick?: () => void };
    await act(async () => { onClick.onClick!(); });
    const text2 = textNodes(container as never).join('\n');
    expect(text2, 'после клика отрендерен весь файл').toContain('line-1500');
    expect(findNodeByAttr(container, 'data-testid', 'mobile-code-more'), 'окно покрыло файл — кнопки нет').toBeNull();
  });

  // R-P4х M1: совпадение за окном достижимо кнопкой, окно вокруг совпадения.
  // Мутация «вернуть расширение окна под совпадение» → 'NEEDLE' виден до клика
  // и кнопки нет → red.
  it('R-P4х M1: совпадение за окном — кнопка «показать совпадение», окно вокруг совпадения', async () => {
    const lines = Array.from({ length: 1500 }, (_, i) => `line-${String(i + 1).padStart(4, '0')}`);
    lines[1200] = 'NEEDLE here';
    contentSpy!.mockResolvedValue({ content: lines.join('\n'), isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 1 });
    const { container } = mountViewer(true);
    await flush();
    await typeInFind(container, 'needle');
    // До клика совпадение за окном НЕ отрендерено — окно не расширено
    expect(textNodes(container as never).join(''), 'до клика совпадение не отрендерено').not.toContain('NEEDLE');
    const jump = findNodeByAttr(container, 'data-testid', 'mobile-code-jump-to-match');
    expect(jump, 'кнопка «показать совпадение» на месте').not.toBeNull();
    expect(textNodes(jump as never).join(''), 'кнопка называет номер строки').toContain('1201');
    const onClick = (reactProps(jump as never) ?? {}) as { onClick?: () => void };
    await act(async () => { onClick.onClick!(); });
    // Склейка без разделителя: совпадение подсвечено <mark> — текст строки разрезан
    // на узлы 'NEEDLE' + ' here', join('\n') разорвал бы фразу
    const text = textNodes(container as never).join('');
    expect(text, 'после клика совпадение на строке 1201 видно').toContain('NEEDLE here');
  });

  // R-P4х M1, проба из вердикта: файл 10 000 строк, редкое слово на строке 9000.
  // Мутация «снять потолок» (расширение окна под совпадение) → отрендерено ~9000
  // строк → first expect краснеет.
  it('R-P4х M1: 10 000 строк, совпадение на 9000 — окно остаётся в пределе', async () => {
    const lines = Array.from({ length: 10000 }, (_, i) => `line-${String(i + 1).padStart(4, '0')}`);
    lines[8999] = 'NEEDLE here';
    contentSpy!.mockResolvedValue({ content: lines.join('\n'), isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 1 });
    const { container } = mountViewer(true);
    await flush();
    await typeInFind(container, 'needle');
    // Строк в DOM не больше окна: считаем текстовые узлы содержимого 'line-NNNN'
    const countRendered = () => textNodes(container as never).filter(t => /^line-\d{4}$/.test(t)).length;
    expect(countRendered(), 'отрендерено не больше MOBILE_CODE_WINDOW').toBeLessThanOrEqual(1000);
    expect(textNodes(container as never).join(''), 'совпадение за окном не отрендерено').not.toContain('NEEDLE');
    const jump = findNodeByAttr(container, 'data-testid', 'mobile-code-jump-to-match');
    expect(jump, 'кнопка перехода к совпадению на месте').not.toBeNull();
    const onClick = (reactProps(jump as never) ?? {}) as { onClick?: () => void };
    await act(async () => { onClick.onClick!(); });
    expect(textNodes(container as never).join(''), 'после клика совпадение видно').toContain('NEEDLE here');
    expect(countRendered(), 'после клика окно всё ещё в пределе').toBeLessThanOrEqual(1000);
  });

  // Контракт П4: поиск по файлу со счётчиком совпадений. Мутация «счётчик всегда 0»
  // → '3' не появляется → red.
  it('поиск по файлу: счётчик показывает число совпадений', async () => {
    contentSpy!.mockResolvedValue({ content: 'aaa needle bbb\nneedle needle\n', isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 1 });
    const { container } = mountViewer(true);
    await flush();
    await typeInFind(container, 'needle');
    expect(textNodes(container as never).includes('3'), 'счётчик = 3').toBe(true);
  });

  // п.3: отказ для бинарника на мобиле — имя и размер в тексте. Мутация «вернуть
  // subtitle без имени» → 'readme.txt' не появляется → red.
  it('п.3: бинарник на мобиле — отказ с именем и размером', async () => {
    contentSpy!.mockResolvedValue({ content: null, isBinary: true, isImage: false, mimeType: 'application/octet-stream', fileSize: 5242880 });
    const { container } = mountViewer(true);
    await flush();
    const text = textNodes(container as never).join(' ');
    expect(text, 'заголовок отказа').toContain('Файл не прочитался');
    expect(text, 'имя файла возвращено').toContain('readme.txt');
    expect(text, 'размер возвращён').toContain('5.00 МБ');
    expect(text, 'формулировка П4').toContain('он двоичный или слишком большой');
  });

  // п.6: урезание зафиксировано — у .md на мобиле нет панели «Поиск по файлу»
  // (осознанно, см. комментарий у mobilePlainCode). Мутация «снять !isMarkdown из
  // mobilePlainCode» → панель появляется → red.
  it('п.6: .md на мобиле — панель «Поиск по файлу» не показана (урезание зафиксировано)', async () => {
    vi.spyOn(api.docs, 'scope').mockResolvedValue({ docTypes: [] } as never);
    const { container } = mountViewer(true, 'docs/readme.md');
    await flush();
    // Санити: файл открыт (шапка на месте), но панели поиска нет
    expect(findNodeByAttr(container, 'data-testid', 'file-name'), 'файл .md открыт').not.toBeNull();
    expect(findNodeByAttr(container, 'placeholder', 'Поиск по файлу'), 'панель поиска для markdown не показана').toBeNull();
  });
});
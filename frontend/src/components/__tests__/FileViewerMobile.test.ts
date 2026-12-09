// Хвосты ревью R-P4/R-P4х/R-P4м (коммиты caaab21a5, ecb4885b5, a31c33368, b353062e9):
// мобильный FileViewer. Кейсы на то, что реально изменилось:
//   • п.2 — MobileCodeView рендерится окном: первые 1000 строк + «показать ещё».
//     Мутация «снять ограничение окна» (lines.map вместо lines.slice) краснит
//     тест «окно в действии»;
//   • R-P4х M1 — совпадение поиска за окном НЕ расширяет окно (потолок рендера
//     инвариант): кнопка «показать совпадение» открывает окно вокруг совпадения;
//   • R-P4х m1 — смена файла на месте (onFilesChanged) сбрасывает окно до 1000;
//   • R-P4м 1 — сброс окна при смене файла происходит ПРИ РЕНДЕРЕ, а не эффектом:
//     наблюдатель перезаписей И пересозданий строк в DOM краснит до-фиксный
//     useEffect-вариант (первый коммит нового файла со старым окном);
//   • R-P4м 2 — смена файла сбрасывает и start окна: после «показать совпадение»
//     новый файл открывается с первой строки;
//   • R-P4х m2 — поле «Поиск по файлу» мобильное по флагу панели, не по ширине
//     окна (в тестах matchMedia.matches=false — без явного пропа minHeight 44 нет);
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
// Подписки onFilesChanged копим списком: кейс m1 дёргает их, чтобы контент сменился
// НА МЕСТЕ (без размонтирования MobileCodeView — как при внешней правке файла).
// Список, а не один обработчик: на FileViewer подписаны и сам вьюер, и useDocProps
// (последний при enabled=false — no-op), как в реальном event-bus.
const sigMocks = vi.hoisted(() => ({
  filesChanged: [] as ((e: { projectId: string; paths: string[] }) => void)[],
}));
vi.mock('../../lib/signalr', () => ({
  getConnection: () => ({ start: async () => {}, on: () => {}, stop: async () => {} }),
  onMessage: () => () => {},
  onPreviewMessage: () => () => {},
  onFilesChanged: (h: (e: { projectId: string; paths: string[] }) => void) => { sigMocks.filesChanged.push(h); return () => {}; },
  onGitStatusChanged: () => () => {},
  onLocalModelMessage: () => () => {},
  onReconnected: () => () => {},
  joinUser: async () => {},
}));

// Захват аргументов useToolbarOverflow (R-Р3х): согласованность «резерв ≥ пола имени»
// держится на значении reserve, переданном в бюджет полосы. В fakeDom у полосы нет
// clientWidth — реальный хук выходит рано и видимое число кнопок остаётся count; мок
// сохраняет это поведение, чтобы не менять результаты соседних кейсов, и копит вызовы.
const overflowMocks = vi.hoisted(() => ({ calls: [] as { count: number; reserve: number }[] }));
vi.mock('../../hooks/useToolbarOverflow', () => ({
  useToolbarOverflow: (opts: { count: number; reserve: number }) => {
    overflowMocks.calls.push(opts);
    return opts.count;
  },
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
  sigMocks.filesChanged.length = 0;
  overflowMocks.calls.length = 0;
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

// Ввод в поле «Поиск по файлу»: React держит onChange в reactProps input'а.
// Р-4: постоянной строки на мобиле нет — поле открывается тапом по лупе в шапке.
async function openFind(container: unknown) {
  if (findNodeByAttr(container as never, 'placeholder', 'Поиск по файлу')) return;
  const btn = findNodeByAttr(container as never, 'title', 'Поиск по файлу');
  expect(btn, 'лупа «Поиск по файлу» в шапке').not.toBeNull();
  const onClick = (reactProps(btn as never) ?? {}) as { onClick?: () => void };
  await act(async () => { onClick.onClick!(); });
}

async function typeInFind(container: unknown, value: string) {
  await openFind(container);
  const input = findNodeByAttr(container as never, 'placeholder', 'Поиск по файлу');
  expect(input, 'поле «Поиск по файлу» на мобиле').not.toBeNull();
  const onChange = (reactProps(input as never) ?? {}) as { onChange?: (e: { target: { value: string } }) => void };
  return act(async () => { onChange.onChange!({ target: { value } }); });
}

const nLines = (n: number) =>
  Array.from({ length: n }, (_, i) => `line-${String(i + 1).padStart(4, '0')}`).join('\n');

// Наблюдатель порядка сброса окна (R-P4м 1): считает ДВА механизма коммита React:
//   • перезаписи существующих текстовых узлов — чей ТЕКУЩИЙ текст совпал с pattern,
//     узел переводится в аксессор nodeValue и считает последующие записи;
//   • пересоздания новых текстовых узлов — document.createTextNode с текстом,
//     совпадающим с newPattern.
// Какой механизм сработает, зависит от рефакторинга рендера строк (ключи по номеру
// строки → переиспользование узлов и перезаписи; ключи по содержимому → пересоздание),
// но инвариант один: первый коммит нового файла уже с окном 1000. Счёт по УНИКАЛЬНЫМ
// узлам (Set): двойной вызов рендера/монтирования (гипотетический StrictMode — в
// текущей тест-инфре его нет, fakeDom рендерит без него) писал бы в те же узлы
// дважды, и счёт не удвоился бы — кейс не стал бы ложно-красным. Возвращает счётчик
// и restore патча createTextNode: корректность не должна держаться на неявной
// механике fakeDom (новый FDoc на каждый installFakeDom) — при смене механики
// патч утекл бы в соседние тесты. Аксессор nodeValue живёт на узле и выбрасывается
// вместе с FDoc — восстанавливать нечего.
function countLineWrites(container: unknown, pattern: RegExp, newPattern: RegExp): { count: () => number; restore: () => void } {
  const written = new Set<unknown>();
  const doc = (globalThis as any).document;
  const origCreate = doc.createTextNode;
  doc.createTextNode = (text: string) => {
    const node = origCreate.call(doc, text);
    if (newPattern.test(text)) written.add(node);
    return node;
  };
  const patch = (node: any) => {
    if (node.nodeType === 3 && pattern.test(node.nodeValue)) {
      let v: string = node.nodeValue;
      Object.defineProperty(node, 'nodeValue', {
        configurable: true,
        get: () => v,
        set: (nv: string) => { written.add(node); v = nv; },
      });
    }
    for (const c of node.childNodes) patch(c);
  };
  patch(container);
  return {
    count: () => written.size,
    restore: () => { doc.createTextNode = origCreate; },
  };
}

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

  // R-P4д3 (Major 1): после перехода к строке 9000 и смены запроса совпадение
  // в НАЧАЛЕ файла не теряется: кнопка перехода есть (совпадение левее окна),
  // по клику совпадение в DOM, окно в пределе. Мутация «matchBeyond снова
  // только вправо» → после смены запроса кнопки нет → red.
  it('R-P4д3: совпадение левее окна — кнопка перехода есть и работает', async () => {
    const lines = Array.from({ length: 10000 }, (_, i) => `line-${String(i + 1).padStart(4, '0')}`);
    lines[8999] = 'NEEDLE here';
    lines[4] = 'EARLY here';
    contentSpy!.mockResolvedValue({ content: lines.join('\n'), isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 1 });
    const { container } = mountViewer(true);
    await flush();
    await typeInFind(container, 'needle');
    const jump = findNodeByAttr(container, 'data-testid', 'mobile-code-jump-to-match');
    expect(jump, 'кнопка перехода к строке 9000 на месте').not.toBeNull();
    await act(async () => { (reactProps(jump as never) as { onClick: () => void }).onClick(); });
    // Окно у строки 9000 (8800–9800): меняем запрос на совпадение в начале файла
    await typeInFind(container, 'early');
    expect(textNodes(container as never).join(''), 'до клика EARLY не в DOM').not.toContain('EARLY');
    const jump2 = findNodeByAttr(container, 'data-testid', 'mobile-code-jump-to-match');
    expect(jump2, 'кнопка для совпадения левее окна на месте').not.toBeNull();
    expect(textNodes(jump2 as never).join(''), 'кнопка называет строку 5').toContain('строка 5');
    await act(async () => { (reactProps(jump2 as never) as { onClick: () => void }).onClick(); });
    const text = textNodes(container as never).join('');
    expect(text, 'после клика совпадение видно').toContain('EARLY here');
    const countRendered = () => textNodes(container as never).filter(t => /^line-\d{4}$/.test(t)).length;
    expect(countRendered(), 'окно всё ещё в пределе MOBILE_CODE_WINDOW').toBeLessThanOrEqual(1000);
  });

  // R-P4д3 (Major 2): после перехода к совпадению шапка файла достижима —
  // при windowStart > 0 есть кнопка «В начало», по клику строка 1 в DOM,
  // а старое совпадение остаётся достижимым (кнопка matchAfter). Мутация
  // «убрать кнопку В начало» → строка 1 недостижима → red.
  it('R-P4д3: после перехода к совпадению шапка достижима — кнопка «В начало»', async () => {
    const lines = Array.from({ length: 10000 }, (_, i) => `line-${String(i + 1).padStart(4, '0')}`);
    lines[8999] = 'NEEDLE here';
    contentSpy!.mockResolvedValue({ content: lines.join('\n'), isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 1 });
    const { container } = mountViewer(true);
    await flush();
    await typeInFind(container, 'needle');
    const jump = findNodeByAttr(container, 'data-testid', 'mobile-code-jump-to-match');
    expect(jump, 'кнопка перехода на месте').not.toBeNull();
    await act(async () => { (reactProps(jump as never) as { onClick: () => void }).onClick(); });
    expect(textNodes(container as never).join('\n'), 'окно у строки 9000: строка 1 не отрендерена').not.toContain('line-0001');
    const toStart = findNodeByAttr(container, 'data-testid', 'mobile-code-to-start');
    expect(toStart, 'кнопка «В начало» на месте').not.toBeNull();
    await act(async () => { (reactProps(toStart as never) as { onClick: () => void }).onClick(); });
    const text = textNodes(container as never).join('\n');
    expect(text, 'после клика строка 1 видна').toContain('line-0001');
    expect(text, 'окно в начале: строка 1001 не отрендерена').not.toContain('line-1001');
    expect(findNodeByAttr(container, 'data-testid', 'mobile-code-jump-to-match'), 'совпадение на 9000 остаётся достижимым').not.toBeNull();
  });

  // R-P4х m1: смена файла НА МЕСТЕ (onFilesChanged — внешняя правка, компонент не
  // перемонтируется) сбрасывает окно до 1000 строк. Мутация «убрать сброс при смене
  // контента» → файл B рендерится со старым окном 2000 → 'b-1001' виден → red.
  // Порядок сброса (при рендере vs отложенным эффектом) этот кейс НЕ ловит —
  // конечное состояние одинаково; его наблюдает соседний кейс R-P4м 1.
  it('R-P4х m1: смена файла через onFilesChanged сбрасывает окно до 1000 строк', async () => {
    contentSpy!.mockResolvedValue({ content: nLines(1500), isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 1 });
    const { container } = mountViewer(true);
    await flush();
    const more = findNodeByAttr(container, 'data-testid', 'mobile-code-more');
    expect(more, 'файл A: кнопка «показать ещё» на месте').not.toBeNull();
    await act(async () => { (reactProps(more as never) as { onClick: () => void }).onClick(); });
    expect(textNodes(container as never).join(''), 'файл A: окно расширено до всего файла').toContain('line-1500');
    // Файл изменён извне: контент меняется на месте, MobileCodeView не перемонтируется
    const bLines = Array.from({ length: 1500 }, (_, i) => `b-${String(i + 1).padStart(4, '0')}`);
    contentSpy!.mockResolvedValue({ content: bLines.join('\n'), isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 1 });
    await act(async () => { for (const h of sigMocks.filesChanged) h({ projectId: 'p1', paths: ['docs/readme.txt'] }); });
    await flush();
    const text = textNodes(container as never).join('\n');
    expect(text, 'файл B: строка 1000 в окне').toContain('b-1000');
    expect(text, 'файл B: окно сброшено — строка 1001 не отрендерена').not.toContain('b-1001');
    expect(findNodeByAttr(container, 'data-testid', 'mobile-code-more'), 'файл B: «показать ещё» вернулась').not.toBeNull();
  });

  // R-P4м 1: сброс окна при смене файла — ПРИ РЕНДЕРЕ, а не в useEffect (проба Глеба:
  // до-фиксный useEffect-вариант держал первый коммит нового файла со СТАРЫМ окном,
  // а кейс m1 проверял только конечное состояние и на эту поломку не краснел).
  // Наблюдатель: перезаписи узлов строк A (аксессор nodeValue) + пересоздания строк B
  // (createTextNode). Какой механизм сработает — зависит от рефакторинга рендера строк
  // (ключи по номеру строки → перезаписи; ключи по содержимому → пересоздания);
  // инвариант про ПОРЯДОК сброса: при рендере — ровно 1000 (окно 1000);
  // useEffect-вариант — 1500 (первый коммит со старым окном 2000 покрыл весь файл B,
  // хвост отбрасывается БЕЗ записей). Мутация «вернуть useEffect» → 1500 ≠ 1000 → red.
  it('R-P4м 1: смена файла сбрасывает окно при рендере — наблюдатель перезаписей строк', async () => {
    contentSpy!.mockResolvedValue({ content: nLines(1500), isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 1 });
    const { container } = mountViewer(true);
    await flush();
    // Старое окно расширяем до 2000: без этого до-фиксный вариант рисовал бы те же
    // 1000 строк и наблюдатель не различал бы Good/Bad
    const more = findNodeByAttr(container, 'data-testid', 'mobile-code-more');
    expect(more, 'файл A: кнопка «показать ещё» на месте').not.toBeNull();
    await act(async () => { (reactProps(more as never) as { onClick: () => void }).onClick(); });
    expect(textNodes(container as never).join(''), 'файл A: окно расширено до всего файла').toContain('line-1500');
    const observer = countLineWrites(container, /^line-\d{4}$/, /^b-\d{4}$/);
    try {
      expect(observer.count(), 'до смены файла записей нет').toBe(0);
      // Файл изменён извне: контент меняется на месте, MobileCodeView не перемонтируется
      const bLines = Array.from({ length: 1500 }, (_, i) => `b-${String(i + 1).padStart(4, '0')}`);
      contentSpy!.mockResolvedValue({ content: bLines.join('\n'), isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 1 });
      await act(async () => { for (const h of sigMocks.filesChanged) h({ projectId: 'p1', paths: ['docs/readme.txt'] }); });
      await flush();
      // Первый (и единственный) коммит нового файла — окно 1000 строк
      expect(observer.count(), 'первый коммит файла B: перезаписи + пересоздания ровно MOBILE_CODE_WINDOW').toBe(1000);
    } finally {
      observer.restore();
    }
  });

  // R-P4м 2: смена файла сбрасывает и start окна. После «показать совпадение» окно
  // открыто с середины (start=8800); смена файла на месте должна открыть новый файл
  // с первой строки. Мутация «сохранить start при сбросе» (start: win.start) → окно
  // нового файла открыто с 8800-й строки: 'b-0001' не в DOM, кнопка «В начало»
  // на месте → red.
  it('R-P4м 2: смена файла после перехода к совпадению открывает окно с первой строки', async () => {
    const lines = Array.from({ length: 10000 }, (_, i) => `line-${String(i + 1).padStart(4, '0')}`);
    lines[8999] = 'NEEDLE here';
    contentSpy!.mockResolvedValue({ content: lines.join('\n'), isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 1 });
    const { container } = mountViewer(true);
    await flush();
    await typeInFind(container, 'needle');
    const jump = findNodeByAttr(container, 'data-testid', 'mobile-code-jump-to-match');
    expect(jump, 'кнопка перехода к совпадению на месте').not.toBeNull();
    await act(async () => { (reactProps(jump as never) as { onClick: () => void }).onClick(); });
    expect(findNodeByAttr(container, 'data-testid', 'mobile-code-to-start'), 'после перехода окно с середины — «В начало» на месте').not.toBeNull();
    // Файл изменён извне: окно должно открыться с первой строки нового файла
    const bLines = Array.from({ length: 1500 }, (_, i) => `b-${String(i + 1).padStart(4, '0')}`);
    contentSpy!.mockResolvedValue({ content: bLines.join('\n'), isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 1 });
    await act(async () => { for (const h of sigMocks.filesChanged) h({ projectId: 'p1', paths: ['docs/readme.txt'] }); });
    await flush();
    const text = textNodes(container as never).join('\n');
    expect(text, 'файл B: первая строка в окне').toContain('b-0001');
    expect(text, 'файл B: окно в начале — строка 1001 не отрендерена').not.toContain('b-1001');
    expect(findNodeByAttr(container, 'data-testid', 'mobile-code-to-start'), 'файл B: окно с начала — кнопки «В начало» нет').toBeNull();
  });

  // R-P4х m2: поле «Поиск по файлу» мобильное по ЯВНОМУ пропу isMobile от панели.
  // В fakeDom matchMedia.matches=false — useIsMobile внутри TextField даёт false,
  // так что без пропа мобильный вид не включился бы. Мутация «убрать isMobile={isMobile}»
  // → нет minHeight 44 → red.
  it('R-P4х m2: поле «Поиск по файлу» — мобильный вид по флагу панели (minHeight 44)', async () => {
    contentSpy!.mockResolvedValue({ content: 'hello', isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 5 });
    const { container } = mountViewer(true);
    await flush();
    // Р-4: поле живёт под тапом по лупе, постоянной строки нет
    await openFind(container);
    const input = findNodeByAttr(container, 'placeholder', 'Поиск по файлу');
    expect(input, 'поле на месте').not.toBeNull();
    expect((input as { style: Record<string, string> }).style.minHeight, 'мобильное поле: minHeight 44').toBe('44px');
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

  // К5 (ДР-1, аудит 87845a16) + Р-3: на мобиле [data-testid="file-name"] был шириной 0 px —
  // трейлинг (чипы и трек вкладок) съедал всё место. Резерв поднят до 96 (макет «Просмотр
  // файла»: имя 90–110 px; прежние 72 резали длинное имя до «очень-дл…»). Плитка типа на
  // мобиле не рисуется, вкладки — кнопкой-меню, чипы на месте.
  // Мутации: снять nameMinWidth (min-width:0), вернуть 72, вернуть FileTypeTile на мобиле,
  // вернуть трек вкладок вместо кнопки-меню — каждый кейс краснеет.
  it('К5/Р-3: у имени файла на мобиле резерв 96 px, плитки типа нет, чип дерева на месте', async () => {
    contentSpy!.mockResolvedValue({
      content: 'hello world', isBinary: false, isImage: false,
      mimeType: 'application/json', fileSize: 11, branch: 'feat/mobile-unified-ui',
    });
    const { container } = mountViewer(true, 'docs/config.json', { sessionId: 's1' });
    await flush();
    const name = findNodeByAttr(container, 'data-testid', 'file-name');
    expect(name, 'имя файла в шапке').not.toBeNull();
    expect((name as unknown as { style: { minWidth?: string } }).style.minWidth, 'резерв имени на мобиле').toBe('96px');
    expect(findNodeByAttr(container, 'data-testid', 'file-type-tile'), 'плитка типа на мобиле не нужна').toBeNull();
    expect(findNodeByAttr(container, 'data-testid', 'file-tree-chip'), 'чип «из дерева» сохранён').not.toBeNull();
  });

  // R-Р3х: резерв useToolbarOverflow на мобиле следует за полом имени. Раньше резерв 90
  // был МЕНЬШЕ пола 96 — бюджет полосы недозарезервирован на 6 px, и в граничной
  // конфигурации на 360 то, что хук считал влезшим, вылезало за край. Теперь обе
  // величины выводятся из одной константы MOBILE_NAME_MIN_WIDTH.
  // Мутация «вернуть резерв 90» (отдельная константа) → reserve 90 < minWidth 96 → red.
  it('R-Р3х: резерв шапки useToolbarOverflow не меньше пола имени', async () => {
    contentSpy!.mockResolvedValue({ content: 'hello world', isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 11 });
    const { container } = mountViewer(true);
    await flush();
    const name = findNodeByAttr(container, 'data-testid', 'file-name');
    expect(name, 'имя файла в шапке').not.toBeNull();
    const minWidth = parseFloat((name as unknown as { style: { minWidth: string } }).style.minWidth);
    const call = overflowMocks.calls.at(-1);
    expect(call, 'useToolbarOverflow вызван с резервом').toBeTruthy();
    expect(call!.reserve, 'резерв ≥ полу имени').toBeGreaterThanOrEqual(minWidth);
  });

  // R-Z6 минор 2: значение зазора шапки на мобиле закреплено тестом. rowGap на мобиле
  // — TB.gap (8) независимо от ступени; CenterViewShell.test.ts подаёт gap пропсом и
  // решение FileViewer не проверяет, поэтому решение видно в DOM FileViewer: имя —
  // прямой ребёнок strip'а (CenterViewShell), у которого gap = rowGap.
  // Мутация «вернуть isMobile || tier === 'tight' ? SP.xs : TB.gap» → gap 4px → red.
  it('R-Z6 минор 2: зазор шапки на мобиле — TB.gap (8px), не SP.xs', async () => {
    contentSpy!.mockResolvedValue({ content: 'hello world', isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 11 });
    const { container } = mountViewer(true);
    await flush();
    const name = findNodeByAttr(container, 'data-testid', 'file-name');
    expect(name, 'имя файла в шапке').not.toBeNull();
    const strip = (name as unknown as { parentNode?: { style: Record<string, string> } }).parentNode;
    expect(strip, 'родитель имени — strip шапки').toBeTruthy();
    expect(strip!.style.gap, 'мобильный зазор шапки = TB.gap').toBe('8px');
  });

  // К5: при нескольких вкладках на мобиле они — кнопка текущей вкладки с меню, а не
  // растянутый трек PillSwitch: трек отнимал у имени файла десятки пикселей.
  // Мутация «вернуть трек на мобиле» (снять isMobile из условия меню-ветки) краснит кейс.
  it('К5: вкладки на мобиле — кнопка-меню «Вкладка: …», трек не растянут', async () => {
    (api.files.getDiff as unknown as { mockResolvedValue: (v: unknown) => void })
      .mockResolvedValue({ diff: 'diff --git a/config.json b/config.json' });
    const { container } = mountViewer(true, 'docs/config.json');
    await flush();
    expect(findNodeByAttr(container, 'title', 'Вкладка: Файл'), 'кнопка-меню вкладок на мобиле').not.toBeNull();
    // Сегменты трека несут aria-label = подписи вкладок; на мобиле их быть не должно
    expect(findNodeByAttr(container, 'aria-label', 'Файл'), 'трек вкладок не растянут на мобиле').toBeNull();
  });

  // п.6: урезание зафиксировано — у .md на мобиле нет панели «Поиск по файлу»
  // (осознанно, см. комментарий у mobilePlainCode). Р-4: панель открывается тапом, поэтому
  // доказывает урезание отсутствие самой лупы в шапке (без неё поле не открыть).
  // Мутация «снять !isMarkdown из mobilePlainCode» → лупа появляется → red.
  it('п.6: .md на мобиле — поиска по файлу нет (ни панели, ни лупы)', async () => {
    vi.spyOn(api.docs, 'scope').mockResolvedValue({ docTypes: [] } as never);
    const { container } = mountViewer(true, 'docs/readme.md');
    await flush();
    // Санити: файл открыт (шапка на месте), но поиска по файлу нет
    expect(findNodeByAttr(container, 'data-testid', 'file-name'), 'файл .md открыт').not.toBeNull();
    expect(findNodeByAttr(container, 'placeholder', 'Поиск по файлу'), 'панель поиска для markdown не показана').toBeNull();
    expect(findNodeByAttr(container, 'title', 'Поиск по файлу'), 'лупы поиска по файлу для markdown нет').toBeNull();
  });

  // Р-4 (макет «Просмотр файла»): постоянной строки «Поиск по файлу» под шапкой нет —
  // поле открывается тапом по лупе в шапке и работает как прежде (находит совпадения).
  // Мутации: вернуть постоянную строку (снять findOpen из условия) → «до тапа поля нет»
  // краснеет; убрать кнопку-лупу → openFind не находит её → red.
  it('Р-4: поиск по файлу — лупа в шапке, поле только по тапу', async () => {
    contentSpy!.mockResolvedValue({ content: 'aaa needle bbb\nneedle needle\n', isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 1 });
    const { container } = mountViewer(true);
    await flush();
    expect(findNodeByAttr(container, 'placeholder', 'Поиск по файлу'), 'до тапа поля нет').toBeNull();
    await openFind(container);
    expect(findNodeByAttr(container, 'placeholder', 'Поиск по файлу'), 'по тапу поле появилось').not.toBeNull();
    await typeInFind(container, 'needle');
    expect(textNodes(container as never).includes('3'), 'поиск находит 3 совпадения').toBe(true);
  });

  // Р-4: базовую вкладку «Файл» мобильное меню не рисует, и кнопка вкладок при одной
  // базовой вкладке не показывается вовсе (раньше это была постоянная кнопка «Вкладка: Файл»).
  // Мутация «вернуть базовую вкладку в мобильные tabOptions» (снять фильтр) → кнопка есть → red.
  it('Р-4: одна базовая вкладка — кнопки вкладок на мобиле нет', async () => {
    contentSpy!.mockResolvedValue({ content: 'hello world', isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 11 });
    const { container } = mountViewer(true);
    await flush();
    expect(findNodeByAttr(container, 'title', 'Вкладка: Файл'), 'кнопки вкладок при одной вкладке нет').toBeNull();
  });

  // Р-4: есть не-базовая вкладка (Diff) — кнопка вкладок на месте, но в её меню базового
  // пункта «Файл» нет, а Diff доступен. Мутация «снять фильтр базовых из меню» → 'Файл'
  // появляется в меню → red.
  it('Р-4: меню вкладок на мобиле без пункта «Файл», Diff доступен', async () => {
    (api.files.getDiff as unknown as { mockResolvedValue: (v: unknown) => void })
      .mockResolvedValue({ diff: 'diff --git a/readme.txt b/readme.txt' });
    const { container } = mountViewer(true);
    await flush();
    const btn = findNodeByAttr(container, 'title', 'Вкладка: Файл');
    expect(btn, 'кнопка вкладок при наличии Diff').not.toBeNull();
    const onClick = (reactProps(btn as never) ?? {}) as { onClick?: (e: { currentTarget: { getBoundingClientRect: () => DOMRect } }) => void };
    await act(async () => {
      onClick.onClick!({ currentTarget: { getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 } as DOMRect) } });
    });
    // Меню в anchor-режиме уходит порталом в body
    const body = (globalThis as unknown as { document: { body: unknown } }).document.body;
    const menuText = textNodes(body as never).join(' ');
    expect(menuText, 'в меню есть Diff').toContain('Diff');
    expect(menuText, 'базового пункта «Файл» в меню нет').not.toContain('Файл');
  });

  // Р-10 (макет «Просмотр файла»): колонка номеров строк 40 с подложкой bgInset.
  // Мутации: убрать background → red; сменить ширину → red.
  it('Р-10: номер строки в MobileCodeView — колонка 40 с подложкой', async () => {
    contentSpy!.mockResolvedValue({ content: 'one\ntwo\nthree', isBinary: false, isImage: false, mimeType: 'text/plain', fileSize: 13 });
    const { container } = mountViewer(true);
    await flush();
    const ln = findNodeByAttr(container, 'data-testid', 'mobile-code-lineno');
    expect(ln, 'колонка номеров в DOM').not.toBeNull();
    const style = (ln as unknown as { style: Record<string, string> }).style;
    expect(style.width, 'ширина колонки номеров').toBe('40px');
    expect(style.background, 'подложка колонки номеров').toBe('var(--c-bg-inset)');
  });
});
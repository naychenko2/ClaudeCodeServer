// Иконка файловой ссылки не мигает во время хода (дефект b1b799f7, c2):
// 1) перезагрузка индекса файлов (TTL 60 с) и смена ССЫЛКИ объекта проекта больше
//    не меняют identity карты components — react-markdown не размонтирует поддеревья
//    code/a, DeferredFileLink не теряет результат locate, иконка не пропадает;
// 2) seed из кэша locate (peekLocatedFile): перемонтированная разрешённая ссылка
//    сразу получает иконку на ПЕРВОМ кадре, без разрыва до ответа сети;
// 3) высота строки при разрешении не меняется: mono-FileLink несёт ту же типографику
//    И ту же модель строкового бокса, что fallback-код (INLINE_CODE): display:inline —
//    padding невидим для строкового бокса, иконка inline-block по центру строки и её не
//    поднимает. Старая геометрия (inline-flex + тот же padding) раздувала строку при
//    резолве на +1.84 px (b1b799f7, c2). Не-mono — не задаёт своих font-size/padding.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { act, createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('react-syntax-highlighter', () => ({ Prism: () => null }));
vi.mock('react-syntax-highlighter/dist/esm/styles/prism', () => ({ oneDark: {} }));
vi.mock('../MermaidDiagram', () => ({ MermaidDiagram: () => null }));
vi.mock('../../../lib/api', () => ({
  api: {
    files: {
      tree: vi.fn(() => Promise.resolve([])),
      locate: vi.fn(() => Promise.resolve([])),
      getContent: () => Promise.resolve({ content: null, isBinary: false, isImage: false }),
    },
  },
}));
vi.mock('../../../lib/offline', () => ({ readStoredToken: () => null }));

import { api } from '../../../lib/api';
import { MarkdownContent, DeferredFileLink, FileLink } from '../MarkdownContent';
import { ChatProjectContext, ChatOpenFileContext, ChatSessionContext } from '../contexts';
import { locateFile, peekLocatedFile } from '../../../lib/projectFileIndex';
import { findNodeByAttr, installFakeDom, mount } from './fakeDom';

const OPEN_FILE = () => {};

// Уникальный projectId на тест: стор projectFileIndex модульный, состояние перетекает
function wrap(children: ReactElement, pid: string, sess: string): ReactElement {
  return createElement(ChatProjectContext.Provider, { value: { id: pid, rootPath: '/repo' } },
    createElement(ChatOpenFileContext.Provider, { value: OPEN_FILE },
      createElement(ChatSessionContext.Provider, { value: sess }, children)));
}

interface ProbeNode { nodeType: number; getAttribute(n: string): string | null; childNodes: ProbeNode[]; }

// Есть ли в дереве узел с title, содержащим подстроку (FileLink ставит «Открыть {path}»)
function hasTitle(root: ProbeNode, needle: string): boolean {
  let hit = false;
  const walk = (x: ProbeNode) => {
    const t = x.getAttribute('title');
    if (t && t.includes(needle)) hit = true;
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return hit;
}

// Прогнать таймеры и все отложенные промисы под act
async function flush(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

let seq = 0;

describe('MarkdownContent: иконка файловой ссылки (b1b799f7, c2)', () => {
  beforeAll(() => installFakeDom());
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(api.files.tree).mockImplementation(() => Promise.resolve([]));
    vi.mocked(api.files.locate).mockImplementation(() => Promise.resolve([]));
  });
  afterEach(() => { vi.useRealTimers(); });

  // Мутация задания: вернуть fileIndex/project/onOpenFile в зависимости useMemo карты
  // components — перезагрузка индекса (второе сообщение → load по TTL) сменит ссылки
  // функций, react-markdown размонтирует поддерево ссылки, DeferredFileLink потеряет
  // hit и уйдёт в повторный locate (здесь — вечно висящий): иконка пропадёт, кейс
  // покраснеет на первом expect.
  it('перезагрузка индекса не размонтирует ссылку: иконка остаётся, locate не повторяется', async () => {
    const pid = `pj-flicker-${++seq}`;
    const sess = `sess-flicker-${seq}`;
    let locateCalls = 0;
    vi.mocked(api.files.tree)
      .mockResolvedValueOnce([] as never)   // первая загрузка дерева
      .mockResolvedValueOnce([] as never);  // перезагрузка по TTL — тот же состав, НОВЫЙ Map
    vi.mocked(api.files.locate).mockImplementation((() => {
      locateCalls++;
      // Первый locate отвечает находкой; любой повторный — виснет вечно: если ссылка
      // размонтировалась и запросила locate заново, иконка не вернётся никогда
      if (locateCalls === 1) return Promise.resolve([{ path: 'docs/new.md', isAnchor: false }] as never);
      return new Promise(() => {});
    }) as never);

    // Упоминание пути в БЭКТИКАХ: резолв упоминаний живёт в хэндлерах code/a
    const text = 'Смотри `docs/new.md` в ответе.';
    const a = mount(wrap(createElement(MarkdownContent, { text }), pid, sess));
    await flush(80); // дебаунс locate (50 мс) + промисы
    expect(hasTitle(a.container as never, 'Открыть docs/new.md'),
      'ссылка не стала ссылкой с иконкой после первого locate').toBe(true);

    // TTL индекса истёк: монтируется ВТОРОЕ сообщение — его mount-эффект зовёт load(),
    // дерево перечитывается, стор отдаёт новый Map всем подписчикам
    await flush(61_000);
    const b = mount(wrap(createElement(MarkdownContent, { text: 'x' }), pid, sess));
    await flush(10); // второе дерево пришло, подписчики перерисовались

    expect(hasTitle(a.container as never, 'Открыть docs/new.md'),
      'иконка пропала при перезагрузке индекса — ссылка размонтировалась (мигание)').toBe(true);
    expect(locateCalls, 'locate перезапрошен при перезагрузке индекса').toBe(1);
    a.root.unmount();
    b.root.unmount();
  });

  // Мутация задания: вернуть в зависимости useMemo объект project (а не примитивы) —
  // перерендер со НОВОЙ ссылкой проекта размонтировал бы поддеревья code/a.
  // Важно: наличие иконки и locateCalls не доказывают отсутствие remount — пересозданный
  // DeferredFileLink берёт seed из peekLocatedFile (кэш locate жив, TTL 60 с): иконка
  // появляется мгновенно, locateFile отвечает из кэша. Seed маскирует remount, поэтому
  // инвариант проверяется напрямую: DOM-узел ссылки НЕ пересоздан — тот же объект и он
  // всё ещё в дереве. При мутации поддерево размонтируется, узлы становятся НОВЫМИ.
  it('смена ссылки объекта проекта (то же содержимое) не пересоздаёт поддерево ссылки', async () => {
    const pid = `pj-proj-${++seq}`;
    const sess = `sess-proj-${seq}`;
    let locateCalls = 0;
    vi.mocked(api.files.locate).mockImplementation((() => {
      locateCalls++;
      if (locateCalls === 1) return Promise.resolve([{ path: 'docs/new.md', isAnchor: false }] as never);
      return new Promise(() => {});
    }) as never);

    const text = 'Смотри `docs/new.md` в ответе.';
    const { root, container } = mount(wrap(createElement(MarkdownContent, { text }), pid, sess));
    await flush(80);
    const linkNode = findNodeByAttr(container, 'title', 'Открыть docs/new.md');
    expect(linkNode, 'ссылка не стала ссылкой с иконкой после первого locate').toBeTruthy();

    // Родитель перерисовался с НОВЫМ объектом проекта (то же содержимое) — так бывает
    // при обновлении проекта во время хода (события дерева, refreshProject)
    await act(async () => {
      root.render(wrap(createElement(MarkdownContent, { text }), pid, sess));
    });
    await flush(10);

    expect(linkNode !== null && container.contains(linkNode),
      'поддерево ссылки размонтировано при смене ссылки объекта проекта — DOM-узел ' +
      'пересоздан (иконка от seed не мигает, но remount был)').toBe(true);
    expect(findNodeByAttr(container, 'title', 'Открыть docs/new.md'),
      'после перерендера найден другой DOM-узел — поддерево пересоздано').toBe(linkNode);
    expect(locateCalls, 'locate перезапрошен после смены ссылки проекта').toBe(1);
    root.unmount();
  });

  // Мутация задания: убрать seed из кэша в DeferredFileLink — SSR-раскладка (без
  // эффектов) потеряла бы иконку: markup краснеет.
  it('перемонтированная разрешённая ссылка получает иконку из кэша на первом кадре (SSR seed)', async () => {
    const pid = `pj-seed-${++seq}`;
    const sess = `sess-seed-${seq}`;
    vi.mocked(api.files.locate).mockResolvedValue([{ path: 'docs/new.md', isAnchor: false }] as never);

    // Прогрев кэша locate (реальный пакетный кэш projectFileIndex)
    const p = locateFile(pid, 'docs/new.md', sess);
    await flush(80);
    await p;
    expect(peekLocatedFile(pid, 'docs/new.md', sess)).toEqual({ path: 'docs/new.md', isAnchor: false });

    // SSR-рендер: эффекты не выполняются — иконка появляется только через seed
    const html = renderToStaticMarkup(
      wrap(createElement(DeferredFileLink, { raw: 'docs/new.md' }, 'docs/new.md'), pid, sess));
    expect(html).toContain('title="Открыть docs/new.md"');
  });

  // style="…" ПЕРВОГО элемента разметки (span-ссылка FileLink или code-фолбэк)
  function styleOfFirst(html: string): string {
    return /<[a-z]+[^>]*\sstyle="([^"]*)"/.exec(html)?.[1] ?? '';
  }

  // Раздувает ли style строковый бокс: padding входит в высоту строки только у
  // атомарного display (inline-flex/inline-block/…), у обычного inline — нет, он лежит
  // внутри чипа. Это и есть рассогласование двух состояний ленивой ссылки (b1b799f7,
  // c2): фолбэк <code> (inline) даёт строке типографику INLINE_CODE, а FileLink
  // (inline-flex) с тем же padding поднимал строку при резолве на +1.84 px.
  function inflatesLineBox(style: string): boolean {
    const display = /(?:^|;)display:([^;]+)/.exec(style)?.[1]?.trim() ?? 'inline';
    const atomic = ['inline-flex', 'inline-block', 'flex', 'block', 'grid', 'inline-grid'].includes(display);
    if (!atomic) return false;
    const pad = /(?:^|;)padding:([^;]+)/.exec(style)?.[1]?.trim();
    if (!pad) return false;
    const top = pad.trim().split(/\s+/)[0]; // «верх …» или одно значение на все стороны
    return parseFloat(top) > 0;
  }

  // Мутации: 1) вернуть mono-FileLink на inline-flex с тем же padding — первый кейс
  // краснеет (padding снова входит в строчный бокс — строка при резолве выросла бы);
  // 2) убрать у mono-FileLink INLINE_CODE — краснеет типографика; 3) сделать фолбэк
  // атомарным — краснеет регресс ниже (строка выросла бы ещё до резолва).
  it('высота при разрешении не меняется: mono-FileLink = геометрия кода-фолбэка', () => {
    const link = renderToStaticMarkup(
      createElement(FileLink, { path: 'a/b.ts', onOpen: OPEN_FILE, mono: true }, 'a/b.ts'));
    // INLINE_CODE (фолбэк DeferredFileLink, mono): font 0.88em + padding 1px 5px
    expect(link).toContain('font-size:0.88em');
    expect(link).toContain('padding:1px 5px');
    // Та же модель строкового бокса, что у фолбэка <code>: обычный inline — padding
    // невидим для строки; иконка inline-block с центрированием по строке (14 px
    // помещаются в область контента строки и строку не поднимают)
    expect(link).toContain('display:inline;');
    expect(link).toContain('vertical-align:middle');
  });

  // Регрессия дефекта b1b799f7 (c2): рассогласование геометрии фолбэка и FileLink.
  // Мутация «вернуть старую геометрию» (FileLink снова inline-flex + padding 1px 5px):
  // первый ассерт краснеет — атомарный display с вертикальным padding раздувает
  // строковый бокс, и высота строки при разрешении lazy-ссылки меняется (+1.84 px на
  // 1280 и +1.85 px на 360 по замерам Веры). Мутация «фолбэк тоже атомарный» — краснеет второй
  // (строка выросла бы уже до резолва, относительно обычного <code> в той же ленте).
  // Откат обеих мутаций — зелёный. Живой Δ высоты подтверждает Playwright-замер.
  it('FileLink и фолбэк-код не раздувают строчный бокс — высота строки при разрешении совпадает', () => {
    const linkHtml = renderToStaticMarkup(
      createElement(FileLink, { path: 'a/b.ts', onOpen: OPEN_FILE, mono: true }, 'a/b.ts'));
    // Холодный кэш locate: SSR-рендер DeferredFileLink (эффекты не выполняются) даёт
    // фолбэк <code style=INLINE_CODE> — состояние «до ответа locate»
    const fbHtml = renderToStaticMarkup(
      createElement(DeferredFileLink, { raw: 'x/y-cold.md', mono: true }, 'x/y-cold.md'));
    expect(fbHtml, 'фолбэк отрисован не <code> — базовое состояние потеряно').toContain('<code');
    const linkStyle = styleOfFirst(linkHtml);
    const fbStyle = styleOfFirst(fbHtml);
    expect(inflatesLineBox(linkStyle),
      'FileLink раздувает строчный бокс (атомарный display с вертикальным padding) — ' +
      'высота строки при резолве lazy-ссылки изменится').toBe(false);
    expect(inflatesLineBox(fbStyle),
      'фолбэк раздувает строчный бокс — высота строки изменится ещё до резолва, ' +
      'относительно обычного кода в ленте').toBe(false);
    // Типографика чипа при этом одна и та же — INLINE_CODE в обоих состояниях
    expect(linkStyle).toContain('padding:1px 5px');
    expect(fbStyle).toContain('padding:1px 5px');
  });

  it('не-mono FileLink не задаёт своих font-size/padding — метрики строки наследуются', () => {
    const link = renderToStaticMarkup(
      createElement(FileLink, { path: 'a/b.ts', onOpen: OPEN_FILE }, 'a/b.ts'));
    expect(link, 'FileLink задал свой размер шрифта — высота строки при разрешении меняется').not.toContain('font-size:');
    expect(link, 'FileLink задал свой padding — высота строки при разрешении меняется').not.toContain('padding:');
  });
});
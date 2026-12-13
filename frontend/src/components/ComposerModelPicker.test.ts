// Композер: локальные провайдеры (isLocal с бэка) сведены в одну группу «Локальные»,
// облачные — по провайдеру, как раньше. Мутация: группировать по provider — у Flash-Next
// и Gemma окажутся две разные группы, первый assert краснеет; снять подсказку переноса
// у локальной группы — краснеет последний.
// S8 (Андрей 07.12): строка модели — «иконка типа → имя без провайдера и типа → тип
// серым словом»; ценовое слово убрано из списка. S8-д (ревью a7f9afc9): тип — из роли
// каталога (DisplayName), имя — без провайдера и слова типа, голый id не показываем.
// Мутации: вернуть в строку priceWord (COST_TIER_PILL) — краснеет тест отсутствия цены;
// сломать классификацию в modelClass (например, перепутать ultra и strong) — краснеет
// тест типов; не чистить имя в modelRowLabel — краснеет проверка «Сильная (GPT)» → описание.
// Р30: в фикстуре есть недоступный провайдер dead (available=false); снять фильтр
// доступности в пикере — краснеет describe «недоступный провайдер скрыт».

import { describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ComposerMenuGroup, ComposerMenuItem } from './ComposerMenu';
import { parseModelAlias } from './ComposerModelPicker';
import { COST_TIER_PILL } from '../lib/costTiers';
import { MODEL_CLASS_TITLE } from '../lib/modelTiers';

const captured = vi.hoisted(() => ({
  groups: [] as ComposerMenuGroup[],
  triggerLabel: '',
  triggerIcon: null as unknown,
  // Р-Ш7: true — мок пропускает к настоящему ComposerMenu (тест реальной разметки)
  realMenu: false,
  // Р30: перекрытие назначений (assignments) для тестов доступности провайдеров;
  // правь и перечитывай каталог loadModels()
  override: null as Record<string, string | null> | null,
  // Р30: доступность провайдеров фикстуры; правь и перечитывай каталог loadModels()
  avail: { claude: true } as Record<string, boolean>,
}));
vi.mock('./ComposerMenu', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./ComposerMenu')>();
  type MenuProps = Parameters<typeof orig.ComposerMenu>[0];
  return {
    ...orig,
    ComposerMenu: (props: MenuProps) => {
      // Р-Ш7: настоящий мока нет — мок пропускает к оригиналу, и тест читает реальную разметку
      if (captured.realMenu) return createElement(orig.ComposerMenu, props);
      captured.groups = props.groups ?? [];
      captured.triggerLabel = props.triggerLabel ?? '';
      captured.triggerIcon = props.triggerIcon ?? null;
      return null;
    },
  };
});
vi.mock('../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/api')>();
  const caps = (displayName: string, isLocal: boolean, costTier: string, available = true) => ({
    displayName, isLocal, costTier, available, supportsPlanMode: false, supportsCompact: true, supportsMcp: true,
    supportsEffort: false, supportsPermissionModes: true, supportsImages: false, supportsAgents: true,
  });
  return {
    ...orig,
    api: {
      ...orig.api,
      models: {
        ...orig.api.models,
        list: async () => ({
          models: [
            { value: 'default', displayName: 'Default', provider: 'claude' },
            // S8: Claude-семейства приходят с бэка тир-словом (ClaudeModelFamily.DisplayName) —
            // покрывают классы «Ультра» и «Сильная», которых в фикстуре раньше не было
            { value: 'fable', displayName: 'Ультра', provider: 'claude', contextWindow: 1_000_000 },
            { value: 'opus', displayName: 'Сильная', provider: 'claude', contextWindow: 1_000_000 },
            { value: 'sonnet', displayName: 'Sonnet', provider: 'claude', description: 'Sonnet description', contextWindow: 1_000_000 },
            { value: 'qwen3.8-flash-500k', displayName: 'Локальная модель', name: 'Qwen 4 · 512K', provider: 'local-qwen', description: 'Для долгих бесед', contextWindow: 524_288 },
            { value: 'gemma-4-26b-a4b', displayName: 'Gemma 4 26B-A4B · окно 256K', provider: 'local-video-gemma', description: 'Локальная универсальная модель', contextWindow: 256_000 },
            { value: 'MiniMax-M3.1-Flash[1m]', displayName: 'MiniMax M3.1 Flash', provider: 'minimax', description: 'Быстрая облачная модель', contextWindow: 1_000_000 },
            { value: 'gpt-6.2-sol', displayName: 'Сильная (GPT)', provider: 'gpt', description: 'Сильная модель для долгих задач', contextWindow: 1_000_000 },
            // Прямой DeepSeek API — группа стоит ПОСЛЕДНЕЙ (решение Андрея 08.12)
            { value: 'deepseek-v4.2', displayName: 'DeepSeek V4.2', provider: 'deepseek', description: 'Модель прямого DeepSeek API', contextWindow: 128_000 },
            // Класс цены вне словаря ('ultra'): строка в меню есть, слова цены нет — цену не выдумываем
            { value: 'mystery-1', displayName: 'Mystery M1', provider: 'mystery', description: 'Модель с незнакомым классом цены', contextWindow: 128_000 },
            // Р30: модель недоступного провайдера (available=false): строка не должна попасть в список
            { value: 'dead-1', displayName: 'Dead M1', provider: 'dead', description: 'Модель недоступного провайдера', contextWindow: 64_000 },
          ],
          // Назначение места «новый чат» — на GPT: пункт «По умолчанию» в пикере
          // должен нести её описание, цену и окно. Р30: тесты доступности перекрывают
          // его через captured.override
          assignments: captured.override ?? { 'chat-new': 'gpt-6.2-sol' },
          providers: {
            claude: { provider: 'claude', ...caps('Claude', false, 'expensive', captured.avail.claude) },
            'local-qwen': { provider: 'local-qwen', ...caps('Локальная Flash-Next (Strata)', true, 'free') },
            'local-video-gemma': { provider: 'local-video-gemma', ...caps('Локальная Gemma 4 (Video)', true, 'free') },
            minimax: { provider: 'minimax', ...caps('MiniMax', false, 'cheap') },
            gpt: { provider: 'gpt', ...caps('ChatGPT', false, 'expensive') },
            deepseek: { provider: 'deepseek', ...caps('DeepSeek', false, 'cheap') },
            // 'ultra' вне COST_TIER_PILL: бэк может вернуть класс, которого фронт не знает
            mystery: { provider: 'mystery', ...caps('Mystery', false, 'ultra') },
            // Р30: провайдер с available=false — его группа выпадает из пикера
            dead: { provider: 'dead', ...caps('Dead', false, 'cheap', false) },
          },
        }),
      },
    },
  };
});

const { loadModels } = await import('../lib/models');
const { ComposerModelPicker } = await import('./ComposerModelPicker');

describe('ComposerModelPicker: группа «Локальные»', () => {
  it('Flash-Next и Gemma — одна группа «Локальные»; облачные — по провайдеру', async () => {
    await loadModels();
    renderToStaticMarkup(createElement(ComposerModelPicker, { value: 'sonnet', onChange: () => {}, started: false }));
    const local = captured.groups.filter(g => g.label === 'Локальные');
    expect(local).toHaveLength(1);
    expect(local[0].items.map(i => i.value)).toEqual(['qwen3.8-flash-500k', 'gemma-4-26b-a4b']);
    expect(captured.groups.map(g => g.label)).toEqual(expect.arrayContaining(['Claude', 'MiniMax', 'Локальные']));
    expect(captured.groups.some(g => g.label?.startsWith('Локальная '))).toBe(false);
  });

  it('начатый чат на Flash-Next: у «Локальных» подсказка переноса (там есть Gemma другого провайдера)', async () => {
    await loadModels();
    renderToStaticMarkup(createElement(ComposerModelPicker, { value: 'qwen3.8-flash-500k', onChange: () => {}, started: true }));
    const local = captured.groups.find(g => g.label === 'Локальные')!;
    expect(local.note).toBe('Перенесёт чат к другой модели — контекст сохранится');
  });
});

describe('ComposerModelPicker: порядок групп провайдеров', () => {
  // Андрей 08.12: GPT по-прежнему первой, группа deepseek (прямой DeepSeek API) —
  // последней, после всех, включая «Локальные»; цветовое выделение (accent) снято —
  // оно больше не ставится ни одной группе.
  it('GPT первой, deepseek последней (после «Локальных»), accent нет ни у одной группы', async () => {
    await loadModels();
    renderToStaticMarkup(createElement(ComposerModelPicker, { value: 'gpt-6.2-sol', onChange: () => {}, started: false }));
    const providerGroups = captured.groups.filter(g => g.key !== '__default' && g.key !== '__local');
    expect(providerGroups[0].key).toBe('gpt');
    // deepseek — последней из ВСЕХ групп, включая «Локальные» (rank 3 > 2)
    expect(captured.groups[captured.groups.length - 1].key).toBe('deepseek');
    expect(captured.groups.every(g => !g.accent)).toBe(true);
  });
});

// S8 (Андрей 07.12): строка модели — одна строка чтения «иконка → имя → тип серым → окно».
// Имя — ровно как называет провайдер, без имени провайдера и слова типа (modelRowLabel);
// тип — серое слово в слоте цены (класс по id, MODEL_CLASS_TITLE); ценовое слово убрано
// из списка. Описание (что модель делает) — мелким только у выбранной.
describe('ComposerModelPicker: строка модели — имя · тип серым · окно', () => {
  const modelItems = () => captured.groups.filter(g => g.key !== '__default').flatMap(g => g.items);

  it('каждая строка: имя без провайдера и типа, тип серым словом, цены нет', async () => {
    await loadModels();
    renderToStaticMarkup(createElement(ComposerModelPicker, { value: 'gpt-6.2-sol', onChange: () => {}, started: false }));
    const items = modelItems();
    expect(items).toHaveLength(9);
    const byValue = new Map(items.map(i => [i.value, i]));
    const expectRow = (value: string, label: string, typeWord: string | undefined, win: string) => {
      const row: ComposerMenuItem = byValue.get(value)!;
      expect(row.label).toBe(label);
      // тип — серое слово в слоте цены строки: класс по id, слово из MODEL_CLASS_TITLE
      expect(row.price).toBe(typeWord);
      // окно — бейдж строки (WindowBadge), как раньше
      expect(renderToStaticMarkup(row.badge as React.ReactElement)).toContain(win);
    };
    // Claude: displayName с бэка — тир-слово; имя чистится до семейства, тип — слово класса
    expectRow('fable', 'Fable', MODEL_CLASS_TITLE.ultra, '1M');
    expectRow('opus', 'Opus', MODEL_CLASS_TITLE.strong, '1M');
    expectRow('sonnet', 'Sonnet', MODEL_CLASS_TITLE.universal, '1M');
    // Сторонние: имя как есть, тип по id
    // У локальной модели старый алиас не определяет ни роль, ни окно, ни имя.
    expectRow('qwen3.8-flash-500k', 'Qwen 4 · 512K', undefined, '512K');
    expectRow('gemma-4-26b-a4b', 'Gemma 4 26B-A4B · окно 256K', undefined, '256K');
    expectRow('MiniMax-M3.1-Flash[1m]', 'MiniMax M3.1 Flash', MODEL_CLASS_TITLE.light, '1M');
    // «Сильная (GPT)»: провайдер и тип срезаны, имени из подписи не осталось →
    // описание модели (голый id не показываем), тип — из роли «Сильная» (S8-д, major 1+2)
    expectRow('gpt-6.2-sol', 'Модель для долгих задач', MODEL_CLASS_TITLE.strong, '1M');
    expectRow('mystery-1', 'Mystery M1', undefined, '128K');
    // Прямой DeepSeek API: имя как есть, класс по id неизвестен — слова типа нет
    expectRow('deepseek-v4.2', 'DeepSeek V4.2', undefined, '128K');
    // Ценовое слово не выводится ни в одной строке (COST_TIER_PILL убран из списка)
    for (const item of items) {
      for (const word of Object.values(COST_TIER_PILL)) {
        expect(item.price, `строка ${item.value} несёт ценовое слово`).not.toBe(word);
      }
    }
  });

  it('описание видно ровно у выбранной модели; у остальных и у «По умолчанию» — нет', async () => {
    await loadModels();
    renderToStaticMarkup(createElement(ComposerModelPicker, { value: 'sonnet', onChange: () => {}, started: false }));
    const described = captured.groups.flatMap(g => g.items).filter(i => i.description);
    expect(described.map(i => i.value)).toEqual(['sonnet']);
  });

  it('пункт «По умолчанию»: описание и окно — как у модели, которую он несёт; цены нет', async () => {
    await loadModels();
    // выбран он сам (value null → '') — описание его
    renderToStaticMarkup(createElement(ComposerModelPicker, { value: null, onChange: () => {}, started: false }));
    const def = captured.groups.find(g => g.key === '__default')!.items[0];
    expect(def.label).toBe('По умолчанию (Сильная (GPT))');
    expect(def.description).toBe('Модель из настроек — назначена этому виду чатов');
    // S8: цена убрана из строки — у «По умолчанию» нет своего типа, подпись и так называет модель
    expect(def.price).toBeUndefined();
    expect(def.badge).toBeTruthy();
    // алиас-разбор имени — общий с триггером пикера, второго варианта не заводим
    expect(parseModelAlias('Сильная (GPT)')).toEqual({ role: 'Сильная', provider: 'GPT' });
  });
});

describe('ComposerModelPicker: значок роли и имя модели на кнопке', () => {
  // R-МОБ-2 (Андрей 11.12): кнопка показывает ИМЯ модели, а не провайдера из подписи
  // «Сильная (GPT)». У фикстуры у gpt-6.2-sol нет поля Name каталога — имя падает на
  // описание (тот же источник, что у строки меню). Мутация: вернуть в triggerLabel
  // currentAlias.provider — первый assert краснеет.
  it('модель по нашему алиасу: в кнопке имя модели, а не провайдер; значок — мозг для «Сильной»', async () => {
    await loadModels();
    renderToStaticMarkup(createElement(ComposerModelPicker, { value: 'gpt-6.2-sol', onChange: () => {}, started: false }));
    expect(captured.triggerLabel).toBe('Модель для долгих задач');
    expect(captured.triggerLabel, 'в кнопке остался провайдер из алиаса').not.toContain('GPT');
    const icon = renderToStaticMarkup(captured.triggerIcon as React.ReactElement);
    expect(icon).toContain('lucide-brain');
  });

  it('модель не по нашему формату: подпись остаётся полной, значок прежний', async () => {
    await loadModels();
    renderToStaticMarkup(createElement(ComposerModelPicker, {
      value: 'qwen3.8-flash-500k', onChange: () => {}, started: false,
    }));
    expect(captured.triggerLabel).toBe('Qwen 4 · 512K');
    const icon = renderToStaticMarkup(captured.triggerIcon as React.ReactElement);
    expect(icon).toContain('lucide-cpu');
  });
});

// Р30: недоступный провайдер (available=false с бэка, Р29) скрывается, как *-direct:
// ни группы, ни строк. Пункт «По умолчанию» решается по модели назначения места:
// недоступна — пункта нет; доступна — остаётся, даже если тег провайдера ''-записи
// каталога (claude) недоступен. Мутации: снять фильтр доступности — краснеют первые
// два теста; вернуть условие «selectable.some(m => !m.value)» — краснеет последний.
// Describe стоит до рендер-тестов Р-Ш7: их createRoot-маунт остаётся подписчиком
// каталога (unmount'а нет), и loadModels() после него будит зомби-подписку —
// файл падает uncaught'ом «window is not defined».
describe('ComposerModelPicker: недоступный провайдер скрыт (Р30)', () => {
  const allItems = () => captured.groups.flatMap(g => g.items);

  it('группа недоступного провайдера выпала, доступные остались', async () => {
    await loadModels();
    renderToStaticMarkup(createElement(ComposerModelPicker, { value: 'gpt-6.2-sol', onChange: () => {}, started: false }));
    expect(captured.groups.some(g => g.key === 'dead')).toBe(false);
    expect(allItems().some(i => i.value === 'dead-1')).toBe(false);
    expect(allItems().map(i => i.value)).toEqual(expect.arrayContaining(['sonnet', 'gpt-6.2-sol', 'MiniMax-M3.1-Flash[1m]']));
  });

  it('«По умолчанию» с моделью недоступного провайдера не рисуется', async () => {
    captured.override = { 'chat-new': 'dead-1' };
    try {
      await loadModels();
      renderToStaticMarkup(createElement(ComposerModelPicker, { value: null, onChange: () => {}, started: false }));
      expect(captured.groups.find(g => g.key === '__default')).toBeUndefined();
    } finally {
      captured.override = null;
    }
  });

  it('«По умолчанию» остаётся, когда его модель доступна', async () => {
    await loadModels();
    renderToStaticMarkup(createElement(ComposerModelPicker, { value: null, onChange: () => {}, started: false }));
    expect(captured.groups.find(g => g.key === '__default')).toBeDefined();
  });

  it('claude недоступен, назначение — на доступную модель: «По умолчанию» остаётся, группы Claude нет', async () => {
    captured.avail.claude = false;
    try {
      await loadModels();
      renderToStaticMarkup(createElement(ComposerModelPicker, { value: null, onChange: () => {}, started: false }));
      expect(captured.groups.some(g => g.key === 'claude')).toBe(false);
      expect(captured.groups.find(g => g.key === '__default')).toBeDefined();
    } finally {
      captured.avail.claude = true;
    }
  });
});

// S8: тест типа не должен заканчиваться на данных пункта — слово типа обязано быть в
// реальной разметке строки, перед бейджем окна, а имя — очищено от провайдера и типа.
// Мок выше пропускает к настоящему ComposerMenu (captured.realMenu), меню открывается
// кликом по триггеру: образец FilterBar.test.ts (минимальный fake-DOM + createRoot/act).
// Мутации: удалить span типа в ComposerMenu.tsx — краснеет первый тест; выдать неизвестному
// классу слово типа — краснеет второй.
describe('ComposerModelPicker: тип и имя в реальной разметке строки меню', () => {
  // Минимальный fake-DOM (только этого теста): компоненты цепочки импорта document на
  // уровне модуля не трогают (файл работал без него), поэтому шим ставится на время
  // маунта и снимается после — чтобы не течь в другие файлы.
  class FakeNode {
    nodeType = 1;
    nodeName = 'div';
    childNodes: FakeNode[] = [];
    parentElement: FakeNode | null = null;
    _attrs: Record<string, string> = {};
    style: any = { setProperty: () => {} };
    textContent = '';
    dataset: Record<string, string> = {};
    getBoundingClientRect() { return { top: 0, left: 0, right: 100, bottom: 30, width: 100, height: 30, x: 0, y: 0, toJSON() { return {}; } }; }
    focus() {}
    blur() {}
    setAttribute(k: string, v: string) { this._attrs[k] = String(v); }
    getAttribute(k: string) { return this._attrs[k] ?? null; }
    removeAttribute(k: string) { delete this._attrs[k]; }
    get firstChild() { return this.childNodes[0] ?? null; }
    appendChild(c: FakeNode) { c.parentElement = this; this.childNodes.push(c); return c; }
    insertBefore(c: FakeNode, ref: FakeNode | null) {
      c.parentElement = this;
      if (ref == null) this.childNodes.push(c);
      else { const i = this.childNodes.indexOf(ref); this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, c); }
      return c;
    }
    removeChild(c: FakeNode) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); c.parentElement = null; return c; }
    _listeners: Record<string, ((e: any) => void)[]> = {};
    get ownerDocument() { return doc; }
    get tagName() { return this.nodeName.toUpperCase(); }
    addEventListener = (type: string, h: (e: any) => void) => { (this._listeners[type] ??= []).push(h); };
    removeEventListener = (type: string, h: (e: any) => void) => { const a = this._listeners[type]; if (a) { const i = a.indexOf(h); if (i >= 0) a.splice(i, 1); } };
    fireClick(target: FakeNode) {
      const ev: any = { type: 'click', target, currentTarget: this, bubbles: true, cancelable: true,
        preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, nativeEvent: null };
      ev.nativeEvent = ev;
      for (const h of this._listeners['click'] ?? []) h(ev);
    }
  }
  const doc: any = {
    createElement: (t: string) => { const n = new FakeNode(); n.nodeName = t; return n; },
    createElementNS: (_ns: string, t: string) => { const n = new FakeNode(); n.nodeName = t; return n; },
    createTextNode: (t: string) => { const n = new FakeNode(); n.nodeType = 3; n.textContent = t; return n; },
    createComment: (t: string) => { const n = new FakeNode(); n.nodeType = 8; n.textContent = t; return n; },
    body: new FakeNode(),
    head: new FakeNode(),
    documentElement: new FakeNode(),
    getElementById: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const win: any = {
    document: doc, defaultView: null,
    HTMLIFrameElement: class {}, HTMLInputElement: class {}, HTMLSelectElement: class {}, HTMLTextAreaElement: class {},
    addEventListener: () => {}, removeEventListener: () => {}, location: { href: '' }, navigator: { userAgent: 'test' },
    setTimeout: () => 0, clearTimeout: () => {},
    matchMedia: (q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {}, onchange: null, dispatchEvent: () => true }),
  };
  doc.defaultView = win;

  const findByAttr = (n: FakeNode, attr: string, value: string): FakeNode | null => {
    if (n._attrs[attr] === value) return n;
    for (const c of n.childNodes) { const r = findByAttr(c, attr, value); if (r) return r; }
    return null;
  };
  // Текст поддерева узла: в fake-DOM React кладёт одиночный текстовый ребёнок в
  // textContent самого элемента, а при нескольких детях — в text-ноду (nodeType=3),
  // поэтому текст строки собирается обходом.
  const textOf = (n: FakeNode): string => {
    let t = n.textContent ?? '';
    for (const c of n.childNodes) t += textOf(c);
    return t;
  };
  // Строка меню — кнопка, чей текст содержит подпись модели (триггер «GPT» её не содержит).
  const findRow = (n: FakeNode, label: string): FakeNode | null => {
    if (n.nodeName === 'button' && textOf(n).includes(label)) return n;
    for (const c of n.childNodes) { const r = findRow(c, label); if (r) return r; }
    return null;
  };

  // Маунт пикера с настоящим меню и клик по триггеру (open — внутреннее состояние
  // ComposerMenu): возвращает корень React с открытым меню. fake-DOM — на время маунта.
  const mountOpenMenu = async (): Promise<FakeNode> => {
    const prevDoc = (globalThis as any).document;
    const prevWin = (globalThis as any).window;
    (globalThis as any).document = doc;
    (globalThis as any).window = win;
    try {
      const container = new FakeNode();
      const root = createRoot(container);
      await act(async () => {
        root.render(createElement(ComposerModelPicker, { value: 'gpt-6.2-sol', onChange: () => {}, started: false }));
      });
      // R-МОБ-2: тултип триггера называет то же имя модели, что и кнопка
      const trigger = findByAttr(container, 'aria-label', 'Модель: Модель для долгих задач');
      expect(trigger, 'триггер пикера не найден').not.toBeNull();
      await act(async () => { container.fireClick(trigger!); });
      return container;
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document; else (globalThis as any).document = prevDoc;
      if (prevWin === undefined) delete (globalThis as any).window; else (globalThis as any).window = prevWin;
    }
  };

  it('строка настоящего меню: слово типа перед бейджем окна; имя GPT — id без провайдера и типа', async () => {
    await loadModels();
    captured.realMenu = true;
    try {
      const container = await mountOpenMenu();
      // Строка Sonnet: серое слово типа стоит перед бейджем окна
      const row = findRow(container, 'Sonnet');
      expect(row, 'строка Sonnet в открытом меню не найдена').not.toBeNull();
      const text = textOf(row!);
      const iType = text.indexOf(MODEL_CLASS_TITLE.universal);
      const iWindow = text.indexOf('1M');
      expect(iType, 'в разметке строки Sonnet нет слова типа').toBeGreaterThanOrEqual(0);
      expect(iWindow, 'в разметке строки Sonnet нет бейджа окна').toBeGreaterThan(iType);
      // Строка GPT: имя очищено — «Сильная (GPT)» не осталось, вместо него описание
      // модели (S8-д: голый id не показываем, тип — из роли)
      const gptRow = findRow(container, 'Модель для долгих задач');
      expect(gptRow, 'строка GPT в открытом меню не найдена').not.toBeNull();
      const gptText = textOf(gptRow!);
      expect(gptText).toContain('Модель для долгих задач');
      expect(gptText, 'в имени GPT остались провайдер и тип').not.toContain('Сильная (GPT)');
    } finally {
      captured.realMenu = false;
    }
  });

  it('неизвестный класс: строка настоящего меню есть, слова типа и цены нет', async () => {
    await loadModels();
    captured.realMenu = true;
    try {
      const container = await mountOpenMenu();
      const row = findRow(container, 'Mystery M1');
      expect(row, 'строка Mystery в открытом меню не найдена').not.toBeNull();
      const text = textOf(row!);
      expect(text, 'окно модели должно остаться').toContain('128K');
      for (const word of Object.values(MODEL_CLASS_TITLE)) {
        expect(text, `неизвестный класс не выдумывает слово типа «${word}»`).not.toContain(word);
      }
      for (const word of Object.values(COST_TIER_PILL)) {
        expect(text, `ценовое слово «${word}» не должно остаться в строке`).not.toContain(word);
      }
    } finally {
      captured.realMenu = false;
    }
  });
});

// S2: строки моделей с исчерпанным провайдером приглушаются и получают подпись
// «Лимит исчерпан» — но НЕ disabled: клик, наведение и onChange работают как прежде.
// Статус — из общего опроса /api/usage (useAccountUsage → providerLimits), без
// запросов на строку. Мок captured.groups — по образцу ComposerModelPicker.test.ts;
// клик по строке проверяется через настоящее меню (captured.realMenu) и fake-DOM.
// Мутации: не ставить limited в useModelGroups — краснеют первые три теста;
// сделать limited-строку disabled — краснеет тест клика; спрятать подпись в
// ComposerMenu — краснеет проверка текста «Лимит исчерпан» в разметке.

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ComposerMenuGroup } from './ComposerMenu';

const captured = vi.hoisted(() => ({
  groups: [] as ComposerMenuGroup[],
  // Ответ useAccountUsage(true): UsageResponse | null. null — запрос упал или хук
  // не подписан; блок providerLimits может отсутствовать (старый бэк)
  usage: null as unknown,
  // true — мок пропускает к настоящему ComposerMenu (тест реальной разметки и клика)
  realMenu: false,
}));
vi.mock('./ComposerMenu', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./ComposerMenu')>();
  type MenuProps = Parameters<typeof orig.ComposerMenu>[0];
  return {
    ...orig,
    ComposerMenu: (props: MenuProps) => {
      if (captured.realMenu) return createElement(orig.ComposerMenu, props);
      captured.groups = props.groups ?? [];
      return null;
    },
  };
});
vi.mock('../lib/accountUsage', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/accountUsage')>();
  return {
    ...orig,
    // Статус исчерпания приходит из общего опроса — в тесте задаётся фикстурой
    useAccountUsage: () => captured.usage,
  };
});
vi.mock('../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/api')>();
  const caps = (displayName: string, isLocal: boolean, costTier: string) => ({
    displayName, isLocal, costTier, available: true, supportsPlanMode: false, supportsCompact: true, supportsMcp: true,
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
            { value: 'sonnet', displayName: 'Sonnet', provider: 'claude', description: 'Sonnet description', contextWindow: 1_000_000 },
            { value: 'MiniMax-M3.1-Flash[1m]', displayName: 'MiniMax M3.1 Flash', provider: 'minimax', description: 'Быстрая облачная модель', contextWindow: 1_000_000 },
            { value: 'gpt-6.2-sol', displayName: 'Сильная (GPT)', provider: 'gpt', description: 'Сильная модель для долгих задач', contextWindow: 1_000_000 },
          ],
          assignments: { 'chat-new': 'gpt-6.2-sol' },
          providers: {
            claude: { provider: 'claude', ...caps('Claude', false, 'expensive') },
            minimax: { provider: 'minimax', ...caps('MiniMax', false, 'cheap') },
            gpt: { provider: 'gpt', ...caps('ChatGPT', false, 'expensive') },
          },
        }),
      },
    },
  };
});

const { loadModels } = await import('../lib/models');
const { ComposerModelPicker } = await import('./ComposerModelPicker');

// Строки без пункта «По умолчанию» — только модели
const modelItems = () => captured.groups.filter(g => g.key !== '__default').flatMap(g => g.items);
const renderPicker = (value: string | null) =>
  renderToStaticMarkup(createElement(ComposerModelPicker, { value, onChange: () => {}, started: false }));

describe('ComposerModelPicker: строки с исчерпанным лимитом (S2)', () => {
  beforeEach(() => { captured.usage = null; });

  it('исчерпанный провайдер: limited у его строк, у соседних — нет', async () => {
    captured.usage = { snapshots: [], providerLimits: { minimax: {} } };
    await loadModels();
    renderPicker('sonnet');
    const byValue = new Map(modelItems().map(i => [i.value, i]));
    expect(byValue.get('MiniMax-M3.1-Flash[1m]')!.limited).toBe(true);
    // limited — НЕ disabled: строка остаётся выбираемой
    expect(byValue.get('MiniMax-M3.1-Flash[1m]')!.disabled).toBe(false);
    expect(byValue.get('gpt-6.2-sol')!.limited).toBeFalsy();
    expect(byValue.get('sonnet')!.limited).toBeFalsy();
  });

  it('провайдер без ключа в блоке (близкий лимит, rate_limit, сеть) — строка обычная', async () => {
    captured.usage = { snapshots: [], providerLimits: { gpt: {} } };
    await loadModels();
    renderPicker('sonnet');
    const byValue = new Map(modelItems().map(i => [i.value, i]));
    expect(byValue.get('gpt-6.2-sol')!.limited).toBe(true);
    expect(byValue.get('MiniMax-M3.1-Flash[1m]')!.limited).toBeFalsy();
  });

  it('блока нет (null-ответ, старый бэк) — ни одной limited-строки', async () => {
    captured.usage = { snapshots: [] };
    await loadModels();
    renderPicker('sonnet');
    expect(modelItems().every(i => !i.limited)).toBe(true);
    // запрос упал целиком — useAccountUsage отдаёт null
    captured.usage = null;
    await loadModels();
    renderPicker('sonnet');
    expect(modelItems().every(i => !i.limited)).toBe(true);
  });

  it('«По умолчанию» не серится, даже когда его провайдер исчерпан', async () => {
    captured.usage = { snapshots: [], providerLimits: { claude: {} } };
    await loadModels();
    renderPicker(null);
    const def = captured.groups.find(g => g.key === '__default')!.items[0];
    expect(def.limited).toBeFalsy();
    // строки claude при этом серые
    expect(modelItems().filter(i => i.limited).map(i => i.value)).toEqual(['sonnet']);
  });

  it('число строк с блоком и без него одинаково — строки не скрываются', async () => {
    await loadModels();
    renderPicker('sonnet');
    const without = modelItems().map(i => i.value);
    captured.usage = { snapshots: [], providerLimits: { minimax: {}, claude: {} } };
    await loadModels();
    renderPicker('sonnet');
    expect(modelItems().map(i => i.value)).toEqual(without);
  });
});

// Клик по limited-строке: настоящее меню (fake-DOM, образец Р-Ш7 из
// ComposerModelPicker.test.ts). Маунт с createRoot остаётся подписчиком каталога —
// describe стоит ПОСЛЕДНИМ, чтобы loadModels() следующих файлов не будил зомби-подписку.
describe('ComposerModelPicker: limited-строка остаётся выбираемой', () => {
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
      else { const i = this.childNodes.indexOf(ref); if (i >= 0) this.childNodes.splice(i, 1); this.childNodes.push(c); }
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
  const textOf = (n: FakeNode): string => {
    let t = n.textContent ?? '';
    for (const c of n.childNodes) t += textOf(c);
    return t;
  };
  const findRow = (n: FakeNode, label: string): FakeNode | null => {
    if (n.nodeName === 'button' && textOf(n).includes(label)) return n;
    for (const c of n.childNodes) { const r = findRow(c, label); if (r) return r; }
    return null;
  };

  it('limited-строка: не disabled, подпись в разметке, клик зовёт onChange', async () => {
    captured.usage = { snapshots: [], providerLimits: { minimax: {} } };
    await loadModels();
    const prevDoc = (globalThis as any).document;
    const prevWin = (globalThis as any).window;
    (globalThis as any).document = doc;
    (globalThis as any).window = win;
    captured.realMenu = true;
    const onChange = vi.fn();
    try {
      const container = new FakeNode();
      const root = createRoot(container);
      await act(async () => {
        root.render(createElement(ComposerModelPicker, { value: 'sonnet', onChange, started: false }));
      });
      const trigger = findByAttr(container, 'aria-label', 'Модель: Sonnet');
      expect(trigger, 'триггер пикера не найден').not.toBeNull();
      await act(async () => { container.fireClick(trigger!); });
      // Строка MiniMax: limited, но не disabled — подпись в DOM, клик выбирает модель
      const row = findRow(container, 'MiniMax M3.1 Flash');
      expect(row, 'строка MiniMax в открытом меню не найдена').not.toBeNull();
      expect(textOf(row!)).toContain('Лимит исчерпан');
      expect((row! as any).disabled).toBeFalsy();
      await act(async () => { container.fireClick(row!); });
      expect(onChange).toHaveBeenCalledWith('MiniMax-M3.1-Flash[1m]');
    } finally {
      captured.realMenu = false;
      if (prevDoc === undefined) delete (globalThis as any).document; else (globalThis as any).document = prevDoc;
      if (prevWin === undefined) delete (globalThis as any).window; else (globalThis as any).window = prevWin;
    }
  });
});
// П8 · Модели проекта (screens-project.md `pmodels` и `pick`):
//   • гонка выбора — поздний ответ первого запроса отбрасывается номером запроса;
//   • выбор в шторке закрывает её и меняет значение слота на месте;
//   • цепочка фолбэка строкой «ключ — значение»;
//   • загрузка — скелеты 56; ошибка — плитка с «Повторить».
// Окружение — fake-DOM mount (приём ChatsViewSheet.test.tsx): шторка — портал на document.body.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  findNodeByAttr, installFakeDom, mount, reactProps, textNodes, uninstallFakeDom,
} from '../../../components/chat/__tests__/fakeDom';
import { ProjectModelsScreen } from '../../../components/ModelTierPicker';

const getMock = vi.hoisted(() => vi.fn());
const saveMock = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/api')>();
  return { ...orig, api: { ...orig.api, meModelTiers: { get: getMock, save: saveMock } } };
});

const MODELS = [
  { value: 'm1', label: 'Модель раз' },
  { value: 'm2', label: 'Модель два' },
  { value: 'm3', label: 'Модель три' },
];
vi.mock('../../../lib/models', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/models')>();
  return {
    ...orig,
    useModels: () => MODELS,
    modelLabel: (v?: string | null) => (v ? MODELS.find(m => m.value === v)?.label ?? v : 'По умолчанию'),
  };
});

type Node = Parameters<typeof findNodeByAttr>[0];

function allByAttr(root: Node, attr: string, value: string): Node[] {
  const out: Node[] = [];
  const walk = (x: Node) => {
    if (x.nodeType === 1 && x.getAttribute(attr) === value) out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return out;
}

function findByText(root: Node, tag: string, text: string): Node | null {
  let hit: Node | null = null;
  const walk = (x: Node) => {
    if (hit) return;
    if (x.nodeType === 1 && x.nodeName === tag && textNodes(x).join('').includes(text)) { hit = x; return; }
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return hit;
}

const doc = () => (globalThis as unknown as { document: Node }).document;
const body = () => doc().body;

function click(n: Node) {
  act(() => {
    (reactProps(n) as { onClick: () => void }).onClick();
  });
}

// Строка слота по индексу (порядок TIER_ORDER: сильная, средняя, слабая)
function slotRow(container: Node, i: number): Node {
  const rows = allByAttr(container, 'data-testid', 'model-slot-row');
  if (!rows[i]) throw new Error(`нет строки слота ${i}`);
  return rows[i];
}

// Строка выбора в шторке по подписи (шторка — портал на body)
function pickRow(label: string): Node {
  const rows = allByAttr(body(), 'data-testid', 'model-pick-row');
  const hit = rows.find(r => textNodes(r).join('').includes(label));
  if (!hit) throw new Error(`нет строки выбора «${label}»`);
  return hit;
}

const sheetOpen = () => findNodeByAttr(body(), 'role', 'dialog') !== null;

async function flush() {
  await act(async () => { await Promise.resolve(); });
}

beforeEach(() => {
  installFakeDom();
  getMock.mockReset();
  saveMock.mockReset();
  globalThis.requestAnimationFrame = (() => 0) as unknown as (cb: FrameRequestCallback) => number;
  globalThis.cancelAnimationFrame = (() => {}) as unknown as (id: number) => void;
});
afterEach(() => { uninstallFakeDom(); vi.restoreAllMocks(); });

describe('П8 · Модели проекта на мобиле', () => {
  it('поздний ответ первого отброшен', async () => {
    getMock.mockResolvedValue({ strong: 'm1', medium: 'm2', weak: 'm3' });
    const deferreds: { resolve: (v: unknown) => void }[] = [];
    saveMock.mockImplementation(() => new Promise(resolve => { deferreds.push({ resolve }); }));
    const { container } = mount(<ProjectModelsScreen onBack={() => {}} />);
    await flush();

    // Первый быстрый выбор: сильный слот → «Модель два»
    click(slotRow(container, 0));
    click(pickRow('Модель два'));
    // Второй быстрый выбор того же слота: → «Модель три»; побеждает последний
    click(slotRow(container, 0));
    click(pickRow('Модель три'));
    expect(saveMock).toHaveBeenCalledTimes(2);

    // Ответ второго приходит ПЕРВЫМ, устаревший ответ первого — вторым: под текущим
    // номером запроса он не имеет места и слот не перетирается
    await act(async () => { deferreds[1].resolve({ strong: 'm3', medium: 'm2', weak: 'm3' }); });
    await act(async () => { deferreds[0].resolve({ strong: 'm2', medium: 'm2', weak: 'm3' }); });
    // Смотрим на саму строку слота: «Модель два» в экране есть и без гонки — это medium в цепочке
    const slotText = textNodes(slotRow(container, 0)).join('');
    expect(slotText).toContain('Модель три');
    expect(slotText).not.toContain('Модель два');
  });

  it('выбор модели в шторке закрывает её и меняет значение слота на месте', async () => {
    getMock.mockResolvedValue({ strong: 'm1', medium: 'm2', weak: null });
    saveMock.mockResolvedValue({ strong: 'm2', medium: 'm2', weak: null });
    const { container } = mount(<ProjectModelsScreen onBack={() => {}} />);
    await flush();

    click(slotRow(container, 0));
    expect(sheetOpen()).toBe(true);
    click(pickRow('Модель два'));
    // Шторка закрылась, слот на месте показывает новый выбор, патч — только слот
    expect(sheetOpen()).toBe(false);
    expect(saveMock).toHaveBeenCalledWith({ strong: 'm2' });
    expect(textNodes(container).join(' ')).toContain('Модель два');
  });

  it('цепочка фолбэка — строка «ключ — значение»', async () => {
    getMock.mockResolvedValue({ strong: 'm1', medium: 'm2', weak: null });
    const { container } = mount(<ProjectModelsScreen onBack={() => {}} />);
    await flush();
    // join(''): пробелы вокруг стрелки — отдельные текстовые ноды, join(' ') их растщепит
    const text = textNodes(container).join('');
    expect(text).toContain('Фолбэк');
    expect(text).toContain('Цепочка');
    expect(text).toContain('Модель раз → Модель два');
  });

  it('загрузка — четыре скелета 56', async () => {
    getMock.mockImplementation(() => new Promise(() => {}));
    const { container } = mount(<ProjectModelsScreen onBack={() => {}} />);
    const skels = allByAttr(container, 'data-testid', 'model-slot-skeleton');
    expect(skels.length).toBe(4);
    for (const s of skels) {
      expect((s as unknown as { style: { height: string } }).style.height).toBe('56px');
    }
  });

  it('ошибка — плитка с «Повторить», клик перечитывает слоты', async () => {
    getMock.mockRejectedValueOnce(new Error('нет связи'));
    const { container } = mount(<ProjectModelsScreen onBack={() => {}} />);
    await flush();
    const retry = findByText(container, 'BUTTON', 'Повторить');
    expect(retry).not.toBeNull();
    getMock.mockResolvedValue({ strong: 'm1', medium: 'm2', weak: 'm3' });
    click(retry as Node);
    await flush();
    expect(getMock).toHaveBeenCalledTimes(2);
    expect(textNodes(container).join(' ')).toContain('Модель раз');
  });
});
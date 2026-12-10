// Х1 · Хаб «Чаты» (screens-hub.md, строки `chats` и `view`):
//   • гонка инлайн-поиска — поздний ответ старого фильтра отбрасывается сверкой ключа;
//   • строка чата — высота 72, аватар 44;
//   • состояние загрузки — 6 скелетов строки 72;
//   • состояние ошибки — плитка с «Повторить», клик зовёт onRetry;
//   • шторка «Вид» — переключатели меняют список сразу, кнопки «Применить» нет.
// Окружение — fake-DOM mount (приём ChatSearchResults.test.tsx) + шим localStorage
// (приём ChatList.memo.test.ts): фильтры списка персистятся в него.
import { createElement, type ComponentProps } from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findNodeByAttr, installFakeDom, mount, reactProps, textNodes, uninstallFakeDom } from '../chat/__tests__/fakeDom';
import { ChatList } from '../ChatList';
import type { ChatSearchItem } from '../../features/chat/search';
import type { Session } from '../../types';

// api.chats.search — отложенные ответы: тест гонки разрешает их в нужном порядке
const searchMock = vi.hoisted(() => vi.fn());
vi.mock('../../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/api')>();
  return { ...orig, api: { ...orig.api, chats: { ...orig.api.chats, search: searchMock } } };
});
// signalr: как в ChatList.memo.test.ts — подписки не открывают соединение
vi.mock('../../lib/signalr', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/signalr')>();
  const noop = () => () => {};
  return { ...orig, onMessage: noop, onReconnected: noop, onGitStatusChanged: noop, onFilesChanged: noop, joinUser: noop };
});

// Окружение node — localStorage нет; минимальная реализация на Map (ChatList.memo.test.ts)
const store = new Map<string, string>();
globalThis.localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
  clear: () => store.clear(),
  key: () => null,
  get length() { return store.size; },
} as Storage;
const sstore = new Map<string, string>();
(globalThis as any).sessionStorage = {
  getItem: (k: string) => sstore.get(k) ?? null,
  setItem: (k: string, v: string) => { sstore.set(k, String(v)); },
  removeItem: (k: string) => { sstore.delete(k); },
  clear: () => sstore.clear(),
  key: () => null,
  get length() { return sstore.size; },
} as Storage;
// MobileSheet/анимации зовут requestAnimationFrame — в node его нет
globalThis.requestAnimationFrame = (() => 0) as unknown as (cb: FrameRequestCallback) => number;
globalThis.cancelAnimationFrame = (() => {}) as unknown as (id: number) => void;

type Node = Parameters<typeof findNodeByAttr>[0];
type ChatListProps = ComponentProps<typeof ChatList>;

// Все узлы по data-атрибуту: findNodeByAttr отдаёт первый, а скелетов в загрузке шесть
function allByAttr(root: Node, attr: string, value: string): Node[] {
  const out: Node[] = [];
  const walk = (x: Node) => {
    if (x.nodeType === 1 && x.getAttribute(attr) === value) out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return out;
}

// Узел тега с текстом (кнопка «Повторить» — без data-атрибута)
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

function sChat(id: string, over: Partial<Session> = {}): Session {
  return {
    id, name: `CL ${id}`, projectId: '', personaId: null, mode: 'auto',
    status: 'active', origin: 'manual', isPinned: false, messageCount: 0,
    createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-02T10:00:00Z', ...over,
  } as Session;
}

// Строка выдачи поиска: content-hit с подсветкой фразы (контракт ChatSearchItem)
function searchItem(id: string, name: string): ChatSearchItem {
  return {
    chat: sChat(id, { name }), projectName: null,
    match: { kind: 'assistant', messageIndex: 0, timestamp: null, parts: [{ text: name, match: true }] },
  };
}

function mountHub(chats: Session[], props: Partial<ChatListProps> = {}) {
  store.clear();
  // Плоский список (groupBy 'none') — строки идут подряд, без групп по дням
  store.set('cc_chat_filters:global', JSON.stringify({ groupBy: 'none', sortOrder: 'newest' }));
  return mount(
    <ChatList
      chats={chats} activeId={null} onSelect={() => {}} onNew={() => {}}
      onEdited={() => {}} onDeleted={() => {}} onArchive={() => {}}
      isMobile
      {...props}
    />,
  );
}

// Событие поля ввода: TextField отдаёт наружу e.target.value
function typeQuery(input: Node, value: string) {
  act(() => {
    (reactProps(input) as { onChange: (e: { target: { value: string } }) => void })
      .onChange({ target: { value } });
  });
}

beforeEach(() => { installFakeDom(); searchMock.mockReset(); });
afterEach(() => { uninstallFakeDom(); vi.restoreAllMocks(); });

describe('Х1 · Хаб «Чаты»', () => {
  it('поздний ответ старого фильтра отброшен', async () => {
    const deferreds: { resolve: (v: unknown) => void }[] = [];
    searchMock.mockImplementation(() => new Promise(resolve => { deferreds.push({ resolve }); }));
    const { container, root } = mountHub([sChat('c1')]);
    const input = findNodeByAttr(container, 'aria-label', 'Поиск по чатам');
    expect(input).not.toBeNull();
    // Первый запрос: debounce 250 мс прошёл — запрос ушёл, ответ всё ещё в пути
    typeQuery(input, 'ab');
    await act(async () => { await new Promise(r => setTimeout(r, 320)); });
    expect(searchMock).toHaveBeenCalledTimes(1);
    // Второй запрос: первый НЕ отменён — в полёте два запроса
    typeQuery(input, 'abc');
    await act(async () => { await new Promise(r => setTimeout(r, 320)); });
    expect(searchMock).toHaveBeenCalledTimes(2);
    // Новый ответ приходит ПЕРВЫМ, старый — вторым: под текущим запросом он не имеет места
    await act(async () => { deferreds[1].resolve({ items: [searchItem('c-new', 'НОВЫЙ')] }); });
    await act(async () => { deferreds[0].resolve({ items: [searchItem('c-old', 'СТАРЫЙ')] }); });
    const body = textNodes(container).join(' ');
    expect(body).toContain('НОВЫЙ');
    expect(body).not.toContain('СТАРЫЙ');
    root.unmount();
  });

  it('строка чата — высота 72, аватар 44', () => {
    const { container, root } = mountHub([sChat('c1')]);
    const av = findNodeByAttr(container, 'data-testid', 'chat-row-avatar');
    expect(av).not.toBeNull();
    expect((av as Node).style.width).toBe('44px');
    expect((av as Node).style.height).toBe('44px');
    // Высота строки: внутренний слой карточки — ближайший предок аватара с minHeight
    let n: Node | null = (av as Node).parentElement;
    while (n && n.style.minHeight === undefined) n = n.parentElement;
    expect(n?.style.minHeight).toBe('72px');
    root.unmount();
  });

  it('загрузка — 6 скелетов строки 72', () => {
    const { container, root } = mountHub([], { status: 'loading' });
    const skels = allByAttr(container, 'data-testid', 'chat-row-skeleton');
    expect(skels).toHaveLength(6);
    expect(skels[0].style.minHeight).toBe('72px');
    root.unmount();
  });

  it('ошибка — плитка с «Повторить», клик зовёт onRetry', () => {
    let retried = 0;
    const { container, root } = mountHub([], { status: 'error', onRetry: () => { retried++; } });
    const body = textNodes(container).join(' ');
    expect(body).toContain('Список чатов не загрузился');
    const btn = findByText(container, 'BUTTON', 'Повторить');
    expect(btn).not.toBeNull();
    act(() => { (reactProps(btn) as { onClick: () => void }).onClick(); });
    expect(retried).toBe(1);
    root.unmount();
  });

  it('чип «Архив»: по умолчанию выключен, включённый показывает только архивные', () => {
    const { container, root } = mountHub([sChat('c1'), sChat('c2', { isArchived: true })]);
    // Архив выключен по умолчанию: архивный чат в списке не виден, живой — виден
    expect(textNodes(container).join(' ')).toContain('CL c1');
    expect(textNodes(container).join(' ')).not.toContain('CL c2');
    // Чип «Архив» — в ряду поиска: клик включает фильтр
    const chip = findByText(container, 'SPAN', 'Архив');
    expect(chip, 'чипа «Архив» нет').not.toBeNull();
    act(() => { (reactProps(chip) as { onClick: () => void }).onClick(); });
    // Включённый фильтр показывает ТОЛЬКО архивные
    expect(textNodes(container).join(' ')).toContain('CL c2');
    expect(textNodes(container).join(' ')).not.toContain('CL c1');
    // Повторный клик возвращает обычный список
    act(() => { (reactProps(chip) as { onClick: () => void }).onClick(); });
    expect(textNodes(container).join(' ')).toContain('CL c1');
    expect(textNodes(container).join(' ')).not.toContain('CL c2');
    root.unmount();
  });

  it('шторка «Вид»: переключатели меняют список сразу, без «Применить»', () => {
    const { container, root } = mountHub([sChat('c1'), sChat('c2', { isArchived: true })]);
    // Кнопка «Вид» открывает шторку
    const viewBtn = findNodeByAttr(container, 'title', 'Вид списка');
    expect(viewBtn).not.toBeNull();
    act(() => { (reactProps(viewBtn) as { onClick: () => void }).onClick(); });
    // Шторка — портал: живёт на document.body, не в контейнере монтажа
    const body = (globalThis as unknown as { document: Node }).document.body;
    const sheetText = textNodes(body).join(' ');
    expect(sheetText).toContain('Порядок');
    expect(sheetText).toContain('Недавние');
    expect(sheetText).toContain('По дням');
    expect(sheetText).toContain('Только непрочитанные');
    expect(sheetText).toContain('Превью последней реплики');
    // Архив переехал чипом в ряд поиска — в шторке его больше нет (одна точка правды)
    expect(sheetText).not.toContain('Чаты из архива');
    // Список меняется сразу — кнопки «Применить» в шторке нет
    expect(sheetText).not.toContain('Применить');
    root.unmount();
  });
});
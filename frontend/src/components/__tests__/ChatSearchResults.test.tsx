// Зона поиска в рейле (CS-5, принятый вариант Б): состояния выдачи и их тексты,
// строка content-hit без совпадения имени, группы проектов в глобальном охвате,
// title-only fallback при отказе. Окружение — fake-DOM mount (тот же приём, что у
// тестов списков): проверяется то, что человек увидел бы на экране.
import { createElement } from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findNodeByAttr, installFakeDom, mount, reactProps, textNodes, uninstallFakeDom } from '../chat/__tests__/fakeDom';
import { ChatSearchResults, type ScopeChoice } from '../ChatSearchResults';
import type { ChatSearchState } from '../../../features/chat/useChatSearch';
import { PERSONAL_SCOPE, type ChatSearchItem, type SearchScope } from '../../../features/chat/search';
import { defaultChatFilters } from '../../../lib/chatFilters';
import type { Session } from '../../../types';

// Все узлы по data-атрибуту: findNodeByAttr отдаёт первый, а разделителей в выдаче несколько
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

function session(id: string, over: Partial<Session> = {}): Session {
  return {
    id, name: `Чат ${id}`, projectId: 'p1', personaId: null,
    createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-02T00:00:00Z',
    status: 'active', origin: 'manual', isPinned: false, ...over,
  } as Session;
}
// content-hit: имя с запросом не связано вовсе — найден по фразе в ленте
function contentHit(id: string, projectName: string | null, phrase: string): ChatSearchItem {
  return {
    chat: session(id),
    projectName,
    match: {
      kind: 'assistant', messageIndex: 4, timestamp: null,
      parts: [{ text: 'мы обсуждали ', match: false }, { text: phrase, match: true }, { text: ' в прошлом', match: false }],
    },
  };
}
const state = (over: Partial<ChatSearchState> = {}): ChatSearchState => ({
  status: 'results', items: [], rawCount: 0, complete: true, contentSearched: true, ...over,
});

let opened: string[] = [];
let cleared = 0;
let scoped: ScopeChoice[] = [];

function mountZone(st: ChatSearchState, opts: { q?: string; scope?: SearchScope; scopeChoice?: ScopeChoice } = {}) {
  opened = []; cleared = 0; scoped = [];
  return mount(
    <ChatSearchResults
      state={st}
      q={opts.q ?? 'обсуждали'}
      scope={opts.scope ?? { projectId: 'p1' }}
      scopeChoice={opts.scopeChoice ?? 'project'}
      scopeOptions={['project', 'global']}
      projectName="AI Home"
      personas={[]}
      isMobile={false}
      autoFocusField={false}
      onQ={() => {}}
      onClose={() => {}}
      onScope={(s) => { scoped.push(s); }}
      onOpenChat={(chat) => { opened.push(chat.id); }}
      onClearQuery={() => { cleared++; }}
      onRetry={() => {}}
      renderFallback={() => <div data-testid="title-only">обычная лента</div>}
    />,
  );
}

// Соседние текстовые узлы в React — часть одного текста: склеиваем их как браузер,
// без своих разделителей (иначе «1 чат · названия» рассыпалась бы на «1  чат  · …»).
const text = (h: ReturnType<typeof mount>) => textNodes(h.container).join('');

beforeEach(() => { installFakeDom(); });
afterEach(() => { uninstallFakeDom(); vi.restoreAllMocks(); });

describe('выдача', () => {
  it('content-hit без совпадения имени остаётся строкой с фрагментом и подсветкой', () => {
    const h = mountZone(state({ items: [contentHit('c1', null, 'обсуждали')], rawCount: 1 }));
    const body = text(h);
    expect(body).toContain('Чат c1');
    expect(body).toContain('мы обсуждали');
    // помеченная часть обведена <mark> — подсветка есть, а не только текст
    expect(h.container.querySelectorAll('mark').some(m => textNodes(m).join('') === 'обсуждали')).toBe(true);
    expect(body).toContain('1 чат · названия и сообщения');
  });

  it('открытие строки идёт существующим путём навигации (onOpenChat)', () => {
    const h = mountZone(state({ items: [contentHit('c1', null, 'обсуждали')] }));
    const row = findNodeByAttr(h.container, 'role', 'option');
    expect(row).not.toBeNull();
    // React держит обработчик на props узла: зовём ровно то, что зовёт клик человека
    const props = reactProps(row as Parameters<typeof reactProps>[0]) as { onClick: () => void };
    act(() => { props.onClick(); });
    expect(opened).toEqual(['c1']);
  });

  it('частичный ответ называется честно', () => {
    const h = mountZone(state({ items: [contentHit('c1', null, 'обсуждали')], complete: false }));
    expect(text(h)).toContain('возможно, не все');
  });

  it('title-only ответ (contentSearched=false) не обещает поиск по сообщениям', () => {
    const h = mountZone(state({ items: [contentHit('c1', null, 'обсуждали')], contentSearched: false }));
    expect(text(h)).toContain('· только названия');
  });

  it('глобальный охват: группы проектов с разделителем и счётчиком', () => {
    const h = mountZone(
      // личные чаты: сервер отдаёт projectName = null — имени в данных нет вовсе
      state({ items: [contentHit('a', 'AI Home', 'обсуждали'), contentHit('b', null, 'обсуждали'), contentHit('c', 'AI Home', 'обсуждали')] }),
      { scope: { global: true }, scopeChoice: 'global' },
    );
    const body = text(h);
    // Регистр поднимает CSS (textTransform), текст в узле — как пришло с сервера
    expect(body).toContain('AI Home');
    // группа личных чатов именована так, как её называет макет
    expect(body).toContain('Личное');
    // порядок серверный: группы — это подрядные прогоны, а не пересборка по имени
    expect(body.indexOf('AI Home')).toBeLessThan(body.indexOf('Личное'));
    expect(body.indexOf('AI Home', body.indexOf('Личное'))).toBeGreaterThan(0);
    // счётчик группы = длина её прогона: читается узел разделителя, а не подстрока всей выдачи
    const dividers = allByAttr(h.container, 'data-testid', 'project-divider');
    expect(dividers.map(d => textNodes(d).join(''))).toEqual(['AI Home1', 'Личное1', 'AI Home1']);
  });

  it('проектный охват: имени проекта в строках нет', () => {
    const h = mountZone(state({ items: [{ ...contentHit('a', 'AI Home', 'обсуждали') }] }));
    expect(text(h)).not.toContain('· AI Home');
  });
});

describe('состояния', () => {
  it('короче 2 символов — объяснение, без обещания результата', () => {
    const h = mountZone(state({ status: 'short' }), { q: 'п' });
    const body = text(h);
    expect(body).toContain('Ещё один символ');
    expect(body).toContain('Серверный поиск ещё не запускался');
  });

  it('загрузка — статус и спокойный текст, а не «ничего не найдено»', () => {
    const h = mountZone(state({ status: 'loading' }));
    expect(findNodeByAttr(h.container, 'role', 'status')).not.toBeNull();
    expect(text(h)).toContain('Ищем в названиях и сообщениях…');
  });

  it('пусто после осей при непустом ответе сервера — «нашлось, но скрыто»', () => {
    const h = mountZone(state({ status: 'none', rawCount: 4 }));
    const body = text(h);
    expect(body).toContain('Нашлось, но скрыто фильтрами');
    expect(body).toContain('сервер нашёл 4');
  });

  it('нет результатов — точный следующий шаг: расширить охват в проектном', () => {
    const h = mountZone(state({ status: 'none' }));
    const body = text(h);
    expect(body).toContain('Ничего не найдено');
    expect(body).toContain('в проекте «AI Home»');
    const btn = findNodeByAttr(h.container, 'data-testid', 'search-go-global');
    expect(btn).not.toBeNull();
    act(() => { (reactProps(btn as Parameters<typeof reactProps>[0]) as { onClick: () => void }).onClick(); });
    expect(scoped).toEqual(['global']);
  });

  it('в глобальном охвате «расширить охват» не предлагается', () => {
    const h = mountZone(state({ status: 'none' }), { scope: { global: true }, scopeChoice: 'global' });
    expect(text(h)).not.toContain('Искать во всех проектах');
    expect(text(h)).toContain('во всех проектах');
  });

  it('отказ — alert, запрос сохранён, ниже обычная лента (title-only)', () => {
    const h = mountZone(state({ status: 'error' }));
    expect(findNodeByAttr(h.container, 'role', 'alert')).not.toBeNull();
    const body = text(h);
    expect(body).toContain('Поиск не выполнен');
    expect(body).toContain('Поиск по содержимому сейчас недоступен');
    expect(body).toContain('обычная лента');
    expect(body).not.toContain('Ничего не найдено');
  });

  it('пустой ввод — правило запуска и обычная лента', () => {
    const h = mountZone(state({ status: 'idle' }), { q: '' });
    const body = text(h);
    expect(body).toContain('Введите от 2 символов');
    expect(body).toContain('обычная лента');
  });
});

describe('поле поиска', () => {
  it('крестик есть и при пустом поле: он закрывает зону', () => {
    const h = mountZone(state({ status: 'idle' }), { q: '' });
    expect(findNodeByAttr(h.container, 'title', 'Закрыть поиск (Esc)')).not.toBeNull();
  });
  it('переключатель охвата — два сегмента с тихой подписью состояния', () => {
    const h = mountZone(state({ status: 'idle' }), { q: '' });
    const body = text(h);
    expect(body).toContain('Этот проект');
    expect(body).toContain('Все проекты');
    expect(body).toContain('по умолчанию');
  });
});

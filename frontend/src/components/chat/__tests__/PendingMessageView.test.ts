// Очередь чата: элементы, ждущие устройство локального проекта (ADR-016), помечены отдельно
// от обычных и не получают перебоя «Прервать и отправить». Рендер статикой (react-dom/server);
// клик по кнопке — DOM-харнесом на linkedom (см. ниже).
import { describe, it, expect, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import { PendingMessageList } from '../PendingMessageView';
import type { PendingChatMessage } from '../../../lib/chatReducer';
import { ChatProjectContext } from '../contexts';
import { canCancelPending } from '../../../features/projects/members/messageAuthor';

// Стороны с сетью замоканы: DOM-монтирование выполняет эффекты строки, а без моков
// ensurePersonasLoaded поднял бы signalr и fetch в node-окружении. Остальные экспорты
// модулей сохраняются (importOriginal) — статические тесты выше от моков не зависят.
vi.mock('../../../lib/personas', async orig => ({
  ...(await orig<typeof import('../../../lib/personas')>()),
  getPersonaById: () => null,
  ensurePersonasLoaded: async () => {},
}));
vi.mock('../../../lib/agentsPresence', async orig => ({
  ...(await orig<typeof import('../../../lib/agentsPresence')>()),
  useAgentsRunning: () => false,
}));

// Окружение для клика — node + linkedom, как в matchMediaNoArg.test
const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('CustomEvent', win.CustomEvent);
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Статический рендер кликов не знает: подменяем начальное false у useState на true,
// чтобы строка очереди отрисовалась раскрытой (флаг включается только в тестах ниже)
const forceOpen = vi.hoisted(() => ({ on: false }));
vi.mock('react', async orig => {
  const react = await orig<typeof import('react')>();
  const useState = ((init: unknown) => react.useState(forceOpen.on && init === false ? true : init)) as typeof react.useState;
  return { ...react, default: react, useState };
});

vi.mock('../../../lib/offline', async orig => ({ ...(await orig<typeof import('../../../lib/offline')>()), readStoredUserId: () => 'u-me' }));

const item = (id: string, over: Partial<PendingChatMessage> = {}): PendingChatMessage => ({
  id, text: `Сообщение ${id}`, enqueuedAt: new Date().toISOString(), kind: 'agent', ...over,
});

const render = (items: PendingChatMessage[]) =>
  renderToStaticMarkup(createElement(PendingMessageList, {
    items, sessionId: 's1', onCancel: () => {}, onPreempt: () => {},
  }));

describe('очередь чата: ожидание устройства', () => {
  it('ждущий устройство элемент помечен, обычный — нет', () => {
    expect(render([item('a', { waitingForDevice: true })])).toContain('Ждёт устройство');
    expect(render([item('a')])).not.toContain('Ждёт устройство');
  });

  it('крестик снятия есть и у ждущего устройство', () => {
    expect(render([item('a', { waitingForDevice: true })])).toContain('Не доставлять это сообщение');
  });
});

describe('очередь общего проекта: «Не доставлять» только отправителю и владельцу', () => {
  const mine = item('mine', { kind: 'user', senderUserId: 'u-me' });
  const theirs = item('theirs', { kind: 'user', senderUserId: 'u-maria' });
  const cancelMark = 'Не доставлять это сообщение';
  const renderFor = (items: PendingChatMessage[], canCancelItem: (i: PendingChatMessage) => boolean) =>
    renderToStaticMarkup(createElement(PendingMessageList, {
      items, sessionId: 's1', onCancel: () => {}, canCancelItem,
    }));
  // Правило участника — ровно то, что ChatPanel передаёт через canCancelPending
  const asEditor = (i: PendingChatMessage) => canCancelPending({ myRole: 'editor' }, i.senderUserId, 'u-me');
  const asOwner = (i: PendingChatMessage) => canCancelPending({ myRole: 'owner' }, i.senderUserId, 'u-owner');

  it('участник видит кнопку только на своём', () => {
    expect(renderFor([mine], asEditor)).toContain(cancelMark);
    expect(renderFor([theirs], asEditor)).not.toContain(cancelMark);
  });

  it('у чужого нет и значка «нет связи» — кнопка скрыта по роли, а не из-за офлайна', () => {
    expect(renderFor([theirs], asEditor)).not.toContain('нет связи');
  });

  it('владелец отменяет любое', () => {
    // Подпись кнопки встречается в разметке несколько раз (title, aria-label): сравниваем с одной
    const count = (html: string) => html.split(cancelMark).length - 1;
    expect(count(renderFor([mine], asOwner))).toBeGreaterThan(0);
    expect(count(renderFor([mine, theirs], asOwner))).toBe(2 * count(renderFor([mine], asOwner)));
  });

  it('без canCancelItem (личный проект) кнопка у всех — как раньше', () => {
    expect(render([theirs])).toContain(cancelMark);
  });
});

describe('очередь общего проекта: подпись автора (раскрытая строка)', () => {
  const proj = { id: 'p1', rootPath: '/p', myRole: 'editor' as const, formerMembers: [{ userId: 'u-old', displayName: 'Олег' }] };
  const renderIn = (items: PendingChatMessage[], project: typeof proj | null) => {
    forceOpen.on = true;
    try {
      return renderToStaticMarkup(createElement(ChatProjectContext.Provider, { value: project },
        createElement(PendingMessageList, { items, sessionId: 's1', onPreempt: () => {} })));
    } finally { forceOpen.on = false; }
  };
  const mine = item('mine', { kind: 'user', senderUserId: 'u-me' });
  const theirs = item('theirs', { kind: 'user', senderUserId: 'u-maria' });
  const former = item('former', { kind: 'user', senderUserId: 'u-old' });

  it('чужая: имя автора (запасное «Участник») и пояснение с ним, без «Вы»', () => {
    const html = renderIn([theirs], proj);
    expect(html).toContain('Уйдёт, когда агент ответит Участник');
    expect(html).not.toContain('>Вы<');
    expect(html).not.toContain('больше не в проекте');
  });

  it('бывший участник — имя из formerMembers и пометка', () => {
    const html = renderIn([former], proj);
    expect(html).toContain('Олег');
    expect(html).toContain('больше не в проекте');
  });

  it('своя — «Вы» и прежнее пояснение', () => {
    const html = renderIn([mine], proj);
    expect(html).toContain('>Вы<');
    expect(html).toContain('Уйдёт в работу, когда Claude закончит текущий шаг');
    expect(html).not.toContain('Уйдёт, когда агент ответит');
  });

  it('личный проект и строка без senderUserId — «Вы», как на master', () => {
    expect(renderIn([theirs], { id: 'p1', rootPath: '/p' } as typeof proj)).toContain('>Вы<');
    expect(renderIn([item('x', { kind: 'user' })], proj)).toContain('>Вы<');
  });
});

describe('очередь чата: «Прервать и отправить» у любой ожидающей записи (F1b)', () => {
  const preemptMark = 'Прервать и отправить';

  // Статический рендер: строки раскрыты (forceOpen), чтобы блок действия отрисовался
  const renderOpen = (items: PendingChatMessage[], onPreempt?: (id: string) => void) => {
    forceOpen.on = true;
    try {
      return renderToStaticMarkup(createElement(PendingMessageList, {
        items, sessionId: 's1', onCancel: () => {}, onPreempt,
      }));
    } finally { forceOpen.on = false; }
  };
  const countPreempt = (html: string) => html.split(preemptMark).length - 1;

  it('кнопка у каждой строки, а не только у первой', () => {
    expect(countPreempt(renderOpen([item('a1'), item('a2')], () => {}))).toBe(2);
  });

  it('агентская запись: статус «Уйдёт после текущего хода»', () => {
    const html = renderOpen([item('a1')]);
    expect(html).toContain('Уйдёт после текущего хода');
    expect(html).not.toContain('Уйдёт в работу, когда Claude закончит текущий шаг');
  });

  it('на мобиле кнопка доступна так же — isMobile не влияет на её наличие', () => {
    forceOpen.on = true;
    try {
      const html = renderToStaticMarkup(createElement(PendingMessageList, {
        items: [item('a1'), item('a2')], sessionId: 's1', onCancel: () => {},
        onPreempt: () => {}, isMobile: true,
      }));
      expect(countPreempt(html)).toBe(2);
    } finally { forceOpen.on = false; }
  });

  it('ждущий устройство — без кнопки (даже когда onPreempt задан)', () => {
    expect(renderOpen([item('a1', { waitingForDevice: true })], () => {})).not.toContain(preemptMark);
  });

  it('onPreempt undefined (цикл «до готово» или нет права) — кнопки нет ни у одной строки', () => {
    const html = renderOpen([item('a1'), item('a2', { kind: 'user' })], undefined);
    expect(html).not.toContain(preemptMark);
  });

  // F1c: сервер (B3) помечает служебные записи preemptable=false — перебоя для них не
  // бывает, сервер ответил бы 409 not_preemptable.
  it('preemptable=false — кнопка только у записей с true или без поля (F1c)', () => {
    const html = renderOpen(
      [item('a1', { preemptable: false }), item('a2'), item('a3', { preemptable: true })],
      () => {},
    );
    // Подпись встречается у каждой строки с кнопкой по несколько раз (title, aria-label):
    // сравниваем не числом вхождений, а поштучно — у a1 нет, у a2 и a3 есть
    const withoutField = countPreempt(renderOpen([item('a2')], () => {}));
    const withTrue = countPreempt(renderOpen([item('a3', { preemptable: true })], () => {}));
    expect(countPreempt(renderOpen([item('a1', { preemptable: false })], () => {}))).toBe(0);
    expect(countPreempt(html)).toBe(withoutField + withTrue);
  });
});

describe('очередь чата: клик «Прервать и отправить» зовёт onPreempt с id записи (F1b)', () => {
  // DOM-харнес: статический рендер кликов не знает. Строки раскрыты через forceOpen
  // (react-мок выше подменяет начальное false у useState на true).
  const mountOpen = (items: PendingChatMessage[], onPreempt: (id: string) => void) => {
    const host = doc.createElement('div');
    doc.body.appendChild(host);
    forceOpen.on = true;
    let root!: ReturnType<typeof createRoot>;
    act(() => {
      root = createRoot(host);
      root.render(createElement(PendingMessageList, { items, sessionId: 's1', onCancel: () => {}, onPreempt }));
    });
    forceOpen.on = false;
    return {
      host,
      unmount: () => { act(() => { root.unmount(); }); host.remove(); },
    };
  };
  const preemptButtons = (host: HTMLElement) =>
    Array.from(host.querySelectorAll('button')).filter(b => (b.textContent ?? '').includes('Прервать и отправить'));

  it('клик по кнопке второй записи зовёт onPreempt с её id, а не с id первой', () => {
    const calls: string[] = [];
    const { host, unmount } = mountOpen([item('first'), item('second')], id => calls.push(id));
    try {
      const buttons = preemptButtons(host);
      expect(buttons.length).toBe(2);
      act(() => { buttons[1].click(); });
      expect(calls).toEqual(['second']);
    } finally { unmount(); }
  });

  it('клик по кнопке первой записи зовёт onPreempt с её id', () => {
    const calls: string[] = [];
    const { host, unmount } = mountOpen([item('first'), item('second')], id => calls.push(id));
    try {
      const buttons = preemptButtons(host);
      act(() => { buttons[0].click(); });
      expect(calls).toEqual(['first']);
    } finally { unmount(); }
  });
});

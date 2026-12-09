// В2-W2F: кнопки карточки сторожа фичи (feature_stalled) активны в КЛЮЧЕВОМ чате
// фичи — чате без штаба (ctx со staff=false): активен только этот вид, остальные
// виды вне штаба остаются неактивными, как и при ctx === null раньше. Двойной
// клик: пока первый вызов не вернулся, второй не уходит (кнопки заблокированы
// на время ответа); отказ хаба возвращает кнопки в активное состояние без
// необработанного исключения; resolved-карточка кнопок не имеет (исход приходит
// с сервера, локально ничего не придумывается).
// Рендер настоящий — linkedom + createRoot, тот же паттерн, что у
// features/tasks/__tests__/taskDetailsReadOnly.test.ts. Нюанс linkedom: синтетический
// клик НЕ гасится нативным disabled (браузерное поведение там не эмулируется),
// поэтому «второй клик не уходит» проверяется счётчиком вызовов (собственный
// лок view), а состояние disabled — свойством кнопки
import { afterEach, describe, it, expect, vi } from 'vitest';
import { parseHTML } from 'linkedom';
import type { ChatItem, TeamEscalation, TeamEscalationKind } from '../../../types';
import type { TeamEscalationChatContext } from '../contexts';
import { teamEscalationCtxMode } from '../../../lib/teamImplement';

// MarkdownContent тянет react-markdown/mermaid/подсветку — в тесте карточки нужен
// только факт «details из карточки отрисовались»; голос и аватар персоны не нужны
vi.mock('../MarkdownContent', () => ({
  MarkdownContent: (props: { text: string }) => createElement('div', null, props.text),
}));
vi.mock('../VoiceMicButton', () => ({ VoiceMicButton: () => null }));
// Пути моков — ОТКАТИТЕЛЬНО от __tests__/ (тест лежит на уровень глубже вьюхи):
// '../../lib/personas' из теста указал бы в components/lib и не подменил бы импорт
vi.mock('../../../lib/personas', () => ({
  getPersonaById: () => undefined,
  ensurePersonasLoaded: async () => {},
  usePersonasVersion: () => 0,
}));
vi.mock('../../../features/personas/PersonaAvatar', () => ({ PersonaAvatar: () => null }));

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
});
// React решает, навешивать ли слушателя «input», по isEventSupported: 'oninput' in document.
// В linkedom его нет — без этого шима onChange не срабатывает (тот же шим, что в
// Composer.childFeatures.test.tsx:24)
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// react/react-dom — ПОСЛЕ стабов: canUseDOM и isEventSupported('input') вычисляются
// на загрузке react-dom (тот же порядок, что в Composer.childFeatures.test.tsx)
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');

const { TeamEscalationView } = await import('../TeamEscalationView');
const { TeamEscalationContext } = await import('../contexts');

type EscalationItem = Extract<ChatItem, { kind: 'team_escalation' }>;

// Контракт В2-W2: id действий continue/pause/take_manual, подписи — с бэкенда
const ACTIONS = [
  { id: 'continue', label: 'Продолжить' },
  { id: 'pause', label: 'Пауза' },
  { id: 'take_manual', label: 'Взять вручную' },
];

function card(escalation: Partial<TeamEscalation> & { kind: TeamEscalationKind }): EscalationItem {
  return {
    kind: 'team_escalation',
    escalationId: 'e1',
    escalation: {
      id: 'e1', title: 'Фича стоит', details: 'Ждёт решения человека',
      actions: ACTIONS, taskId: 'epic-1', wave: 0,
      resolved: false, chosenActionId: null, ...escalation,
    },
  };
}

const mounted: ReturnType<typeof createRoot>[] = [];
afterEach(async () => {
  while (mounted.length) { const r = mounted.pop()!; await act(async () => { r.unmount(); }); }
});

async function renderCard(item: EscalationItem, ctx: TeamEscalationChatContext | null) {
  const root = createRoot(doc.getElementById('root')!);
  mounted.push(root);
  await act(async () => {
    root.render(createElement(
      TeamEscalationContext.Provider, { value: ctx },
      createElement(TeamEscalationView, { item, online: true }),
    ));
  });
  return doc.getElementById('root')!;
}

// Кнопки карточки — по подписям контракта (в ленте могут быть и другие button)
const actionButtons = (root: Element) =>
  Array.from(root.querySelectorAll('button')).filter(b => ACTIONS.some(a => a.label === b.textContent));

const clickEl = async (el: Element) => {
  await act(async () => { el.dispatchEvent(new win.Event('click', { bubbles: true })); });
};

const isDisabled = (el: Element) => (el as HTMLButtonElement).disabled === true;

describe('В2-W2F: кнопки сторожа фичи в ключевом чате (без штаба)', () => {
  it('feature_stalled при ctx staff=false: кнопки активны, заголовок и details — из карточки', async () => {
    // ctx строится ТАК ЖЕ, как в ChatPanel (teamEscalationCtxMode — единая точка):
    // откат условия к «только teamImplementState» даст mode=null → ctx=null →
    // кнопки серые, и этот тест покраснеет
    const item = card({ kind: 'feature_stalled' });
    const mode = teamEscalationCtxMode(false, [item]);
    expect(mode).toBe('featureGuard');
    const ctx: TeamEscalationChatContext | null = mode
      ? { onRespond: () => {}, coordinatorTurnActive: false, staff: mode === 'staff' }
      : null;
    const root = await renderCard(item, ctx);
    expect(root.textContent).toContain('Фича стоит');
    expect(root.textContent).toContain('Ждёт решения человека');
    const btns = actionButtons(root);
    expect(btns).toHaveLength(3);
    for (const b of btns) expect(isDisabled(b)).toBe(false);
  });

  it('остальные виды вне штаба: кнопки неактивны (поведение прежнее)', async () => {
    const root = await renderCard(
      card({ kind: 'blocker', title: 'Исполнитель застрял', actions: [{ id: 'answer', label: 'Ответить' }] }),
      { staff: false, onRespond: () => {} },
    );
    const btn = Array.from(root.querySelectorAll('button')).find(b => b.textContent === 'Ответить');
    expect(btn).toBeTruthy();
    expect(isDisabled(btn!)).toBe(true);
  });

  it('штабный чат: кнопки активны у всех видов (регрессия)', async () => {
    const root = await renderCard(
      card({ kind: 'blocker', title: 'Блокер', actions: [{ id: 'answer', label: 'Ответить' }] }),
      { staff: true, onRespond: () => {} },
    );
    const btn = Array.from(root.querySelectorAll('button')).find(b => b.textContent === 'Ответить');
    expect(isDisabled(btn!)).toBe(false);
  });

  it('ctx без поля staff считается штабным (старые потребители и тесты)', async () => {
    const root = await renderCard(
      card({ kind: 'blocker', title: 'Блокер', actions: [{ id: 'answer', label: 'Ответить' }] }),
      { onRespond: () => {} },
    );
    const btn = Array.from(root.querySelectorAll('button')).find(b => b.textContent === 'Ответить');
    expect(isDisabled(btn!)).toBe(false);
  });

  it('нет ctx: кнопки неактивны у любого вида (как до правки)', async () => {
    const root = await renderCard(card({ kind: 'feature_stalled' }), null);
    for (const b of actionButtons(root)) expect(isDisabled(b)).toBe(true);
  });

  // Конкурентность из постановки: двойной клик → второй вызов не уходит, пока
  // первый не вернулся; после возврата кнопки снова активны
  it('двойной клик: второй вызов не уходит, пока первый не вернулся', async () => {
    const calls: Array<[string, string | undefined]> = [];
    let settleFirst: () => void = () => {};
    const ctx: TeamEscalationChatContext = {
      staff: false,
      onRespond: (id, actionId) => {
        calls.push([id, actionId]);
        return new Promise<void>(res => { settleFirst = res; });
      },
    };
    const root = await renderCard(card({ kind: 'feature_stalled' }), ctx);
    const btn = actionButtons(root)[0];
    await clickEl(btn);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(['e1', 'continue']);
    // Пока ответ не вернулся, все кнопки карточки заблокированы
    for (const b of actionButtons(root)) expect(isDisabled(b)).toBe(true);
    // Второй клик — в лок: вызов не дублируется
    await clickEl(btn);
    expect(calls).toHaveLength(1);
    // Ответ вернулся — лок снят, кнопки активны
    await act(async () => { settleFirst(); });
    for (const b of actionButtons(root)) expect(isDisabled(b)).toBe(false);
  });

  // Лок проверяется и на пути ReplyBox: кнопка «Отправить» у продуктовой развилки
  // НЕ гаснет на время отправки (disabled только по пустому полю), поэтому второй
  // клик честно доходит до respond — и именно лок pending его останавливает.
  // (Кнопки feature_stalled в этот момент disabled, а React сам гасит клик по
  // disabled-узлу — там лок не проверяется, там проверяется блокировка кнопок)
  it('productDecision: двойной клик «Отправить» — второй вызов не уходит (лок на пути ReplyBox)', async () => {
    const calls: Array<[string, string | undefined, string | undefined]> = [];
    let settleFirst: () => void = () => {};
    const ctx: TeamEscalationChatContext = {
      staff: true,
      onRespond: (id, actionId, comment) => {
        calls.push([id, actionId, comment]);
        return new Promise<void>(res => { settleFirst = res; });
      },
    };
    const root = await renderCard(card({
      kind: 'productDecision', title: 'Какой стек выбираем?',
      actions: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
    }), ctx);
    // Ввод в поле: value-tracker React считает прямую запись «тем же значением» —
    // пишем через нативный сеттер прототипа (паттерн Composer.childFeatures.test.tsx)
    const ta = root.querySelector('textarea')!;
    const desc = Object.getOwnPropertyDescriptor(
      (win as unknown as { HTMLTextAreaElement: { prototype: object } }).HTMLTextAreaElement.prototype, 'value');
    await act(async () => {
      if (desc?.set) desc.set.call(ta, 'свой вариант'); else (ta as unknown as { value: string }).value = 'свой вариант';
      ta.dispatchEvent(new win.Event('input', { bubbles: true }));
    });
    const sendBtn = Array.from(root.querySelectorAll('button')).find(b => b.textContent === 'Отправить')!;
    await clickEl(sendBtn);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(['e1', undefined, 'свой вариант']);
    // Пока ответ не вернулся, кнопка «Отправить» не заблокирована — второй клик
    // доходит до respond, и лок pending не даёт вызвать onRespond повторно
    expect(isDisabled(sendBtn)).toBe(false);
    await clickEl(sendBtn);
    expect(calls).toHaveLength(1);
    await act(async () => { settleFirst(); });
  });

  it('отказ хаба: кнопки снова активны, необработанного исключения нет', async () => {
    const ctx: TeamEscalationChatContext = {
      staff: false,
      onRespond: () => Promise.reject(new Error('hub down')),
    };
    const root = await renderCard(card({ kind: 'feature_stalled' }), ctx);
    await clickEl(actionButtons(root)[0]);
    // Промис-отказ переварен view (then с обеими ветками) — прохода микрозадач достаточно
    await act(async () => { await Promise.resolve(); });
    for (const b of actionButtons(root)) expect(isDisabled(b)).toBe(false);
  });

  it('resolved-карточка: кнопок нет, исход — из карточки (как у штаба)', async () => {
    const root = await renderCard(
      card({ kind: 'feature_stalled', resolved: true, chosenActionId: 'continue' }),
      { staff: false, onRespond: () => {} },
    );
    expect(root.querySelectorAll('button')).toHaveLength(0);
    expect(root.textContent).toContain('Решение: Продолжить');
  });
});
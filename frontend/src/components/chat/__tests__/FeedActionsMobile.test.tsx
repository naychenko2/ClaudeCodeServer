// Ч2 · Лента (задача 95036f94, критерии c1/c2): мобильный ряд действий под ответом
// (четыре цели по 40) и гонка двойного тапа «Разрешить» / «Принять».
// Рендер — настоящий компонент в fake-DOM (паттерн PrivateChatToggle.test.ts):
// клики идут через reactProps(node).onClick, состояние — через act.
// Мутация «снять блокировку» (убрать `if (busyRef.current) return;` в
// PermissionRequestView) → кейс «двойной тап» краснеет: onAllow вызывается дважды.
import { createElement, act, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatItem } from '../../../types';
import { setAllFlags } from '../../../lib/featureFlags';
import { installFakeDom, mount, reactProps, findNodeByAttr } from './fakeDom';

// Узел fake-DOM: типизирован через возврат mount (FNode из fakeDom не экспортируется)
type FakeNode = ReturnType<typeof mount>['container'];

// Мобильная раскладка — управляемый флаг (образец ToolUseView.test.ts)
const viewport = vi.hoisted(() => ({ mobile: true }));
vi.mock('../../../lib/breakpoints', async (orig) => ({
  ...(await orig<typeof import('../../../lib/breakpoints')>()),
  useIsMobile: () => viewport.mobile,
}));
// Микрофон кастом-ответа в этих кейсах не нужен, а его движок тяжёл для node-рендера
vi.mock('../VoiceMicButton', () => ({ VoiceMicButton: () => null }));

import { PermissionRequestView, ChatItemView } from '../ChatItemView';
import { AskQuestionView } from '../AskQuestionView';

installFakeDom();

let current: { root: ReturnType<typeof mount>['root'] } | null = null;
function renderNode(node: ReactElement) {
  const m = mount(node);
  current = m;
  return m;
}

// Кнопка по data-testid (Button прокидывает dataTestId в атрибут)
const byTestId = (container: FakeNode, id: string) => findNodeByAttr(container, 'data-testid', id);

// Текст узла по ВСЕМУ поддереву: у FNode textContent не рекурсивен (React кладёт текст
// во внутренний span), поэтому собираем сами
function nodeText(n: FakeNode): string {
  if (n.nodeType === 3) return n.nodeValue;
  let s = '';
  for (const c of n.childNodes) s += nodeText(c);
  return s;
}

// Кнопка по точному тексту (в карточках вопросов много кнопок, у «Ответить» — своя)
function buttonByText(container: FakeNode, text: string): FakeNode | null {
  let hit: FakeNode | null = null;
  const walk = (x: FakeNode) => {
    if (hit) return;
    if (x.nodeType === 1 && x.nodeName === 'BUTTON' && nodeText(x).trim() === text) { hit = x; return; }
    for (const c of x.childNodes) walk(c);
  };
  walk(container);
  return hit;
}

const click = (btn: FakeNode) => {
  act(() => { (reactProps(btn as never)!.onClick as (e: unknown) => void)({ currentTarget: btn }); });
};

const permItem = (over: Partial<Extract<ChatItem, { kind: 'permission_request' }>> = {}) => ({
  kind: 'permission_request' as const,
  requestId: 'r1',
  toolName: 'Bash',
  toolInput: { command: 'ls -la' },
  resolved: false,
  ...over,
});

describe('Ч2 · разрешение: гонка двойного тапа', () => {
  beforeEach(() => { viewport.mobile = true; setAllFlags({}); });
  afterEach(() => { current?.root.unmount(); current = null; setAllFlags({}); });

  it('двойной тап Разрешить — один ответ', async () => {
    // Ответ висит (промис не резолвится): между тапами блокировка должна держать
    const onAllow = vi.fn(() => new Promise<void>(() => {}));
    const { container } = renderNode(createElement(PermissionRequestView, {
      item: permItem(), online: true,
      onAllow, onDeny: () => {}, onAllowAlways: () => {},
    }));
    const allow = byTestId(container, 'perm-allow');
    expect(allow, 'кнопка «Разрешить» не найдена').not.toBeNull();
    click(allow);
    click(allow);
    expect(onAllow).toHaveBeenCalledTimes(1);
    // Пока ответ в полёте — кнопки заблокированы
    expect(reactProps(byTestId(container, 'perm-allow') as never)!.disabled).toBe(true);
    expect(reactProps(byTestId(container, 'perm-deny') as never)!.disabled).toBe(true);
  });

  it('отказ — кнопки снова активны', async () => {
    const onAllow = vi.fn(async () => { throw new Error('нет сети'); });
    const { container } = renderNode(createElement(PermissionRequestView, {
      item: permItem(), online: true,
      onAllow, onDeny: () => {}, onAllowAlways: () => {},
    }));
    click(byTestId(container, 'perm-allow')!);
    // Дать промису отпасть и finally снять блокировку (макрозадача — все микрозадачи цепочки)
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    const allow = byTestId(container, 'perm-allow');
    expect(reactProps(allow as never)!.disabled).toBeFalsy();
    // И повторный тап уже проходит — решение не потеряно
    click(allow);
    expect(onAllow).toHaveBeenCalledTimes(2);
  });

  it('устаревшее: карточка, на которую уже ответили, кнопок не показывает', () => {
    const { container } = renderNode(createElement(PermissionRequestView, {
      item: permItem({ resolved: true, decision: 'allowed' }), online: true,
      onAllow: () => {}, onDeny: () => {}, onAllowAlways: () => {},
    }));
    expect(byTestId(container, 'perm-allow')).toBeNull();
    expect(byTestId(container, 'perm-deny')).toBeNull();
  });
});

describe('Ч2 · ряд действий под ответом (360)', () => {
  beforeEach(() => { viewport.mobile = true; setAllFlags({}); });
  afterEach(() => { current?.root.unmount(); current = null; setAllFlags({}); });

  const noop = () => {};
  const renderItem = (onBranch?: () => Promise<unknown>) => renderNode(createElement(ChatItemView, {
    item: { kind: 'text', text: 'Готово. Что делаем дальше?', ts: 1_700_000_000_000, model: 'claude-sonnet' } satisfies ChatItem,
    index: 0,
    online: true,
    onToggleThinking: noop,
    onAllowPermission: noop,
    onDenyPermission: noop,
    onAllowAlways: noop,
    onAnswerQuestion: noop,
    onRespondPlan: noop,
    onSwitchMode: noop,
    onRetry: noop,
    onInterrupt: noop,
    onBranch,
  }));

  it('четыре действия под ответом, каждое ≥ 40×40', () => {
    const { container } = renderItem(async () => {});
    const row = findNodeByAttr(container, 'data-testid', 'post-actions-mobile');
    expect(row, 'ряд действий не найден').not.toBeNull();
    const buttons = (row as FakeNode).childNodes.filter(c => c.nodeType === 1 && c.nodeName === 'BUTTON');
    // Копировать, ветка, озвучить, «⋯» — ровно четыре цели (ветка есть: onBranch передан)
    expect(buttons.length).toBe(4);
    for (const b of buttons) {
      const style = (b as FakeNode).style as Record<string, string>;
      expect(parseFloat(style.width), `ширина цели ${style.width}`).toBeGreaterThanOrEqual(40);
      expect(parseFloat(style.height), `высота цели ${style.height}`).toBeGreaterThanOrEqual(40);
    }
  });

  it('мета «модель · время» — справа от действий и режется первой', () => {
    const { container } = renderItem(async () => {});
    const row = findNodeByAttr(container, 'data-testid', 'post-actions-mobile') as FakeNode;
    // Последняя дочерняя нода ряда (шторка закрыта) — обёртка меты: flex:1 (съедает
    // остаток ширины справа), overflow hidden — режется первой, не действиями
    const metaWrap = row.childNodes[row.childNodes.length - 1] as FakeNode;
    const style = metaWrap.style as Record<string, string>;
    expect(style.flex).toBe('1');
    expect(style.overflow).toBe('hidden');
    expect(style.justifyContent).toBe('flex-end');
  });
});

describe('Ч2 · вопрос агента: «Ответить» без выбора', () => {
  beforeEach(() => { viewport.mobile = true; setAllFlags({}); });
  afterEach(() => { current?.root.unmount(); current = null; setAllFlags({}); });

  const askItem = {
    kind: 'ask_question' as const,
    toolUseId: 'q1',
    input: {
      questions: [{
        question: 'Какой вариант делаем?',
        options: [{ label: 'Вариант один' }, { label: 'Вариант два' }],
      }],
    },
    resolved: false,
  };

  it('«Ответить» неактивна без выбранного варианта и активна после выбора', () => {
    const { container } = renderNode(createElement(AskQuestionView, {
      item: askItem, online: true, onAnswer: () => {},
    }));
    const answer = buttonByText(container, 'Ответить');
    expect(answer, 'кнопка «Ответить» не найдена').not.toBeNull();
    expect(reactProps(answer as never)!.disabled).toBe(true);
    // Выбор варианта активирует кнопку
    const option = buttonByText(container, 'Вариант один');
    expect(option, 'вариант не найден').not.toBeNull();
    click(option);
    const answerAfter = buttonByText(container, 'Ответить');
    expect(reactProps(answerAfter as never)!.disabled).toBeFalsy();
  });

  it('варианты — строки 56 на мобиле', () => {
    const { container } = renderNode(createElement(AskQuestionView, {
      item: askItem, online: true, onAnswer: () => {},
    }));
    const option = buttonByText(container, 'Вариант один') as FakeNode;
    const style = option.style as Record<string, string>;
    expect(parseFloat(style.minHeight)).toBeGreaterThanOrEqual(56);
  });
});
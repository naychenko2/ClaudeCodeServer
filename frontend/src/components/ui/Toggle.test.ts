// Кольцо фокуса на accent-фоне (замер Веры e9f3f875): включённый тумблер залит accent,
// а обычное ядро кольца — того же тона: тёмная тема 1.00:1 (кольца не видно вовсе),
// светлая 1.59:1. Поэтому на accent-заполненном контроле ядро — фон темы
// (SHADOW.focusOnAccent, контраст 3.12/5.50 к accent); выключенный остаётся с обычным
// кольцом (на track-фоне читается: 3.20/4.02).
// Мутации (проверены прогоном): убрать ветку checked → «включённый» красный;
// вернуть обоим SHADOW.focus → «выключенный» или «включённый» красный.
import { act, createElement } from 'react';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Toggle } from './Toggle';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr, reactProps } from '../chat/__tests__/fakeDom';

beforeAll(() => { installFakeDom(); });
afterAll(() => { uninstallFakeDom(); });

function renderSwitch(checked: boolean) {
  const { root, container } = mount(createElement(Toggle, { checked, onChange: () => {}, focusable: true, ariaLabel: 'тест' }));
  const sw = findNodeByAttr(container, 'aria-label', 'тест');
  expect(sw, 'тумблер найден').not.toBeNull();
  return { root, sw: sw! };
}

function focusOn(sw: { style?: Record<string, string> }) {
  act(() => (reactProps(sw as never)!.onFocus as () => void)());
  return sw.style ?? {};
}

describe('Toggle: кольцо фокуса на своём фоне', () => {
  it('выключенный: залит track, фокус — обычное кольцо SHADOW.focus', () => {
    const { root, sw } = renderSwitch(false);
    expect(sw.style?.background, 'выключенный — не accent').toBe('var(--c-track)');
    expect(sw.style?.boxShadow, 'без фокуса кольца нет').toBeFalsy();
    const st = focusOn(sw);
    expect(st.boxShadow, 'фокус на track-фоне — обычное кольцо').toBe('var(--shadow-focus)');
    root.unmount();
  });

  it('включённый: залит accent, фокус — кольцо на accent (ядро — фон карточки)', () => {
    const { root, sw } = renderSwitch(true);
    expect(sw.style?.background, 'включённый — accent').toBe('var(--c-accent)');
    const st = focusOn(sw);
    expect(st.boxShadow, 'фокус на accent-фоне — on-accent кольцо').toBe('var(--shadow-focus-on-accent)');
    act(() => (reactProps(sw as never)!.onBlur as () => void)());
    expect(sw.style?.boxShadow, 'blur — кольца нет').toBeFalsy();
    root.unmount();
  });
});

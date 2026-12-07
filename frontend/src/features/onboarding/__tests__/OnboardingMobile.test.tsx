// В2 (screens-onboarding.md «Знакомство»): мобильные части личного знакомства —
// полоса шагов Steps, карточка-приглашение на «Чатах» и финальная карточка
// «Ассистент готов». Проверяются презентационные примитивы и карточки (вешают
// действия на пропсы): состав и подписи состояний, aria-current текущего шага,
// вызовы колбэков по клику. Гонка «Позже» (c1) — отдельная история: серверного
// отказа от личного приглашения на ветке нет, вопрос у Софьи (см. отчёт задачи).
//
// Окружение — node + linkedom, как в соседних .test.tsx волны; PersonaAvatar
// заглушён (тянет lib/api и AgentSelector — в этих тестах он чистая декорация).
import { describe, it, expect, vi } from 'vitest';
import { act, createElement } from 'react';
import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import type { Persona } from '../../../types';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
// Мобильная ветка: Button/IconButton читают window.matchMedia при mount
Object.assign(win, {
  matchMedia: () => ({
    matches: true,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../../../features/personas/PersonaAvatar', () => ({
  PersonaAvatar: () => null,
}));

const { Steps } = await import('../../../components/ui/Steps');
const { IntroInviteCard } = await import('../IntroInviteCard');
const { AssistantReadyCard } = await import('../AssistantReadyCard');

const persona = (over: Partial<Persona> = {}): Persona => ({
  id: 'p-1', ownerId: 'u-1', name: 'Ника', role: 'Личный помощник',
  handle: 'nika', scope: 'global',
  avatar: { kind: 'initials', color: 'orange' },
  memoryEnabled: false,
  ...over,
});

function render(ui: ReactElement) {
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const root = createRoot(container);
  act(() => { root.render(ui); });
  return container;
}

async function click(el: Element | undefined) {
  await act(async () => { el?.dispatchEvent(new win.Event('click', { bubbles: true })); });
}

function buttonWith(container: Element, text: string): Element | undefined {
  return Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes(text));
}

describe('полоса шагов Steps (В2)', () => {
  it('три отрезка, текущий — aria-current="step", подпись «Шаги: 2 из 3»', () => {
    const container = render(createElement(Steps, {
      steps: ['О вас', 'Имя и характер', 'Готово'], current: 1,
    }));
    const lis = Array.from(container.querySelectorAll('li'));
    expect(lis.length).toBe(3);
    expect(lis[1].getAttribute('aria-current')).toBe('step');
    expect(lis[0].getAttribute('aria-current')).toBeNull();
    expect(lis[2].getAttribute('aria-current')).toBeNull();
    expect(container.querySelector('ol')?.getAttribute('aria-label')).toBe('Шаги: 2 из 3');
  });

  it('пройденные и текущий — акцент, дорожка — у оставшихся', () => {
    const container = render(createElement(Steps, {
      steps: ['О вас', 'Имя и характер', 'Готово'], current: 0,
    }));
    const bars = Array.from(container.querySelectorAll('li > i'));
    expect(bars.length).toBe(3);
    // Мутация «все отрезки акцент» краснит этот тест: первый — accent, остальные — progressTrack
    expect((bars[0] as HTMLElement).style.background).toContain('var(--c-accent)');
    expect((bars[1] as HTMLElement).style.background).toContain('var(--c-progress-track)');
    expect((bars[2] as HTMLElement).style.background).toContain('var(--c-progress-track)');
  });

  it('номер шага за пределами списка прижимается к краю', () => {
    const container = render(createElement(Steps, {
      steps: ['О вас', 'Имя и характер', 'Готово'], current: 5,
    }));
    const lis = Array.from(container.querySelectorAll('li'));
    expect(lis[2].getAttribute('aria-current')).toBe('step');
    expect(container.querySelector('ol')?.getAttribute('aria-label')).toBe('Шаги: 3 из 3');
  });
});

describe('карточка-приглашение на «Чатах» (В2)', () => {
  it('обычное состояние: заголовок, «Познакомиться» → onStart, «Выбрать другого ассистента» → onPickAnother', async () => {
    let started = 0;
    let picked = 0;
    const container = render(createElement(IntroInviteCard, {
      persona: persona(),
      onStart: () => { started++; },
      onPickAnother: () => { picked++; },
    }));
    expect(container.textContent).toContain('Ваш ассистент пока стандартный');
    expect(container.textContent).toContain('Познакомьтесь — он получит имя, характер');
    await click(buttonWith(container, 'Познакомиться'));
    await click(buttonWith(container, 'Выбрать другого ассистента'));
    expect(started).toBe(1);
    expect(picked).toBe(1);
  });

  it('состояние «на середине»: «Продолжить знакомство», без «Выбрать другого ассистента»', () => {
    const container = render(createElement(IntroInviteCard, {
      persona: persona(), going: true,
      onStart: () => {}, onPickAnother: () => {},
    }));
    expect(container.textContent).toContain('Знакомство на середине');
    expect(container.textContent).toContain('Разговор сохранён — продолжите с того же места.');
    expect(container.textContent).toContain('Продолжить знакомство');
    expect(container.textContent).not.toContain('Выбрать другого ассистента');
  });
});

describe('финал «Ассистент готов» (В2)', () => {
  it('с персоной: «Знакомьтесь: Ника», «Начать первый чат» → onStartFirstChat', async () => {
    let started = 0;
    const container = render(createElement(AssistantReadyCard, {
      persona: persona(),
      onStartFirstChat: () => { started++; },
      onLater: () => {},
    }));
    expect(container.textContent).toContain('Знакомьтесь: Ника');
    await click(buttonWith(container, 'Начать первый чат'));
    expect(started).toBe(1);
  });

  it('стор персон не доехал (persona=null): заголовок «Ассистент готов», кнопка на месте', async () => {
    let started = 0;
    const container = render(createElement(AssistantReadyCard, {
      persona: null,
      onStartFirstChat: () => { started++; },
      onLater: () => {},
    }));
    expect(container.textContent).toContain('Ассистент готов');
    expect(container.textContent).not.toContain('Знакомьтесь');
    await click(buttonWith(container, 'Начать первый чат'));
    expect(started).toBe(1);
  });

  it('«К чатам» → onLater', async () => {
    let later = 0;
    const container = render(createElement(AssistantReadyCard, {
      persona: persona(),
      onStartFirstChat: () => {},
      onLater: () => { later++; },
    }));
    await click(buttonWith(container, 'К чатам'));
    expect(later).toBe(1);
  });
});
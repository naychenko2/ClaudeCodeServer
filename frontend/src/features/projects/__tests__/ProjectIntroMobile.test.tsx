// В4 · Карточка проекта и шторка «Руководитель проекта» (screens-onboarding.md `pstart`/`lead`):
//   • гонка двух быстрых выборов руководителя — побеждает последний (номер запроса reqRef),
//     поздний ответ первого отбрасывается, финал один (один тост, шторка закрыта один раз);
//   • шторка содержит ровно 4 пути; «Под ключ по типу» неактивна с подписью «Скоро»
//     (эндпоинт В2 не реализован — строка показана как в макете, но не кликабельна).
// Окружение — fake-DOM mount (приём ProjectModelsMobile.test.tsx): шторка — портал на document.body.
import { readFileSync } from 'node:fs';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  findNodeByAttr, installFakeDom, mount, reactProps, textNodes, uninstallFakeDom,
} from '../../../components/chat/__tests__/fakeDom';
import type { Persona } from '../../../types';

const makeDefault = vi.hoisted(() => vi.fn());
const applyPreset = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/api')>();
  return {
    ...orig,
    api: {
      ...orig.api,
      personas: { ...orig.api.personas, makeDefault },
      projects: { ...orig.api.projects, applyPreset },
    },
  };
});

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/toast', () => ({ showToast }));

// Команда проекта p1: две проектные персоны (гейт isProjectTeam: scope==='project' && projectId)
const mkPersona = (id: string, name: string, role: string): Persona => ({
  id, ownerId: 'u1', name, role, handle: id, scope: 'project', projectId: 'p1',
  // Цвет аватара не задаём: agentDotColor фолбэчит на токен C.textMuted (без raw hex)
  avatar: { kind: 'initials' }, memoryEnabled: false,
  createdAt: '', updatedAt: '',
});
const TEAM: Persona[] = [mkPersona('pa', 'Ася', 'Архитектор'), mkPersona('pb', 'Борис', 'Аналитик')];
vi.mock('../../../lib/personas', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/personas')>();
  return { ...orig, usePersonas: () => TEAM };
});

// localStorage — in-memory стаб (fakeDom его не даёт): тест «Позже» проверяет запись прежнего ключа
const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
});

// Владелец карточки: ProjectIntroCard показывает её только владельцу (me.userId === projectOwnerId)
const ME = {
  loaded: true, userId: 'u1', username: 'test', defaultPersonaId: null,
  role: 'user', needsOnboarding: false, onboardingSessionId: null,
  executionEnvironment: 'local' as const, isChild: false,
};
vi.mock('../../../lib/defaultPersona', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/defaultPersona')>();
  return { ...orig, useMe: () => ME };
});
// OnboardingPage тянет весь чат-стек — подменяем только константу события
vi.mock('../../onboarding/OnboardingPage', () => ({ OPEN_INTRO_EVENT: 'cc-open-intro' }));
// Препятствие плавающей AI-кнопке — в тесте no-op
vi.mock('../../../lib/ai/fabObstacle', () => ({ setFabObstacle: () => () => {} }));

const { LeadPickSheet } = await import('../LeadPickSheet');
// Слияние с master (доработка 98b7a34e): карточка В4 переехала из ProjectIntroCard
// (там теперь баннер знакомства master) в отдельный компонент LeadCard
const { LeadCard } = await import('../LeadCard');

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

async function flush() {
  await act(async () => { await Promise.resolve(); });
}

// Шторка — портал на body; пути ищем по документу
const paths = () => allByAttr(body(), 'data-testid', 'lead-path');
const pickRows = () => allByAttr(body(), 'data-testid', 'lead-pick-row');

function mountSheet(onClose: () => void) {
  return mount(
    <LeadPickSheet projectId="p1" onClose={onClose} onMeet={() => {}} onDecline={() => {}} />,
  );
}

beforeEach(() => {
  installFakeDom();
  store.clear();
  makeDefault.mockReset();
  applyPreset.mockReset();
  showToast.mockReset();
  globalThis.requestAnimationFrame = (() => 0) as unknown as (cb: FrameRequestCallback) => number;
  globalThis.cancelAnimationFrame = (() => {}) as unknown as (id: number) => void;
});
afterEach(() => { uninstallFakeDom(); vi.restoreAllMocks(); });

describe('В4 · Шторка «Руководитель проекта»', () => {
  it('шторка содержит ровно 4 пути, «Под ключ по типу» — неактивна с «Скоро»', async () => {
    mountSheet(() => {});
    await flush();
    // Ровно четыре пути, в порядке спеки: познакомиться → под ключ по типу →
    // выбрать из команды → не нужно
    expect(paths()).toHaveLength(4);
    const pathTexts = paths().map(p => textNodes(p).join(' '));
    expect(pathTexts[0]).toContain('Познакомиться с проектом');
    expect(pathTexts[1]).toContain('Под ключ по типу');
    expect(pathTexts[2]).toContain('Выбрать из команды');
    expect(pathTexts[3]).toContain('Не нужно — пусть ведёт ассистент');
    // В4д (minor вердикта): путь 2 не кликабельна — aria-disabled="true" и нет onClick.
    // Мутация «сделать строку кликабельной» (добавить onClick к div пути 2) красит кейс
    const path2 = paths()[1];
    expect(path2.getAttribute('aria-disabled'), 'у пути 2 нет aria-disabled="true"').toBe('true');
    expect((reactProps(path2) as { onClick?: unknown } | null)?.onClick,
      'у пути 2 появился onClick — строка кликабельна').toBeUndefined();
    const text = textNodes(body()).join(' ');
    // «Под ключ по типу» показана как в макете (чипы), но неактивна: эндпоинта В2 нет
    expect(text).toContain('Скоро');
    expect(text).toContain('Документы');
    expect(text).toContain('Разработка');
    expect(text).toContain('Личное дело');
  });

  it('два выбора подряд — назначен последний', async () => {
    // Оба запроса в полёте: промисы не резолвятся до конца кейса
    const deferreds: { resolve: (v: unknown) => void }[] = [];
    makeDefault.mockImplementation(() => new Promise(resolve => { deferreds.push({ resolve }); }));
    const onClose = vi.fn();
    mountSheet(onClose);
    await flush();

    // Путь 3 «Выбрать из команды» (index 2) — раскрывает список персон
    click(paths()[2]);
    await flush();
    expect(pickRows()).toHaveLength(2);

    // Два быстрых выбора подряд: Ася, затем Борис
    click(pickRows()[0]);
    click(pickRows()[1]);
    expect(makeDefault).toHaveBeenCalledTimes(2);
    expect(makeDefault).toHaveBeenNthCalledWith(1, 'pa');
    expect(makeDefault).toHaveBeenNthCalledWith(2, 'pb');

    // Ответ второго (Борис) приходит ПЕРВЫМ — он под текущим номером запроса, финал его.
    // Поздний ответ первого (Ася) устарел номером и отбрасывается: тост один, шторка закрыта один раз.
    await act(async () => { deferreds[1].resolve({}); });
    await act(async () => { deferreds[0].resolve({}); });

    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0][1]).toContain('Борис');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ошибка назначения — шторка открыта, тост-ошибка', async () => {
    makeDefault.mockRejectedValue(new Error('нет связи'));
    const onClose = vi.fn();
    mountSheet(onClose);
    await flush();

    click(paths()[2]);
    await flush();
    click(pickRows()[0]);
    await flush();

    // Ошибка: тост-ошибка есть, шторка НЕ закрыта (человек может выбрать снова)
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0][2]).toBe('error');
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('В4 · Карточка проекта (сегмент П1)', () => {
  // Слияние с master: состояние «нет руководителя» карточка LeadCard занимает только
  // при introState='declined' (баннер ProjectIntroCard скрыт). При introState=null
  // баннер показывает вариант А — карточка молчит, чтобы не дублировать его.
  it('«Позже» пишет прежний ключ localStorage и прячет карточку', async () => {
    const { container } = mount(
      <LeadCard projectId="p1" projectOwnerId="u1" defaultPersonaId={null} presetKey="pending" introState="declined" isMobile />,
    );
    await flush();
    // Карточка видна: владелец, руководителя нет, знакомство отклонено (баннер скрыт)
    expect(textNodes(container).join(' ')).toContain('У проекта пока нет руководителя');
    // Клик «Позже»
    const later = findByText(container, 'BUTTON', 'Позже');
    expect(later, 'кнопка «Позже» не найдена').toBeTruthy();
    click(later as Node);
    await flush();
    // Прежний ключ записан (формат не меняли: ключ на проект, значение '1')
    expect(store.get('cc_project_intro_dismissed:p1')).toBe('1');
    // Карточка спрятана
    expect(textNodes(container).join(' ')).not.toContain('У проекта пока нет руководителя');
  });

  it('карточка не показывается, если «Позже» уже стоит в localStorage', async () => {
    store.set('cc_project_intro_dismissed:p1', '1');
    const { container } = mount(
      <LeadCard projectId="p1" projectOwnerId="u1" defaultPersonaId={null} presetKey="pending" introState="declined" isMobile />,
    );
    await flush();
    // Reload не должен показывать карточку обратно (чтение прежнего ключа при монтировании)
    expect(textNodes(container).join(' ')).not.toContain('У проекта пока нет руководителя');
  });

  // Гейт слияния: при introState=null (баннер говорит вариант А) карточка молчит —
  // иначе две карточки в одном слоте. Мутация «убрать introState==='declined' из
  // showNoLead» красит этот кейс.
  it('без руководителя и без declined знакомство — карточка молчит (слот у баннера)', async () => {
    const { container } = mount(
      <LeadCard projectId="p1" projectOwnerId="u1" defaultPersonaId={null} presetKey="pending" isMobile />,
    );
    await flush();
    expect(textNodes(container).join(' ')).toBe('');
  });
});

// Дефект 394a6914: готовая карточка «Руководитель готов» не закрывалась —
// «Позже» в готовом состоянии не было, dismissed не участвовал в showReady.
// Сторож: готовая карточка гаснет «Позже» (мобилка и десктоп) и не возвращается
// после ремоунта (reload читает тот же ключ localStorage).
describe('Дефект 394a6914 · «Позже» на готовой карточке', () => {
  it('«Позже» гасит готовую карточку сразу и после ремоунта (мобилка и десктоп)', async () => {
    for (const isMobile of [true, false]) {
      const { container, root } = mount(
        <LeadCard projectId="p1" projectOwnerId="u1" defaultPersonaId="pa" presetKey="docs" isMobile={isMobile} onOpenChat={() => {}} />,
      );
      await flush();
      expect(textNodes(container).join(' '), `карточка «Руководитель готов» не отрисована (isMobile=${isMobile})`)
        .toContain('Руководитель готов');
      // В готовом состоянии есть обе кнопки
      const later = findByText(container, 'BUTTON', 'Позже');
      expect(later, `кнопка «Позже» не найдена (isMobile=${isMobile})`).toBeTruthy();
      click(later as Node);
      await flush();
      // Прежний ключ записан — тот же, что у ветки «нет руководителя»
      expect(store.get('cc_project_intro_dismissed:p1'), `ключ не записан (isMobile=${isMobile})`).toBe('1');
      // Карточка спрятана сразу
      expect(textNodes(container).join(' '), `карточка не спряталась после «Позже» (isMobile=${isMobile})`)
        .not.toContain('Руководитель готов');
      // Ремоунт (reload) — не возвращается: состояние читается из localStorage при монтировании
      root.unmount();
      const remounted = mount(
        <LeadCard projectId="p1" projectOwnerId="u1" defaultPersonaId="pa" presetKey="docs" isMobile={isMobile} onOpenChat={() => {}} />,
      );
      await flush();
      expect(textNodes(remounted.container).join(' '), `после reload карточка вернулась (isMobile=${isMobile})`)
        .not.toContain('Руководитель готов');
      remounted.root.unmount();
      store.clear();
    }
  });

  // Разведение с баннером ProjectIntroCard не сломано: dismissed гасит обе ветки,
  // а не только «нет руководителя» — при готовом состоянии карточка молчит, слот
  // остаётся за баннером знакомства.
  it('dismissed не поднимает готовую карточку в слот баннера (introState=done)', async () => {
    store.set('cc_project_intro_dismissed:p1', '1');
    const { container } = mount(
      <LeadCard projectId="p1" projectOwnerId="u1" defaultPersonaId="pa" presetKey="docs" introState="done" isMobile />,
    );
    await flush();
    expect(textNodes(container).join(' ')).toBe('');
  });
});

// В4д (R-В4 major 1): «Открыть чат» руководителя действительно открывает чат.
// Дефект прошлого круга: WorkspacePage не передавал onOpenChat ни в одно из двух
// мест карточки — кнопка финала рендерилась с onClick=undefined, т. е. была
// кликабельной, но бездействия («Руководитель готов» → «Открыть чат» → ничего).
// Слияние с master: финальная карточка живёт в LeadCard (ProjectIntroCard — баннер
// знакомства master); проводка onOpenChat — там же, где и раньше, в WorkspacePage.
describe('В4д · проводка «Открыть чат» (R-В4 major 1)', () => {
  it('финальная карточка: клик «Открыть чат» зовёт onOpenChat (мобиль и десктоп)', async () => {
    // Обе раскладки: кнопка финала рендерится в мобильной карточке и в десктопной полосе.
    // presetKey='docs' — каркас разложен, баннер master этот слот не занимает
    for (const isMobile of [true, false]) {
      const onOpenChat = vi.fn();
      const { root, container } = mount(
        <LeadCard projectId="p1" projectOwnerId="u1" defaultPersonaId="pa" presetKey="docs" isMobile={isMobile} onOpenChat={onOpenChat} />,
      );
      await flush();
      expect(textNodes(container).join(' '), `карточка «Руководитель готов» не отрисована (isMobile=${isMobile})`)
        .toContain('Руководитель готов');
      const open = findByText(container, 'BUTTON', 'Открыть чат');
      expect(open, `кнопка «Открыть чат» не найдена (isMobile=${isMobile})`).toBeTruthy();
      click(open as Node);
      expect(onOpenChat, `onOpenChat не вызван (isMobile=${isMobile})`).toHaveBeenCalledTimes(1);
      root.unmount();
    }
  });

  // Сторож проводки в воркспейсе — проверка по коду (критерий c1): каждое
  // использование <LeadCard в WorkspacePage обязано передавать onOpenChat.
  // Мутация «убрать onOpenChat из WorkspacePage» красит этот кейс
  it('WorkspacePage передаёт onOpenChat во все места LeadCard', () => {
    const src = readFileSync(new URL('../../../pages/WorkspacePage.tsx', import.meta.url), 'utf8');
    const usages = src.split('<LeadCard').slice(1);
    expect(usages.length, 'в WorkspacePage не найдено ни одного <LeadCard').toBeGreaterThanOrEqual(2);
    usages.forEach((u, i) => {
      // Тело элемента — от тега до закрывающего '/>' (оба места самозакрывающиеся)
      const tag = u.slice(0, u.indexOf('/>') + 2);
      expect(tag, `использование LeadCard №${i + 1} не передаёт onOpenChat`).toContain('onOpenChat');
    });
  });
});
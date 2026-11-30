// Чип возврата «← к фиче «{название}» · {мейн-вкладка}» в шапке чата (волна 3, Ф9b; FS-FBACK).
//
// Рендер настоящего компонента + настоящие сторы (featureBackNav, featurePage): мейн-вкладку
// запоминает recordFeatureReturn В МОМЕНТ перехода (читает мейн-стор страницы), чип показывает
// её название, клик возвращает на ту же мейн-вкладку и открывает страницу (cc-open-feature).
//
// Мутации (в отчёте):
//   (1) подменить название вкладки в чипе (всегда «Ход») → таблица ниже краснеет;
//   (2) возврат ведёт не на ту вкладку (клик зовёт setFeaturePageTab('timeline') вместо
//       setFeatureMainTab) → «возврат» краснеет;
//   (3) recordFeatureReturn не запоминает вкладку → «вкладка в момент перехода» краснеет.

import { act, createElement } from 'react';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { FeatureBackChip, returnToFeature } from './FeatureBackChip';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr, textNodes, reactProps } from './__tests__/fakeDom';
import { __test as backNav } from '../../lib/featureBackNav';
import { __test as pageStore, setFeatureMainTab, setFeaturePageTab, type FeatureMainTab, type FeaturePageState } from '../../lib/featurePage';

// Ожидаемые подписи — литералы (не из словаря кода), иначе подмена словаря не краснела бы.
// FS-FBACK: вкладка возврата — FeatureMainTab («Ход · Материалы · Разбор», макет v4); имена
// старых шести вкладок в чипе больше не появляются.
const CHIP_TEXT: Record<FeatureMainTab, string> = { progress: 'Ход', materials: 'Материалы', review: 'Разбор' };
const MAIN_TABS = Object.keys(CHIP_TEXT) as FeatureMainTab[];

const roots: import('react-dom/client').Root[] = [];
function render(sessionId: string) {
  installFakeDom();
  const { root, container } = mount(createElement(FeatureBackChip, { sessionId, projectId: 'p1' }));
  roots.push(root);
  return container;
}
function dispatched(): { type: string; detail: unknown }[] {
  const log: { type: string; detail: unknown }[] = [];
  (globalThis as { window: { dispatchEvent: (e: Event) => boolean } }).window.dispatchEvent =
    (e: Event) => { log.push({ type: e.type, detail: (e as CustomEvent).detail }); return true; };
  return log;
}

beforeEach(() => { backNav.reset(); pageStore.reset(); installFakeDom(); });
afterEach(() => {
  for (const r of roots) act(() => { r.unmount(); });
  roots.length = 0;
  uninstallFakeDom();
});

describe('FeatureBackChip: название мейн-вкладки', () => {
  for (const tab of MAIN_TABS) {
    it(`пришли с вкладки «${CHIP_TEXT[tab]}» → «к фиче «Моя фича» · ${CHIP_TEXT[tab]}»`, () => {
      setFeatureMainTab(tab);
      backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
      const c = render('c1');
      const chip = findNodeByAttr(c, 'data-testid', 'feature-back-chip');
      expect(chip, 'чипа нет').not.toBeNull();
      expect(textNodes(chip!).join('')).toBe(`к фиче «Моя фича» · ${CHIP_TEXT[tab]}`);
    });
  }

  // Совместимость вызывающих (FS-FBACK): старый setFeaturePageTab остаётся точкой перехода —
  // его вкладка переводится в мейн-вкладку, чип пишет мейн-имя.
  it('совместимость: пришли старым setFeaturePageTab("stats") → чип «· Разбор»', () => {
    setFeaturePageTab('stats');
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
    const c = render('c1');
    expect(textNodes(findNodeByAttr(c, 'data-testid', 'feature-back-chip')!).join('')).toBe('к фиче «Моя фича» · Разбор');
  });

  it('совместимость: явный старый аргумент вкладки "stats" → «· Разбор» (перевод toMainTab)', () => {
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича', 'stats');
    const c = render('c1');
    expect(textNodes(findNodeByAttr(c, 'data-testid', 'feature-back-chip')!).join('')).toBe('к фиче «Моя фича» · Разбор');
  });

  it('aria-label несёт название фичи и вкладки (полное имя «Материалы»)', () => {
    setFeatureMainTab('materials');
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
    const c = render('c1');
    const btn = findNodeByAttr(c, 'role', 'button')!;
    expect(btn.getAttribute('aria-label')).toBe('К фиче «Моя фича», вкладка «Материалы»');
  });

  it('вкладка запоминается В МОМЕНТ перехода: потом сменили — чип показывает прежнюю', () => {
    setFeatureMainTab('review');
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
    setFeatureMainTab('progress');
    const c = render('c1');
    expect(textNodes(findNodeByAttr(c, 'data-testid', 'feature-back-chip')!).join('')).toContain('· Разбор');
  });

  it('без названия фичи: «к фиче · Разбор»', () => {
    setFeatureMainTab('review');
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, null);
    const c = render('c1');
    expect(textNodes(findNodeByAttr(c, 'data-testid', 'feature-back-chip')!).join('')).toBe('к фиче · Разбор');
  });

  it('перехода из фичи не было, либо открыт другой чат → чипа нет', () => {
    const c0 = render('c1');
    expect(findNodeByAttr(c0, 'data-testid', 'feature-back-chip')).toBeNull();
    setFeatureMainTab('review');
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
    const c1 = render('другой-чат');
    expect(findNodeByAttr(c1, 'data-testid', 'feature-back-chip')).toBeNull();
  });
});

describe('FeatureBackChip: возврат на ту же мейн-вкладку', () => {
  for (const tab of MAIN_TABS) {
    it(`клик возвращает на вкладку «${CHIP_TEXT[tab]}» и открывает страницу фичи`, () => {
      setFeatureMainTab(tab);
      backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
      const c = render('c1');
      // Пока страница была скрыта, вкладку сменили на другую.
      const other = tab === 'progress' ? 'review' : 'progress';
      setFeatureMainTab(other);
      expect(pageStore.mainTab()).not.toBe(tab);

      const log = dispatched();
      const btn = findNodeByAttr(c, 'role', 'button')!;
      act(() => { (reactProps(btn)!.onClick as () => void)(); });

      expect(pageStore.mainTab(), 'вернулись не на ту вкладку').toBe(tab);
      const ev = log.find(d => d.type === 'cc-open-feature');
      expect(ev, 'cc-open-feature не диспатчен').toBeDefined();
      expect(ev!.detail).toEqual({ featureId: 'f1', fromChat: false });
    });
  }
});

// major 1: из попапа/панели/шторки (showTab=false) — чип БЕЗ вкладки, но возврат
// ведёт на последнюю использованную вкладку.
describe('FeatureBackChip: без вкладки (попап/панель/шторка, major 1)', () => {
  it('showTab=false → чип «к фиче «Моя фича»» БЕЗ вкладки; aria-label тоже без; клик всё равно ведёт на записанную', () => {
    setFeatureMainTab('review');
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича', undefined, false);
    const c = render('c1');
    const chip = findNodeByAttr(c, 'data-testid', 'feature-back-chip')!;
    expect(chip, 'чипа нет').not.toBeNull();
    expect(textNodes(chip).join(''), 'видимый текст без вкладки').toBe('к фиче «Моя фича»');
    expect(findNodeByAttr(c, 'data-testid', 'feature-back-tab'), 'вкладка в чипе').toBeNull();
    const btn = findNodeByAttr(c, 'role', 'button')!;
    expect(btn.getAttribute('aria-label'), 'aria-label без вкладки').toBe('К фиче «Моя фича»');
    const log = dispatched();
    act(() => { (reactProps(btn)!.onClick as () => void)(); });
    expect(pageStore.mainTab(), 'возврат без вкладки повёл не туда').toBe('review');
    expect(log.find(d => d.type === 'cc-open-feature'), 'cc-open-feature не диспатчен').toBeDefined();
  });
});

// minor 4: длинное название — обрезка с многоточием; полное название в title/aria-label.
describe('FeatureBackChip: обрезка (minor 4)', () => {
  it('title несёт полное название (фича + вкладка) — для длинного названия', () => {
    setFeatureMainTab('review');
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Очень длинное название фичи для обрезки');
    const c = render('c1');
    const btn = findNodeByAttr(c, 'role', 'button')!;
    expect(btn.getAttribute('title')).toBe('К фиче «Очень длинное название фичи для обрезки», вкладка «Разбор»');
  });
});

// minor 5: один указатель — повторный переход из другой вкладки стирает возврат у
// прежнего чата (в новом чате чип с новой вкладкой, в прежнем чипа нет).
describe('FeatureBackChip: один указатель (minor 5)', () => {
  it('повторный переход из другой вкладки стирает возврат у прежнего чата', () => {
    setFeatureMainTab('review');
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
    setFeatureMainTab('progress');
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c2' }, 'Моя фича');
    // Чат c1: чипа нет (указатель переписан на c2).
    const c1 = render('c1');
    expect(findNodeByAttr(c1, 'data-testid', 'feature-back-chip'), 'чип у c1 (должен исчезнуть)').toBeNull();
    // Чат c2: чип с новой вкладкой («Ход»).
    const c2 = render('c2');
    const chip = findNodeByAttr(c2, 'data-testid', 'feature-back-chip');
    expect(chip, 'чип у c2').not.toBeNull();
    expect(textNodes(chip!).join(''), 'вкладка c2').toContain('· Ход');
  });
});

// FS-FBACK, конкурентность: точка возврата — модульное состояние. Два recordFeatureReturn
// подряд в ОДИН чат (сначала с «Разбора», потом с «Хода»): побеждает последний — чип «· Ход».
describe('FeatureBackChip: последний запись побеждает', () => {
  it('два recordFeatureReturn подряд («Разбор» → «Ход») → чип «· Ход»', () => {
    setFeatureMainTab('review');
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
    setFeatureMainTab('progress');
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
    const c = render('c1');
    const chip = findNodeByAttr(c, 'data-testid', 'feature-back-chip');
    expect(chip, 'чипа нет').not.toBeNull();
    expect(textNodes(chip!).join(''), 'последняя запись не победила').toBe('к фиче «Моя фича» · Ход');
  });
});

// GC-F11: клик чипа забирает снимок вида из указателя в однократный канал ДО диспатча
// cc-open-feature: обработчик воркспейса гасит указатель (clearBackNav), восстановление
// на «Хронологии» читает уже канал (дефект 4c4645e2). Мутация: убрать consumeFeatureViewReturn
// из onClick чипа → «клик забрал снимок» краснеет (pending пуст).
describe('FeatureBackChip: забор снимка вида (GC-F11)', () => {
  it('клик переносит снимок из указателя в pending (до диспатча)', () => {
    setFeaturePageTab('timeline');
    backNav.registerFeatureViewProvider('f1', () => ({ stageKey: 'prod', expandedKey: 'ST-F9', scrollTop: 1234 }));
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
    expect(backNav.getBackNav()?.view, 'снимок не записан в указатель').not.toBeNull();
    const c = render('c1');
    const log = dispatched();
    const btn = findNodeByAttr(c, 'role', 'button')!;
    act(() => { (reactProps(btn)!.onClick as () => void)(); });
    const p = backNav.pendingFeatureView('f1');
    expect(p, 'клик чипа не забрал снимок').not.toBeNull();
    expect(p!.view).toEqual({ stageKey: 'prod', expandedKey: 'ST-F9', scrollTop: 1234 });
    // Форма события не изменилась (тесты возврата выше остаются зелёными).
    expect(log.find(d => d.type === 'cc-open-feature'), 'cc-open-feature не диспатчен').toBeDefined();
  });

  it('без поставщика (ушли не с «Хронологии») — клик не создаёт pending', () => {
    setFeatureMainTab('review');
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
    const c = render('c1');
    const btn = findNodeByAttr(c, 'role', 'button')!;
    act(() => { (reactProps(btn)!.onClick as () => void)(); });
    expect(backNav.pendingFeatureView('f1'), 'pending выдуман без снимка').toBeNull();
  });
});

// Дефект 762b7c03 (после C3d): чип обязан называть вкладку так же, как страница.
// Имя фиксируется при записи возврата (recordFeatureReturn читает открытую страницу);
// чип его не восстанавливает по значению вкладки. Ш12: первая вкладка называется «Ход»
// и при маршруте — имя чипа то же при любом признаке маршрута. Мутация (19) после Ш12
// на первой вкладке не видна (имена совпали); проверка остаётся проверкой значения.
describe('FeatureBackChip: имя вкладки — как у страницы (дефект 762b7c03, Ш12)', () => {
  // Открытая страница 'f1' в сторе — признак маршрута (featureHasRoute) читает её run.
  const openPage = (over: Record<string, unknown> = {}) => {
    pageStore.setFid('f1');
    pageStore.setState({
      status: 'ok',
      page: {
        run: {
          featureId: 'f1', state: 'in_progress', steps: [], reviews: [], qa: [], final: null, merge: null,
          verdicts: { accepted: 0, acceptedWithRemarks: 0, returned: 0, withdrawn: 0, loops: 0 },
          progress: 0, ready: false, ...over,
        } as never,
        events: [], eventsTotal: 0,
      },
    } as FeaturePageState);
  };
  const ROUTED = { epic: { id: 'f1', title: 'Моя фича', workflow: { templateId: 't', scope: 'global', stages: [], skipped: [], confirmedVersion: 1 } } };

  // Ш12: при маршруте имя то же, что без него: «Ход» (одна точка правды имени).
  it('фича с маршрутом, ушли с «Хода»: чип «· Ход» (Ш12 — имя не зависит от маршрута)', () => {
    openPage(ROUTED);
    setFeatureMainTab('progress');
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
    const c = render('c1');
    const chip = findNodeByAttr(c, 'data-testid', 'feature-back-chip');
    expect(chip, 'чипа нет').not.toBeNull();
    expect(textNodes(chip!).join('')).toBe('к фиче «Моя фича» · Ход');
  });

  it('легаси (открытая страница без маршрута): «· Ход», как раньше', () => {
    openPage();
    setFeatureMainTab('progress');
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
    const c = render('c1');
    const chip = findNodeByAttr(c, 'data-testid', 'feature-back-chip');
    expect(chip, 'чипа нет').not.toBeNull();
    expect(textNodes(chip!).join('')).toBe('к фиче «Моя фича» · Ход');
  });
});

// Ф9b-д3: вне проекта (раздел «Чаты») воркспейса нет — cc-open-feature никто не принимает
// (handled не выставлен), и клик открывает проект фичи запасным событием для App.
describe('FeatureBackChip: вне проекта', () => {
  const click = (c: unknown) => {
    const btn = findNodeByAttr(c as never, 'role', 'button')!;
    act(() => { (reactProps(btn)!.onClick as () => void)(); });
  };
  it('событие не принято + есть projectId → cc-open-project-feature { projectId, featureId }', () => {
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
    installFakeDom();
    const { root, container } = mount(createElement(FeatureBackChip, { sessionId: 'c1', projectId: 'p1' }));
    roots.push(root);
    const log = dispatched();
    click(container);
    const ev = log.find(d => d.type === 'cc-open-project-feature');
    expect(ev, 'кнопка мертва: запасной переход не отправлен').toBeDefined();
    expect(ev!.detail).toEqual({ projectId: 'p1', featureId: 'f1', chatId: 'c1' });
  });
  // Личный чат (нет проекта): вести некуда — чип не рисуем (иначе мёртвая кнопка).
  // Мутация «рисовать чип при пустом projectId» краснит оба утверждения.
  for (const projectId of [undefined, null, '']) {
    it(`projectId=${JSON.stringify(projectId)} → чипа нет`, () => {
      backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
      installFakeDom();
      const { root, container } = mount(createElement(FeatureBackChip, { sessionId: 'c1', projectId }));
      roots.push(root);
      expect(findNodeByAttr(container, 'data-testid', 'feature-back-chip'), 'мёртвый чип нарисован').toBeNull();
      expect(findNodeByAttr(container, 'role', 'button'), 'мёртвая кнопка нарисована').toBeNull();
    });
  }
  it('воркспейс принял событие (handled) → запасного перехода нет', () => {
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
    installFakeDom();
    const { root, container } = mount(createElement(FeatureBackChip, { sessionId: 'c1', projectId: 'p1' }));
    roots.push(root);
    const log: string[] = [];
    (globalThis as { window: { dispatchEvent: (e: Event) => boolean } }).window.dispatchEvent = (e: Event) => {
      log.push(e.type);
      if (e.type === 'cc-open-feature') (e as CustomEvent).detail.handled = true;
      return true;
    };
    click(container);
    expect(log).toEqual(['cc-open-feature']);
  });
});

// FS-FC-chip (макет v5 §4): пока в шапке чата есть карточка той же фичи, чип не рисуется —
// возврат ведёт её кнопка «К фиче». Скрытие только по совпадению featureId; указатель на
// другую фичу и без пропа — чип как раньше. На экране задачи (taskId) проп не передаётся.
describe('FeatureBackChip: hideForFeatureIds (FS-FC-chip)', () => {
  function renderHidden(hideForFeatureIds: readonly string[]) {
    installFakeDom();
    const { root, container } = mount(createElement(FeatureBackChip, { sessionId: 'c1', projectId: 'p1', hideForFeatureIds }));
    roots.push(root);
    return container;
  }
  it('hideForFeatureIds=[f1], указатель на f1 → чипа нет; указатель на f2 → чип; без пропа → чип', () => {
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
    expect(findNodeByAttr(renderHidden(['f1']), 'data-testid', 'feature-back-chip'), 'вторая кнопка рядом с карточкой').toBeNull();
    expect(findNodeByAttr(render('c1'), 'data-testid', 'feature-back-chip'), 'чип пропал без пропа').not.toBeNull();
    backNav.recordFeatureReturn('f2', { kind: 'chat', id: 'c1' }, 'Другая фича');
    const chip = findNodeByAttr(renderHidden(['f1']), 'data-testid', 'feature-back-chip');
    expect(chip, 'чип скрылся и для другой фичи').not.toBeNull();
    expect(textNodes(chip!).join('')).toContain('Другая фича');
  });
  // Конкурентность: указатель переписывают на живом компоненте — «побеждает последний»:
  // пока он на фиче карточки — чипа нет, после записи на другую фичу — чип появляется.
  it('указатель переписан на живом компоненте (f1→f2): чип появляется', () => {
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
    const c = renderHidden(['f1']);
    expect(findNodeByAttr(c, 'data-testid', 'feature-back-chip'), 'вторая кнопка рядом с карточкой').toBeNull();
    act(() => { backNav.recordFeatureReturn('f2', { kind: 'chat', id: 'c1' }, 'Другая фича'); });
    const chip = findNodeByAttr(c, 'data-testid', 'feature-back-chip');
    expect(chip, 'последняя запись не победила').not.toBeNull();
    expect(textNodes(chip!).join('')).toContain('Другая фича');
  });
});

// FS-FC-chip: поведение клика вынесено в returnToFeature — кнопка «К фиче» карточки (FS-FC)
// зовёт её же, чип зовёт её же. Порядок и кратность: consumeFeatureViewReturn — ровно один
// раз ДО cc-open-feature (GC-F11). Мерка: seq pending в момент диспатча = 1 (первый consume
// после reset) и тот же после вызова (второго consume нет).
describe('FeatureBackChip: returnToFeature (FS-FC-chip)', () => {
  type Row = { type: string; detail: unknown; pendingSeqAtDispatch: number | null };
  function probeLog(): Row[] {
    const log: Row[] = [];
    (globalThis as { window: { dispatchEvent: (e: Event) => boolean } }).window.dispatchEvent = (e: Event) => {
      const p = backNav.pendingFeatureView('f1');
      log.push({ type: e.type, detail: (e as CustomEvent).detail, pendingSeqAtDispatch: p ? p.seq : null });
      return true;
    };
    return log;
  }
  // Указатель со снимком вида: consume наблюдаем по каналу pending.
  function setupWithView() {
    setFeatureMainTab('progress');
    backNav.registerFeatureViewProvider('f1', () => ({ stageKey: 'prod', expandedKey: 'ST-F9', scrollTop: 1234 }));
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
    setFeatureMainTab('review'); // вкладку могли сменить, пока страница была скрыта — возврат на записанную
  }
  function expectReturnSequence(log: Row[]) {
    const ev = log.find(d => d.type === 'cc-open-feature');
    expect(ev, 'cc-open-feature не диспатчен').toBeDefined();
    expect(ev!.detail).toEqual({ featureId: 'f1', fromChat: false });
    expect(pageStore.mainTab(), 'вернулись не на записанную вкладку').toBe('progress');
    expect(ev!.pendingSeqAtDispatch, 'consume не раньше события или был не один').toBe(1);
    const after = backNav.pendingFeatureView('f1');
    expect(after, 'снимок не лёг в канал').not.toBeNull();
    expect(after!.seq, 'consume был больше одного раза').toBe(1);
  }
  it('прямой вызов: consume один раз и до события; вкладка выставлена; событие cc-open-feature (fromChat:false)', () => {
    setupWithView();
    const info = backNav.featureBackNavFrom('c1');
    expect(info, 'указателя нет').not.toBeNull();
    const log = probeLog();
    returnToFeature(info!, 'p1', 'c1');
    expectReturnSequence(log);
  });
  it('клик чипа даёт ту же последовательность', () => {
    setupWithView();
    const c = render('c1');
    const log = probeLog();
    const btn = findNodeByAttr(c, 'role', 'button')!;
    act(() => { (reactProps(btn)!.onClick as () => void)(); });
    expectReturnSequence(log);
  });
});

// Ф1: строка «Уровень по умолчанию» в секции «Модели» формы персоны.
// Покрывает: рендер строки (подпись пустой опции зависит от специальности), тело PUT
// после выбора («Слабая» → modelTier:"weak"; «Как у специальности» → modelTier:"" —
// сброс к унаследованному), блокировку по праву editModelTier (modelFieldsLocked →
// <fieldset disabled> и поле не едет в PUT).
// Окружение node: фейк-DOM (createRoot + act), save() — через императивный ref формы;
// клик по сегменту PillSwitch — через reactProps(btn).onClick (паттерн ChatCard.test.ts).
//
// Мутации, на которых краснеют кейсы:
// — строка 805 PersonaForm.tsx (modelTier: … → undefined): кейсы «Слабая» и
//   «Как у специальности» (тело теряет modelTier);
// — гейт modelFieldsLocked на строке (fieldset без disabled): кейс блокировки;
// — fill={true} в строке уровня: «сегменты не растягиваются» и «вмещается»
//   (трек получает width:'100%');
// — убрать autoCompact в строке уровня: «вмещается» (пропадает замерный эталон);
// — убрать icon у опций строки уровня: «видимое содержимое» (неактивные сегменты
//   в компакте остаются пустыми пилюлями).

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, createRef } from 'react';
import type { Persona, Project, ProjectRoleView } from '../../../types';
import type { PersonaFormHandle } from '../PersonaForm';

vi.mock('../../../lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/breakpoints')>();
  return { ...orig, useIsMobile: () => true };
});
vi.mock('../../../lib/aiJobStore', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/aiJobStore')>();
  return { ...orig, useAiJob: orig.getAiJob };
});

// bumpPersonas — заглушка: иначе после сохранения идёт реальный reloadPersonas
vi.mock('../../../lib/personas', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/personas')>();
  return { ...orig, bumpPersonas: vi.fn() };
});

const { api } = await import('../../../lib/api');
const { installFakeDom, mount, reactProps, findNodeByAttr, textNodes, uninstallFakeDom } =
  await import('../../../components/chat/__tests__/fakeDom');
const { PersonaForm } = await import('../PersonaForm');

const BASE = {
  id: 'per-1', ownerId: 'o1', name: 'Светлана', role: 'Дизайнер', handle: 'designer',
  scope: 'global', memoryEnabled: false, specialty: 'frontend',
  access: 'readOnly', tools: ['tasks'], disallowedTools: null,
} as Persona;

// Проект с ролью вызывающего (и маркером предмета — проект-предмет): контекст матрицы прав
function projectWith(myRole: ProjectRoleView, childSubjectId?: string): Project {
  return {
    id: 'proj1', name: 'Росмарафон', rootPath: '/p',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    myRole, childSubjectId,
  } as Project;
}

type FNode = ReturnType<typeof mount> extends { container: infer C } ? C : never;

async function mountForm(p: Partial<Persona>, projects: Project[] = []) {
  installFakeDom();
  const g = globalThis as { window?: Record<string, unknown>; localStorage?: unknown; sessionStorage?: unknown };
  if (g.window) {
    g.window.history = { state: null, pushState: () => {}, replaceState: () => {} };
    g.window.addEventListener ??= () => {};
    g.window.removeEventListener ??= () => {};
  }
  g.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  g.sessionStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const update = vi.spyOn(api.personas, 'update').mockResolvedValue({ ...BASE, ...p } as Persona);
  vi.spyOn(api.personas, 'avatarCaps').mockResolvedValue({ generate: false } as never);
  vi.spyOn(api.personas, 'memory').mockResolvedValue([]);
  vi.spyOn(api.personas, 'focus').mockResolvedValue(null as never);
  const ref = createRef<PersonaFormHandle>();
  const { container } = mount(createElement(PersonaForm, {
    ref, persona: { ...BASE, ...p } as Persona, projects, onSaved: () => {},
  }));
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  return { ref, container, update };
}

// Клик по сегменту PillSwitch с заданной подписью (кнопка несёт aria-label=label)
async function clickTier(container: FNode, label: string) {
  const btn = findNodeByAttr(container, 'aria-label', label);
  expect(btn, `сегмент «${label}» отрисован`).toBeTruthy();
  await act(async () => {
    (reactProps(btn!)!.onClick as () => void)();
  });
}

async function saveBody(ref: ReturnType<typeof createRef<PersonaFormHandle>>) {
  await act(async () => { await ref.current!.save(); });
}

// Замерный эталон autoCompact внутри трека: скрытый полнотекстовый ряд со всеми
// подписями сегментов (PillSwitch.tsx, блок «Скрытый эталон») — по нему компонент
// решает, включать ли компакт. У пилюли (тоже aria-hidden) текста нет — отсеиваем
// по подписям
function findMeasureProbe(track: FNode): FNode | null {
  const labels = ['Как у специальности', 'Сильная', 'Средняя', 'Слабая'];
  let hit: FNode | null = null;
  const walk = (x: FNode) => {
    if (hit) return;
    if (x.nodeType === 1 && x.getAttribute('aria-hidden') === 'true') {
      const ts = textNodes(x).join('|');
      if (labels.every(l => ts.includes(l))) { hit = x; return; }
    }
    for (const c of x.childNodes) walk(c);
  };
  walk(track);
  return hit;
}

beforeEach(() => { vi.restoreAllMocks(); });
afterAll(uninstallFakeDom);

describe('PersonaForm: строка «Уровень по умолчанию» (Ф1)', () => {
  it('строка рендерится: подпись и четыре сегмента (со специальностью)', async () => {
    const { container } = await mountForm({});
    const texts = textNodes(container);
    expect(texts.some(t => t.includes('Уровень по умолчанию')), 'подпись строки есть').toBe(true);
    // Пустая опция при заданной специальности — «Как у специальности»
    expect(findNodeByAttr(container, 'aria-label', 'Как у специальности')).toBeTruthy();
    expect(findNodeByAttr(container, 'aria-label', 'Сильная')).toBeTruthy();
    expect(findNodeByAttr(container, 'aria-label', 'Средняя')).toBeTruthy();
    expect(findNodeByAttr(container, 'aria-label', 'Слабая')).toBeTruthy();
  });

  it('без специальности пустая опция подписана «Как у места»', async () => {
    const { container } = await mountForm({ specialty: 'none' });
    expect(findNodeByAttr(container, 'aria-label', 'Как у места')).toBeTruthy();
    expect(findNodeByAttr(container, 'aria-label', 'Как у специальности')).toBeNull();
  });

  it('выбрана «Слабая» → тело PUT содержит modelTier:"weak"', async () => {
    const { ref, container, update } = await mountForm({});
    await clickTier(container, 'Слабая');
    await saveBody(ref);
    expect(update).toHaveBeenCalledTimes(1);
    expect((update.mock.calls[0][1] as Record<string, unknown>).modelTier).toBe('weak');
  });

  it('выбрано «Как у специальности» → тело PUT содержит modelTier:"" (сброс)', async () => {
    const { ref, container, update } = await mountForm({ modelTier: 'weak' });
    await clickTier(container, 'Как у специальности');
    await saveBody(ref);
    expect(update).toHaveBeenCalledTimes(1);
    expect((update.mock.calls[0][1] as Record<string, unknown>).modelTier).toBe('');
  });

  it('на мобиле сегменты строки уровня не растягиваются (PillSwitch без fill)', async () => {
    // useIsMobile=true (мок в шапке файла) → fill={!isMobile}=false: у кнопки сегмента
    // нет flex:1, опции занимают естественную ширину и помещаются на 360.
    // Мутация fill={true} в строке уровня ставит flex:1 — тест краснеет
    const { container } = await mountForm({});
    const btn = findNodeByAttr(container, 'aria-label', 'Слабая');
    expect(btn, 'сегмент «Слабая» отрисован').toBeTruthy();
    const flex = (btn as unknown as { style: Record<string, unknown> }).style.flex;
    expect(flex, 'сегмент не в fill-режиме (style.flex не задан или не 1)').not.toBe(1);
    expect(flex).not.toBe('1');
  });

  it('ряд с подписью «Как у специальности» вмещается: трек не растянут + шов autoCompact', async () => {
    // Вердикт 26387f2f (major): на 360 ряд шире поля — 385 px в колонке 328 px,
    // контейнер формы получает горизонтальное переполнение. Правка: fill снят на
    // мобиле, а autoCompact включает компакт, когда ряд не помещается.
    const { container } = await mountForm({});
    const btn = findNodeByAttr(container, 'aria-label', 'Слабая');
    expect(btn, 'сегмент «Слабая» отрисован').toBeTruthy();
    const track = (btn as unknown as { parentNode: FNode }).parentNode;

    // Трек не растянут на колонку: мутация fill={true} ставит width:'100%' — кейс краснеет
    expect((track.style as Record<string, unknown>).width,
      'трек не растянут (fill на мобиле снят)').not.toBe('100%');

    // Замерный шов: внутри трека есть скрытый полнотекстовый эталон со всеми четырьмя
    // подписями. Мутация «убрать autoCompact» убирает эталон — кейс краснеет
    const probe = findMeasureProbe(track);
    expect(probe, 'замерный эталон autoCompact присутствует').toBeTruthy();

    // Симуляция чисел вердикта (360): эталон 385 px > трек 328 px. Эффект замера
    // перезапускается на каждый ререндер (options — новый массив), поэтому клик по
    // сегменту (смена modelTier → ререндер) даёт measure() увидеть переполнение.
    // В компакте неактивные сегменты теряют подпись, активный сохраняет — ряд сжимается
    (probe as unknown as { offsetWidth: number }).offsetWidth = 385;
    (track as unknown as { clientWidth: number }).clientWidth = 328;
    await clickTier(container, 'Слабая');
    const weak = findNodeByAttr(container, 'aria-label', 'Слабая');
    expect(weak, 'сегмент «Слабая» остался в ряду').toBeTruthy();
    expect(textNodes(weak!).some(t => t.includes('Слабая')),
      'активный сегмент в компакте сохраняет подпись').toBe(true);
    const inherit = findNodeByAttr(container, 'aria-label', 'Как у специальности');
    expect(textNodes(inherit!).some(t => t.includes('Как у специальности')),
      'неактивный сегмент в компакте без подписи').toBe(false);
  });

  it('на 360 (компакт) у каждого сегмента есть видимое содержимое: подпись у активного, иконка у неактивных', async () => {
    // Вердикт 666a17cd (major): компакт в PillSwitch оставляет неактивному сегменту
    // только иконку, а у опций строки уровня иконок не было — на 360 «Сильная»,
    // «Средняя» и «Слабая» были пустыми пилюлями, выбрать уровень было нельзя.
    // Мутация «убрать icon у опций» краснит этот кейс.
    const { container } = await mountForm({});
    const btnWeak = findNodeByAttr(container, 'aria-label', 'Слабая');
    expect(btnWeak, 'сегмент «Слабая» отрисован').toBeTruthy();
    const track = (btnWeak as unknown as { parentNode: FNode }).parentNode;
    const probe = findMeasureProbe(track);
    expect(probe, 'замерный эталон autoCompact присутствует').toBeTruthy();
    // Симуляция чисел вердикта (360): эталон 385 px > трек 328 px; клик по сегменту
    // даёт ререндер, measure() включает компакт
    (probe as unknown as { offsetWidth: number }).offsetWidth = 385;
    (track as unknown as { clientWidth: number }).clientWidth = 328;
    await clickTier(container, 'Слабая');
    // Активный сегмент в компакте сохраняет подпись
    const weak = findNodeByAttr(container, 'aria-label', 'Слабая');
    expect(textNodes(weak!).some(t => t.includes('Слабая')),
      'активный сегмент в компакте сохраняет подпись').toBe(true);
    // У каждого неактивного сегмента — иконка (видимое содержимое), а не пустая пилюля.
    // SVG-иконки lucide в фейк-DOM — узлы с nodeName 'SVG' (createElementNS)
    const hasIcon = (label: string) => {
      const btn = findNodeByAttr(container, 'aria-label', label);
      expect(btn, `сегмент «${label}» отрисован`).toBeTruthy();
      return (btn as FNode).childNodes.some(c => c.nodeType === 1 && c.nodeName === 'SVG');
    };
    for (const label of ['Как у специальности', 'Сильная', 'Средняя']) {
      expect(hasIcon(label), `неактивный сегмент «${label}» не пустой (есть иконка)`).toBe(true);
    }
  });

  it('modelFieldsLocked → строка disabled и изменение не уходит в PUT', async () => {
    // Редактор в обычном проекте: editModelTier закрыт (personaRights.ts:44,64-66)
    const { ref, container, update } = await mountForm(
      { scope: 'project', projectId: 'proj1' },
      [projectWith('editor')],
    );
    const row = findNodeByAttr(container, 'data-testid', 'default-tier-row');
    expect(row, 'строка отрисована и при блокировке').toBeTruthy();
    // В форме больше нигде нет fieldset — единственный найден и обёрнут вокруг строки
    const fieldsets = (container as unknown as {
      querySelectorAll(sel: string): Array<{ nodeName: string; disabled?: boolean; getAttribute(n: string): string | null }>;
    }).querySelectorAll('fieldset');
    expect(fieldsets, 'строка обёрнута в <fieldset>').toHaveLength(1);
    // React в фейк-DOM ставит disabled через атрибут (у FNode нет поля disabled) —
    // принимаем любую из двух форм; мутация (fieldset без disabled) краснит оба
    const fs = fieldsets[0] as { disabled?: boolean; getAttribute(n: string): string | null };
    expect(fs.disabled === true || fs.getAttribute('disabled') !== null,
      'fieldset выключен (disabled)').toBe(true);
    // Клик в фейк-DOM обходит disabled — состояние меняется, но до PUT дело не доходит:
    // у редактора canSave=false (readOnlyForm, PersonaForm.tsx:691) — save() no-op,
    // а DTO-гейт строки 805 (modelFieldsLocked → undefined) — вторая линия защиты
    await clickTier(container, 'Слабая');
    await saveBody(ref);
    expect(update, 'изменение уровня не уходит в PUT').not.toHaveBeenCalled();
  });
});
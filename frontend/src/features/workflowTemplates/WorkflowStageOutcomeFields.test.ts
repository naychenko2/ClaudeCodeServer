// Шаг F2 (фича 446f75cc): блок «Оркестратору после доклада» — общий текст и варианты
// по исходам (макет stage-texts-v2, контракт v1 §1–§2, §8). Состав вариантов по ролям
// и счётчики проверяются статическим рендером (паттерн WorkflowStageFields.test);
// очистка с отменой, режим поиска и остановка несовместимых смен — интерактивно
// (fakeDom + createRoot, паттерн WorkflowTemplatesEditor.list.test / WorkflowStageStrip.focus).
// Правка блока идёт только через patch — живых запросов в тесте нет.
import { describe, expect, it } from 'vitest';
import { act, createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { WorkflowStage } from './types';

const {
  installFakeDom, mount, textNodes, findNodeByAttr, reactProps,
} = await import('../../components/chat/__tests__/fakeDom');
installFakeDom();

const {
  StageOutcomeFields, outcomeFieldsKey, incompatibleOutcomeKeys, serverErrorOutcomeKey,
} = await import('./WorkflowStageOutcomeFields');
const { canSave } = await import('./workflowEditorLogic');

type FNode = NonNullable<ReturnType<typeof findNodeByAttr>>;

const noop = () => {};
const html = (stage: WorkflowStage, extra: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(StageOutcomeFields, { stage, readOnly: false, patch: noop, ...extra }));

// ─── c1: варианты по ролям (статический рендер) ───

describe('варианты по ролям — статический рендер', () => {
  it('step: «Сдан шаг» и «Сдана доработка»; счётчик N/600 у карточек и у общего текста', () => {
    const h = html({ role: 'step', presence: 'on' });
    expect(h).toContain('Сдан шаг');
    expect(h).toContain('Сдана доработка');
    expect(h).not.toContain('Принято');
    expect(h).toContain('Оркестратору после доклада');
    expect(h).toContain('Общий текст');
    // Счётчик после trim: 0/600 у каждой из двух карточек и у общего текста.
    expect((h.match(/0\/600/g) ?? []).length).toBe(3);
  });

  it('review: без режима поиска — четыре вердикта; с режимом — один «Поиск завершён»', () => {
    const h = html({ role: 'review', presence: 'on' });
    for (const t of ['Принято', 'Принято с замечаниями', 'Возвращено', 'Закрыто без решения']) {
      expect(h).toContain(t);
    }
    expect(h).not.toContain('Поиск завершён');
    // Режим поиска — один вариант даже при пустом словаре.
    const hs = html({ role: 'review', presence: 'on', noVerdict: true });
    expect(hs).toContain('Поиск завершён');
    expect(hs).not.toContain('Возвращено');
    expect(hs).not.toContain('Закрыто без решения');
  });

  it('qa и final: те же четыре варианта вердикта', () => {
    for (const role of ['qa', 'final']) {
      const h = html({ role, presence: 'on' });
      for (const t of ['Принято', 'Принято с замечаниями', 'Возвращено', 'Закрыто без решения']) {
        expect(h).toContain(t);
      }
    }
  });

  it('merge: блок не рисуется — у этапа остаётся только текст исполнителю', () => {
    expect(html({ role: 'merge', presence: 'on' })).toBe('');
  });

  it('interview: общий текст без вариантов и подпись про основной чат (§8.2)', () => {
    const h = html({ role: 'interview', presence: 'on' });
    expect(h).toContain('Оркестратору после доклада');
    expect(h).toContain('Общий текст');
    expect(h).not.toContain('Редактировать текст для…');
    expect(h).toContain('Здесь исходы не настраиваются. Интервью ведётся в основном чате.');
  });

  it('cut, design, plan: общий текст без вариантов и подпись про карточку (§8.2)', () => {
    for (const role of ['cut', 'design', 'plan']) {
      const h = html({ role, presence: 'on' });
      expect(h).toContain('Общий текст');
      expect(h).not.toContain('Редактировать текст для…');
      expect(h).toContain('Если результат показан только в карточке, оркестратор не получит подсказку.');
    }
  });

  it('счётчик — после trim: 10 знаков с краями — «10/600», а не «14/600»', () => {
    const h = html({
      role: 'step', presence: 'on',
      onReportPromptsByOutcome: { done: `  ${'а'.repeat(10)}  ` },
    });
    expect(h).toContain('10/600');
    expect(h).not.toContain('14/600');
  });

  it('переключатель режима поиска есть только у review', () => {
    expect(html({ role: 'review', presence: 'on' })).toContain('Режим поиска');
    for (const role of ['step', 'qa', 'final', 'cut', 'design', 'plan', 'interview']) {
      expect(html({ role, presence: 'on' })).not.toContain('Режим поиска');
    }
  });
});

// ─── c2: счётчики, лимит 601, ошибка сервера у поля ───

describe('счётчики и лимит 601', () => {
  it('600 — «Достигнут лимит. Сохранить можно.»; 601 — «Ошибка · 601/600» у варианта, сохранение закрыто', () => {
    const ok = 'а'.repeat(600);
    const over = 'а'.repeat(601);
    // Ровно 600 — предупреждение-лимит, без ошибки: сохранить можно.
    const h600 = html({ role: 'qa', presence: 'on', onReportPromptsByOutcome: { accepted: ok } });
    expect(h600).toContain('Достигнут лимит. Сохранить можно.');
    expect(h600).not.toContain('Ошибка ·');
    expect(canSave({ id: 'g', name: 'n', version: 1, stages: [{ role: 'qa', presence: 'on', onReportPromptsByOutcome: { accepted: ok } }] })).toBe(true);
    // 601 у конкретного варианта: «Ошибка · 601/600» на карточке, превышение под полем.
    const hOver = html({ role: 'qa', presence: 'on', onReportPromptsByOutcome: { accepted: over } });
    expect(hOver).toContain('Ошибка · 601/600');
    expect(hOver).toContain('Сократите текст до 600 знаков. Лишних знаков: 1.');
    expect((hOver.match(/Ошибка · 601\/600/g) ?? []).length).toBe(1);
    // Сохранение закрыто, пока есть ошибка; ввод при этом не обрезан.
    expect(canSave({ id: 'g', name: 'n', version: 1, stages: [{ role: 'qa', presence: 'on', onReportPromptsByOutcome: { accepted: over } }] })).toBe(false);
    expect(hOver).toContain(over);
  });

  it('601 в общем тексте — ошибка у общего поля', () => {
    const over = 'а'.repeat(601);
    const h = html({ role: 'qa', presence: 'on', onReportPrompt: over });
    expect(h).toContain('Сократите текст до 600 знаков. Лишних знаков: 1.');
    expect(h).toContain('aria-invalid="true"');
    expect(h).toContain(over); // вставку не обрезают
  });

  it('пустой вариант — «Не задано — берётся общий текст»; общий пуст — «. Он тоже пуст.»', () => {
    const h = html({ role: 'qa', presence: 'on' });
    expect(h).toContain('Не задано — берётся общий текст. Он тоже пуст.');
    const h2 = html({ role: 'qa', presence: 'on', onReportPrompt: 'общий', onReportPromptsByOutcome: { accepted: 'свой' } });
    expect(h2).not.toContain('Не задано — берётся общий текст');
  });

  it('ошибка по варианту привязывается к полю: формат ключа сервера и название валидатора', () => {
    // Открыт первый вариант («Принято»). Отказ называет его же в обоих реальных форматах:
    // сервер — «текст исхода «accepted»…» (WorkflowRules.cs:284), валидатор клиента —
    // «исход «Принято»…» (workflowTemplateModel.ts:325).
    for (const line of [
      'этап «review»: текст исхода «accepted» длиннее 600 символов',
      'этап «review»: исход «Принято» — текст подсказки длиннее 600 символов',
    ]) {
      const h = html(
        { role: 'review', presence: 'on', onReportPromptsByOutcome: { accepted: 'принят' } },
        { serverErrors: [line] },
      );
      expect(h).toContain(line);
      expect(h).toContain('aria-invalid="true"');
    }
    // Отказ про другой вариант у открытого поля не показывается — только метка на его карточке.
    const h2 = html(
      { role: 'review', presence: 'on', onReportPromptsByOutcome: { accepted: 'принят' } },
      { serverErrors: ['этап «review»: текст исхода «returned» длиннее 600 символов'] },
    );
    expect(h2).not.toContain('текст исхода');
    expect(h2).toContain('var(--c-danger-border)'); // карточка «Возвращено» помечена
  });

  it('serverErrorOutcomeKey: принимает оба формата — ключ сервера и название валидатора; чужие строки — null', () => {
    // Формат сервера (WorkflowRules.cs:282,284) — ключ латиницей, дословно.
    expect(serverErrorOutcomeKey('этап «step»: ключ исхода «returned» не допустим для роли «step» — допустимы: done, rework_done.')).toBe('returned');
    expect(serverErrorOutcomeKey('этап «review»: текст исхода «done» длиннее 600 символов')).toBe('done');
    // Формат валидатора клиента (workflowTemplateModel.ts:322,325) — русское название.
    expect(serverErrorOutcomeKey('этап «review»: исход «Принято» — текст подсказки длиннее 600 символов')).toBe('accepted');
    expect(serverErrorOutcomeKey('этап «step»: исход «Возвращено» не настраивается для этапа роли «step».')).toBe('returned');
    // Неизвестный ключ и чужие строки — null.
    expect(serverErrorOutcomeKey('этап «review»: неизвестный ключ исхода «foo».')).toBeNull();
    expect(serverErrorOutcomeKey('этап «review»: неизвестный исход «foo» в вариантах по исходам.')).toBeNull();
    expect(serverErrorOutcomeKey('этап «review»: текст подсказки оркестратору длиннее 600 символов')).toBeNull();
  });
});

// ─── Интерактивные сценарии: очистка, отмена, режим поиска, смена ───

// Хост с состоянием черновика (паттерн Host из WorkflowStageStrip.focus.test): stage
// живёт в useState, patch применяет его же и зеркалит в cur — Assertions читают cur
// как черновик редактора. Смена initial (тест перерисовывает хост) сбрасывает состояние —
// как при выборе другого этапа; ключ у блока тот же, что ставит StageFields.
let cur: WorkflowStage;

function StateHost({ initial, serverErrors }: { initial: WorkflowStage; serverErrors?: readonly string[] }) {
  const [stage, setStage] = useState(initial);
  const [seen, setSeen] = useState(initial);
  if (seen !== initial) {
    // Родитель сменил этап: черновик сбрасывается (как при перемонтировании).
    setSeen(initial);
    setStage(initial);
    cur = initial;
  }
  return createElement(StageOutcomeFields, {
    key: outcomeFieldsKey(stage),
    stage, readOnly: false, serverErrors,
    patch: (p: Partial<WorkflowStage>) => {
      cur = { ...cur, ...p };
      setStage(s => ({ ...s, ...p }));
    },
  });
}

const setup = (stage: WorkflowStage, serverErrors?: readonly string[]) => {
  cur = stage;
  return mount(createElement(StateHost, { initial: stage, serverErrors }));
};

const allText = (m: { container: FNode }) => textNodes(m.container).join('');
const click = (n: FNode) => act(() => { (reactProps(n)?.onClick as (e?: unknown) => void)({}); });
const card = (m: { container: FNode }, k: string) => findNodeByAttr(m.container, 'data-outcome-key', k);
const clearBtn = (m: { container: FNode }) => findNodeByAttr(m.container, 'data-testid', 'clear-outcome');
const clearLabel = (m: { container: FNode }) => textNodes(clearBtn(m)!).join('');
// Полей два: общий и открытый вариант (в порядке DOM).
const textareas = (m: { container: FNode }): FNode[] => {
  const out: FNode[] = [];
  const walk = (x: FNode) => { if (x.nodeName === 'TEXTAREA') out.push(x); for (const c of x.childNodes) walk(c); };
  walk(m.container);
  return out;
};
const variantValue = (m: { container: FNode }) => reactProps(textareas(m)[1])?.value;
const typeVariant = (m: { container: FNode }, v: string) =>
  act(() => { (reactProps(textareas(m)[1])?.onChange as (e: { target: { value: string } }) => void)({ target: { value: v } }); });

describe('очистка варианта и отмена — интерактивно', () => {
  it('«Очистить вариант» снимает только выбранный текст; «Отменить очистку» возвращает полный', () => {
    const m = setup({
      role: 'qa', presence: 'on',
      onReportPrompt: 'общий текст',
      onReportPromptsByOutcome: { accepted: 'принят', returned: 'возврат' },
    });
    // Открыт первый вариант («Принято»); открываем «Возвращено».
    expect(findNodeByAttr(m.container, 'aria-label', 'Оркестратору после доклада: Принято')).not.toBeNull();
    click(card(m, 'returned')!);
    expect(variantValue(m)).toBe('возврат');
    expect(findNodeByAttr(m.container, 'aria-label', 'Оркестратору после доклада: Возвращено')).not.toBeNull();
    // Очистка — снимает только выбранный текст, остальные записи не тронуты.
    click(clearBtn(m)!);
    expect(cur.onReportPromptsByOutcome!.returned).toBe('');
    expect(cur.onReportPromptsByOutcome!.accepted).toBe('принят');
    expect(clearLabel(m)).toBe('Отменить очистку');
    expect(allText(m)).toContain('Вариант очищен. Не задано — берётся общий текст');
    // Отмена — возврат полный.
    click(clearBtn(m)!);
    expect(cur.onReportPromptsByOutcome!.returned).toBe('возврат');
    expect(clearLabel(m)).toBe('Очистить вариант');
    expect(variantValue(m)).toBe('возврат');
    act(() => m.root.unmount());
  });

  it('новый ввод гасит отмену; при пустом поле кнопка недоступна', () => {
    const m = setup({
      role: 'qa', presence: 'on', onReportPrompt: 'общий',
      onReportPromptsByOutcome: { accepted: '', returned: 'возврат' },
    });
    // Открыт пустой «Принято»: стирать нечего и отмены нет — кнопка недоступна.
    click(card(m, 'accepted')!);
    expect(variantValue(m)).toBe('');
    expect(allText(m)).toContain('Не задано — берётся общий текст');
    expect(reactProps(clearBtn(m)!)?.disabled).toBe(true);
    // Ввод сделал поле непустым — кнопка доступна.
    typeVariant(m, 'свой текст');
    expect(cur.onReportPromptsByOutcome!.accepted).toBe('свой текст');
    expect(reactProps(clearBtn(m)!)?.disabled).toBe(false);
    // Очистка → отмена доступна; новый ввод отмену гасит.
    click(clearBtn(m)!);
    expect(cur.onReportPromptsByOutcome!.accepted).toBe('');
    expect(clearLabel(m)).toBe('Отменить очистку');
    typeVariant(m, 'новая редакция');
    expect(cur.onReportPromptsByOutcome!.accepted).toBe('новая редакция');
    expect(clearLabel(m)).toBe('Очистить вариант');
    act(() => m.root.unmount());
  });

  it('переключение «Редактировать текст для…» не меняет тексты других вариантов', () => {
    const m = setup({
      role: 'review', presence: 'on',
      onReportPromptsByOutcome: { accepted: 'принят', returned: 'возврат' },
    });
    expect(variantValue(m)).toBe('принят'); // по умолчанию — первый ключ
    click(card(m, 'returned')!);
    expect(variantValue(m)).toBe('возврат');
    // Смена вкладки — только просмотр: словарь не тронут, patch не вызван.
    expect(cur.onReportPromptsByOutcome).toEqual({ accepted: 'принят', returned: 'возврат' });
    // Выбранная карта — aria-checked=true, остальные — false.
    expect(findNodeByAttr(m.container, 'aria-checked', 'true')).not.toBeNull();
    act(() => m.root.unmount());
  });
});

// ─── c3: режим поиска и остановка несовместимых смен ───

describe('смена роли или режима при несовместимых вариантах — интерактивно', () => {
  it('выключение режима при непустом «Поиск завершён» останавливает смену', () => {
    const m = setup({
      role: 'review', presence: 'on', noVerdict: true,
      onReportPromptsByOutcome: { search: 'проблем не найдено' },
    });
    const tog = findNodeByAttr(m.container, 'aria-label', 'Режим поиска')!;
    expect(reactProps(tog)?.['aria-checked']).toBe(true);
    click(tog);
    // Смена остановлена: режим прежний, предложены возврат и явная очистка.
    expect(cur.noVerdict).toBe(true);
    expect(allText(m)).toContain('Несовместимые варианты: «Поиск завершён».');
    expect(allText(m)).toContain('Смена режима не применена: вернитесь или очистите эти варианты явно.');
    // «Вернуться» — смена снята, состояние прежнее.
    click(findNodeByAttr(m.container, 'data-testid', 'outcome-conflict-back')!);
    expect(allText(m)).not.toContain('Смена режима не применена');
    expect(cur.noVerdict).toBe(true);
    expect(cur.onReportPromptsByOutcome).toEqual({ search: 'проблем не найдено' });
    // Снова выключение → «Очистить и продолжить»: явная очистка и смена режима.
    click(tog);
    expect(allText(m)).toContain('Несовместимые варианты');
    click(findNodeByAttr(m.container, 'data-testid', 'outcome-conflict-clear')!);
    expect(cur.noVerdict).toBe(false);
    expect(cur.onReportPromptsByOutcome).toEqual({});
    expect(allText(m)).not.toContain('Несовместимые варианты');
    act(() => m.root.unmount());
  });

  it('в остальных случаях смена режима проходит', () => {
    // Выключение при пустом «Поиск завершён» — стирать нечего, смена проходит.
    const m1 = setup({ role: 'review', presence: 'on', noVerdict: true, onReportPromptsByOutcome: {} });
    click(findNodeByAttr(m1.container, 'aria-label', 'Режим поиска')!);
    expect(cur.noVerdict).toBe(false);
    expect(allText(m1)).not.toContain('Несовместимые варианты');
    act(() => m1.root.unmount());
    // Включение режима у review без записей: список сужается до «Поиск завершён».
    const m2 = setup({ role: 'review', presence: 'on' });
    click(findNodeByAttr(m2.container, 'aria-label', 'Режим поиска')!);
    expect(cur.noVerdict).toBe(true);
    expect(card(m2, 'search')).not.toBeNull();
    expect(card(m2, 'accepted')).toBeNull();
    act(() => m2.root.unmount());
  });

  it('смена роли при несовместимых ключах останавливается, при совместимых — проходит', () => {
    const reviewVerdict: WorkflowStage = {
      role: 'review', presence: 'on',
      onReportPromptsByOutcome: { accepted: 'принят', returned: 'возврат' },
    };
    // review → step: вердиктные ключи step не принимает — смена останавливается.
    expect(incompatibleOutcomeKeys(reviewVerdict, { role: 'step' })).toEqual(['accepted', 'returned']);
    // review → qa: те же четыре ключа — смена проходит.
    expect(incompatibleOutcomeKeys(reviewVerdict, { role: 'qa' })).toBeNull();
    // Роль без вариантов: любой ключ несовместим (review → cut).
    expect(incompatibleOutcomeKeys(reviewVerdict, { role: 'cut' })).toEqual(['accepted', 'returned']);
    // Пустые записи не считаются потерей: смена режима при пустом «Поиск завершён» проходит.
    expect(incompatibleOutcomeKeys(
      { role: 'review', presence: 'on', noVerdict: true, onReportPromptsByOutcome: { search: '  ' } },
      { noVerdict: false },
    )).toBeNull();
    // Вердиктный review → режим поиска при непустом тексте — останавливается.
    expect(incompatibleOutcomeKeys(
      { role: 'review', presence: 'on', onReportPromptsByOutcome: { accepted: 'принят' } },
      { noVerdict: true },
    )).toEqual(['accepted']);
    // Без словаря конфликтов нет.
    expect(incompatibleOutcomeKeys({ role: 'review', presence: 'on' }, { role: 'step' })).toBeNull();
  });
});

// ─── Монтаж по ключу этапа: черновики и отмены не перетекают ───

describe('монтаж блока по ключу этапа', () => {
  it('отмена очистки не перетекает на другой этап той же роли', () => {
    installFakeDom();
    const a: WorkflowStage = { role: 'qa', presence: 'on', id: 'qa-1', onReportPromptsByOutcome: { returned: 'возврат' } };
    const b: WorkflowStage = { role: 'qa', presence: 'on', id: 'qa-2', onReportPromptsByOutcome: {} };
    cur = a;
    const m = mount(createElement(StateHost, { initial: a }));
    click(card(m, 'returned')!);
    click(clearBtn(m)!);
    expect(clearLabel(m)).toBe('Отменить очистку');
    // Другой этап (та же роль, другой id): хост перерисован с новым initial, у блока
    // сменился ключ монтажа — пересоздан, отмена очистки осталась на прежнем этапе.
    act(() => { m.root.render(createElement(StateHost, { initial: b })); });
    expect(clearLabel(m)).toBe('Очистить вариант');
    expect(reactProps(clearBtn(m)!)?.disabled).toBe(true); // стирать нечего
    act(() => m.root.unmount());
  });

  it('outcomeFieldsKey различает этапы и не зависит от текстов', () => {
    expect(outcomeFieldsKey({ role: 'qa', presence: 'on', id: 'qa-1' }))
      .not.toBe(outcomeFieldsKey({ role: 'qa', presence: 'on', id: 'qa-2' }));
    expect(outcomeFieldsKey({ role: 'qa', presence: 'on', id: 'qa-1' }))
      .not.toBe(outcomeFieldsKey({ role: 'qa', presence: 'on' }));
    expect(outcomeFieldsKey({ role: 'qa', presence: 'on', id: 'qa-1', onReportPrompt: 'один' }))
      .toBe(outcomeFieldsKey({ role: 'qa', presence: 'on', id: 'qa-1', onReportPrompt: 'другой' }));
  });
});
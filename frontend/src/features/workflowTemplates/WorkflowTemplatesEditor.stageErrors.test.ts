// Хвост Р-Ф-2.39 (найдено ревью Глеба f65888bb на bbe8620ff): ключ привязки ошибки к строке
// этапа в редакторе — адресная метка (Title → роль → «роль (id)» при повторе роли), тот же,
// что строит stageLabel для текста ошибки и stageLabelParts для строки ленты. Раньше ключ
// брался из первой группы регулярки (Title, если он есть) и искался по id/роли: при двух
// этапах одной роли строки показывали чужую ошибку, при заданном Title — теряли свою.
// Здесь: реальная цепочка редактора поверх фейк-DOM (паттерн WorkflowTemplatesEditor.settings.test)
// — и подсказки модели (stageErrors), и отказ сервера 400 (SaveFailure.stageErrors).
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import type { WorkflowTemplateEntry } from './types';

// Текст — дословный серверный (WorkflowRules.ValidateTitleGroups): «имя (Title) обязательно»
// фронтовый валидатор не моделирует вовсе — такой отказ до правки доезжал только сводкой.
const TITLE_REQUIRED = 'этап делит роль и линию с другим этапом — имя (Title) обязательно.';

vi.mock('./api', () => ({
  workflowTemplatesApi: {
    listTemplates: vi.fn(),
    deleteTemplate: vi.fn(),
    resetBuiltIn: vi.fn(),
    // 400 по контракту api.ts: { error, errors: string[] } с адресными метками этапов.
    saveTemplate: vi.fn(async () => {
      throw Object.assign(new Error('шаблон не прошёл проверку.'), {
        status: 400,
        body: {
          error: 'шаблон не прошёл проверку.',
          errors: [`этап «qa» (qa-2): ${TITLE_REQUIRED}`],
        },
      });
    }),
  },
}));
vi.mock('../../lib/specialties', () => ({ useSpecialtyCatalog: () => [] }));
vi.mock('../../lib/personas', () => ({ usePersonas: () => [] }));
vi.mock('../../lib/toast', () => ({ showToast: vi.fn() }));

const { installFakeDom, mount, textNodes, findNodeByAttr, reactProps, uninstallFakeDom } = await import(
  '../../components/chat/__tests__/fakeDom');
const { WorkflowTemplatesEditor } = await import('./WorkflowTemplatesEditor');
const { workflowTemplatesApi } = await import('./api');

type Mounted = ReturnType<typeof mount>;
type Node = NonNullable<ReturnType<typeof findNodeByAttr>>;
let mounted: Mounted | null = null;

const flush = async () => { await act(async () => { await new Promise(r => setTimeout(r, 0)); }); };
const click = (n: Node) => act(() => { (reactProps(n)?.onClick as (e: unknown) => void)({}); });
const buttonByText = (root: Node, t: string): Node | null => {
  let hit: Node | null = null;
  const walk = (x: Node) => {
    if (hit) return;
    if (x.nodeName === 'BUTTON' && textNodes(x).join('').includes(t)) { hit = x; return; }
    for (const c of x.childNodes) walk(c);
  }
  walk(root);
  return hit;
};
// Текст строки ленты по её номеру (data-stage-index — индекс этапа в списке, тот же, что у
// errorsFor): подсказка у поля живёт внутри строки, сводка EditorNotices — вне её.
const rowText = (root: Node, index: number): string => {
  const row = findNodeByAttr(root, 'data-stage-index', String(index));
  expect(row, `строка этапа №${index}`).not.toBeNull();
  return textNodes(row!).join('');
};
const firstInput = (root: Node): Node => {
  let hit: Node | null = null;
  const walk = (x: Node) => {
    if (hit) return;
    if (x.nodeName === 'INPUT') { hit = x; return; }
    for (const c of x.childNodes) walk(c);
  }
  walk(root);
  expect(hit, 'поле «Название» (первый input редактора)').not.toBeNull();
  return hit!;
};

async function openTemplate(stages: WorkflowTemplateEntry['template']['stages']): Promise<Mounted> {
  vi.mocked(workflowTemplatesApi.listTemplates).mockResolvedValue([{
    scope: 'global', projectId: null,
    template: { id: 'g1', name: 'Мой процесс', version: 2, stages },
    stageCount: stages.length,
  }]);
  installFakeDom();
  const m = mount(createElement(WorkflowTemplatesEditor, { canWrite: true, isAdmin: true, mcpChoices: [] }));
  mounted = m;
  await flush();
  click(buttonByText(m.container, 'Мой процесс')!);
  await flush();
  return m;
}

afterEach(() => {
  if (mounted) act(() => mounted!.root.unmount());
  mounted = null;
});
afterAll(() => { uninstallFakeDom(); });

describe('Хвост Р-Ф-2.39: подсказка об ошибке — у своего поля', () => {
  it('два этапа одной роли без Title: ошибка каждой — у своей строки, не у чужой', async () => {
    // Роль «qa» не одиночная — повтор легален, у этапа свой id. Ошибка одна, на втором этапе.
    const m = await openTemplate([
      { id: 'qa', role: 'qa', presence: 'on' },
      { id: 'qa-2', role: 'qa', presence: 'bad', after: ['qa'] },
    ]);
    expect(rowText(m.container, 1)).toContain('неизвестное Presence');
    expect(rowText(m.container, 0)).not.toContain('неизвестное Presence');
  });

  it('один этап: поведение как раньше — ошибка у своей строки', async () => {
    const m = await openTemplate([{ id: 'qa', role: 'qa', presence: 'bad' }]);
    expect(rowText(m.container, 0)).toContain('неизвестное Presence');
  });

  it('заданный Title: подсказка привязана к своей строке, а не потерялась', async () => {
    const m = await openTemplate([
      { id: 'qa', role: 'qa', title: 'Приёмка', presence: 'bad', after: [] },
      { id: 'qa-2', role: 'qa', presence: 'on', after: ['qa'] },
    ]);
    expect(rowText(m.container, 0)).toContain('неизвестное Presence');
    expect(rowText(m.container, 1)).not.toContain('неизвестное Presence');
  });

  // Ф-А (разрез d605d245 §2.1): секция «Результат этапа» живёт только у интерактивных
  // ролей (interview|plan|design). Мутация «рендерить переключатели всегда» краснит
  // первый тест: у обычного этапа (step) тумблеры появились бы.
  it('старый шаблон без интерактивных ролей: у настройки этапа нет тумблеров «Показать»/«Требовать согласования»', async () => {
    const m = await openTemplate([
      { id: 'cut', role: 'cut', presence: 'on' },
      { id: 'step', role: 'step', presence: 'on', after: ['cut'] },
      { id: 'merge', role: 'merge', presence: 'on', after: ['step'] },
    ]);
    const row = findNodeByAttr(m.container, 'aria-label', 'Этап «Шаг»');
    expect(row).not.toBeNull();
    await click(row!);
    await flush();
    const t = textNodes(m.container).join(' ');
    expect(t).not.toContain('Показать в чате');
    expect(t).not.toContain('Требовать согласования');
    expect(t).not.toContain('План ведёт');
  });

  it('этап plan: «Результат этапа» с тумблерами и «План ведёт»; включение согласования запирает «Показать»', async () => {
    const m = await openTemplate([
      { id: 'cut', role: 'cut', presence: 'on' },
      { id: 'plan', role: 'plan', presence: 'on', after: ['cut'] },
      { id: 'merge', role: 'merge', presence: 'on', after: ['plan'] },
    ]);
    const row = findNodeByAttr(m.container, 'aria-label', 'Этап «План»');
    expect(row).not.toBeNull();
    await click(row!);
    await flush();
    let t = textNodes(m.container).join(' ');
    expect(t).toContain('Результат этапа');
    expect(t).toContain('Показать в чате');
    expect(t).toContain('Требовать согласования');
    expect(t).toContain('План ведёт');
    // Включение «Требовать согласования» включает «Показать» и запирает его (макет syncLocks).
    const approve = findNodeByAttr(m.container, 'aria-label', 'Требовать согласования');
    expect(approve).not.toBeNull();
    await click(approve!);
    const show = findNodeByAttr(m.container, 'aria-label', 'Показать результат в чате');
    expect(show).not.toBeNull();
    expect(reactProps(show!)!['aria-checked']).toBe(true);
    t = textNodes(m.container).join(' ');
    expect(t).toContain('Согласование требует показа');
  });

  // ─── Фича 446f75cc, F3 (c3): сводка ошибок и переход к варианту ───
  // Строка «Исправьте поле «X», чтобы сохранить шаблон.» (макет stage-texts-v2, #summary)
  // кликом открывает нужный этап и вариант и ставит фокус в поле; ошибка общего текста —
  // фокус в него. document.activeElement читается из fakeDom (FNode.focus двигает его).
  const activeElement = (): unknown =>
    (globalThis as unknown as { document?: { activeElement?: unknown } }).document?.activeElement;

  it('ошибка сервера по варианту: строка сводки открывает этап и вариант, фокус в поле', async () => {
    // 400 в формате ключа сервера (WorkflowRules.cs:284): черновик клиента чист — сервер
    // возразил на сохранение. Формат названия валидатора («исход «Возвращено»…») и оба
    // формата в разборе строки покрыты в WorkflowStageOutcomeFields.test; здесь доказывается
    // живая серверная строка: сводка, клик и фокус.
    vi.mocked(workflowTemplatesApi.saveTemplate).mockRejectedValueOnce(Object.assign(
      new Error('шаблон не прошёл проверку.'),
      {
        status: 400,
        body: {
          error: 'шаблон не прошёл проверку.',
          // Метка этапа — как её строит сервер (и stageLabel на фронте): роль, не имя из UI.
          errors: ['этап «review»: текст исхода «returned» длиннее 600 символов'],
        },
      },
    ));
    const m = await openTemplate([{ id: 'check', role: 'review', presence: 'on' }]);
    act(() => {
      (reactProps(firstInput(m.container))!.onChange as (e: unknown) => void)(
        { target: { value: 'Мой процесс (правка)' } });
    });
    click(buttonByText(m.container, 'Сохранить')!);
    await flush();

    // Строка сводки — формат макета, с названием варианта.
    const line = buttonByText(m.container, 'Исправьте поле «Возвращено»');
    expect(line, 'строка сводки про вариант').not.toBeNull();
    expect(textNodes(line!).join('')).toBe('Исправьте поле «Возвращено», чтобы сохранить шаблон.');

    // Клик — открывает нужный этап и вариант и ставит фокус в его поле.
    click(line!);
    await flush();
    expect(findNodeByAttr(m.container, 'aria-label', 'Настройка этапа «Ревью»')).not.toBeNull();
    const card = findNodeByAttr(m.container, 'data-outcome-key', 'returned');
    expect(card, 'карточка «Возвращено»').not.toBeNull();
    expect(card!.getAttribute('aria-checked')).toBe('true');
    const field = findNodeByAttr(m.container, 'aria-label', 'Оркестратору после доклада: Возвращено');
    expect(field, 'поле открытого варианта «Возвращено»').not.toBeNull();
    expect(field!.nodeName).toBe('TEXTAREA');
    expect(activeElement()).toBe(field);
  });

  it('ошибка общего текста: клик по строке сводки ставит фокус в общее поле', async () => {
    // 601 знак в общем тексте — ошибка клиентского валидатора, строка та же.
    const m = await openTemplate([{ id: 'check', role: 'review', presence: 'on' }]);
    click(findNodeByAttr(m.container, 'aria-label', 'Этап «Ревью»')!);
    await flush();
    const common = findNodeByAttr(m.container, 'aria-label', 'Оркестратору после доклада: общий текст')!;
    act(() => {
      (reactProps(common)!.onChange as (e: { target: { value: string } }) => void)(
        { target: { value: 'а'.repeat(601) } });
    });
    await flush();
    const line = buttonByText(m.container, 'Исправьте поле «Общий текст»');
    expect(line, 'строка сводки про общий текст').not.toBeNull();
    expect(textNodes(line!).join('')).toBe('Исправьте поле «Общий текст», чтобы сохранить шаблон.');
    click(line!);
    await flush();
    expect(activeElement()).toBe(
      findNodeByAttr(m.container, 'aria-label', 'Оркестратору после доклада: общий текст'));
  });

  it('отказ сервера 400 по повторяющейся роли: его ошибка — у своей строки', async () => {
    // Фронтовый валидатор здесь чист (повтор «qa» леголен), отказ говорит только сервер.
    const m = await openTemplate([
      { id: 'qa', role: 'qa', presence: 'on', after: [] },
      { id: 'qa-2', role: 'qa', presence: 'on', after: ['qa'] },
    ]);
    act(() => {
      (reactProps(firstInput(m.container))!.onChange as (e: unknown) => void)(
        { target: { value: 'Мой процесс (моя правка)' } });
    });
    click(buttonByText(m.container, 'Сохранить')!);
    await flush();
    expect(rowText(m.container, 1)).toContain(TITLE_REQUIRED);
    expect(rowText(m.container, 0)).not.toContain(TITLE_REQUIRED);
  });
});

// Ф-2.19 (дефект приёмки 8be0b1a5, QA-2 п.9): параллельная внешняя правка не должна
// молча затираться сохранением редактора. Контракт (api.ts:31-41, WorkflowTemplateStore.cs:236):
// PUT несёт expectedVersion той версии, с которой редактор открыл шаблон; не совпала —
// 409 и плашка «Загрузить vN…» / «Сохранить мои правки новым шаблоном»; чужое содержимое
// остаётся на сервере.
// Здесь прогоняется реальная цепочка (редактор → api.ts) поверх фейкового сервера,
// повторяющего контракт стора: несовпадение версии → 409 с живым текстом отказа,
// совпадение (или null) → Version+1. Раньше этот случай не был защищён нигде;
// acceptance-прогон открыл редактор ПОСЛЕ внешней правки (редактор был на последней
// версии — конфликта нет, сохранение законно), и «затирание» оказалось артефактом
// порядка шагов, а не поведением кода. Порядок здесь — из карточки дефекта:
// открыть (v1) → правка в UI → внешняя правка (v2) → «Сохранить» → 409.

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';

// Состояние фейкового сервера и тела PUT — в vi.hoisted: фабрика vi.mock для lib/offline
// исполняется раньше тела модуля и не видит обычные let.
// Шаг 2F: сервер умеет и второй шаблон (server2 — смена формы при летящем сохранении),
// и управляемые ответы (holdNext + pending): следующий PUT не отвечает сразу, а ждёт
// release() — так проверяется запоздалый ответ старой формы (formSeq).
const h = vi.hoisted(() => {
  type Stage = { role: string; presence: string; requireRequirements?: boolean | null };
  type Tpl = { id: string; name: string; description: string; version: number; builtInKey: null; stages: Stage[] };
  return {
    server: {
      id: 'g1', name: 'Мой процесс', description: '', version: 1, builtInKey: null,
      stages: [{ role: 'cut', presence: 'on' }, { role: 'review', presence: 'on' }] as Stage[],
    } as Tpl,
    server2: null as Tpl | null,
    puts: [] as Record<string, unknown>[],
    holdNext: false,
    pending: [] as { release: () => void }[],
  };
});

vi.mock('../../lib/offline', () => ({
  // Копия контракта живого REST: GET отдаёт строки-обёртки (scope + template + мета),
  // PUT с expectedVersion ≠ текущей версии — тот же текст 409, что у стора
  // («шаблон изменился: версия N, ожидалась M»); expectedVersion отсутствует —
  // без проверки (правило стора «null — без проверки»: именно так и затирают чужое).
  // Сохранение берёт имя и этапы из тела (редактор шлёт шаблон целиком — с флагом
  // requireRequirements этапа). holdNext — ответ откладывается до release() (управляемый ответ).
  request: async (url: string, options?: { method?: string; body?: string }) => {
    const method = (options?.method ?? 'GET').toUpperCase();
    if (method === 'GET') {
      const entries: Record<string, unknown>[] = [{
        scope: 'global', projectId: null,
        template: { ...h.server, stages: [...h.server.stages] },
        stageCount: h.server.stages.length,
      }];
      if (h.server2) entries.push({
        scope: 'global', projectId: null,
        template: { ...h.server2, stages: [...h.server2.stages] },
        stageCount: h.server2.stages.length,
      });
      return entries;
    }
    const body = JSON.parse(options!.body!) as Record<string, unknown>;
    h.puts.push(body);
    // PUT адресного шаблона: id — из URL (g2 — второй шаблон теста запоздалого ответа).
    const idMatch = /^\/workflow-templates\/([^/?]+)/.exec(url);
    const second = !!idMatch && decodeURIComponent(idMatch[1]) === 'g2';
    const apply = () => {
      const cur = second ? h.server2 : h.server;
      if (!cur) throw Object.assign(new Error('шаблон не найден'), { status: 404 });
      const expected = body.expectedVersion as number | null | undefined;
      if (expected !== null && expected !== undefined && expected !== cur.version) {
        throw Object.assign(
          new Error(`шаблон изменился: версия ${cur.version}, ожидалась ${expected}.`), { status: 409 });
      }
      const saved = {
        ...cur,
        name: body.name as string,
        stages: (body.stages as typeof cur.stages) ?? cur.stages,
        version: cur.version + 1,
      };
      if (second) h.server2 = saved; else h.server = saved;
      return { ...saved, stages: [...saved.stages] };
    };
    if (h.holdNext && !second) {
      h.holdNext = false;
      return new Promise<unknown>((resolve, reject) => {
        h.pending.push({ release: () => { try { resolve(apply()); } catch (e) { reject(e); } } });
      });
    }
    return apply();
  },
}));
vi.mock('../../lib/specialties', () => ({ useSpecialtyCatalog: () => [] }));
vi.mock('../../lib/personas', () => ({ usePersonas: () => [] }));
vi.mock('../../lib/toast', () => ({ showToast: vi.fn() }));

const { installFakeDom, mount, textNodes, findNodeByAttr, reactProps, uninstallFakeDom } = await import(
  '../../components/chat/__tests__/fakeDom');
const { WorkflowTemplatesEditor } = await import('./WorkflowTemplatesEditor');
const { request } = await import('../../lib/offline');

type Mounted = ReturnType<typeof mount>;
type Node = NonNullable<ReturnType<typeof findNodeByAttr>>;
let mounted: Mounted | null = null;

const flush = async () => { await act(async () => { await new Promise(r => setTimeout(r, 0)); }); };
const text = (m: Mounted) => textNodes(m.container).join('');
const click = (n: Node) => act(() => { (reactProps(n)?.onClick as (e: unknown) => void)({}); });
const buttonByText = (root: Node, t: string): Node | null => {
  let hit: Node | null = null;
  const walk = (x: Node) => {
    if (hit) return;
    if (x.nodeName === 'BUTTON' && textNodes(x).join('').includes(t)) { hit = x; return; }
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return hit;
};
// Поле «Название» — первый INPUT редактора: список — кнопки, «Описание» — textarea,
// лента этапов без открытой настройки — кнопок-полей не имеет (тот же приём, что в e2e-спеке).
const firstInput = (root: Node): Node => {
  let hit: Node | null = null;
  const walk = (x: Node) => {
    if (hit) return;
    if (x.nodeName === 'INPUT') { hit = x; return; }
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  expect(hit, 'поле «Название» (первый input редактора)').not.toBeNull();
  return hit!;
};

afterEach(() => {
  if (mounted) act(() => mounted!.root.unmount());
  mounted = null;
  h.server = {
    id: 'g1', name: 'Мой процесс', description: '', version: 1, builtInKey: null,
    stages: [{ role: 'cut', presence: 'on' as const }, { role: 'review', presence: 'on' as const }],
  };
  h.server2 = null;
  h.holdNext = false;
  h.pending = [];
  h.puts = [];
});
afterAll(() => { uninstallFakeDom(); });

describe('Ф-2.19: параллельная внешняя правка — 409, а не затирание', () => {
  it('внешняя правка → «Сохранить»: PUT с версией открытия, плашка «теперь это v2», чужое содержимое цело', async () => {
    installFakeDom();
    const m = mount(createElement(WorkflowTemplatesEditor, { canWrite: true, isAdmin: true, mcpChoices: [] }));
    mounted = m;
    await flush(); // GET → v1, список показывает «Мой процесс» v1

    // 1. Открыли шаблон (v1) и правим имя — «Сохранить» активна.
    click(buttonByText(m.container, 'Мой процесс')!);
    act(() => {
      (reactProps(firstInput(m.container))!.onChange as (e: unknown) => void)(
        { target: { value: 'Мой процесс (моя правка)' } });
    });

    // 2. Внешняя правка тем же PUT (expectedVersion=1) — сервер отвечает v2, редактор про неё не знает.
    await request('/workflow-templates/g1', {
      method: 'PUT',
      body: JSON.stringify({ ...h.server, name: 'Мой процесс (внешняя правка)', expectedVersion: 1 }),
    });
    expect(h.server.version, 'внешняя правка дала v2').toBe(2);

    // 3. «Сохранить» в редакторе.
    click(buttonByText(m.container, 'Сохранить')!);
    await flush(); // PUT expectedVersion=1 → 409 → плашка + перечитывание (conflictVersion=2)

    // 4a. Редактор отправил версию, с которой открыл шаблон (не «последнюю известную»),
    // и сделал ровно одну попытку: PUT всего два — внешняя правка и она.
    expect(h.puts.length, 'два PUT: внешняя правка + одна попытка редактора').toBe(2);
    expect(h.puts[1].expectedVersion, 'expectedVersion — версия открытия (1), не v2').toBe(1);

    // 4b. Показана плашка конфликта с версией сервера и обею выходами из него.
    const t = text(m);
    expect(t).toContain('Шаблон изменён в другом окне — теперь это v2');
    expect(t).toContain('Загрузить v2 — мои правки пропадут');
    expect(t).toContain('Сохранить мои правки новым шаблоном');

    // 4c. Содержимое внешней правки не затёрто: сервер остался на v2 с чужим именем,
    // и список показывает его. Свои правки человека при этом не потеряны (черновик цел).
    expect(h.server.version).toBe(2);
    expect(h.server.name).toBe('Мой процесс (внешняя правка)');
    expect(t).toContain('Мой процесс (внешняя правка)');
    expect(t).toContain('Мой процесс (моя правка)');
  });
});

// ─── Шаг 2F: флаг требований (requireRequirements) — конкурентность ───
// LateTemplateRequirementsReply: две формы и управляемые ответы фейкового сервера
// (holdNext + release). Запоздалый ответ старой формы не меняет новую (счётчик formSeq
// в saveGuarded); 409 не затирает ввод. Мутация: снять проверку activeKey в saveGuarded
// (workflowEditorLogic.ts:196) → первый тест краснеет (draft подменяется чужим шаблоном).
describe('2F: запоздалый ответ старой формы и 409 — флаг требований не утекает', () => {
  it('LateTemplateRequirementsReply: запоздалый ответ старой формы не меняет новую', async () => {
    installFakeDom();
    h.server2 = {
      id: 'g2', name: 'Второй процесс', description: '', version: 1, builtInKey: null,
      stages: [{ role: 'interview', presence: 'on' }, { role: 'plan', presence: 'on' }],
    };
    const m = mount(createElement(WorkflowTemplatesEditor, { canWrite: true, isAdmin: true, mcpChoices: [] }));
    mounted = m;
    await flush(); // GET → в списке «Мой процесс» (cut, review) и «Второй процесс» (interview, plan)

    // 1. Открыли g1, выбрали этап «Разрез», включили «Запросить список» в настройке.
    click(buttonByText(m.container, 'Мой процесс')!);
    click(findNodeByAttr(m.container, 'aria-label', 'Этап «Разрез»')!);
    click(buttonByText(m.container, 'Запросить список')!);

    // 2. «Сохранить»: PUT в полёте — ответ управляемый, ждёт release().
    h.holdNext = true;
    click(buttonByText(m.container, 'Сохранить')!);
    await flush();
    expect(h.puts.length, 'PUT отправлен один').toBe(1);
    expect(h.pending.length, 'ответ удерживается').toBe(1);
    const putStages = h.puts[0].stages as { requireRequirements?: boolean }[];
    expect(putStages[0].requireRequirements).toBe(true);
    // Соседний этап (review) не меняется: флаг ушёл только в выбранный «Разрез».
    expect(putStages[1].requireRequirements).toBeUndefined();

    // 3. Пока PUT в полёте — переключились на другой шаблон (formSeq вырос), и лишь
    // потом отпускаем ответ.
    click(buttonByText(m.container, 'Второй процесс')!);
    await act(async () => {
      h.pending[0].release();
      await new Promise(r => setTimeout(r, 0));
    });
    await flush();

    // 4. Ответ пришёл: флаг записался в СТАРЫЙ шаблон (на сервере g1 — v2 с флагом),
    // список обновился штатно — «Мой процесс» теперь v2.
    expect(h.server.version).toBe(2);
    expect(h.server.stages[0].requireRequirements).toBe(true);
    expect(text(m)).toContain('v2');

    // 5. Новая форма цела: редактор всё ещё показывает g2 (в ленте есть «Интервью»,
    // нет «Разреза»), и её interview-этап — всё ещё «по ситуации»: флаг старой формы не перетёк.
    expect(buttonByText(m.container, 'Разрез')).toBeNull();
    const ivRow = findNodeByAttr(m.container, 'aria-label', 'Этап «Интервью»');
    expect(ivRow, 'форма — g2: в её ленте есть этап «Интервью»').not.toBeNull();
    click(ivRow!);
    expect(buttonByText(m.container, 'Запросить список')!.attributes['aria-pressed']).toBe('false');
    expect(buttonByText(m.container, 'По ситуации')!.attributes['aria-pressed']).toBe('true');
  });

  // Фича 446f75cc, F3 (c3): 409 при 409-конфликте черновик с вариантами цел,
  // автозаписи нет (PUT ровно два: внешняя правка и одна попытка редактора).
  it('409: черновик с вариантами по исходам цел, автозаписи нет', async () => {
    installFakeDom();
    const m = mount(createElement(WorkflowTemplatesEditor, { canWrite: true, isAdmin: true, mcpChoices: [] }));
    mounted = m;
    await flush();

    // 1. Открыли g1, выбрали «Ревью», ввели свой текст варианта «Принято».
    click(buttonByText(m.container, 'Мой процесс')!);
    click(findNodeByAttr(m.container, 'aria-label', 'Этап «Ревью»')!);
    await flush();
    const variant = findNodeByAttr(m.container, 'aria-label', 'Оркестратору после доклада: Принято');
    expect(variant, 'открытый вариант «Принято»').not.toBeNull();
    act(() => {
      (reactProps(variant!)!.onChange as (e: { target: { value: string } }) => void)(
        { target: { value: 'Моя редакция' } });
    });

    // 2. Внешняя правка (v1 → v2) — редактор о ней не знает.
    await request('/workflow-templates/g1', {
      method: 'PUT',
      body: JSON.stringify({ ...h.server, name: 'Мой процесс (внешняя правка)', expectedVersion: 1 }),
    });
    expect(h.server.version).toBe(2);

    // 3. «Сохранить» → 409.
    click(buttonByText(m.container, 'Сохранить')!);
    await flush();

    // 4. Плашка конфликта; черновик цел: настройка открыта, в поле — моя редакция.
    const t = text(m);
    expect(t).toContain('Шаблон изменён в другом окне — теперь это v2');
    const after = findNodeByAttr(m.container, 'aria-label', 'Оркестратору после доклада: Принято');
    expect(after, 'настройка этапа осталась открытой').not.toBeNull();
    expect(reactProps(after!)!.value).toBe('Моя редакция');

    // 5. Автозаписи нет: PUT ровно два — внешняя правка и одна попытка редактора.
    expect(h.puts.length).toBe(2);
    // Сервер не тронут вариант-словарём клиента: в его теле — внешняя правка.
    expect(JSON.stringify(h.server)).not.toContain('Моя редакция');
  });

  it('409: отказ не затирает ввод — тумблер остался «Запросить список», показана плашка конфликта', async () => {
    installFakeDom();
    const m = mount(createElement(WorkflowTemplatesEditor, { canWrite: true, isAdmin: true, mcpChoices: [] }));
    mounted = m;
    await flush();

    // 1. Открыли g1, выбрали «Разрез», включили «Запросить список».
    click(buttonByText(m.container, 'Мой процесс')!);
    click(findNodeByAttr(m.container, 'aria-label', 'Этап «Разрез»')!);
    click(buttonByText(m.container, 'Запросить список')!);

    // 2. Внешняя правка (v1 → v2) — редактор о ней не знает.
    await request('/workflow-templates/g1', {
      method: 'PUT',
      body: JSON.stringify({ ...h.server, name: 'Мой процесс (внешняя правка)', expectedVersion: 1 }),
    });
    expect(h.server.version).toBe(2);

    // 3. «Сохранить» → 409 (expectedVersion=1): штатная плашка и перечитывание списка.
    click(buttonByText(m.container, 'Сохранить')!);
    await flush();

    // 4. Отказ виден, но ввод не затёрт: настройка открыта, тумблер — «Запросить список».
    const t = text(m);
    expect(t).toContain('Шаблон изменён в другом окне — теперь это v2');
    expect(t).toContain('Загрузить v2 — мои правки пропадут');
    const seg = buttonByText(m.container, 'Запросить список');
    expect(seg, 'настройка этапа осталась открытой с тумблером').not.toBeNull();
    expect(seg!.attributes['aria-pressed']).toBe('true');
    // Перечитывание состоялось: список показывает содержимое сервера (v2 с чужим именем).
    expect(t).toContain('Мой процесс (внешняя правка)');
  });
});

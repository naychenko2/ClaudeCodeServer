// M2-W2G · мобильная «Архитектура» (критерии c2 + c3 graphRace):
//  • archDoc: карточка узла открывает документ элемента (documentations — заголовок
//    и текст; у sys-1 в фикстуре один документ);
//  • archField: редактор правит поле — ровно 1 запись PUT с АКТУАЛЬНОЙ версией
//    модели (baseVersion = версия, с которой шли правки) и изменинным полем;
//  • archLink: добавление связи даёт 1 изменение ВЕРНЫМ направлением: связь
//    ложится в connections элемента-ИСТОЧНИКА (targetId), обратную не заводит;
//  • читатель (стор в режиме просмотра): контролов правки нет, 0 записей;
//  • выключенный модуль (подсистема): 0 запросов — даже GET модели;
//  • graphRace: два нажатия «Сохранить» — 1 запись (дубль по узлу+версии+значению);
//    A→B с поздним A — 0 изменений B (защита поколения отбрасывает ответ старого
//    поколения); конфликт 409 не теряет правку (ввод в форме, повтор — вручную,
//    от новой версии); ключ записи не переживает эпоху: после пересоздания экрана
//    (шторку закрыли и открыли, PUT отбит по эпохе) повтор с тем же значением —
//    НОВЫЙ PUT, а не молчаливый выход в дубль-проверку (доработка M2-W2G, блокер 2).
// Окружение — node + fakeDom (паттерн broadcast.test.tsx); стор architectureStore —
// настоящий; управляемы api.projects.architectureModel/architectureSaveModel
// (через мок aihome_shell/kit — оба модуль их берут оттуда) и useSubsystem.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { act, createElement } from 'react';
import {
  installFakeDom, mount, uninstallFakeDom, findNodeByAttr, textNodes, reactProps,
} from '../../../components/chat/__tests__/fakeDom';

const h = vi.hoisted(() => {
  const store = new Map<string, string>();
  (globalThis as { self?: unknown }).self = globalThis;
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
    key: () => null,
    get length() { return store.size; },
  } as Storage;
  return {
    enabled: new Set<string>(['architecture']),
    modelCalls: [] as string[],
    modelDto: null as Record<string, unknown> | null,
    saveCalls: [] as { id: string; content: string; baseVersion: string | null }[],
    saveMode: 'ok' as 'ok' | 'reject409' | 'deferred',
    saveResolvers: [] as { res: (v: unknown) => void; rej: (e: unknown) => void }[],
    saveResult: { version: 'v2', updatedAt: '2026-12-12T11:00:00Z', updatedBy: 'тест', warnings: [] } as Record<string, unknown>,
  };
});

// signalr — стаб: kit реэкспортирует его намерением, живой клиент в node не нужен
// (паттерн personal.test.tsx)
vi.mock('../../../lib/signalr', () => ({
  getConnection: () => ({ start: async () => {}, on: () => {}, stop: async () => {} }),
  onMessage: () => () => {},
  onPreviewMessage: () => () => {},
  onFilesChanged: () => () => {},
  onGitStatusChanged: () => () => {},
  onLocalModelMessage: () => () => {},
  onReconnected: () => () => {},
  joinUser: async () => {},
}));

vi.mock('aihome_shell/kit', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/shell-kit/index')>();
  return {
    ...orig,
    useSubsystem: (key: string) => h.enabled.has(key),
    api: {
      ...orig.api,
      projects: {
        ...orig.api.projects,
        architectureModel: ((id: string) => {
          h.modelCalls.push(id);
          return Promise.resolve(h.modelDto ?? {
            exists: false, content: null, version: null, updatedAt: null, updatedBy: null, warnings: [],
          });
        }) as unknown as typeof orig.api.projects.architectureModel,
        architectureSaveModel: ((id: string, content: string, baseVersion: string | null) => {
          h.saveCalls.push({ id, content, baseVersion });
          if (h.saveMode === 'deferred') {
            return new Promise<unknown>((res, rej) => { h.saveResolvers.push({ res, rej }); });
          }
          if (h.saveMode === 'reject409') {
            return Promise.reject(Object.assign(new Error('409 version_conflict'), {
              status: 409,
              body: {
                code: 'version_conflict',
                current: { content: null, version: 'v9', updatedAt: null, updatedBy: 'Иван' },
              },
            }));
          }
          return Promise.resolve(h.saveResult);
        }) as unknown as typeof orig.api.projects.architectureSaveModel,
      },
    },
  };
});

// ── Фикстура модели: система sys-1 с документом и связью на API, плюс Worker ──
function modelContent(desc?: string): string {
  return JSON.stringify({
    state: {
      model: {
        systems: [{
          id: 'sys-1', name: 'CCS Core', technology: 'ASP.NET',
          description: desc ?? 'Ядро системы',
          connections: [{ targetId: 'cont-1', label: 'вызовы' }],
          documentations: [{ id: 'd1', title: 'Назначение', markdown: 'Описание ядра проекта.' }],
          tags: [],
        }],
        containers: [
          { id: 'cont-1', name: 'API', systemId: 'sys-1', technology: '.NET', connections: [], documentations: [] },
          { id: 'cont-2', name: 'Worker', systemId: 'sys-1', technology: '.NET', connections: [], documentations: [] },
        ],
        components: [],
        codeElements: [],
      },
    },
  }, null, 2);
}

function dto(content: string | null, version: string | null) {
  return {
    exists: content !== null, content, version,
    updatedAt: '2026-12-12T10:00:00Z', updatedBy: 'тест', warnings: [],
  };
}

let Comp: typeof import('../ArchitecturePanel');
let storeMod: typeof import('../architectureStore');
let liveRoot: { unmount: () => void } | null = null;

const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });

type Container = ReturnType<typeof mount>['container'];

function clickTestId(c: Container, testId: string) {
  const n = findNodeByAttr(c, 'data-testid', testId);
  if (!n) throw new Error(`не найден узел data-testid=${testId}`);
  act(() => { (reactProps(n)!.onClick as () => void)(); });
}

function clickAria(c: Container, ariaLabel: string) {
  const n = findNodeByAttr(c, 'aria-label', ariaLabel);
  if (!n) throw new Error(`не найдена кнопка aria-label=${ariaLabel}`);
  act(() => { (reactProps(n)!.onClick as () => void)(); });
}

function typeField(c: Container, ariaLabel: string, value: string) {
  const n = findNodeByAttr(c, 'aria-label', ariaLabel);
  if (!n) throw new Error(`не найдено поле aria-label=${ariaLabel}`);
  act(() => {
    (reactProps(n)!.onChange as (e: { target: { value: string } }) => void)({ target: { value } });
  });
}

// текстовые узлы склеиваем БЕЗ разделителя: React рендерит {выражение} и литерал рядом
// отдельными узлами ('Документы · ' + '1', '125' + '%')
const allText = (c: Container) => textNodes(c as never).join('');
// Оценка графа kit в холодном воркере (HubHeader → lib/modules → MF runtime) дольше
// дефолтного testTimeout — всем пробам этого файла даём 20с
const itArch = (name: string, fn: () => Promise<void>): void => { it(name, fn, 20_000); };

async function setup(opts: { enabled?: boolean } = {}) {
  h.enabled = new Set(opts.enabled === false ? [] : ['architecture']);
  h.modelCalls = [];
  h.saveCalls = [];
  h.saveResolvers = [];
  h.saveMode = 'ok';
  h.modelDto = dto(modelContent(), 'v1');
  vi.resetModules();
  Comp = await import('../ArchitecturePanel');
  storeMod = await import('../architectureStore');
  const { root, container } = mount(createElement(Comp.ArchitectureMobileTree, { projectId: 'p-arch' }));
  liveRoot = root;
  await flush();
  return container;
}

// дерево → карточка узла
async function openCard(c: Container, id: string) {
  clickTestId(c, `arch-node-${id}`);
  await flush();
}

beforeEach(() => { installFakeDom(); });

afterEach(() => {
  if (liveRoot) { act(() => { liveRoot!.unmount(); }); liveRoot = null; }
});

afterAll(() => { uninstallFakeDom(); });

describe('ArchMobile — документ узла (c2, archDoc)', () => {
  itArch('карточка открывает документ выбранного узла', async () => {
    const c = await setup();
    await openCard(c, 'sys-1');
    expect(allText(c)).toContain('CCS Core');
    expect(allText(c)).toContain('Документы · 1');
    clickTestId(c, 'arch-doc-open');
    await flush();
    // документ элемента: заголовок и текст
    expect(findNodeByAttr(c, 'data-testid', 'arch-doc')).not.toBeNull();
    expect(allText(c)).toContain('Назначение');
    expect(allText(c)).toContain('Описание ядра проекта.');
  });
});

describe('ArchMobile — правка полей (c2, archField)', () => {
  itArch('редактор получает 1 изменение с актуальной версией', async () => {
    const c = await setup();
    await openCard(c, 'sys-1');
    clickTestId(c, 'arch-fields-open');
    await flush();
    typeField(c, 'Описание', 'Новое описание ядра');
    // сервер после записи вернёт модель с новой описание — проверка чтения обратно
    h.modelDto = dto(modelContent('Новое описание ядра'), 'v2');
    clickTestId(c, 'arch-save');
    await flush();
    expect(h.saveCalls.length).toBe(1);
    expect(h.saveCalls[0].id).toBe('p-arch');
    // актуальная версия: PUT уходит с версией, с которой шли правки
    expect(h.saveCalls[0].baseVersion).toBe('v1');
    const sent = JSON.parse(h.saveCalls[0].content) as { state: { model: { systems: Record<string, unknown>[] } } };
    expect(sent.state.model.systems[0].description).toBe('Новое описание ядра');
    // соседние поля не затронуты
    expect(sent.state.model.systems[0].name).toBe('CCS Core');
    expect(sent.state.model.systems[0].technology).toBe('ASP.NET');
    // успех: модель перечитана с сервера, карточка показывает новое
    expect(h.modelCalls.length).toBe(2);
    expect(allText(c)).toContain('Новое описание ядра');
    expect(findNodeByAttr(c, 'data-testid', 'arch-conflict')).toBeNull();
  });

  itArch('правку без изменений не записывает (round-trip равен файлу)', async () => {
    const c = await setup();
    await openCard(c, 'sys-1');
    clickTestId(c, 'arch-fields-open');
    await flush();
    // ничего не меняем — «Сохранить» не создаёт записи
    clickTestId(c, 'arch-save');
    await flush();
    expect(h.saveCalls.length).toBe(0);
  });
});

describe('ArchMobile — правка связей (c2, archLink)', () => {
  itArch('добавление связи: 1 изменение верным направлением (источник → цель)', async () => {
    const c = await setup();
    await openCard(c, 'sys-1');
    clickTestId(c, 'arch-links-open');
    await flush();
    // исходящая уже есть (sys-1 → API), входящих у sys-1 нет
    expect(findNodeByAttr(c, 'data-testid', 'arch-link-row-cont-1')).not.toBeNull();
    expect(allText(c)).toContain('Входящих связей нет.');
    // добавляем связь sys-1 → Worker
    clickTestId(c, 'arch-link-add-cont-2');
    await flush();
    expect(findNodeByAttr(c, 'data-testid', 'arch-link-row-cont-2')).not.toBeNull();
    clickTestId(c, 'arch-save');
    await flush();
    expect(h.saveCalls.length).toBe(1);
    expect(h.saveCalls[0].baseVersion).toBe('v1');
    const sent = JSON.parse(h.saveCalls[0].content) as {
      state: { model: { systems: Record<string, unknown>[]; containers: Record<string, unknown>[] } };
    };
    const sys1 = sent.state.model.systems.find(s => s.id === 'sys-1')!;
    // направление: связь легла в connections ИСТОЧНИКА (sys-1) с targetId цели
    expect(sys1.connections).toEqual([
      { targetId: 'cont-1', label: 'вызовы' },
      { targetId: 'cont-2' },
    ]);
    // обратную связь цель не завела — направление не перевернулось
    const cont2 = sent.state.model.containers.find(x => x.id === 'cont-2')!;
    expect(cont2.connections).toEqual([]);
  });

  itArch('удаление связи меняет только connections элемента', async () => {
    const c = await setup();
    await openCard(c, 'sys-1');
    clickTestId(c, 'arch-links-open');
    await flush();
    clickAria(c, 'Убрать связь с API');
    await flush();
    expect(findNodeByAttr(c, 'data-testid', 'arch-link-row-cont-1')).toBeNull();
    clickTestId(c, 'arch-save');
    await flush();
    expect(h.saveCalls.length).toBe(1);
    const sent = JSON.parse(h.saveCalls[0].content) as {
      state: { model: { systems: Record<string, unknown>[] } };
    };
    expect(sent.state.model.systems[0].connections).toEqual([]);
  });
});

describe('ArchMobile — читатель и выключенный модуль (c2)', () => {
  itArch('у читателя 0 записей: контролов правки нет', async () => {
    const c = await setup();
    act(() => { storeMod.setReadOnly(true); });
    await flush();
    await openCard(c, 'sys-1');
    // карточка: правка полей недоступна, вместо неё причина
    expect(findNodeByAttr(c, 'data-testid', 'arch-fields-open')).toBeNull();
    expect(findNodeByAttr(c, 'data-testid', 'arch-readonly-note')).not.toBeNull();
    // связи: просмотр без контролов правки и без кнопки записи
    clickTestId(c, 'arch-links-open');
    await flush();
    expect(findNodeByAttr(c, 'data-testid', 'arch-link-add-cont-2')).toBeNull();
    expect(findNodeByAttr(c, 'data-testid', 'arch-save')).toBeNull();
    // ни одной записи
    expect(h.saveCalls.length).toBe(0);
  });

  itArch('при отключённом модуле 0 запросов', async () => {
    const c = await setup({ enabled: false });
    expect(allText(c)).toContain('Раздел отключён');
    expect(h.modelCalls.length).toBe(0);
    expect(h.saveCalls.length).toBe(0);
    expect(findNodeByAttr(c, 'data-testid', 'arch-node-sys-1')).toBeNull();
  });
});

describe('graphRace — дубль, поколение, конфликт (c3)', () => {
  itArch('два нажатия «Сохранить» — 1 запись', async () => {
    const c = await setup();
    await openCard(c, 'sys-1');
    clickTestId(c, 'arch-fields-open');
    await flush();
    typeField(c, 'Описание', 'X-править');
    // два нажатия подряд: дубль (тот же узел, версия и значение) не проходит
    clickTestId(c, 'arch-save');
    clickTestId(c, 'arch-save');
    await flush();
    expect(h.saveCalls.length).toBe(1);
  });

  itArch('A→B с поздним A: 0 изменений B (защита поколения)', async () => {
    const c = await setup();
    await openCard(c, 'sys-1');
    clickTestId(c, 'arch-fields-open');
    await flush();
    h.saveMode = 'deferred';
    // правка А — отправка, ответ не пришёл
    typeField(c, 'Описание', 'Правка А');
    clickTestId(c, 'arch-save');
    await flush();
    expect(h.saveCalls.length).toBe(1);
    // правка Б — отправка, ответ пришёл первым
    typeField(c, 'Описание', 'Правка Б');
    h.modelDto = dto(modelContent('Правка Б'), 'v2');
    clickTestId(c, 'arch-save');
    await flush();
    expect(h.saveCalls.length).toBe(2);
    act(() => { h.saveResolvers[1].res(h.saveResult); });
    await flush();
    // Б применена: модель перечитана (GET #2), карточка показывает Б
    expect(h.modelCalls.length).toBe(2);
    expect(allText(c)).toContain('Правка Б');
    // ПОЗДНИЙ ответ А приходит после Б — состояние больше не меняется
    act(() => { h.saveResolvers[0].res({ version: 'vA', updatedAt: null, updatedBy: 'тест', warnings: [] }); });
    await flush();
    expect(h.modelCalls.length).toBe(2); // без ещё одного обновления
    expect(h.saveCalls.length).toBe(2);
    expect(allText(c)).toContain('Правка Б');
    expect(findNodeByAttr(c, 'data-testid', 'arch-conflict')).toBeNull();
    expect(findNodeByAttr(c, 'data-testid', 'arch-save-error')).toBeNull();
  });

  itArch('конфликт 409 не теряет правку: ввод в форме, повтор — вручную от новой версии', async () => {
    const c = await setup();
    await openCard(c, 'sys-1');
    clickTestId(c, 'arch-fields-open');
    await flush();
    h.saveMode = 'reject409';
    // пока правили — файл поменяли: 409 отдаёт текущее состояние сервера
    h.modelDto = dto(modelContent('Чужая правка'), 'v10');
    typeField(c, 'Описание', 'Моя правка');
    clickTestId(c, 'arch-save');
    await flush();
    expect(h.saveCalls.length).toBe(1);
    // конфликт показан с причиной
    expect(findNodeByAttr(c, 'data-testid', 'arch-conflict')).not.toBeNull();
    expect(allText(c)).toContain('Иван');
    // ввод не потерян: кнопка стала «Сохранить снова», повтор — только вручную
    expect(allText(c)).toContain('Сохранить снова');
    // автоповтора нет
    await flush();
    expect(h.saveCalls.length).toBe(1);
    // ручной повтор уходит уже от НОВОЙ версии (сверка после конфликта обновила стор)
    h.saveMode = 'ok';
    clickTestId(c, 'arch-save');
    await flush();
    expect(h.saveCalls.length).toBe(2);
    expect(h.saveCalls[1].baseVersion).toBe('v10');
    const sent = JSON.parse(h.saveCalls[1].content) as { state: { model: { systems: Record<string, unknown>[] } } };
    expect(sent.state.model.systems[0].description).toBe('Моя правка');
  });

  // Блокер 2 доработки M2-W2G: ключ записи не должен переживать эпоху. Трасса:
  // PUT в полёте → шторку закрыли и открыли заново (эффект монтирования сдвигает
  // saveEpoch) → loadArchitecture при status='ready' выходит рано (модель не
  // перечитана) → ответ PUT отбит по эпохе, finally ключ не чистит → правка того
  // же узла с тем же значением попадает в дубль-проверку и молча возвращает false:
  // «Сохранить» не делает ничего — без баннера и без запроса.
  itArch('ключ записи не переживает эпоху: после пересоздания экрана повтор — новый PUT', async () => {
    const c = await setup();
    await openCard(c, 'sys-1');
    clickTestId(c, 'arch-fields-open');
    await flush();
    h.saveMode = 'deferred';
    typeField(c, 'Описание', 'Правка А');
    clickTestId(c, 'arch-save');
    await flush();
    expect(h.saveCalls.length).toBe(1);
    // шторка закрыта и открыта заново: новый экземпляр экрана, его эффект
    // монтирования сдвигает saveEpoch. Модули НЕ сбрасываем — защиты модульного
    // уровня (saveEpoch/inflightKey) обязаны пережить пересоздание компонента
    act(() => { liveRoot!.unmount(); });
    liveRoot = null;
    const re = mount(createElement(Comp.ArchitectureMobileTree, { projectId: 'p-arch' }));
    liveRoot = re.root;
    await flush();
    // ответ PUT прежней эпохи приходит — отбрасывается; модель не перечитана
    // (loadArchitecture при status='ready' вышел бы рано, запроса к файлу нет)
    act(() => { h.saveResolvers[0].res(h.saveResult); });
    await flush();
    expect(h.saveCalls.length).toBe(1);
    expect(h.modelCalls.length).toBe(1);
    // законная новая запись: тот же узел и то же значение — PUT обязан уйти
    await openCard(re.container, 'sys-1');
    clickTestId(re.container, 'arch-fields-open');
    await flush();
    typeField(re.container, 'Описание', 'Правка А');
    clickTestId(re.container, 'arch-save');
    await flush();
    expect(h.saveCalls.length).toBe(2);
    // фаза записи видима: PUT в полёте (saveMode='deferred') — кнопка «Сохранить»
    // заблокирована (disabled/loading). Молчаливый no-op — это return до
    // setPhase('saving'): без запроса И без блокировки кнопки
    const saveBtn = findNodeByAttr(re.container, 'data-testid', 'arch-save');
    expect(saveBtn, 'кнопка записи на месте').not.toBeNull();
    expect(reactProps(saveBtn!)!.disabled, 'фаза saving видима: кнопка заблокирована, пока PUT в полёте').toBe(true);
    expect(h.saveCalls[1].baseVersion).toBe('v1');
    const sent = JSON.parse(h.saveCalls[1].content) as { state: { model: { systems: Record<string, unknown>[] } } };
    expect(sent.state.model.systems[0].description).toBe('Правка А');
  });
});
// F1 (фича «Запрещённые провайдеры в локальных проектах», шаг B4 → F1): проектный
// каталог GET /api/models?projectId=. Контракты из постановки:
// - ключ кэша — владелец + projectId, глобальный каталог — отдельный слот;
// - два проекта — отдельные запросы, на ключ актуальна последняя версия, поздний
//   ответ отбрасывается (Проверка версии в loadProjectCatalog);
// - пока грузится или при отказе — пустая проекция (status loading/error):
//   глобальные варианты НЕ подставляются, исключение не улетает;
// - готовую проекцию не перечитываем (запрос на каждый рендер не уходит).
//
// Мутация-сторож (c3): убрать в loadProjectCatalog проверку `_catalogVersions.get(key)
// !== version` — describe «ProjectCatalogRace» краснеет (поздний ответ v1 затирает
// проекцию v2), после отката — зелёный.
//
// Мутация-сторож хука: убрать владельца из projectCatalogKey — тест «реактивность
// на смену владельца» краснеет (хук остаётся на ready-слоте прежнего владельца).

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseHTML } from 'linkedom';

// Запросы копятся в net.gates: тест решает, каким и когда резолвнуть
const net = vi.hoisted(() => ({
  calls: [] as (string | undefined)[],
  gates: [] as { resolve: (v: unknown) => void; reject: (e: unknown) => void }[],
}));
vi.mock('./api', () => ({
  __esModule: true,
  api: {
    models: {
      list: (projectId?: string) => {
        net.calls.push(projectId);
        return new Promise<unknown>((resolve, reject) => {
          net.gates.push({ resolve, reject });
        });
      },
    },
  },
}));
// Стор me (defaultPersona) при setMeFromServer подписывается на ленту signalr —
// в node соединяться нечем, подписка заглушена
vi.mock('./signalr', () => ({
  __esModule: true,
  onMessage: () => () => {},
  onReconnected: () => () => {},
}));

// Окружение для хука useProjectCatalog (рендер через react-dom): node + linkedom,
// тот же приём, что у AnswerBySheet.test.tsx. Заглушки — ДО импорта react (он живёт
// внутри ./models); рендеру нужен document/window
const env = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
vi.stubGlobal('window', env.window);
vi.stubGlobal('document', env.document);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', env.window.HTMLElement);
vi.stubGlobal('Node', env.window.Node);
vi.stubGlobal('Event', env.window.Event);
vi.stubGlobal('CustomEvent', env.window.CustomEvent);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { loadModels, loadProjectCatalog, getProjectCatalog, projectCatalogKey, localProjectCatalogId, getModels, useProjectCatalog } =
  await import('./models');
const { setMeFromServer } = await import('./defaultPersona');
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
import type { Me, Project } from '../types';
import type { ProviderCapabilities } from './models';

// — фикстуры ответа /api/models —

const capsOf = (key: string, extra?: Partial<ProviderCapabilities>) =>
  ({ provider: key, displayName: key.toUpperCase(), available: true, ...extra }) as ProviderCapabilities;

// Глобальная форма: строки без провайдера (claude), 'default' → «По умолчанию»
const resp = (values: string[]) => ({
  models: values.map(v => ({
    value: v === '' ? 'default' : v,
    displayName: v === '' ? 'По умолчанию' : v.toUpperCase(),
  })),
});

// Проекционная форма: строки одного провайдера-ключа
const respFor = (provider: string, values: string[], assignments: Record<string, string | null> = {}) => ({
  models: values.map(v => ({
    value: v,
    displayName: v.toUpperCase(),
    provider,
  })),
  providers: { [provider]: capsOf(provider) } as Record<string, ProviderCapabilities>,
  assignments,
});

beforeEach(() => {
  net.calls.length = 0;
  net.gates.length = 0;
  setMeFromServer({ userId: 'u1' } as Me);
});

// — конкурентность (c3) —

describe('ProjectCatalogRace', () => {
  it('два проекта — отдельные запросы, ответы в обратном порядке: у каждого ключа своя проекция', async () => {
    const pA = loadProjectCatalog('pA');
    const pB = loadProjectCatalog('pB');
    expect(net.calls).toEqual(['pA', 'pB']);
    // pB отвечает ПЕРВЫМ, pA — вторым (порядок обратный запросу)
    net.gates[1].resolve(respFor('glm', ['glm-5.3']));
    await pB;
    net.gates[0].resolve(respFor('kimi', ['k3.1-pro']));
    await pA;
    expect(getProjectCatalog('pB')!.models.map(m => m.value)).toEqual(['glm-5.3']);
    expect(getProjectCatalog('pB')!.status).toBe('ready');
    expect(getProjectCatalog('pA')!.models.map(m => m.value)).toEqual(['k3.1-pro']);
    expect(getProjectCatalog('pA')!.status).toBe('ready');
  });

  it('поздний ответ того же ключа отбрасывается: актуальна последняя версия', async () => {
    const p1 = loadProjectCatalog('p');   // версия 1
    const p2 = loadProjectCatalog('p');   // версия 2 — актуальная
    expect(net.calls.length).toBe(2);
    // p2 резолвится первым, p1 — позже (сетевая задержка): порядок ответа обратному
    net.gates[1].resolve(respFor('glm', ['second']));
    await p2;
    expect(getProjectCatalog('p')!.models.map(m => m.value)).toEqual(['second']);
    net.gates[0].resolve(respFor('glm', ['first']));
    await p1;
    // поздний ответ v1 стор НЕ трогает: проекция остаётся версией v2
    expect(getProjectCatalog('p')!.models.map(m => m.value)).toEqual(['second']);
    expect(getProjectCatalog('p')!.status).toBe('ready');
  });

  it('ошибка — пустая проекция и status error, промис не бросает, глобальный каталог не подменяется', async () => {
    const p = loadProjectCatalog('pE');
    net.gates[0].reject(new Error('сеть отвалилась'));
    await expect(p).resolves.toBeUndefined();
    const cat = getProjectCatalog('pE')!;
    expect(cat.status).toBe('error');
    expect(cat.models).toEqual([]);
    expect(cat.providers).toEqual({});
    // глобальный каталог (fallback) живёт отдельно и в проекцию не просачивается
    expect(getModels().length).toBeGreaterThan(0);
  });

  it('до ответа проекция в статусе loading; готовую не перечитываем', async () => {
    const p = loadProjectCatalog('pL');
    expect(getProjectCatalog('pL')!.status).toBe('loading');
    expect(getProjectCatalog('pL')!.models).toEqual([]);
    net.gates[0].resolve(respFor('glm', ['glm-5.3']));
    await p;
    expect(getProjectCatalog('pL')!.status).toBe('ready');
    // повторный вызов готовой записи запроса не плодит
    await loadProjectCatalog('pL');
    expect(net.calls).toHaveLength(1);
  });
});

// — ключ кэша: владелец + projectId, глобальный отдельно —

describe('ключ каталога', () => {
  it('владелец входит в ключ: у другого владельца — другой слот', () => {
    expect(projectCatalogKey('p1')).toBe('u1#p1');
    setMeFromServer({ userId: 'u2' } as Me);
    expect(projectCatalogKey('p1')).toBe('u2#p1');
    // чужой слот не виден под ключом первого владельца
    expect(getProjectCatalog('p1')).toBeUndefined();
  });
});

// — реактивность хука на смену снимка владельца (хвост F1, п.3 вердикта) —
// Чистый ключ «владелец входит в ключ» проверяется выше; здесь — то же самое через
// useProjectCatalog: смена владельца переводит хук в слот нового ключа.

describe('useProjectCatalog: реактивность на смену владельца', () => {
  it('смена снимка: хук показывает новый пустой слот, данные прежнего владельца не просачиваются; возврат — кэш цел', async () => {
    const root = createRoot(env.document.getElementById('root')!);
    // Тик в пропсах — принудительный ререндер после смены владельца: стор каталогов
    // про смену /me не оповещает, хук перечитывает слот при рендере
    const render = () => act(async () => {
      root.render(createElement(Probe, { pid: 'pR', tick: renderTick++ }));
    });
    await render();
    // монтаж: хук сам запускает запрос проекции и до ответа — loading
    expect(net.calls).toEqual(['pR']);
    expect(status()).toBe('loading');
    await act(async () => { net.gates[0].resolve(respFor('glm', ['g1'])); });
    expect(status()).toBe('ready');
    expect(modelsShown()).toContain('g1');

    // смена владельца: ключ «u2#pR» — пустой слот, готовая проекция прежнего
    // владельца хуку не видна (мутация-сторож: убрать владельца из projectCatalogKey —
    // хук останется на чужом ready-слоте с g1)
    setMeFromServer({ userId: 'u2' } as Me);
    await render();
    expect(status()).toBe('loading');
    expect(modelsShown()).not.toContain('g1');

    // возврат к u1: слот u1#pR жив в кэше стора — ready-проекция видна снова,
    // новый сетевой запрос не ушёл (эффект хука — один на projectId)
    setMeFromServer({ userId: 'u1' } as Me);
    await render();
    expect(status()).toBe('ready');
    expect(modelsShown()).toContain('g1');
    expect(net.calls).toEqual(['pR']);

    act(() => root.unmount());
  });
});

let renderTick = 0;
function status(): string {
  return env.document.querySelector('[data-status]')!.getAttribute('data-status')!;
}
function modelsShown(): string {
  return env.document.querySelector('[data-testid]')!.textContent ?? '';
}
function Probe({ pid, tick }: { pid: string; tick: number }) {
  const catalog = useProjectCatalog(pid);
  return createElement(
    'div',
    { 'data-testid': 'slot', 'data-status': catalog?.status ?? 'none' },
    JSON.stringify(catalog?.models.map(m => m.value) ?? null),
  );
}

// — локальность и личный чат (c1) —

describe('область каталога чата', () => {
  it('локальный проект (host=device) — проекция с projectId; серверный и личный — глобальный', () => {
    const device = { id: 'p-dev', capabilities: { host: 'device' } } as unknown as Project;
    const server = { id: 'p-srv' } as unknown as Project;          // без матрицы — серверный
    expect(localProjectCatalogId(device)).toBe('p-dev');
    expect(localProjectCatalogId(server)).toBeNull();
    expect(localProjectCatalogId(null)).toBeNull();
  });

  it('личный чат запрашивает каталог без projectId (глобальный загрузчик)', async () => {
    // личный чат: project=null → localProjectCatalogId=null → проекция не запрашивается,
    // пикер сидит на глобальном loadModels — и тот уходит БЕЗ параметра projectId
    const p = loadModels();
    expect(net.calls).toEqual([undefined]);
    net.gates[0].resolve(resp(['', 'opus']));
    await p;
  });
});
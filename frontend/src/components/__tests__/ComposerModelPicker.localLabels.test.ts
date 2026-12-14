// Шаг L1 (фича 505500a2 «model-labels»): на реальных id локального провайдера
// (qwen3.8-flash-500k, qwen3.8-27b) тест держит связь «Name записи каталога →
// подписи композера». Код не меняется — инвариант: имя записи Name одно во всех
// поверхностях: строка меню (ComposerModelPicker.tsx:284 → modelRowLabel
// lib/models.ts:495), кнопка (ComposerModelPicker.tsx:430 → modelNameFor
// lib/models.ts:538), modelLabel (lib/models.ts:472) и пункт «По умолчанию (…)»
// (defaultModelLabel lib/models.ts:280).
// Фикстуры ответа /api/models: 1) прод — провайдер local-qwen с isLocal: true;
// 2) площадка — тот же провайдер без isLocal. В обеих Name записей равен
// DisplayName («Qwen 4 · 512K» / «Qwen 4 · 256K», окно 524288 / 262144), поэтому
// все поверхности сходятся с Name; assignments['chat-new'] — проверяемый id
// (USAGE.chatNew, lib/models.ts:115-116). 3) Name ≠ DisplayName: у flash
// displayName «Qwen 4 · окно 512K (AI Home)», name «Qwen 4 · 512K» — строка и
// кнопка берут Name, а не подпись.
// Чистота подписей: в подписях композера 0 символов «(»/«)» (единственная допустимая
// обёртка — «По умолчанию (…)», содержимое которой тоже чистое) и 0 вхождений
// голого id («qwen3.8»). Слово-типа строки (price) на площадке здесь не проверяется —
// вне шага.
// Мутация M1: lib/models.ts:160 (name: m.name ?? undefined → name: undefined) —
// краснеет тест «Name ≠ DisplayName»: строка и кнопка падают на эвристику подписи
// («Qwen 4 · окно 512K (AI Home)» вместо «Qwen 4 · 512K»). В фикстурах 1-2 Name
// равен DisplayName, поэтому M1 их не ловит — для этого и есть фикстура 3.
// Состояние: каталог — переменные модуля lib/models (_models, _assignments), каждая
// фикстура перечитывает каталог своим loadModels().

import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ComposerMenuGroup } from '../ComposerMenu';

const captured = vi.hoisted(() => ({
  groups: [] as ComposerMenuGroup[],
  triggerLabel: '',
}));

// Переключаемая фикстура ответа /api/models: isLocal провайдера (прод/площадка),
// различие Name и DisplayName, назначение слота «новый чат» — проверяемый id
const fixture = vi.hoisted(() => ({
  isLocal: true,
  nameDiffers: false,
  assigned: 'qwen3.8-flash-500k',
}));

// Заглушка меню: пикер собирает группы и подпись кнопки, тест читает их из пропсов
vi.mock('../ComposerMenu', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../ComposerMenu')>();
  type MenuProps = Parameters<typeof orig.ComposerMenu>[0];
  return {
    ...orig,
    ComposerMenu: (props: MenuProps) => {
      captured.groups = props.groups ?? [];
      captured.triggerLabel = props.triggerLabel ?? '';
      return null;
    },
  };
});

vi.mock('../../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/api')>();
  const caps = (displayName: string) => ({
    displayName, costTier: 'free', available: true, supportsPlanMode: false,
    supportsCompact: true, supportsMcp: true, supportsEffort: false, supportsPermissionModes: true,
    supportsImages: false, supportsAgents: true,
  });
  return {
    ...orig,
    api: {
      ...orig.api,
      models: {
        ...orig.api.models,
        list: async () => ({
          models: [
            // Запись '' из каталога — без неё пункт «По умолчанию» не рисуется
            // (ComposerModelPicker.tsx: defaultVisible требует !m.value)
            { value: 'default', displayName: 'По умолчанию', provider: 'claude' },
            // Реальные id провайдера local-qwen. Name записей — как в конфиге каталога
            // (appsettings: «Qwen 4 · …»); в фикстуре 3 displayName flash отличается
            {
              value: 'qwen3.8-flash-500k',
              displayName: fixture.nameDiffers ? 'Qwen 4 · окно 512K (AI Home)' : 'Qwen 4 · 512K',
              name: 'Qwen 4 · 512K',
              provider: 'local-qwen',
              description: 'Локальный движок, долгие беседы',
              contextWindow: 524_288,
            },
            {
              value: 'qwen3.8-27b',
              displayName: 'Qwen 4 · 256K',
              name: 'Qwen 4 · 256K',
              provider: 'local-qwen',
              description: 'Локальный движок, узкий состав',
              contextWindow: 262_144,
            },
          ],
          // Ключ 'chat-new' = USAGE.chatNew (lib/models.ts:115-116) — USAGE сюда ещё не
          // импортирован; назначение слота — id, который проверяет текущий тест
          assignments: { 'chat-new': fixture.assigned },
          providers: {
            claude: { provider: 'claude', ...caps('Claude') },
            // Прод: isLocal: true (своя группа «Локальные»); площадка: поля isLocal нет
            'local-qwen': {
              provider: 'local-qwen',
              ...caps('Локальный Qwen'),
              ...(fixture.isLocal ? { isLocal: true } : {}),
            },
          },
        }),
      },
    },
  };
});

const { loadModels, getModels, modelLabel, modelNameFor, defaultModelLabel, USAGE } = await import('../../lib/models');
const { ComposerModelPicker } = await import('../ComposerModelPicker');

// Реальные id и имена записей каталога; бейдж — двоичное окно (524288 → «512K»,
// 262144 → «256K», ModelPicker.tsx: formatWindow)
const VARIANTS = [
  { id: 'qwen3.8-flash-500k', name: 'Qwen 4 · 512K', badge: '512K' },
  { id: 'qwen3.8-27b', name: 'Qwen 4 · 256K', badge: '256K' },
] as const;

const renderPicker = (value: string) => {
  renderToStaticMarkup(createElement(ComposerModelPicker, { value, onChange: () => {}, started: false }));
};

// Строка ищется во ВСЕХ группах: ключ группы зависит от фикстуры («__local» у прода,
// ключ провайдера у площадки) — имя записи от группировки не зависит
const rowOf = (value: string) => captured.groups.flatMap(g => g.items).find(i => i.value === value);

// Подпись композера без скобок и без голого id. «По умолчанию (…)» — единственная
// разрешённая обёртка: её содержимое проверяется на чистоту отдельно
const expectCleanLabel = (label: string) => {
  const wrapper = /^По умолчанию \((.+)\)$/.exec(label);
  const inner = wrapper ? wrapper[1] : label;
  expect(inner, `в подписи «${label}» остались скобки`).not.toContain('(');
  expect(inner, `в подписи «${label}» остались скобки`).not.toContain(')');
  expect(label, `подпись «${label}» просачивает голый id`).not.toContain('qwen3.8');
};

describe.each([
  ['прод: провайдер local-qwen с isLocal: true', true],
  ['площадка: провайдер local-qwen без isLocal', false],
] as Array<[string, boolean]>)('localLabels — %s', (_fixtureTitle, isLocal) => {
  it.each(VARIANTS)('$id: строка, кнопка, modelLabel, modelNameFor и «По умолчанию» — $name', async (v) => {
    fixture.isLocal = isLocal;
    fixture.nameDiffers = false;
    // Каждая фикстура — своя loadModels(): _models/_assignments — переменные модуля
    fixture.assigned = v.id;
    await loadModels();
    renderPicker(v.id);

    // 1. Строка меню: value — id, подпись — имя записи, бейдж — окно
    const row = rowOf(v.id);
    expect(row, `строки ${v.id} нет ни в одной группе`).toBeTruthy();
    expect(row!.value).toBe(v.id);
    expect(row!.label).toBe(v.name);
    expect(renderToStaticMarkup(row!.badge as React.ReactElement)).toContain(v.badge);

    // 2. Кнопка композера (triggerLabel) — то же имя
    expect(captured.triggerLabel).toBe(v.name);

    // 3. Общие подписи: modelLabel и modelNameFor по каталогу
    expect(modelLabel(v.id)).toBe(v.name);
    expect(modelNameFor(v.id, getModels())).toBe(v.name);

    // 4. «По умолчанию (…)»: функция и пункт группы — одна подпись
    const expectedDefault = `По умолчанию (${v.name})`;
    expect(defaultModelLabel(USAGE.chatNew)).toBe(expectedDefault);
    const def = captured.groups.find(g => g.key === '__default')?.items[0];
    expect(def?.label).toBe(expectedDefault);

    // 5. Чистота всех подписей композера: без скобок вне обёртки и без голого id
    for (const label of [row!.label, captured.triggerLabel, modelLabel(v.id),
      modelNameFor(v.id, getModels()), expectedDefault]) {
      expectCleanLabel(label);
    }
  });
});

describe('localLabels — Name ≠ DisplayName: строка и кнопка берут Name', () => {
  it('qwen3.8-flash-500k: строка и кнопка — «Qwen 4 · 512K», а не подпись «Qwen 4 · окно 512K (AI Home)»', async () => {
    fixture.isLocal = true;
    fixture.nameDiffers = true;
    fixture.assigned = 'qwen3.8-flash-500k';
    await loadModels();
    renderPicker('qwen3.8-flash-500k');
    const row = rowOf('qwen3.8-flash-500k');
    expect(row, 'строки qwen3.8-flash-500k нет ни в одной группе').toBeTruthy();
    expect(row!.label).toBe('Qwen 4 · 512K');
    expect(row!.label, 'строка вернула подпись вместо Name').not.toContain('AI Home');
    expect(captured.triggerLabel, 'кнопка вернула подпись вместо Name').toBe('Qwen 4 · 512K');
  });
});
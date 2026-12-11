// F1' (реестр специальностей-данных): форма персоны знает ключи каталога строками.
// Покрывает: custom-запись каталога попадает в пикер специальности и уходит в PUT
// как specialty=<ключ>; пустой слот контракта при специальности с контрактом показывает
// плейсхолдер «Наследуется от специальности».
// Окружение node: фейк-DOM (createRoot + act), save() — через императивный ref формы.
//
// Мутации, на которых краснеют кейсы:
// — specialtyOf игнорирует specialtyKey (lib/specialties.ts): пикер открывается на 'none'
//   и payload уходит 'none' вместо ключа реестра;
// — убрать плейсхолдер наследования у пустого слота контракта (PersonaForm.tsx).

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, createRef } from 'react';
import type { Persona, SpecialtyCatalogEntry } from '../../../types';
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
const { installFakeDom, mount, reactProps, uninstallFakeDom } =
  await import('../../../components/chat/__tests__/fakeDom');
const { PersonaForm } = await import('../PersonaForm');
const { ensureSpecialtiesLoaded } = await import('../../../lib/specialties');

const CUSTOM_KEY = 'localCorrectnessReviewer';
const CUSTOM_LABEL = 'Локальный ревьюер корректности';
const INHERITED_HINT = 'Наследуется от специальности';

// Каталог, как его отдаёт GET /api/specialties после B1b: встроенная роль + запись реестра
// с контрактом (custom=true).
const CATALOG: SpecialtyCatalogEntry[] = [
  { key: 'none', label: 'Без специальности', executorFamily: false, template: null },
  {
    key: 'reviewer', label: 'Ревьюер', executorFamily: false,
    template: { access: 'readOnly', tools: ['tasks'], disallowedTools: null },
  },
  {
    key: CUSTOM_KEY, label: CUSTOM_LABEL, description: 'Пилот по корректности',
    executorFamily: false, template: null, custom: true, base: 'reviewer',
    contract: {
      character: 'Ты — ревьюер корректности.',
      tone: 'сухо, по делу',
      mustDo: ['Проверяй граничные случаи'],
      mustNot: [],
      outputFormat: '',
      speechExamples: [],
      instructions: '',
    },
    promptSections: null,
  },
];

// Персона со специальностью-данными: встроенная specialty не задана, ключ — в specialtyKey.
const BASE = {
  id: 'per-1', ownerId: 'o1', name: 'Илья', role: 'Ревьюер', handle: 'ilya',
  scope: 'global', memoryEnabled: false, specialty: 'none', specialtyKey: CUSTOM_KEY,
  access: 'full', tools: null, disallowedTools: null,
} as Persona;

// Каталог грузится один раз на файл (модульный кэш lib/specialties).
let catalogReady = false;
async function ensureCatalog() {
  if (catalogReady) return;
  vi.spyOn(api.specialties, 'list').mockResolvedValue(CATALOG);
  await ensureSpecialtiesLoaded();
  catalogReady = true;
}

function installEnv() {
  installFakeDom();
  const g = globalThis as { window?: Record<string, unknown>; localStorage?: unknown; sessionStorage?: unknown };
  if (g.window) {
    g.window.history = { state: null, pushState: () => {}, replaceState: () => {} };
    g.window.addEventListener ??= () => {};
    g.window.removeEventListener ??= () => {};
  }
  g.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  g.sessionStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
}

async function mountForm() {
  installEnv();
  await ensureCatalog();
  const update = vi.spyOn(api.personas, 'update').mockResolvedValue(BASE);
  vi.spyOn(api.personas, 'avatarCaps').mockResolvedValue({ generate: false } as never);
  vi.spyOn(api.personas, 'memory').mockResolvedValue([]);
  vi.spyOn(api.personas, 'focus').mockResolvedValue(null as never);
  const ref = createRef<PersonaFormHandle>();
  const { container } = mount(createElement(PersonaForm, {
    ref, persona: BASE, projects: [], onSaved: () => {},
  }));
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  return { ref, container, update };
}

// Клик по сегменту SegmentedControl с заданной подписью (кнопка, текст = подпись).
async function clickTab(container: ReturnType<typeof mount>['container'], label: string) {
  let hit: typeof container | null = null;
  const walk = (x: typeof container) => {
    if (hit) return;
    if (x.nodeType === 1 && x.nodeName === 'BUTTON' && x.textContent === label) { hit = x; return; }
    for (const c of x.childNodes) walk(c);
  };
  walk(container);
  expect(hit, `вкладка «${label}» отрисована`).toBeTruthy();
  await act(async () => {
    (reactProps(hit!)!.onClick as () => void)();
  });
}

beforeEach(() => { vi.restoreAllMocks(); });
afterAll(uninstallFakeDom);

describe('PersonaForm — специальность-данные реестра (F1v2)', () => {
  it('custom-запись каталога есть в пикере, а сохранение шлёт specialty=ключ реестра', async () => {
    const { ref, container, update } = await mountForm();

    const option = container.querySelectorAll('option')
      .find(o => o.getAttribute('value') === CUSTOM_KEY);
    expect(option, `опция «${CUSTOM_LABEL}» в пикере специальности`).toBeTruthy();
    expect(option?.textContent).toBe(CUSTOM_LABEL);

    await act(async () => { await ref.current!.save(); });

    expect(update).toHaveBeenCalledTimes(1);
    const body = update.mock.calls[0][1] as Record<string, unknown>;
    expect(body.specialty).toBe(CUSTOM_KEY);
  });

  it('пустой слот контракта при специальности с контрактом показывает плейсхолдер наследования', async () => {
    const { container } = await mountForm();
    // Слоты контракта живут на вкладке «Промпт»: переключаем её.
    vi.spyOn(api.specialties, 'promptSectionsCatalog').mockResolvedValue({
      textLimit: 1024, sections: [], specialties: {},
    });
    await clickTab(container, 'Промпт');
    // У персоны контракт пуст, а custom-специальность задаёт «характер» и «тон» —
    // форма говорит, что значения придут от специальности (PersonaContractInheritance).
    // Плейсхолдер берём из props React: в фейк-DOM контролы держат его свойством.
    const placeholders = container.querySelectorAll('input, textarea')
      .map(n => (reactProps(n)?.placeholder as string | undefined) ?? null);
    expect(placeholders, 'плейсхолдер наследования на пустом слоте контракта')
      .toContain(INHERITED_HINT);
  });
});

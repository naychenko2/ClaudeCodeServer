// Студия специальностей: витрина списка (поиск, фильтр «Свои», без ключа
// «Не задана»), визитка с фактами, камера аватара — только админу; мобильная
// ветка: список → визитка с «Назад». Окружение node: fakeDom (createRoot+act).
// Контент редактора аватара — портал Modal в document.body: его ищем от body;
// root-ы размонтируются в afterEach (порталы не копятся между тестами).
//
// Мутации, на которых краснеют кейсы:
// — HIDDEN_KEYS не скрывает «Не задана» → кейс каталога падает;
// — фильтр/поиск игнорируются → кейсы фильтрации падают;
// — камера рисуется не-админу → кейс прав падает (и это дыра, не косметика);
// — мобильная ветка без «Назад» → кейс мобильной раскладки падает.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';

const { uiRef } = vi.hoisted(() => ({
  uiRef: { isMobile: false, role: 'admin' as string },
}));

vi.mock('../../../lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/breakpoints')>();
  return { ...orig, useIsMobile: () => uiRef.isMobile };
});
vi.mock('../../../lib/defaultPersona', () => ({
  useMe: () => ({ role: uiRef.role, loaded: true }),
}));
vi.mock('../../../lib/api', () => ({
  api: { specialties: { list: vi.fn() } },
}));
vi.mock('../specialtyAvatarApi', () => ({
  specialtyAvatarUrl: (k: string, f: string) => `/api/specialties/${k}/avatar?access_token=t&v=${f}`,
  specialtyAvatarOriginalUrl: (k: string) => `/api/specialties/${k}/avatar/original?access_token=t`,
  specialtyAvatarCandidateUrl: (k: string, f: string) =>
    `/api/specialties/${k}/avatar/candidate/${encodeURIComponent(f)}?access_token=t`,
  uploadSpecialtyAvatar: vi.fn(),
  recropSpecialtyAvatar: vi.fn(),
  generateSpecialtyAvatarCandidates: vi.fn(),
  selectSpecialtyAvatar: vi.fn(),
  resetSpecialtyAvatar: vi.fn(),
}));

const { installFakeDom, mount, reactProps, findNodeByAttr, uninstallFakeDom, textNodes } =
  await import('../../../components/chat/__tests__/fakeDom');
const { api } = await import('../../../lib/api');
const { SpecialtiesStudioPage } = await import('../SpecialtiesStudioPage');

// Каталог, как его отдаёт GET /api/specialties (шаг 3 добавил поле avatar):
// встроенная роль с переопределением, своя запись с базой и «Не задана» —
// последняя в витрине студии не нужна.
const LIST = [
  { key: 'none', label: 'Без специальности', executorFamily: false, template: null },
  {
    key: 'designer', label: 'Дизайнер', description: 'Делает макеты',
    executorFamily: false, template: null, icon: 'pen', color: 'blue',
    avatar: { key: 'designer', custom: true, file: 'avatar-7.jpg', hasOriginal: true },
  },
  {
    key: 'myEditor', label: 'Мой редактор', description: 'Своя запись реестра',
    executorFamily: false, template: null, custom: true, base: 'designer',
  },
];

type WalkNode = {
  nodeType: number;
  nodeName: string;
  childNodes: WalkNode[];
  getAttribute(n: string): string | null;
};

// Тело документа: порталы Modal живут здесь
function bodyRoot(): WalkNode {
  return (globalThis as unknown as { document: { body: WalkNode } }).document.body;
}

function collect(testid: string, from: WalkNode): WalkNode[] {
  const out: WalkNode[] = [];
  const walk = (x: WalkNode) => {
    if (x.nodeType === 1 && x.getAttribute('data-testid') === testid) out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(from);
  return out;
}

function rows(container: WalkNode): WalkNode[] {
  return collect('specialty-row', container);
}

function rowKey(node: WalkNode): string | null {
  return node.getAttribute('data-key');
}

// Все тексты дерева одной строкой: подпись строки «Своя · база …» в JSX
// рвётся на несколько текстовых узлов, по отдельным узлам не ищется
function allText(node: WalkNode): string {
  return textNodes(node as never).join('');
}

async function flush() {
  await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
}

async function click(node: WalkNode) {
  const props = reactProps(node as never);
  await act(async () => { (props?.onClick as () => void)?.(); });
  await flush();
}

let roots: { unmount: () => void }[] = [];

async function mountPage() {
  installFakeDom();
  const m = mount(createElement(SpecialtiesStudioPage));
  roots.push(m.root);
  await flush();
  return { container: m.container as unknown as WalkNode };
}

beforeEach(() => {
  uiRef.isMobile = false;
  uiRef.role = 'admin';
  vi.mocked(api.specialties.list).mockReset();
});
afterEach(() => {
  // Размонтируем: порталы редактора (document.body) не видны следующему тесту
  for (const r of roots) act(() => { r.unmount(); });
  roots = [];
  uninstallFakeDom();
});

describe('SpecialtiesStudioPage · каталог', () => {
  it('список: встроенные и свои, без «Не задана»', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    const keys = rows(container).map(rowKey);
    expect(keys).toEqual(['designer', 'myEditor']);
  });

  it('поиск по подписи срезает список; пустая выдача — empty-state', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    // Внутренний input TextField берёт значение из события: e.target.value
    const search = allInputs(container).find(i => i.getAttribute('aria-label') === 'Найти специальность');
    expect(search).toBeDefined();
    const typeQuery = async (v: string) => {
      await act(async () => {
        (reactProps(search as never)?.onChange as (e: { target: { value: string } }) => void)({ target: { value: v } });
      });
    };
    await typeQuery('редактор');
    expect(rows(container).map(rowKey)).toEqual(['myEditor']);
    await typeQuery('нет такой');
    expect(rows(container)).toHaveLength(0);
    expect(allText(container)).toContain('Ничего не найдено');
  });

  it('фильтр «Свои» оставляет только записи реестра; своя строка помечена базой', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    await click(collect('studio-filter-custom', container)[0]);
    expect(rows(container).map(rowKey)).toEqual(['myEditor']);
    expect(allText(container)).toContain('Своя · база «Дизайнер»');
    await click(collect('studio-filter-all', container)[0]);
    expect(rows(container)).toHaveLength(2);
  });

  it('ошибка загрузки: empty-state с текстом ошибки', async () => {
    vi.mocked(api.specialties.list).mockRejectedValue(new Error('Сервер недоступен'));
    const { container } = await mountPage();
    expect(allText(container)).toContain('Сервер недоступен');
  });
});

describe('SpecialtiesStudioPage · визитка и права', () => {
  it('выбор строки открывает карточку: подпись, описание, факты, ?v= у лица', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    await click(rows(container).find(r => rowKey(r) === 'designer')!);
    expect(allText(container)).toContain('Дизайнер');
    expect(allText(container)).toContain('Делает макеты');
    // Переопределение из каталога: лицо по ?v=avatar-7.jpg и факт «Своя»
    expect(imgSrcs(container).some(s => s.includes('v=avatar-7.jpg'))).toBe(true);
    expect(allText(container)).toContain('Своя (админ-переопределение)');
  });

  it('админ видит камеру и кнопку «Изменить картинку»; не-админу — ни того, ни другого', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    await click(rows(container).find(r => rowKey(r) === 'designer')!);
    expect(findNodeByAttr(container as never, 'data-testid', 'avatar-camera')).not.toBeNull();
    expect(findNodeByAttr(container as never, 'data-testid', 'avatar-edit-button')).not.toBeNull();

    uiRef.role = 'user';
    const second = await mountPage();
    await click(rows(second.container).find(r => rowKey(r) === 'designer')!);
    expect(findNodeByAttr(second.container as never, 'data-testid', 'avatar-camera')).toBeNull();
    expect(findNodeByAttr(second.container as never, 'data-testid', 'avatar-edit-button')).toBeNull();
  });

  it('камера админа открывает редактор аватара', async () => {
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    await click(rows(container).find(r => rowKey(r) === 'designer')!);
    await click(collect('avatar-camera', container)[0]);
    // Контент редактора — портал Modal: ищем от document.body
    const body = bodyRoot();
    expect(findNodeByAttr(body as never, 'data-testid', 'avatar-upload')).not.toBeNull();
    expect(findNodeByAttr(body as never, 'data-testid', 'avatar-reset')).not.toBeNull();
    expect(allText(body)).toContain('Текущий вариант');
  });
});

describe('SpecialtiesStudioPage · мобильная раскладка', () => {
  it('≤600px: сначала только список; по тапу — визитка с «Назад»', async () => {
    uiRef.isMobile = true;
    vi.mocked(api.specialties.list).mockResolvedValue(LIST as never);
    const { container } = await mountPage();
    expect(rows(container).length).toBe(2);
    // До выбора карточки нет — визитка не отрисована
    expect(findNodeByAttr(container as never, 'aria-label', 'Карточка специальности')).toBeNull();
    await click(rows(container).find(r => rowKey(r) === 'designer')!);
    const back = findNodeByAttr(container as never, 'data-testid', 'studio-back');
    expect(back).not.toBeNull();
    expect(allText(container)).toContain('Дизайнер');
    // «Назад» возвращает к каталогу
    await click(back!);
    expect(findNodeByAttr(container as never, 'aria-label', 'Карточка специальности')).toBeNull();
    expect(rows(container).length).toBe(2);
  });
});

// Все input-узлы поддерева (поле поиска ищется по aria-label)
function allInputs(from: WalkNode): WalkNode[] {
  const out: WalkNode[] = [];
  const walk = (x: WalkNode) => {
    if (x.nodeType === 1 && x.nodeName === 'INPUT') out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(from);
  return out;
}

// Все src картинок поддерева
function imgSrcs(from: WalkNode): string[] {
  return collectImages(from).map(i => i.getAttribute('src') ?? '');
}

function collectImages(from: WalkNode): WalkNode[] {
  const out: WalkNode[] = [];
  const walk = (x: WalkNode) => {
    if (x.nodeType === 1 && x.nodeName === 'IMG') out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(from);
  return out;
}
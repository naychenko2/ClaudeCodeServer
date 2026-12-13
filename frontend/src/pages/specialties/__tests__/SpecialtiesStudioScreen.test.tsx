// Экран хаба «Специальности» (SpecialtiesStudioScreen): витрина — студия
// (SpecialtiesStudioPage), под-адреса настройки и создания (.../{key}/edit,
// /new) — старые формы (SpecialtiesPage). Выбор строки обновляет адрес.
// Окружение node: фейк-DOM, обе страницы застаблены пропсами.
//
// Мутации, на которых кейсы краснеют:
// — экран рендерит студию вместо старых форм на .../edit или /new;
// — диплинк #/specialties/{key} не доходит до студии (профиль не открывается);
// — выбор строки не обновляет адрес («назад» не вернётся к прежней роли).
import { act, createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  navPush: vi.fn(),
  hashTarget: null as {
    screen: string; specialtyKey?: string; specialtyEdit?: boolean; specialtyCreate?: boolean;
  } | null,
}));

vi.mock('../../../lib/nav', () => ({
  navPush: (s: unknown) => m.navPush(s),
  parseHash: () => m.hashTarget,
}));
vi.mock('../SpecialtiesStudioPage', () => ({
  SpecialtiesStudioPage: (props: Record<string, unknown>) => createElement('div', {
    'data-studio': 'specialties',
    'data-key': (props.initialKey as string | null) ?? '',
  },
    createElement('button', {
      'data-testid': 'pick-row',
      onClick: () => (props.onSelectKey as ((k: string) => void) | undefined)?.('designer'),
    }),
    // Вход в общую правку роли (вердикт 2b2205d7, п.2): экран передаёт хосту
    // onEditRole — кнопка зовёт именно его
    props.onEditRole
      ? createElement('button', {
        'data-testid': 'edit-role',
        onClick: () => (props.onEditRole as (k: string) => void)('designer'),
      })
      : null,
    // Вход в создание специальности (остаток 3e17a8a0, возврат QA-2): экран
    // передаёт хосту onCreateSpecialty — кнопка зовёт именно его
    props.onCreateSpecialty
      ? createElement('button', {
        'data-testid': 'create-specialty',
        onClick: () => (props.onCreateSpecialty as () => void)(),
      })
      : null,
  ),
}));
vi.mock('../../../features/personas/SpecialtiesPage', () => ({
  SpecialtiesPage: () => createElement('div', { 'data-legacy': 'specialties' }),
}));
vi.mock('../../../components/HubHeader', () => ({
  HubHeader: () => createElement('div', { 'data-hub': 'specialties' }),
}));
vi.mock('../../../components/ui/PageCanvas', () => ({
  PageCanvas: (props: { children?: unknown }) => createElement('div', null, props.children),
}));

const { installFakeDom, uninstallFakeDom, mount, findNodeByAttr, reactProps } =
  await import('../../../components/chat/__tests__/fakeDom');
const { SpecialtiesStudioScreen } = await import('../SpecialtiesStudioScreen');

let root: { unmount: () => void } | null = null;

function render(hash: typeof m.hashTarget = null) {
  m.hashTarget = hash;
  let container!: ReturnType<typeof mount>['container'];
  act(() => {
    const r = mount(createElement(SpecialtiesStudioScreen, {
      auth: {} as never, onLogout: () => {}, onHubTab: () => {},
    }));
    root = r.root as unknown as { unmount: () => void };
    container = r.container;
  });
  return container;
}

const click = (node: { getAttribute: (n: string) => string | null } | null) => {
  const props = node ? reactProps(node as never) : null;
  const onClick = props?.onClick as (() => void) | undefined;
  if (!onClick) throw new Error('у узла нет onClick');
  act(() => { onClick(); });
};

describe('экран хаба «Специальности»', () => {
  beforeAll(() => { installFakeDom(); });
  afterAll(() => { uninstallFakeDom(); });
  beforeEach(() => { m.navPush.mockReset(); });
  afterEach(() => { root?.unmount(); root = null; });

  it('#/specialties — витрина студии под шапкой хаба', () => {
    const container = render({ screen: 'specialties' });
    expect(findNodeByAttr(container, 'data-hub', 'specialties'), 'шапка хаба на месте').toBeTruthy();
    expect(findNodeByAttr(container, 'data-studio', 'specialties'), 'студия вместо старой витрины').toBeTruthy();
    expect(findNodeByAttr(container, 'data-legacy', 'specialties'), 'старая страница не смонтирована').toBe(null);
  });

  it('диплинк #/specialties/{key} открывает профиль роли в студии', () => {
    const container = render({ screen: 'specialties', specialtyKey: 'designer' });
    expect(findNodeByAttr(container, 'data-studio', 'specialties')?.getAttribute('data-key'))
      .toBe('designer');
  });

  it('выбор строки обновляет адрес: «назад» вернётся к прежней роли', () => {
    const container = render({ screen: 'specialties' });
    click(findNodeByAttr(container, 'data-testid', 'pick-row'));
    expect(m.navPush).toHaveBeenCalledWith({ screen: 'specialties', specialty: 'designer' });
  });

  // Вердикт 2b2205d7, п.2: у карточки роли есть вход в ОБЩУЮ правку — студия
  // зовёт хост, хост пишет адрес .../edit и включает старую форму; адрес не умирает
  it('кнопка «Редактировать роль» включает старую форму с адресом .../edit', () => {
    const container = render({ screen: 'specialties', specialtyKey: 'designer' });
    m.navPush.mockReset();
    click(findNodeByAttr(container, 'data-testid', 'edit-role'));
    expect(m.navPush).toHaveBeenCalledWith(
      { screen: 'specialties', specialty: 'designer', specialtyEdit: true },
    );
    expect(findNodeByAttr(container, 'data-legacy', 'specialties'), 'форма не включилась').toBeTruthy();
    expect(findNodeByAttr(container, 'data-studio', 'specialties'), 'студия не ушла').toBe(null);
  });

  // Остаток 3e17a8a0 (возврат QA-2, п.2): в студии не было входа в создание —
  // регрессия против мастера (витрина SpecialtyListView несла кнопку onCreate).
  // Экран зовёт хост: адрес #/specialties/new и старая форма создания
  it('кнопка создания включает старую форму с адресом #/specialties/new', () => {
    const container = render({ screen: 'specialties' });
    m.navPush.mockReset();
    click(findNodeByAttr(container, 'data-testid', 'create-specialty'));
    expect(m.navPush).toHaveBeenCalledWith({ screen: 'specialties', specialtyCreate: true });
    expect(findNodeByAttr(container, 'data-legacy', 'specialties'), 'форма создания не включилась').toBeTruthy();
    expect(findNodeByAttr(container, 'data-studio', 'specialties'), 'студия не ушла').toBe(null);
  });

  it('#/specialties/{key}/edit остаётся на старой форме настройки', () => {
    const container = render({ screen: 'specialties', specialtyKey: 'designer', specialtyEdit: true });
    expect(findNodeByAttr(container, 'data-legacy', 'specialties'), 'форма настройки на месте').toBeTruthy();
    expect(findNodeByAttr(container, 'data-studio', 'specialties'), 'студия не подменяет форму').toBe(null);
  });

  it('#/specialties/new — создание специальности-данных на старой форме', () => {
    const container = render({ screen: 'specialties', specialtyCreate: true });
    expect(findNodeByAttr(container, 'data-legacy', 'specialties')).toBeTruthy();
    expect(findNodeByAttr(container, 'data-studio', 'specialties')).toBe(null);
  });

  it('popstate с .../edit переключает раздел на старые формы, и обратно', () => {
    const container = render({ screen: 'specialties', specialtyKey: 'designer' });
    expect(findNodeByAttr(container, 'data-studio', 'specialties')).toBeTruthy();
    act(() => {
      window.dispatchEvent({
        type: 'popstate',
        state: { screen: 'specialties', specialty: 'designer', specialtyEdit: true },
      } as unknown as Event);
    });
    expect(findNodeByAttr(container, 'data-legacy', 'specialties'), 'ушли на форму по снимку').toBeTruthy();
    act(() => {
      window.dispatchEvent({ type: 'popstate', state: { screen: 'specialties', specialty: 'coder' } } as unknown as Event);
    });
    const studio = findNodeByAttr(container, 'data-studio', 'specialties');
    expect(studio, 'вернулись в студию').toBeTruthy();
    expect(studio?.getAttribute('data-key'), 'роль из снимка открыта').toBe('coder');
  });
});
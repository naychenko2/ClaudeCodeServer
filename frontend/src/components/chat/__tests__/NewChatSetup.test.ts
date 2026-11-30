// S2d-6c-F2: пилюля «История решений» в настройках нового чата — пятое место той же
// настройки (дефект 29f45c4b). Путь: новый проектный чат делают приватным (до первого
// сообщения это можно), затем в пустом состоянии выключают «Не сохранять решения» →
// бэк отказывает 409 { code: "private_chat_dossiers" } (SessionsController.cs:126).
// Раньше catch в persist (NewChatSetup.tsx:55) молчал: тумблер не двигался без объяснения.
// Теперь — тот же текст, что в четырёх закрытых местах (общая точка разбора —
// chatFieldsErrorText, features/chat/api.ts:53; в компоненте нет второго литерала отказа); прочие
// ошибки — нейтральный текст, как у соседних контролов той же настройки
// (DossierOptOutButton.tsx:35-39, ExpiryButton.tsx:37-38). Отказ не меняет локальное
// состояние: тумблер остаётся включённым, onSessionUpdated не зовётся.
// Мутация «не разбирать код» (в NewChatSetup вместо chatFieldsErrorText — нейтральный
// литерал) → кейс 409 красный, два прогона; откат — зелёный.
import { createElement } from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project, Session } from '../../../types';
import { installFakeDom, mount, reactProps, findNodeByAttr, textNodes } from './fakeDom';

installFakeDom();

// Частичное обновление полей и выбор эндпоинта по projectId — в updateChatFields.
// chatUpdate: подменён только updateChatFields (разбор кода — НАСТОЯЩИЙ
// features/chat/api: тексты отказов живут в нём и проверяются как есть). Тип мока — реальная сигнатура
// вызова (chatUpdate.ts:38)
const updateMock = vi.hoisted(() => vi.fn<(s: Session, p: { excludeFromDossiers?: boolean | null }) => Promise<Session>>());
const toastMock = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/chatUpdate', () => ({ updateChatFields: updateMock }));
vi.mock('../../../lib/toast', () => ({ showToast: toastMock }));

import { NewChatSetup } from '../NewChatSetup';
import { OWNER_SETTINGS_DENIED } from '../../../features/projects/members/participantGate';

// Пилюля «История решений» есть только у проектного чата (личные в историю не пишутся)
const project = { id: 'p1', name: 'Проект' } as unknown as Project;
// Общий проект по роли (QA-P1G): myRole авторитетна (types/index.ts:318)
const sharedProject = (myRole: 'editor' | 'reader' | 'owner'): Project => ({ ...project, myRole }) as Project;

const chat = (over: Partial<Session> = {}): Session => ({
  id: 'c1', projectId: 'p1', mode: 'auto', status: 'active', messageCount: 0,
  createdAt: '2026-11-01T10:00:00Z', updatedAt: '2026-11-01T10:00:00Z', origin: 'manual',
  ...over,
} as Session);

// Ошибка как её бросает request() (offline.ts:1664): status и тело целиком висят на Error
const httpError = (status: number, body: { error?: string; code?: string }): Error => {
  const e = new Error(body.error ?? 'error') as Error & { status?: number; body?: unknown };
  e.status = status;
  e.body = body;
  return e;
};

// Монтаж одного экземпляра; afterEach снимает root — панель живёт внутри контейнера,
// без снятия её DOM остался бы в следующем кейсе
let current: { root: ReturnType<typeof mount>['root'] } | null = null;
// proj — проект для рендера; null — чат вне проекта (проп project не передаётся вовсе)
function render(session: Session, proj: Project | null = project) {
  const onSessionUpdated = vi.fn();
  const m = mount(createElement(NewChatSetup, {
    session,
    ...(proj === null ? {} : { project: proj }),
    onSessionUpdated,
    isMobile: false,
  }));
  current = m;
  return { ...m, onSessionUpdated };
}

// Строка настройки по её testid (с Ш8 вместо трёх пилюль — одна строка-ссылка
// chat-settings-toggle, панель открывается кликом по ней)
const rowBtn = (m: { container: ReturnType<typeof mount>['container'] }): any => {
  const b = findNodeByAttr(m.container as never, 'data-testid', 'chat-settings-toggle');
  expect(b, 'строки настройки чата нет').not.toBeNull();
  return b;
};

const openSettings = (m: { container: ReturnType<typeof mount>['container'] }) => {
  act(() => { (reactProps(rowBtn(m))!.onClick as () => void)(); });
};
const switchNode = (m: { container: ReturnType<typeof mount>['container'] }) =>
  findNodeByAttr(m.container as never, 'aria-label', 'Не сохранять решения из этого чата');

beforeEach(() => {
  updateMock.mockReset();
  toastMock.mockReset();
});
afterEach(() => {
  const c = current;
  current = null;
  if (c) act(() => { c.root.unmount(); });
});

describe('NewChatSetup: выключение opt-out в приватном чате — человек читает текст, не молчание', () => {
  // Приватный чат с уже включённым opt-out — то самое состояние из шагов дефекта:
  // его человек пытается выключить, и бэк это запрещает
  const privateChat = () => chat({ privateToUserId: 'me-1', excludeFromDossiers: true });

  it('409 private_chat_dossiers → причина и действие; тумблер остаётся включённым, без onSessionUpdated', async () => {
    const s = privateChat();
    updateMock.mockRejectedValue(httpError(409, {
      error: 'Пока чат приватный, «Не сохранять решения» нельзя выключить',
      code: 'private_chat_dossiers',
    }));
    const m = render(s);
    openSettings(m);
    const sw = switchNode(m);
    expect(sw).not.toBeNull();
    expect(sw!.getAttribute('aria-checked')).toBe('true');
    await act(async () => { (reactProps(sw as never)!.onClick as () => void)(); });
    // Запрос ушёл именно с выключением opt-out (не с включением)
    expect(updateMock).toHaveBeenCalledWith(s, { excludeFromDossiers: false });
    expect(toastMock).toHaveBeenCalledTimes(1);
    const [title, text] = toastMock.mock.calls[0] as [string, string];
    // Заголовок — подпись той пилюли, которую человек трогал
    expect(title).toBe('История решений');
    expect(text).toBe('Пока чат приватный, решения из него не сохраняются — это нельзя выключить. Сначала сделайте чат общим.');
    expect(text).not.toContain('409');
    expect(text).not.toContain('private_chat_dossiers');
    // Отказ: значение не оптимистичное — тумблер остался включённым, наверх не ушло ничего
    expect(switchNode(m)!.getAttribute('aria-checked')).toBe('true');
    expect(m.onSessionUpdated).not.toHaveBeenCalled();
  });

  it('409 с незнакомым кодом → нейтральный текст (код человеку не показывается), тумблер прежний', async () => {
    updateMock.mockRejectedValue(httpError(409, { error: 'что-то другое', code: 'other_code' }));
    const m = render(privateChat());
    openSettings(m);
    await act(async () => { (reactProps(switchNode(m) as never)!.onClick as () => void)(); });
    expect(toastMock).toHaveBeenCalledTimes(1);
    const [, text] = toastMock.mock.calls[0] as [string, string];
    expect(text).toBe('Не удалось изменить настройку чата');
    expect(switchNode(m)!.getAttribute('aria-checked')).toBe('true');
    expect(m.onSessionUpdated).not.toHaveBeenCalled();
  });

  it('ошибка без тела (сетевой сбой) → тот же нейтральный текст', async () => {
    updateMock.mockRejectedValue(new Error('сеть недоступна'));
    const m = render(privateChat());
    openSettings(m);
    await act(async () => { (reactProps(switchNode(m) as never)!.onClick as () => void)(); });
    expect(toastMock).toHaveBeenCalledTimes(1);
    const [, text] = toastMock.mock.calls[0] as [string, string];
    expect(text).toBe('Не удалось изменить настройку чата');
    expect(m.onSessionUpdated).not.toHaveBeenCalled();
  });

  it('успех (общий чат): ответ бэка уходит наверх, тоста нет', async () => {
    const s = chat({ excludeFromDossiers: true });
    const updated = { ...s, excludeFromDossiers: false } as Session;
    updateMock.mockResolvedValue(updated);
    const m = render(s);
    openSettings(m);
    await act(async () => { (reactProps(switchNode(m) as never)!.onClick as () => void)(); });
    expect(updateMock).toHaveBeenCalledWith(s, { excludeFromDossiers: false });
    expect(m.onSessionUpdated).toHaveBeenCalledWith(updated);
    expect(toastMock).not.toHaveBeenCalled();
  });
});

// QA-P1G (находка Глеба на дельта-ревью QA-P1F): «Время жизни» и «История решений» в
// пустом чате гейтятся по роли: редактор/читатель общего проекта получают 403 owner_settings
// (бэковый OwnerSettingsGate). С Ш8 (находка 1.1 п.1: ряд пилюль свёрнут в одну строку)
// тот же держится граница, но в другой форме: строка активна (она ведёт к панели), а
// недоступные настройки в панели показаны причиной вместо контролов — поля не уходят на
// PUT вовсе. Владелец, обычный проект (без myRole) и чат вне проекта — как раньше; «Теги»
// вне owner-гейта (в PUT редактору открыты name/tags, participantGate.ts:69). Приватный
// переключатель — отдельная дверь автора, не трогается.
// Мутация «настройки не гейтятся» (в NewChatSetup settingsDenied = null) → оба ролевых
// кейса красные: вместо причины в панели открывается ExpiryPicker/тумблер; откат — зелёный.
describe('NewChatSetup: участник общего проекта (QA-P1G)', () => {
  const click = (b: any): void => { act(() => { (reactProps(b as never)!.onClick as () => void)(); }); };

  for (const role of ['editor', 'reader'] as const) {
    it(`${role}: в панели — причина вместо контролов владельца; поле не шлётся`, () => {
      const m = render(chat(), sharedProject(role));
      const row = rowBtn(m);
      // Строка активна: она ведёт к панели (сама ничего не меняет)
      expect(row.getAttribute('disabled'), 'строка настройки выключена').toBeNull();
      click(row);
      const text = textNodes(m.container).join('');
      // Причина — видимым текстом в секции (title на 360 не читается, тот же приём,
      // что у выключенного селектора собеседника)
      expect(text, 'причины отказа настроек владельца нет').toContain(OWNER_SETTINGS_DENIED);
      // «недоступна» проверяется поведением: контролов нет — поле не уходит на PUT
      expect(text, 'участнику открылся выбор срока').not.toContain('Временный чат удалится сам');
      expect(switchNode(m), 'участнику открылся тумблер opt-out').toBeNull();
      expect(updateMock).not.toHaveBeenCalled();
      expect(m.onSessionUpdated).not.toHaveBeenCalled();
    });
  }

  it('редактору «Теги» можно (в PUT открыты name/tags) — тело тегов открыто', () => {
    const m = render(chat(), sharedProject('editor'));
    click(rowBtn(m));
    expect(textNodes(m.container).join(''), 'теги закрыты редактору').toContain('Тегов пока нет');
  });

  it('владельцу (myRole: owner) — без причины, панель открывается и работает как раньше', async () => {
    const s = chat({ excludeFromDossiers: true });
    const updated = { ...s, excludeFromDossiers: false } as Session;
    updateMock.mockResolvedValue(updated);
    const m = render(s, sharedProject('owner'));
    const row = rowBtn(m);
    expect(row.getAttribute('disabled'), 'строка настройки выключена владельцу').toBeNull();
    click(row);
    const text = textNodes(m.container).join('');
    expect(text, 'причина там, где её быть не должно').not.toContain(OWNER_SETTINGS_DENIED);
    expect(text, 'выбор срока не открылся').toContain('Временный чат удалится сам');
    await act(async () => { (reactProps(switchNode(m) as never)!.onClick as () => void)(); });
    expect(updateMock).toHaveBeenCalledWith(s, { excludeFromDossiers: false });
    expect(m.onSessionUpdated).toHaveBeenCalledWith(updated);
  });

  it('обычный проект (без myRole) — все три настройки открыты, причины нет', () => {
    const m = render(chat());
    click(rowBtn(m));
    const text = textNodes(m.container).join('');
    expect(text, 'выбор срока не открылся').toContain('Временный чат удалится сам');
    expect(switchNode(m), 'тумблер opt-out не отренился').not.toBeNull();
    expect(text, 'теги не открылись').toContain('Тегов пока нет');
    expect(text, 'гейт там, где его быть не должно').not.toContain(OWNER_SETTINGS_DENIED);
  });

  it('чат вне проекта — строка и панель только про срок; «История решений» и «Теги» не показываются', () => {
    const m = render(chat(), null);
    const collapsed = textNodes(m.container).join('');
    expect(collapsed, 'срока в строке нет').toContain('Время жизни:');
    expect(collapsed, '«История решений» показана чату вне проекта').not.toContain('История решений:');
    expect(collapsed, '«Теги» показаны чату вне проекта').not.toContain('Теги:');
    click(rowBtn(m));
    const text = textNodes(m.container).join('');
    expect(text, 'выбор срока не открылся').toContain('Временный чат удалится сам');
    expect(switchNode(m), 'тумблер opt-out появился').toBeNull();
    expect(text, 'теги появились').not.toContain('Тегов пока нет');
  });
});

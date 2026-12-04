// F1-фронт, п.3 (вердикт 5afa1462): подтверждение из полосы идёт ВЕРСИЕЙ плана —
// updatedAt из ответа reminder. Раньше close-period шёл без версии: устаревшая полоса
// записывала вслепую поверх чужой правки. С версией сервер отвечает 409 plan_conflict,
// человек читает маппер (§4), диалог остаётся открытым, данные не изменились.
//
// Пара non-vacuous: вторым тестом — успех (та же версия, диалог закрыт, тост есть).
// Без него «диалог открыт» проходил бы и при сломанном потоке подтверждения вовсе.
//
// С W2-Ф3 (вердикт F2 §1) тело — обе версии: updatedAt плана и modelVersion настройки из
// строки reminder (W2-Ф1). Без версии настройки close-period при выбранной модели даёт
// 409 billing_conflict — подтверждение из полосы ломалось целиком.

// Мутация этого прогона (вывод — в отчёт задачи):
// (1) убрать modelUpdatedAt из тела closePeriod в PaymentReminderBar
//     → оба теста краснеют: версия настройки не уходит.

import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  findNodeByAttr, installFakeDom, mount, reactProps, textNodes, uninstallFakeDom,
} from '../../../components/chat/__tests__/fakeDom';

const { reminder, closePeriod, showToast } = vi.hoisted(() => ({
  reminder: vi.fn(), closePeriod: vi.fn(), showToast: vi.fn(),
}));

// Клиент планов — под контролем: полоса зовёт reminder (опрос) и closePeriod (подтверждение)
vi.mock('../../spend/api', () => ({
  __esModule: true,
  spendApi: { plans: { reminder: () => reminder(), closePeriod } },
}));
// Тост — по вызову, а не по DOM (тот же приём, что planClosePeriodToast.test.ts)
vi.mock('../../../lib/toast', () => ({ __esModule: true, showToast }));

import { PaymentReminderBar } from '../PaymentReminderBar';
import type { PlansResponse, ReminderDue, ReminderResponse } from '../../spend/types';

type Node = ReturnType<typeof mount>['container'];

// Обе версии строки reminder — их полоса обязана отнести в close-period (вердикт F2 §1):
// версия плана и версия настройки оплаты (её в старом лёгком срезе не было — W2-Ф1)
const REMINDER_UPDATED_AT = '2026-12-01T00:00:00Z';
const REMINDER_MODEL_VERSION = '2026-11-20T00:00:00Z';

const dueRow: ReminderDue = {
  kind: 'provider', key: 'deepseek', displayName: 'DeepSeek',
  nextPaymentDate: '2026-12-04', period: 'month', autoRenew: true,
  amount: 100, currency: 'USD', daysUntil: 1, updatedAt: REMINDER_UPDATED_AT,
  modelVersion: REMINDER_MODEL_VERSION,
};
const reminderResp = (): ReminderResponse => ({
  asOf: '2026-12-03T12:00:00Z', today: '2026-12-03', due: [dueRow], totalDue: 1, hasMore: false,
});
// Ответ close-period без плана (план снят) — тост без даты; для проверки достаточно самого успеха
const sliceAfterClose = (): PlansResponse => ({ analyticsAvailable: true, plans: [], candidates: [] });

const body = () => (globalThis as { document: { body: Node } }).document.body;

// Кнопка по точному тексту от заданного корня: полоса рендерится в контейнере (не портал),
// диалог — портал в body. Точное совпадение нужно, чтобы «Оплачено» не взяло кнопку
// «Оплачено — новый период» из самой полосы
function clickByLabel(root: Node, label: string): void {
  let btn: Node | null = null;
  const walk = (x: Node) => {
    if (btn) return;
    if (x.nodeType === 3 && x.nodeValue?.trim() === label) {
      for (let n: Node | null = x.parentElement; n; n = n.parentElement) {
        if (n.nodeName === 'BUTTON') { btn = n; break; }
      }
      return;
    }
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  if (!btn) throw new Error(`кнопка «${label}» не найдена`);
  const props = reactProps(btn) as { onClick?: (e: unknown) => void };
  act(() => { props.onClick!(undefined); });
}

const joined = (n: Node): string => textNodes(n).map(t => t.trim()).filter(Boolean).join(' ');
const bodyText = (): string => textNodes(body()).map(t => t.trim()).filter(Boolean).join(' ');

async function settle(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await act(async () => { await Promise.resolve(); });
}

const roots: { unmount: () => void }[] = [];
// Десктопная раскладка (1280): широкая подпись кнопки — как в paymentReminderRoleGate.test.ts
function mountBar(): Node {
  installFakeDom();
  (globalThis as { window: { innerWidth?: number } }).window.innerWidth = 1280;
  const { root, container } = mount(createElement(PaymentReminderBar));
  roots.push(root);
  return container;
}

// Полоса на «Оплата завтра» → «Оплачено — новый период» → диалог «Отметить оплату?» открыт
async function openConfirm(c: Node): Promise<void> {
  await settle();
  expect(joined(c)).toContain('Оплата завтра'); // фаза «до»: полоса на живом ответе
  clickByLabel(c, 'Оплачено — новый период'); // кнопка полосы — в контейнере, не в body
  await settle();
  expect(bodyText()).toContain('Отметить оплату?');
}

beforeEach(() => {
  reminder.mockReset();
  closePeriod.mockReset();
  showToast.mockReset();
  reminder.mockResolvedValue(reminderResp());
});

afterEach(() => {
  for (const r of roots.splice(0)) void r.unmount();
  uninstallFakeDom();
});

describe('подтверждение из полосы: версия плана и конфликт (F1-фронт п.3)', () => {
  it('устаревшая версия: 409 plan_conflict → диалог открыт с человеческим текстом, данные не изменились', async () => {
    const c = mountBar();
    await openConfirm(c);

    closePeriod.mockRejectedValue(Object.assign(new Error('conflict'), { status: 409, body: { error: 'plan_conflict' } }));
    clickByLabel(body(), 'Оплачено'); // кнопка диалога — портал в body
    await settle();

    // Версия — из ответа reminder, не пустая (иначе сервер не увидел бы устаревание)
    expect(closePeriod).toHaveBeenCalledTimes(1);
    expect(closePeriod.mock.calls[0]).toEqual(['provider', 'deepseek',
      { updatedAt: REMINDER_UPDATED_AT, modelUpdatedAt: REMINDER_MODEL_VERSION }]);

    // Диалог открыт и говорит по-человечески (маппер §4), а не машинным кодом
    expect(bodyText(), 'конфликт закрыл диалог').toContain('Отметить оплату?');
    expect(bodyText()).toContain('Не удалось отметить оплату: данные изменились — перечитайте планы');
    expect(bodyText()).not.toContain('plan_conflict');

    // Данные не изменились: полоса на прежнем показе, тоста об успехе нет, перечита нет
    expect(joined(c)).toContain('Оплата завтра');
    expect(findNodeByAttr(c, 'data-testid', 'payment-reminder')).not.toBeNull();
    expect(showToast).not.toHaveBeenCalled();
    expect(reminder).toHaveBeenCalledTimes(1);
  });

  it('успех с той же версией: диалог закрыт, тост есть (пара к конфликту: «диалог открыт» не вакуум)', async () => {
    const c = mountBar();
    await openConfirm(c);

    closePeriod.mockResolvedValue(sliceAfterClose());
    clickByLabel(body(), 'Оплачено');
    await settle();

    expect(closePeriod.mock.calls[0]).toEqual(['provider', 'deepseek',
      { updatedAt: REMINDER_UPDATED_AT, modelUpdatedAt: REMINDER_MODEL_VERSION }]);
    expect(bodyText(), 'успех оставил диалог открытым').not.toContain('Отметить оплату?');
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0][0]).toBe('Оплата отмечена');
  });
});

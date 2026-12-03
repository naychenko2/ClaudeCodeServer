// К2-rework3 (дефект 05bf1231, вердикт QA 41a8e24e): «Оплачено — новый период» из диалога
// плана не должен отрабатывать молча — тост тот же, что у полосы подтверждения:
// «Оплата отмечена. Следующая — <дата из ответа close-period>» (макет spend-payment-reminder.md §5).
//
// Путь реальный: диалог существующего плана → «Оплачено — новый период» → «Оплачено» в
// подтверждении → close-period отвечен → showToast с серверной датой.
//
// Мутации этого прогона (вывод — в отчёт задачи):
// (1) убрать showToast в PlanEditorDialog.run('close') → «тост после успешного close» красный;
// (2) взять дату из поля формы вместо ответа сервера → «дата — авторитетная из ответа»
//     красный: в фикстуре серверная дата (2027-02-04) отличается и от поля формы
//     (2026-12-15), и от клиентского сдвига на период (2027-01-15).

import { act, createElement } from 'react';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import {
  installFakeDom, uninstallFakeDom, mount, textNodes, reactProps,
} from '../../../components/chat/__tests__/fakeDom';

const { closePeriod, showToast } = vi.hoisted(() => ({ closePeriod: vi.fn(), showToast: vi.fn() }));

// Клиент планов — один метод под контролем: диалог зовёт его и больше ничего сетевого
vi.mock('../../spend/api', () => ({
  __esModule: true,
  spendApi: { plans: { save: vi.fn(), closePeriod, remove: vi.fn() } },
}));
// Тост — по вызову, а не по DOM: NotificationToasts слушает событие window, его здесь нет
vi.mock('../../../lib/toast', () => ({ __esModule: true, showToast }));

import { PlanEditorDialog } from '../PlanEditorDialog';
import type { PlanForecastDto, PlansResponse } from '../../spend/types';

type Node = ReturnType<typeof mount>['container'];

// План с датой 15 декабря: сервер после close-period отдаёт 4 февраля — она НЕ совпадает
// ни с полем формы, ни с клиентским сдвигом на месяц (15 января): тост обязан взять серверную
const plan: PlanForecastDto = {
  kind: 'provider', key: 'glm', displayName: 'GLM', hasPlan: true,
  unit: 'money', currency: 'USD', amount: 100, period: 'month',
  nextPaymentDate: '2026-12-15', limit: 500, autoRenew: true,
  remaining: 40, remainingAsOf: '2026-12-01', rateDays: 7, avgDays: 7,
  updatedAt: '2026-12-01T00:00:00Z',
};
const sliceAfterClose = (nextPaymentDate: string | null): PlansResponse => ({
  analyticsAvailable: true, plans: [{ ...plan, nextPaymentDate }], candidates: [],
});

const body = () => (globalThis as { document: { body: Node } }).document.body;

// Кнопка по точному тексту подписи: диалог и его подтверждение — порталы в document.body,
// поэтому поиск от body. Точное совпадение нужно, чтобы «Оплачено» не взяло кнопку
// «Оплачено — новый период» из футера самого диалога.
function clickByLabel(label: string): void {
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
  walk(body());
  const props = reactProps(btn!) as { onClick?: (e: unknown) => void };
  act(() => { props.onClick!(undefined); });
}

const visibleText = (): string => textNodes(body()).map(t => t.trim()).filter(Boolean).join(' ');

async function settle(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await act(async () => { await Promise.resolve(); });
}

const roots: { unmount: () => void }[] = [];
function openEditor(): void {
  installFakeDom();
  const { root } = mount(createElement(PlanEditorDialog, {
    open: { scope: 'provider', kind: 'provider', key: 'glm' },
    candidates: [],
    existing: [plan],
    today: new Date(2026, 11, 3),
    onClose: () => {},
    onApplied: () => {},
    onForbidden: () => {},
    onConflict: () => {},
  }));
  roots.push(root);
}

// До тоста: диалог открыт, подтверждение закрытого периода подтверждено, ответ сервера отдан
async function confirmClosePeriod(answer: PlansResponse): Promise<void> {
  openEditor();
  await settle();
  expect(visibleText()).toContain('Оплачено — новый период');
  clickByLabel('Оплачено — новый период');
  await settle();
  expect(visibleText()).toContain('Текущий период будет закрыт');
  closePeriod.mockResolvedValue(answer);
  clickByLabel('Оплачено');
  await settle();
}

beforeAll(() => installFakeDom());
beforeEach(() => { closePeriod.mockReset(); showToast.mockReset(); });
afterEach(() => { for (const r of roots.splice(0)) r.unmount(); });
afterAll(() => uninstallFakeDom());

describe('диалог плана: тост после «Оплачено — новый период» (дефект 05bf1231)', () => {
  it('успешный close-period пишет тост «Оплата отмечена» — тот же текст, что у полосы', async () => {
    await confirmClosePeriod(sliceAfterClose('2027-02-04'));

    expect(closePeriod).toHaveBeenCalledTimes(1);
    expect(closePeriod.mock.calls[0].slice(0, 2)).toEqual(['provider', 'glm']);
    expect(showToast).toHaveBeenCalledTimes(1);
    const [title, text, kind] = showToast.mock.calls[0] as [string, string, string];
    expect(title).toBe('Оплата отмечена');
    expect(text).toBe('Следующая — 4 февраля 2027.');
    expect(kind).toBe('success');
  });

  it('дата — из ответа close-period, не из поля формы и не из клиентского сдвига', async () => {
    await confirmClosePeriod(sliceAfterClose('2027-02-04'));
    const [, text] = showToast.mock.calls[0] as [string, string];
    expect(text).not.toContain('15 декабря'); // поле формы как было
    expect(text).not.toContain('15 января'); // клиентский nextPeriodDate
  });

  it('плана в ответе нет — тост без выдуманной даты (тот же исход, что в полосе)', async () => {
    await confirmClosePeriod({ analyticsAvailable: true, plans: [], candidates: [] });
    expect(showToast).toHaveBeenCalledTimes(1);
    const [title, text] = showToast.mock.calls[0] as [string, string];
    expect(title).toBe('Оплата отмечена');
    expect(text).toBe('Следующая дата — в планах провайдеров.');
  });

  it('ошибка close-period — тоста нет: диалог не выдаёт успех, которого не случилось', async () => {
    openEditor();
    await settle();
    clickByLabel('Оплачено — новый период');
    await settle();
    closePeriod.mockRejectedValue(Object.assign(new Error('plan_not_found'), { status: 404, body: { error: 'plan_not_found' } }));
    clickByLabel('Оплачено');
    await settle();
    expect(showToast).not.toHaveBeenCalled();
  });
});

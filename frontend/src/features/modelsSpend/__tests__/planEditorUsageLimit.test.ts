// W2-Ф2 (пункт 2 финала a606b2ae): редактор показывает сохранённый лимит активного режима.
// Контракт 6292a9155: ответ несёт два условия — limit (лимит за периода, условие подписки)
// и usageLimit (лимит режима «по расходу»). Форма расхода читает только usageLimit:
// подписочный 500 не подставляется в расход, при пустом usageLimit — пустой выбор.
// Форма подписки — только limit. Тело save прежнего формата (одно поле limit), но несёт
// своё значение: после открытия расходной формы без правки — usageLimit.
//
// Ф4: проверка перенесена в единый диалог настройки ProviderPaymentDialog — форма
// расхода показывает сохранённый лимит активного режима (контракт 6292a9155: ответ
// несёт два условия — limit за периода и usageLimit расхода; форма расхода читает
// только usageLimit, при пустом usageLimit — пустой выбор).
//
// Мутации этого прогона (вывод — в отчёт задачи):
// (1) в префолите ProviderPaymentDialog вернуть fmtNum(editing?.limit) для любой
//     модели → «расходная форма показывает свой лимит» и «тело сохранения» краснеют:
//     в расход уехал бы 500 вместо 80;
// (2) в initialUsageSource (plans.ts) вернуть row.limit вместо row.usageLimit →
//     «при пустом usageLimit нет подстановки» красный: источник 'limit' выбрался бы
//     по подписочному 500 и форма показалась бы с полем;
// (3) в untouched тела расхода (planUpsertBody) вернуть editing?.limit вместо
//     editing?.usageLimit → «источник „баланс провайдера“» в planUpsertBody.test.ts
//     красный: в тело расхода уехал бы 100 (подписка) вместо 80;
// (4) в changeNoticeText (plans.ts) вернуть plan.limit вместо plan.usageLimit →
//     «предупреждение о смене режима» красный: предупреждалось бы условие подписки,
//     которого у расхода нет.

import { act, createElement } from 'react';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import {
  findNodeByAttr, installFakeDom, mount, reactProps, textNodes, uninstallFakeDom,
} from '../../../components/chat/__tests__/fakeDom';

const { save, showToast } = vi.hoisted(() => ({ save: vi.fn(), showToast: vi.fn() }));

vi.mock('../../spend/api', () => ({
  __esModule: true,
  spendApi: {
    plans: { save, closePeriod: vi.fn(), remove: vi.fn() },
    providerBilling: { get: vi.fn(), set: vi.fn() },
  },
}));
vi.mock('../../../lib/toast', () => ({ __esModule: true, showToast }));

import { ProviderPaymentDialog } from '../ProviderPaymentDialog';
import { changeNoticeText } from '../plans';
import type { PlanForecastDto, PlansResponse } from '../../spend/types';

type Node = ReturnType<typeof mount>['container'];

// Строка с двумя условиями сразу: прежняя правка расхода писала 80 в общее поле,
// после разделения лимиты живут порознь — 500 за периода и 80 с датой начала
const usagePlan: PlanForecastDto = {
  kind: 'provider', key: 'glm', displayName: 'GLM', hasPlan: true,
  unit: 'money', currency: 'USD', amount: 100, period: 'month',
  nextPaymentDate: '2026-12-15', limit: 500, usageLimit: 80, limitStartDate: '2026-11-01',
  autoRenew: true, rateDays: 7, avgDays: 7,
  updatedAt: '2026-12-01T00:00:00Z',
  model: 'usage', modelVersion: '2026-12-02T09:00:00Z',
};
const sliceAfter = (plans: PlanForecastDto[]): PlansResponse => ({ analyticsAvailable: true, plans, candidates: [] });

const body = () => (globalThis as { document: { body: Node } }).document.body;

const visibleText = (): string => textNodes(body()).map(t => t.trim()).filter(Boolean).join(' ');

// Значение поля по его aria-label ('' когда поля в текущем режиме нет)
function inputValue(ariaLabel: string): string | null {
  const el = findNodeByAttr(body(), 'aria-label', ariaLabel);
  if (!el) return null;
  return String((reactProps(el) as { value?: unknown }).value ?? '');
}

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
  }
  walk(body());
  if (!btn) throw new Error(`кнопка «${label}» не найдена`);
  const props = reactProps(btn) as { onClick?: (e: unknown) => void };
  act(() => { props.onClick!(undefined); });
}

async function settle(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await act(async () => { await Promise.resolve(); });
}

const roots: { unmount: () => void }[] = [];
function openEditor(plan: PlanForecastDto): void {
  installFakeDom();
  const { root } = mount(createElement(ProviderPaymentDialog, {
    open: { kind: 'provider', key: 'glm' },
    slice: null,
    candidates: [],
    plans: [plan],
    today: new Date(2026, 11, 3),
    onClose: () => {},
    onAppliedPlans: () => {},
    onAppliedBilling: () => {},
    onForbidden: () => {},
    onReload: () => {},
  }));
  roots.push(root);
}

beforeAll(() => installFakeDom());
beforeEach(() => { save.mockReset(); showToast.mockReset(); });
afterEach(() => { for (const r of roots.splice(0)) r.unmount(); });
afterAll(() => uninstallFakeDom());

describe('редактор плана: активный режим показывает свой лимит (W2-Ф2, вердикт F2 §2)', () => {
  it('расходная форма: свой лимит 80 и его дата начала, не подписочный 500', async () => {
    openEditor(usagePlan);
    await settle();
    expect(inputValue('Лимит'), 'предзаполнение лимита расхода').toBe('80');
    expect(inputValue('Дата начала отсчёта'), 'дата своего лимита').toBe('2026-11-01');
  });

  it('та же строка при модели «по подписке»: форма периода показывает 500', async () => {
    openEditor({ ...usagePlan, model: 'subscription' });
    await settle();
    expect(inputValue('Лимит за период, $'), 'предзаполнение лимита подписки').toBe('500');
  });

  it('при пустом usageLimit расходная форма не подставляет 500: источник не выбран, поля нет', async () => {
    openEditor({ ...usagePlan, usageLimit: null, limitStartDate: null });
    await settle();
    // Ни поля лимита, ни его лейбла — форма осталась с пустым выбором источника
    expect(inputValue('Лимит'), 'подстановка подписочного лимита в расход').toBeNull();
    expect(visibleText()).not.toContain('Лимит, $');
  });

  it('тело сохранения после открытия без правки: своё значение в прежнем поле limit', async () => {
    openEditor(usagePlan);
    await settle();
    save.mockResolvedValue(sliceAfter([]));
    clickByLabel('Сохранить');
    await settle();

    expect(save).toHaveBeenCalledTimes(1);
    const [kind, key, b] = save.mock.calls[0] as [string, string, Record<string, unknown>];
    expect(kind).toBe('provider');
    expect(key).toBe('glm');
    // Формат запроса прежний: один limit; его значение — своего режима
    expect(b.limit).toBe(80);
    expect(b.limitStartDate).toBe('2026-11-01');
    expect(b.period).toBeNull();
    expect(b.nextPaymentDate).toBeNull();
    expect(b.amount).toBeNull();
    expect(b.autoRenew).toBeNull();
  });

  it('предупреждение о смене режима называет условие расхода (usageLimit), а не лимит подписки', () => {
    expect(changeNoticeText('usage', 'subscription', usagePlan)).toContain('денежный лимит с датой начала');
    // Лимит за периода с оставшейся датой, но без условия расхода: предупреждать нечего —
    // прежний код назвал бы «денежный лимит с датой начала» по одному limit с датой
    expect(changeNoticeText('usage', 'subscription', { ...usagePlan, usageLimit: null })).toBeNull();
  });
});

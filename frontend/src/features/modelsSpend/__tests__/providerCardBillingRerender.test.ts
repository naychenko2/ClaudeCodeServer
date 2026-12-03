// W2-К1 (доработка, п.1): карточка квоты, получившая срез настроек ПОСЛЕ первого рендера.
// Раньше useIsMobile() вызывался внутри {data.billing && ...} в JSX: на рендере без
// billing пятого хука не было, на рендере с billing он появлялся — React «Rendered more
// hooks than during the previous render» ронял не карточку, а всю вкладку (карточка
// живёт внутри QuotasTab, границы ошибки у вкладки нет). Сценарий реален: карточка
// рисуется до прихода /usage/provider-billing (QuotasTab даёт card.billing только по
// ответу среза — QuotasTab.tsx:931), затем получает его на том же корне.
//
// Мутация этого теста (вывод — в отчёт задачи): вернуть вызов useIsMobile() с верха
// ProviderCard обратно в fullWidth={useIsMobile()} внутри JSX → второй act красный:
// «Rendered more hooks than during the previous render».
import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { installFakeDom, mount, textNodes, uninstallFakeDom } from '../../../components/chat/__tests__/fakeDom';
import { ProviderCard, type ProviderCardData } from '../ProviderCard';

const cardData = (over: Partial<ProviderCardData> = {}): ProviderCardData => ({
  key: 'glm', name: 'GLM', color: 'gray', state: 'ready', isFree: false,
  onRetry: () => {}, windows: [], pills: [], hasExhausted: false, expandable: false,
  ...over,
});

type Node = ReturnType<typeof mount>['container'];
const joined = (c: Node): string => textNodes(c).map(t => t.trim()).filter(Boolean).join(' ');

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) void root.unmount();
  uninstallFakeDom();
});

describe('W2-К1: карточка с пришедшим после первого рендера срезом настроек', () => {
  it('ререндер с data.billing не роняет карточку «more hooks» и показывает настройку', () => {
    installFakeDom();
    (globalThis as { window: { innerWidth?: number } }).window.innerWidth = 1280;
    const { root, container } = mount(createElement(ProviderCard, { data: cardData() }));
    roots.push(root);
    // первый рендер — до среза: блока оплаты нет
    expect(joined(container), 'блок оплаты до прихода среза').not.toContain('Настроить модель оплаты');

    // срез пришёл — та же карточка на том же корне, теперь с data.billing
    act(() => {
      root.render(createElement(ProviderCard, { data: cardData({ billing: { modeText: null, onConfigure: () => {} } }) }));
    });
    expect(joined(container), 'срез пришёл — карточка не показала вход в настройку').toContain('Настроить модель оплаты');
    expect(joined(container)).toContain('Модель оплаты не выбрана');
  });
});

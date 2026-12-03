// Сигнал «планы изменились» (дефект 58061fc1, вердикт QA 41a8e24e): после успешной
// правки/оплаты/удаления плана в разделе полоса-напоминание не должна ждать
// планового 15-минутного опроса — перечитывается внеочередно, тем же механизмом,
// что уже работает после подтверждения из самой полосы.
//
// Один источник события: QuotasTab.applyPlans — через него проходит каждая успешная
// мутация раздела (диалог лишь передаёт пришедший срез наверх). Один слушатель:
// usePaymentReminder. Канал — штатный межкомпонентный window-событийный шов проекта
// (прецедент: cc-claude-billing-changed в QuotasTab).
export const PLANS_MUTATED_EVENT = 'cc-spend-plans-mutated';

export function notifyPlansMutated(): void {
  window.dispatchEvent(new CustomEvent(PLANS_MUTATED_EVENT));
}

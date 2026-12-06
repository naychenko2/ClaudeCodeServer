import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// К5-rework (вердикт R-К5, п.1–п.3): поведение компонента без jsdom не проверяется,
// поэтому контракт держится по исходнику (тот же приём, что paymentHaloCss.test.ts):
// — кнопка подтверждения несёт aria-label безусловно: на 601–1199 видимая подпись
//   короткая («Оплачено»), полный смысл («новый период» + имя аккаунта) — только в aria-label;
//   раньше ariaLabel был лишь в ветке ≤600 (branch-ternary), а 601–1199/≥1200 — без него;
// — диалог подтверждения и текст ошибки в ветке ошибки существуют в самом рендере;
// — машинный код (plan_not_found/plan_conflict) в текст не идёт: компонент зовёт маппер.
// Мутации этого прогона (вывод — в отчёт задачи): убрать ariaLabel у кнопки →
// «безусловный aria-label» красный; убрать <ConfirmDialog> → «диалог есть» красный;
// вернуть в setConfirmError машинный код (без маппера) → «зовёт маппер» красный.

const here = dirname(fileURLToPath(import.meta.url));
const bar = readFileSync(resolve(here, '../PaymentReminderBar.tsx'), 'utf-8');

// Блок-обёртка после маркера: от первой `open` до парной `close`, балансируя скобки
// (внутри JSX со своими скобками и строками).
function blockAfter(src: string, at: number, open: string, close: string): string | null {
  const start = src.indexOf(open, at);
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === open) depth++;
    else if (src[i] === close && --depth === 0) return src.slice(start + 1, i);
  }
  return null;
}

describe('кнопка подтверждения: безусловный aria-label (R-К5 п.1)', () => {
  const confirmAt = bar.indexOf('{view.confirmable &&');
  const confirmBlock = blockAfter(bar, confirmAt, '(', ')');

  it('блок подтверждения найден и содержит ровно одну кнопку', () => {
    expect(confirmAt).toBeGreaterThanOrEqual(0);
    expect(confirmBlock).toBeTruthy();
    expect((confirmBlock!.match(/<Button/g) ?? []).length).toBe(1);
  });

  it('aria-label есть и он полной формы («Оплачено — новый период: <имя>»)', () => {
    expect(confirmBlock!).toContain('ariaLabel={');
    expect(confirmBlock!).toContain('Оплачено — новый период:');
    // Имя в подписи — аккаунтное (reminderAccountName(due), PaymentReminderBar.tsx:110):
    // у двух аккаунтов одного провайдера строки различаются подписью, не именем провайдера
    expect(confirmBlock!).toContain('${accountName}');
  });

  it('безусловно: нет ветвления по ширине внутри блока (одна кнопка, fullWidth из layout)', () => {
    // именно этот паттерн был дефектом: `layout.ghostAsIcon ? (<Button …ariaLabel>) : (<Button …без>)`
    expect(confirmBlock!).not.toContain('? (');
    expect(confirmBlock!).toContain('fullWidth={layout.confirmFullWidth}');
  });
});

describe('диалог подтверждения и текст ошибки в ветке ошибки (R-К5 п.3)', () => {
  const dialogAt = bar.indexOf('<ConfirmDialog');
  const dialogTag = dialogAt >= 0 ? bar.slice(dialogAt, bar.indexOf('/>', dialogAt)) : null;

  it('ConfirmDialog рендерится в JSX (не только импортируется)', () => {
    expect(dialogAt).toBeGreaterThanOrEqual(0);
    expect(dialogTag).toBeTruthy();
  });

  it('при confirmError subtitle — красный текст ошибки (C.dangerText), не обычный текст диалога', () => {
    expect(dialogTag!).toContain('confirmError');
    expect(dialogTag!).toContain('C.dangerText');
  });

  it('текст ошибки ставится через маппер, а не конкатенацией машинного кода (мутация «вернуть старый setConfirmError» — краснеет)', () => {
    expect(bar).toContain('setConfirmError(closePeriodErrorText(');
    // старый путь — конкатенация тела ошибки в фразу — исчез: её нет ни в setConfirmError, ни отдельно
    expect(bar).not.toContain('Не удалось отметить оплату: ${');
  });
});

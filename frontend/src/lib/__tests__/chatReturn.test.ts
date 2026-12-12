// Контракт билета возврата (K5, M2-S1): выдача при уходе, якорь и смещение,
// однократное погашение, отзыв при потере прав и гонка «два ухода».
// Билет — память модуля: каждый тест начинается с чистого стора

import { describe, it, expect, beforeEach } from 'vitest';
import {
  issueReturnTicket, findReturnTicket, isTicketCurrent, consumeReturnTicket,
  revokeReturnTickets, listReturnTickets, subscribeReturnStore, __test,
  type ChatReturnTicket,
} from '../chatReturn';

const base = { sessionId: 's1', scope: 'personal', source: 'hub' } as const;

beforeEach(() => { __test.clearAll(); });

describe('K5 · issue — билет в момент ухода', () => {
  it('выдаёт билет с полем области, источника, покоя и времени', () => {
    const t = issueReturnTicket({ ...base, anchorMessageId: '7', scrollOffset: 1234 });
    expect(t).not.toBeNull();
    expect(t!.sessionId).toBe('s1');
    expect(t!.scope).toBe('personal');
    expect(t!.source).toBe('hub');
    expect(t!.generation).toBeTypeOf('number');
    expect(t!.createdAt).toBeGreaterThan(0);
    expect(findReturnTicket('s1')?.sessionId).toBe('s1');
  });

  it('область project:{id} — отдельный хозяин, личный билет его не перетирает', () => {
    issueReturnTicket({ ...base });
    const p = issueReturnTicket({ sessionId: 's2', scope: 'project:p1', source: 'project' });
    expect(p!.scope).toBe('project:p1');
    // Личный и проектный билеты живут рядом: у каждого хозяина свой слот
    expect(findReturnTicket('s1')?.scope).toBe('personal');
    expect(findReturnTicket('s2')?.scope).toBe('project:p1');
  });

  it('два ухода в пределы одного хозяина — последний билет по ключу', () => {
    const first = issueReturnTicket({ ...base, anchorMessageId: '1', scrollOffset: 10 });
    const second = issueReturnTicket({ ...base, anchorMessageId: '2', scrollOffset: 20 });
    expect(findReturnTicket('s1')?.anchorMessageId).toBe('2');
    expect(second!.generation).toBeGreaterThan(first!.generation);
    // Прежний билет уже не текущий — позднее применение по нему отбрасывается
    expect(isTicketCurrent(first)).toBe(false);
    expect(isTicketCurrent(second)).toBe(true);
  });

  it('якорь и смещение доходят до билета; мусор в яноре — отсечён', () => {
    const t = issueReturnTicket({ ...base, anchorMessageId: '12', scrollOffset: 99.6, listFilter: 'поиск:причал' });
    expect(t!.anchorMessageId).toBe('12');
    expect(t!.scrollOffset).toBe(100); // округление до пикселя
    expect(t!.listFilter).toBe('поиск:причал');
    // Якорь уходит в querySelector — нецифровой мусор не становится селектором
    const bad = issueReturnTicket({ ...base, anchorMessageId: '1"][onclick' });
    expect(bad!.anchorMessageId).toBeUndefined();
  });

  it('сбой без исключения наружу: брак на входе — null, стор не тронут', () => {
    expect(issueReturnTicket(null)).toBeNull();
    expect(issueReturnTicket(undefined)).toBeNull();
    expect(issueReturnTicket({ ...base, sessionId: '' })).toBeNull();
    expect(issueReturnTicket({ ...base, scope: '__proto__' })).toBeNull();
    expect(issueReturnTicket({ ...base, source: 'sidewalk' as never })).toBeNull();
    expect(listReturnTickets()).toHaveLength(0);
  });
});

describe('K5 · consume — однократное погашение после восстановления', () => {
  it('гасит билет один раз: повторное погашение — false', () => {
    const t = issueReturnTicket({ ...base })!;
    expect(consumeReturnTicket(t)).toBe(true);
    expect(findReturnTicket('s1')).toBeNull();
    expect(consumeReturnTicket(t)).toBe(false);
  });

  it('погашение не трогает билет, выданный после: чужую запись не удаляем', () => {
    const old = issueReturnTicket({ ...base, anchorMessageId: '1' })!;
    const fresh = issueReturnTicket({ ...base, anchorMessageId: '2' })!;
    expect(consumeReturnTicket(old)).toBe(false);
    expect(findReturnTicket('s1')?.anchorMessageId).toBe('2');
    expect(isTicketCurrent(fresh)).toBe(true);
  });

  it('брак и пустота на входе — false, без исключения', () => {
    expect(consumeReturnTicket(null)).toBe(false);
    expect(consumeReturnTicket(undefined)).toBe(false);
    expect(consumeReturnTicket({} as ChatReturnTicket)).toBe(false);
  });
});

describe('K5 · revoke — потеря прав: сброс, безопасный список без текста', () => {
  it('сброс без аргумента гасит все билеты; после сброса ничего не находится', () => {
    issueReturnTicket({ ...base });
    issueReturnTicket({ sessionId: 's2', scope: 'project:p1', source: 'project' });
    revokeReturnTickets();
    expect(findReturnTicket('s1')).toBeNull();
    expect(findReturnTicket('s2')).toBeNull();
    expect(listReturnTickets()).toHaveLength(0);
  });

  it('сброс по области трогает только её', () => {
    issueReturnTicket({ ...base });
    issueReturnTicket({ sessionId: 's2', scope: 'project:p1', source: 'project' });
    revokeReturnTickets('personal');
    expect(findReturnTicket('s1')).toBeNull();
    expect(findReturnTicket('s2')).not.toBeNull();
  });

  it('безопасный список: в билете нет ни текста, ни черновика — только указатели', () => {
    issueReturnTicket({ ...base, anchorMessageId: '3', scrollOffset: 500 });
    const [t] = listReturnTickets();
    // Состав полей фиксирован: текста здесь нет by design — плашка и список
    // не могут утечить ни реплику, ни черновик «А если пойдём от причала?»
    expect(Object.keys(t).sort()).toEqual(
      ['anchorMessageId', 'createdAt', 'generation', 'listFilter', 'scrollOffset', 'sessionId', 'scope', 'source'].sort(),
    );
    const dump = JSON.stringify(t);
    expect(dump).not.toContain('причал');
  });
});

describe('K5 · returnRace — гонка двух уходов и позднее измерение', () => {
  it('поздний ответ A при B: 0 чужих восстановлений, погашение чужого — false', () => {
    // Пользователь ушёл из чата A (билет A), вернулся, ушёл из чата B — тот же
    // хозяин. B — последний билет. Поздний «ответ» A (отложенное применение
    // старого измерения) должен отбрасываться по покою
    const a = issueReturnTicket({ ...base, anchorMessageId: '1', scrollOffset: 100 })!;
    const b = issueReturnTicket({ sessionId: 'B', scope: 'personal', source: 'hub', anchorMessageId: '5', scrollOffset: 400 })!;

    // Покоя A уже не текущий: применить его можно, только пока стор не ушёл вперёд
    expect(isTicketCurrent(a)).toBe(false);
    expect(isTicketCurrent(b)).toBe(true);
    // Погасить A — значит задеть B: отказ, B жив
    expect(consumeReturnTicket(a)).toBe(false);
    expect(findReturnTicket('B')?.sessionId).toBe('B');
    // Чужого восстановления нет: билет A чужому чату не отдаётся
    expect(findReturnTicket('C')).toBeNull();
    expect(findReturnTicket('B')?.anchorMessageId).toBe('5');
  });

  it('текущий билет A до нового ухода применяется и гасится', () => {
    const a = issueReturnTicket({ ...base })!;
    expect(isTicketCurrent(a)).toBe(true);
    expect(consumeReturnTicket(a)).toBe(true);
    expect(isTicketCurrent(a)).toBe(false);
  });

  it('брак на входе isTicketCurrent/findReturnTicket — без исключения', () => {
    expect(isTicketCurrent(undefined)).toBe(false);
    expect(isTicketCurrent({ scope: 'personal', generation: 1 } as ChatReturnTicket)).toBe(false);
    expect(findReturnTicket('')).toBeNull();
    expect(findReturnTicket(42 as never)).toBeNull();
  });
});

describe('K5 · подписка стора — подхват без перемонтирования', () => {
  // Панель чата при уходе не размонтируется (контейнер прячется display:none),
  // поэтому useChatScroll ловит выдачу билета здесь, а не перечитывает стор
  // при монтировании
  it('issue/revoke зовут подписчика; отписка прекращает уведомления', () => {
    let calls = 0;
    const off = subscribeReturnStore(() => { calls += 1; });
    issueReturnTicket({ ...base });
    expect(calls).toBe(1);
    revokeReturnTickets('personal');
    expect(calls).toBe(2);
    off();
    issueReturnTicket({ ...base });
    expect(calls, 'отписанный слушатель не слышит последующую выдачу').toBe(2);
  });

  it('брак и пустота не уведомляют: нет мутации — нет факта для потребителя', () => {
    let calls = 0;
    const off = subscribeReturnStore(() => { calls += 1; });
    issueReturnTicket(null);
    issueReturnTicket({ ...base, scope: '__proto__' });
    consumeReturnTicket(null);
    consumeReturnTicket({} as ChatReturnTicket);
    expect(calls).toBe(0);
    off();
  });

  it('погашение уведомляет один раз: повторный consume — без мутации, без звонка', () => {
    let calls = 0;
    const off = subscribeReturnStore(() => { calls += 1; });
    const t = issueReturnTicket({ ...base })!;
    expect(calls).toBe(1); // выдача
    expect(consumeReturnTicket(t)).toBe(true);
    expect(calls).toBe(2); // погашение
    expect(consumeReturnTicket(t)).toBe(false); // уже погашен — стор не тронут
    expect(calls).toBe(2);
    off();
  });
});

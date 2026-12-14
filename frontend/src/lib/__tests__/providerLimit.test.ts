import { describe, expect, it } from 'vitest';
import {
  formatSubscriptionMeta, splitFallbackOptions, providerSwitchReasonLabel, modelSwitchHeadline,
  providerAvailabilityFromBalance, splitByAvailability, nearestReturn,
  providersPlural, fmtReturnTime, invalidateExhaustedVerdict,
  modelUnavailableReason, unavailableModelName, fmtRecheckTime, modelUnavailableText, filterFallbackOptions,
} from '../providerLimit';
import type { ProviderBalanceInfo, ProviderFallbackOption } from '../../types';

const sub = (key: string, extra?: Partial<ProviderFallbackOption>): ProviderFallbackOption => ({
  key,
  displayName: key,
  model: 'claude-sonnet-5',
  kind: 'subscription',
  ...extra,
});
const prov = (key: string, extra?: Partial<ProviderFallbackOption>): ProviderFallbackOption => ({
  key,
  displayName: key,
  model: `${key}-1`,
  ...extra,
});

describe('splitFallbackOptions', () => {
  it('только сторонние провайдеры (старый контракт без kind) — блок подписок пуст', () => {
    const { subscriptions, providers } = splitFallbackOptions([prov('glm'), prov('deepseek')]);
    expect(subscriptions).toEqual([]);
    expect(providers.map(p => p.key)).toEqual(['glm', 'deepseek']);
  });

  it('только аккаунты пула — все попадают в подписки', () => {
    const { subscriptions, providers } = splitFallbackOptions([sub('acc-b'), sub('acc-c')]);
    expect(subscriptions.map(s => s.key)).toEqual(['acc-b', 'acc-c']);
    expect(providers).toEqual([]);
  });

  it('смешанный список: подписки и провайдеры разводятся, порядок внутри секций сохраняется', () => {
    const { subscriptions, providers } = splitFallbackOptions([
      sub('acc-b'), prov('glm'), sub('acc-c'), prov('deepseek'),
    ]);
    expect(subscriptions.map(s => s.key)).toEqual(['acc-b', 'acc-c']);
    expect(providers.map(p => p.key)).toEqual(['glm', 'deepseek']);
  });

  it('пустой список — обе секции пустые', () => {
    expect(splitFallbackOptions([])).toEqual({ subscriptions: [], providers: [] });
  });
});

describe('formatSubscriptionMeta', () => {
  it('тариф + утилизация: «Max 5× · 41%»', () => {
    expect(formatSubscriptionMeta(sub('a', { tierLabel: 'Max 5×', utilization: 0.41 }))).toBe('Max 5× · 41%');
  });

  it('утилизация округляется до целых процентов', () => {
    expect(formatSubscriptionMeta(sub('a', { utilization: 0.425 }))).toBe('43%');
    expect(formatSubscriptionMeta(sub('a', { utilization: 0 }))).toBe('0%');
  });

  it('только тариф, если утилизации нет', () => {
    expect(formatSubscriptionMeta(sub('a', { tierLabel: 'Pro' }))).toBe('Pro');
  });

  it('пусто, если не задано ничего', () => {
    expect(formatSubscriptionMeta(sub('a'))).toBe('');
  });
});

describe('providerSwitchReasonLabel', () => {
  it('rate_limit и usage_limit сводятся к «Исчерпан лимит»', () => {
    expect(providerSwitchReasonLabel('rate_limit', 'сырой label')).toBe('Исчерпан лимит');
    expect(providerSwitchReasonLabel('usage_limit', 'сырой label')).toBe('Исчерпан лимит');
  });

  it('provider_error → «Был перегружен», unreachable → «Эндпоинт недоступен»', () => {
    expect(providerSwitchReasonLabel('provider_error', 'сырой label')).toBe('Был перегружен');
    expect(providerSwitchReasonLabel('unreachable', 'сырой label')).toBe('Эндпоинт недоступен');
  });

  // Отказ по модели ≠ исчерпанная квота подписки: сводить их к «Исчерпан лимит» —
  // ровно то враньё, из-за которого человек трижды искал несуществующий лимит
  it('отказы по модели не сводятся к лимиту', () => {
    expect(providerSwitchReasonLabel('model_no_access', 'сырой label')).toBe('Нет доступа к модели');
    expect(providerSwitchReasonLabel('model_out_of_credits', 'сырой label')).toBe('Нужны кредиты');
  });

  it('нет reason или значение не опознано — фолбэк на сырой label маркера', () => {
    expect(providerSwitchReasonLabel(undefined, 'Автофолбэк: смена провайдера → «DeepSeek»'))
      .toBe('Автофолбэк: смена провайдера → «DeepSeek»');
    expect(providerSwitchReasonLabel('none', 'сырой label')).toBe('сырой label');
  });

  it('reason есть, но label тоже нет — undefined (подсказка не рисуется)', () => {
    expect(providerSwitchReasonLabel(undefined, undefined)).toBeUndefined();
  });
});

describe('modelSwitchHeadline', () => {
  it('529 провайдера — «был перегружен», ход состоялся', () => {
    expect(modelSwitchHeadline('provider_error', 'Claude Opus', 'GLM 5.2'))
      .toBe('Claude Opus был перегружен — ответ продолжен на GLM 5.2');
  });

  it('неизвестная причина — нейтральное «был недоступен»', () => {
    expect(modelSwitchHeadline(undefined, 'Claude Opus', 'GLM 5.2'))
      .toBe('Claude Opus был недоступен — ответ продолжен на GLM 5.2');
    expect(modelSwitchHeadline('none', 'Claude Opus', 'GLM 5.2'))
      .toBe('Claude Opus был недоступен — ответ продолжен на GLM 5.2');
  });

  // Случай прода: у Fable кончились usage credits, а маркер писал «исчерпал лимит»
  // при живой подписке — человек шёл ждать сброса, которого не будет
  it('отказ по модели: кредиты и доступ названы своими именами', () => {
    expect(modelSwitchHeadline('model_out_of_credits', 'Fable 5.1', 'Opus 5'))
      .toBe('Fable 5.1 остался без кредитов — ответ продолжен на Opus 5');
    expect(modelSwitchHeadline('model_no_access', 'Fable 5.1', 'Opus 5'))
      .toBe('Fable 5.1 недоступен на этой подписке — ответ продолжен на Opus 5');
  });
});

describe('пометки «модель недоступна на подписке»', () => {
  const NOW_MARK = Date.parse('2026-09-09T18:00:00Z');

  it('причина по-человечески, незнакомое значение — нейтральное «недоступна»', () => {
    expect(modelUnavailableReason('model_out_of_credits')).toBe('нет кредитов');
    expect(modelUnavailableReason('model_no_access')).toBe('нет доступа на этом плане');
    expect(modelUnavailableReason('rate_limit')).toBe('недоступна');
    expect(modelUnavailableReason(undefined)).toBe('недоступна');
  });

  it('имя модели: каталог, суффикс окна, неизвестный id как есть', () => {
    const catalog: Record<string, string> = { 'claude-fable-5-1': 'Fable 5.1', opus: 'Opus 5' };
    const resolve = (v: string) => catalog[v] ?? v;
    expect(unavailableModelName('claude-fable-5-1', resolve)).toBe('Fable 5.1');
    // «opus[1m]» каталог не знает (суффикс проставляет CLI) — сводим к базовому алиасу
    expect(unavailableModelName('opus[1m]', resolve)).toBe('Opus 5 (1M)');
    // Незнаком и без суффикса, и с ним — показываем сырой id, а не пустоту
    expect(unavailableModelName('mystery[1m]', resolve)).toBe('mystery[1m]');
    expect(unavailableModelName('mystery', resolve)).toBe('mystery');
  });

  it('срок автопроверки: сегодня, завтра, дальше', () => {
    expect(fmtRecheckTime('2026-09-09T18:40:00Z', NOW_MARK)).toMatch(/^в \d{2}:\d{2}$/);
    expect(fmtRecheckTime('2026-09-10T11:10:00Z', NOW_MARK)).toMatch(/^завтра в \d{2}:\d{2}$/);
    expect(fmtRecheckTime('2026-09-12T11:10:00Z', NOW_MARK)).toMatch(/^\d{1,2} .+ в \d{2}:\d{2}$/);
    expect(fmtRecheckTime('не дата', NOW_MARK)).toBe('');
  });

  it('строка пометки целиком', () => {
    expect(modelUnavailableText('Fable 5.1', 'model_out_of_credits', '2026-09-09T18:40:00Z', NOW_MARK))
      .toMatch(/^Fable 5\.1 — нет кредитов, проверим снова в \d{2}:\d{2}$/);
  });

  it('срока нет или он не разобрался — без обещания «проверим снова»', () => {
    expect(modelUnavailableText('Opus 5 (1M)', 'model_no_access', undefined, NOW_MARK))
      .toBe('Opus 5 (1M) — нет доступа на этом плане');
    expect(modelUnavailableText('Opus 5 (1M)', 'model_no_access', 'не дата', NOW_MARK))
      .toBe('Opus 5 (1M) — нет доступа на этом плане');
  });
});

const NOW = Date.parse('2026-08-04T12:00:00Z');
const FUTURE = '2026-08-04T14:30:00Z';   // +2.5ч от NOW
const FUTURE_LATER = '2026-08-04T18:00:00Z';
const PAST = '2026-08-04T09:00:00Z';

const balance = (b: Partial<ProviderBalanceInfo>): ProviderBalanceInfo => ({
  available: true,
  currency: '%',
  totalBalance: '50',
  ...b,
});

describe('providerAvailabilityFromBalance', () => {
  it('нет баланса (не настроен / сбой запроса) — провайдер не скрывается', () => {
    expect(providerAvailabilityFromBalance(null, NOW)).toEqual({ available: true, resetsAt: null });
    expect(providerAvailabilityFromBalance(undefined, NOW)).toEqual({ available: true, resetsAt: null });
  });

  it('available=false от провайдера — недоступен, возврат из resetsAt', () => {
    expect(providerAvailabilityFromBalance(balance({ available: false, resetsAt: FUTURE }), NOW))
      .toEqual({ available: false, resetsAt: FUTURE });
  });

  it('available=false с resetsAt в прошлом — недоступен, время возврата неизвестно', () => {
    expect(providerAvailabilityFromBalance(balance({ available: false, resetsAt: PAST }), NOW))
      .toEqual({ available: false, resetsAt: null });
  });

  it('квотное окно с нулевым остатком и будущим сбросом — пауза до сброса', () => {
    const b = balance({
      totalBalance: '0',
      windows: [{ label: '5 часов', value: '0', resetsAt: FUTURE, unit: 'percent' }],
    });
    expect(providerAvailabilityFromBalance(b, NOW)).toEqual({ available: false, resetsAt: FUTURE });
  });

  it('нулевой остаток, но сброс уже прошёл — данные протухли, провайдер доступен', () => {
    const b = balance({
      totalBalance: '0',
      windows: [{ label: '5 часов', value: '0', resetsAt: PAST, unit: 'percent' }],
    });
    expect(providerAvailabilityFromBalance(b, NOW)).toEqual({ available: true, resetsAt: null });
  });

  it('нулевой остаток без времени сброса — пауза неизвестной длительности', () => {
    const b = balance({
      totalBalance: '0',
      windows: [{ label: '5 часов', value: '0', resetsAt: null, unit: 'percent' }],
    });
    expect(providerAvailabilityFromBalance(b, NOW)).toEqual({ available: false, resetsAt: null });
  });

  it('несколько исчерпанных окон — возврат по ближайшему сбросу', () => {
    const b = balance({
      totalBalance: '0',
      windows: [
        { label: 'Неделя', value: '0', resetsAt: FUTURE_LATER, unit: 'percent' },
        { label: '5 часов', value: '0', resetsAt: FUTURE, unit: 'percent' },
      ],
    });
    expect(providerAvailabilityFromBalance(b, NOW)).toEqual({ available: false, resetsAt: FUTURE });
  });

  it('остаток есть — доступен (процент и count-формат)', () => {
    const pct = balance({ windows: [{ label: '5 часов', value: '41.5', resetsAt: FUTURE, unit: 'percent' }] });
    expect(providerAvailabilityFromBalance(pct, NOW).available).toBe(true);
    const cnt = balance({ windows: [{ label: 'Интервал', value: '120/300', resetsAt: FUTURE, unit: 'count' }] });
    expect(providerAvailabilityFromBalance(cnt, NOW).available).toBe(true);
  });

  it('count-окно: нуль занятых — доступен (числитель = занято), выбор лимита — исчерпан', () => {
    // 0/300 — ни одной активной сессии: это не исчерпание. Нуль числителя означал бы
    // беду только у FreeLLM (0 живых платформ), но то закрыто флагом available выше окон
    const zero = balance({ windows: [{ label: 'Интервал', value: '0/300', resetsAt: FUTURE, unit: 'count' }] });
    expect(providerAvailabilityFromBalance(zero, NOW).available).toBe(true);
    const full = balance({ windows: [{ label: 'Интервал', value: '300/300', resetsAt: FUTURE, unit: 'count' }] });
    expect(providerAvailabilityFromBalance(full, NOW)).toEqual({ available: false, resetsAt: FUTURE });
  });

  it('FreeLLM alive-окно: живые платформы — не исчерпание, здоровый пул N=M доступен', () => {
    // Регрессия inverse-семантики: count-трактовка считала N/M «выбором лимита» и
    // прятала здоровый FreeLLM из карточки «Продолжить на …»
    const healthy = balance({
      available: true, currency: 'count', totalBalance: '6/6',
      windows: [{ label: 'Провайдеры', value: '6/6', resetsAt: null, unit: 'alive' }],
    });
    expect(providerAvailabilityFromBalance(healthy, NOW)).toEqual({ available: true, resetsAt: null });
    const partial = balance({
      available: true, currency: 'count', totalBalance: '4/6',
      windows: [{ label: 'Провайдеры', value: '4/6', resetsAt: null, unit: 'alive' }],
    });
    expect(providerAvailabilityFromBalance(partial, NOW).available).toBe(true);
  });

  it('FreeLLM alive-окно: пул без живых платформ закрыт флагом available, а не окном', () => {
    const dead = balance({
      available: false, currency: 'count', totalBalance: '0/6',
      windows: [{ label: 'Провайдеры', value: '0/6', resetsAt: null, unit: 'alive' }],
    });
    expect(providerAvailabilityFromBalance(dead, NOW)).toEqual({ available: false, resetsAt: null });
  });

  it('денежный провайдер без окон: нулевой баланс — недоступен, положительный — доступен', () => {
    expect(providerAvailabilityFromBalance(balance({ totalBalance: '0', windows: null }), NOW))
      .toEqual({ available: false, resetsAt: null });
    expect(providerAvailabilityFromBalance(balance({ totalBalance: '4.2' }), NOW).available).toBe(true);
    // нечисловой баланс проверкой не трогаем
    expect(providerAvailabilityFromBalance(balance({ totalBalance: '' }), NOW).available).toBe(true);
  });
});

describe('splitByAvailability', () => {
  it('разводит на доступные и скрытые, без вердикта — доступен', () => {
    const { available, hidden } = splitByAvailability(
      [prov('glm'), prov('kimi'), prov('deepseek')],
      { glm: { available: false, resetsAt: FUTURE }, kimi: { available: true, resetsAt: null } },
    );
    expect(available.map(p => p.key)).toEqual(['kimi', 'deepseek']);
    expect(hidden).toEqual([{ option: expect.objectContaining({ key: 'glm' }), resetsAt: FUTURE }]);
  });
});

describe('invalidateExhaustedVerdict', () => {
  it('перекрывает вердикт провайдера-источника плашки на недоступный, не трогая остальные', () => {
    const verdicts = { glm: { available: true, resetsAt: null }, kimi: { available: true, resetsAt: null } };
    const result = invalidateExhaustedVerdict(verdicts, 'glm');
    expect(result).toEqual({ glm: { available: false, resetsAt: null }, kimi: { available: true, resetsAt: null } });
    // исходная карта (устаревший «доступен» из кэша) не мутирована — сброс кэша через замену, не мутацию
    expect(verdicts.glm).toEqual({ available: true, resetsAt: null });
  });

  it('провайдер-источник плашки отсутствует в кнопках при «доступном» кэше и попадает в счётчик недоступных', () => {
    const providers = [prov('glm'), prov('kimi')];
    const cachedAvailable = { glm: { available: true, resetsAt: null }, kimi: { available: true, resetsAt: null } };
    // Без инвалидации — кэш ещё не протух, «источник» показывается доступным (баг, который чиним)
    expect(splitByAvailability(providers, cachedAvailable).available.map(p => p.key)).toEqual(['glm', 'kimi']);

    // Ответ об исчерпании лимита для glm инвалидирует именно его вердикт
    const verdicts = invalidateExhaustedVerdict(cachedAvailable, 'glm');
    const { available, hidden } = splitByAvailability(providers, verdicts);
    expect(available.map(p => p.key)).toEqual(['kimi']);
    expect(hidden.map(h => h.option.key)).toEqual(['glm']);
  });
});

describe('nearestReturn', () => {
  it('ближайший по времени, без времени — не в счёт', () => {
    const h = [
      { option: prov('kimi'), resetsAt: FUTURE_LATER },
      { option: prov('glm'), resetsAt: FUTURE },
      { option: prov('minimax'), resetsAt: null },
    ];
    expect(nearestReturn(h)?.option.key).toBe('glm');
  });

  it('пусто, когда ни у кого нет времени возврата', () => {
    expect(nearestReturn([{ option: prov('glm'), resetsAt: null }])).toBeNull();
    expect(nearestReturn([])).toBeNull();
  });
});

describe('providersPlural', () => {
  it('склоняется по-русски', () => {
    expect(providersPlural(1)).toBe('провайдер');
    expect(providersPlural(2)).toBe('провайдера');
    expect(providersPlural(5)).toBe('провайдеров');
    expect(providersPlural(11)).toBe('провайдеров');
    expect(providersPlural(21)).toBe('провайдер');
    expect(providersPlural(22)).toBe('провайдера');
    expect(providersPlural(104)).toBe('провайдера');
    expect(providersPlural(111)).toBe('провайдеров');
  });
});

describe('fmtReturnTime', () => {
  it('тот же день — «в ЧЧ:ММ»', () => {
    expect(fmtReturnTime(FUTURE, NOW)).toMatch(/^в \d{2}:\d{2}$/);
  });

  it('другой день — дата и время', () => {
    expect(fmtReturnTime('2026-08-12T14:30:00Z', NOW)).toMatch(/\d{1,2} .* в \d{2}:\d{2}$/);
  });

  it('некорректная дата — пустая строка', () => {
    expect(fmtReturnTime('не дата', NOW)).toBe('');
  });
});

// F1/LimitOptions (фича «Запрещённые провайдеры в локальных проектах»): цели
// «Продолжить на…» СТАРОГО события provider_limit фильтруются по проекту —
// запрещённый провайдер не становится кнопкой даже по записи, пришедшей до
// проекции или пережившей её. Ключи аккаунтов пула («claude#2») сверяются по
// части провайдера. Пустой допустимый набор — 0 кнопок миграции.

describe('filterFallbackOptions', () => {
  it('из старых целей доступна только разрешённая; порядок сохраняется', () => {
    const options = [sub('claude#2'), prov('gpt'), prov('glm'), prov('deepseek')];
    const filtered = filterFallbackOptions(options, ['claude', 'glm']);
    expect(filtered.map(o => o.key)).toEqual(['claude#2', 'glm']);
  });

  it('ключи подписок пула сверяются по части провайдера', () => {
    expect(filterFallbackOptions([sub('claude#2'), sub('claude#3')], ['claude'])).toHaveLength(2);
    expect(filterFallbackOptions([sub('claude#2')], ['gpt'])).toHaveLength(0);
  });

  it('allowed null — фильтра нет (серверный/личный чат, проекция не загружена)', () => {
    const options = [prov('gpt'), sub('claude#2')];
    expect(filterFallbackOptions(options, null)).toBe(options);
    expect(filterFallbackOptions(options, undefined)).toBe(options);
  });

  it('допустимых вариантов нет — список пуст (кнопок миграции 0)', () => {
    expect(filterFallbackOptions([prov('gpt'), sub('claude#2')], ['glm'])).toEqual([]);
  });
});

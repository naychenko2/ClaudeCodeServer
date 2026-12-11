// Рендер-тест блока «Ночной разбор» (F2, срез «Ф2 02.11»; F4 — формулировки итога ночи,
// хвосты R-F2 (1)–(4)):
// — нет итога: карточка «ещё не было» и текст по состоянию тумблера (окно — из настроек;
//   без обещания «сегодня» — серверного часа у фронта нет);
// — четыре итога рендерят ожидаемые строки с числами lastNight (selected/analyzed/applied/
//   toInbox) и оценочным расходом «≈ N из M» — против ТЕКУЩЕГО бюджета: после его смены
//   строка и полоса считают новое значение, не то, что было при той ночи;
// — window_closed / disabled_midway / error — info-тексты без кнопки «Входящие»;
//   disabled_midway при analyzed=0 — «до первого чата», не «на 0-м чате»;
// — «Чем разбирать» — только текст: ноль select/input/button внутри блока;
// — клик по тумблеру: оптимистично до ответа и ровно один PUT {nightly:{enabled:true}};
// — 400 сохранения: текст записки, и стор откатил оптимистичное (тумблер снова выключен);
// — ошибки ввода (равные часы, выше потолка) — текст у поля, PUT'а нет;
// — успешный путь: валидное число (пакеты за ночь/на раздел, бюджет) и смена часа окна —
//   ровно один PUT, в теле только изменённые поля (окно — обе границы, как делает tryWindow).
// Стор настоящий (тот же приём, что WikiApplySettings.test): блок только вызывает его,
// тесты смотрят тело, реально ушедшее на прово.
//
// Мутации этого прогона (вывод — в отчёт задачи):
// (1) в onChange тумблера не вызывать putWikiNightly → «ровно один PUT» краснеет;
// (2) в LastNightBlock не показывать предупреждение open_limit → «Остановились:…» и
//     «Больше N спорных…» краснеют;
// (3) в completed не показывать строку «Разобрано всё отобранное.» → «completed» краснеет;
// (4) в commitNum не вызывать putWikiNightly → тесты валидных чисел краснеют (0 PUT'ов);
// (5) вернуть старую строку причины disabled_midway («остановились на N-м чате») →
//     тест window_closed/disabled_midway/error краснеет (проверено, вывод — в отчёте F4);
// — отдельной мутации для «против текущего бюджета» нет: тест смены доказывает это сам —
//   после PUT проверяется новое значение и отсутствие старого в строке расхода.
//
// Доработка LI-3 (дефект Веры a1f88b4a): вики заводится тем же PUT'ом, что включает
// тумблер (LI-2) — после подтверждённого включения блок перечитывает дерево, и подпись
// «вики ещё не создана» уходит без перезагрузки; текст подписи называет это же.
// (6) убрать перечитку дерева после PUT в onChange тумблера → «включение тумблера…»
//     краснеет (одна запись /wiki/tree + живая подпись);
// (7) снять .catch у перечитки → «отказ перечитки…» краснеет (плашка «Не удалось
//     сохранить настройки» на сохранённые настройки);
// (8) вернуть старый текст подписи («создастся при первом разборе») → тесты подписи
//     краснеют.
//
// WN-6b (план 0ab580a7): «Запустить сейчас» рядом с заголовком итога — диалог подтверждения
// с лимитом пакетов из снимка; «Запустить» → ровно один POST /wiki/settings/nightly/run,
// «Отмена» → 0; после успеха — оптимистичное состояние стора («Идёт разбор…», WN-6a);
// nightlyRunning / выключенный тумблер → кнопка disabled («Идёт разбор…» / «Ночной разбор
// выключен»); rejected>0 → «отказано N» в строке чисел, 0 или отсутствие поля — слова нет;
// 409 wiki_nightly_disabled → текст отказа у кнопки, кнопка снова активна, опрос не стартует.
// (9) не ставить disabled при nightlyRunning → «nightlyRunning:…» и «клик…:…» краснеют
//     (в «клике» — строка «кнопка выключена после успеха»);
// (10) не добавлять ячейку rejected в итог → «rejected=2:…» краснеет.
//
// J-F3 (итог судья и цена в карточке ночи; доработка по приёмке Веры b0065470): две
// независимые строки — «Отклонено кодом: C» (только при codeRejected>0; код отклоняет сам,
// без судья) и «Судья: принял K, отклонил L; вызовов N, $X» (только при judgeCalls>0);
// цена — два знака, положительная и меньше цента — «<$0.01», ноль — «$0.00»;
// judgeDeferred>0 — предупреждение «Судья недоступен — ждут решения: M» (форма Софьи 12.11,
// как в бэковом уведомлении) — без изменений.
// (11) не рендерить строку сводки судья → «судья работал…» и «цена…» краснеют;
// (12) не рендерить предупреждение judgeDeferred → «judgeDeferred=3…» краснеет;
// (13) вернуть codeRejected в строку судья (старая форма) → «судья работал…» и
//     «codeRejected=3…» краснеют (точная строка судья не совпадёт, «отклонено кодом» вернётся);
// (14) убрать в fmtUsd ветку «<$0.01» (всегда toFixed) → «цена…» краснеет (0.0065 → $0.01).
//
// W8b (список исполнителей только для чтения и разбивка последней ночи): при непустом
// nightly.executors строка «Исполнители: … (назначает администратор)» заменяет общую
// подсказку «Назначает…» (та же мысль, дважды — нет); при пустом списке и отсутствии
// поля — прежняя подсказка. В карточке итога по строке на исполнителя: «Qwen 27B: 7
// попыток» (analyzed — попытки, не чаты: доработка бэка W5 №2, повтор на другом
// исполнителе считается у обоих), у выбывшего — «…, выбыл в 00:41» (локальное время);
// null («не измерено», старый файл), [] и отсутствие поля — блока нет.
// (15) убрать суффикс «, выбыл в …» в executorLine → «Qwen 27B: 7 попыток, выбыл в 00:41»
//     краснеет;
// (16) не склонять через plural (всегда «попытка») → тест склонения краснеет;
// (17) оставить общую подсказку и при непустом списке → «подсказки нет» краснеет.
//
// T3 (хвост R-W8b п.1 и п.3): ключ строки разбивки — engine + индекс: в файле стора до
// дедупа (T1) возможны два элемента с одним engine, один engine дал бы равные ключи —
// warning React и возможный сбой перерисовки; нечитаемый withdrawnAt — без суффикса.
// (18) вернуть key={e.engine} → тест «дубль имени движка…» краснеет (console.error
//     «same key»);
// (19) убрать ветку isNaN в localClockText → тест «withdrawnAt нечитаемый…» краснеет
//     («выбыл в NaN:NaN»).
//
// М3 (узкие сетки, принцип П1): сетки полей и итога ночи берут «узкость» из useWikiNarrow
// (ширина контейнера), а не из ширины окна; сами чистые функции nightlyFieldCols/lastNightCols
// проверяются без DOM (решение «узко» — у теста useWikiNarrow, M0).
// (20) lastNightCols всегда возвращает широкую ветку → «сетка итога» краснеет
//     (проверено мутацией, вывод — в отчёте задачи).
//
// S5 (фича «замороженный срез», после бэка S4): при judgeDeferredCause='execution_frozen'
// строка об отложенных называет настоящую причину: «Среда исполнения была заморожена —
// ждут решения: M» (та же мысль, что в бэковом уведомлении); без поля и при другой
// категории — прежняя «Судья недоступен…».
// (21) всегда прежняя строка в judgeDeferredLine → тест «execution_frozen…» краснеет.
//
// S4 (диагностика судьи в карточке и настройках, после бэка S3): четыре состояния —
// «работы не было» (ни строк, ни warning), «все вызовы отказали» (warning: маршруты,
// ждущие, первая причина — вместо сводки), «частичный успех» (warning и с моделями),
// «ночь упала до судьи» (error без вызовов — ложного отказа нет). Сводка без отказа
// называет модели в порядке DTO; 'unknown' — словами; старый итог с null-полями —
// прежняя строка. «Чем разбирать» — третья read-only строка «Судья спорных правок» с
// подписью о «Поставщиках моделей» → «Применение»: ноль контролов, ноль записей маршрута.
// (22) не рендерить warning по judgeFirstFailure (оставить только прежний judgeDeferred)
//     → «все вызовы отказали…» и «частичный успех…» краснеют (маршрут и первая причина);
// (23) не называть модели в judgeSummaryLine → «сводка с моделями…» краснеет;
// (24) не переводить 'unknown' в judgeModelNames → «unknown…» краснеет;
// (25) не показывать третью строку и её подпись → «судья спорных правок…» краснеет.
//
// R-S2/S4 (дельта-ревью 79be632e): порядок judge-строк карточки «по ходу ночи» — кодовые
// отказы → отложенные → отказ судьи — зафиксирован тестом DOM-порядка, а не наличием
// строк (прежние тесты перестановку не ловили).
// (26) вернуть кодовые отказы под строку отложенных (прежний порядок) → «порядок строк…»
//     краснеет (iCode > iDef).
//
// R-S2/S4 дельта-2 (дельта-ревью 0e8499b7): тот же порядок БЕЗ warning судьи — кодовые
// отказы → отложенные → сводка: прежний тест покрывал только warning-состояние, где
// сводки нет; здесь сводка рендерится, и её позиция относительно отложенных тоже
// держится тестом, а не комментарием в коде.
// (27) переставить в коде строку отложенных и сводку судья → «порядок без предупреждения…»
//     краснеет (iDef > iLine).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  mount, installFakeDom, uninstallFakeDom, findNodeByAttr, textNodes, reactProps,
} from '../../../../components/chat/__tests__/fakeDom';
import { WikiNightlyBlock, lastNightCols, nightlyFieldCols } from '../WikiNightlyBlock';
import { NIGHTLY_MAX_PACKAGES } from '../wikiLabels';

vi.mock('../../../../lib/signalr', async (orig) => ({
  ...await orig<typeof import('../../../../lib/signalr')>(),
  onMessage: vi.fn(() => () => {}),
  onReconnected: vi.fn(() => () => {}),
  joinUser: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../../../lib/offline', async (orig) => ({
  ...await orig<typeof import('../../../../lib/offline')>(),
  request: vi.fn(),
  readStoredUserId: vi.fn(() => 'u1'),
}));

import { request } from '../../../../lib/offline';
import { __test as wikiStore, getWikiSettingsSnapshot, getWikiTreeSnapshot, loadWikiTree } from '../../../../lib/wiki';

type MockFn = ReturnType<typeof vi.fn>;
const req = request as unknown as MockFn;

type Cont = ReturnType<typeof mount>['container'];
type AnyNode = Cont;

// Настройки как их отдаёт GET /api/wiki/settings (контракт NA-2/N7c): ночной блок целым
// всегда, с умолчаниями; lastNight — только из GET, файла нет — null
const NIGHTLY = {
  enabled: false, windowStartHour: 3, windowEndHour: 6,
  maxPackagesPerNight: 20, maxPackagesPerSection: 6, maxChatsPerSection: 10,
  inputTokenBudget: 700000,
};

// nightly — произвольные поля: тесты добавляют и те, что не входят в умолчания
// (список исполнителей W8b), как их отдаёт GET
function settings(over: { nightly?: Record<string, unknown>; lastNight?: unknown; nightlyRunning?: boolean } = {}): Record<string, unknown> {
  const s: Record<string, unknown> = {
    autoApplyEnabled: false,
    classes: [],
    nightly: { ...NIGHTLY, ...(over.nightly ?? {}) },
  };
  if ('lastNight' in over) s.lastNight = over.lastNight;
  // WN-5: GET несёт состояние прохода всегда; здесь — только когда тест его задаёт
  if (over.nightlyRunning !== undefined) s.nightlyRunning = over.nightlyRunning;
  return s;
}

// lastNight — форма файла keeper/nightly-last.json (план N7b): date 'yyyy-MM-dd' без
// времени; числа примеров макета (7/7/11/2, 512k) — чтобы тексты теста сверялись с макетом
const LAST = (over: Record<string, unknown>): Record<string, unknown> => ({
  date: '2026-10-27', selected: 7, analyzed: 7, applied: 11, toInbox: 2, estTokens: 512000,
  outcome: 'completed', ...over,
});

const httpError = (status: number, body?: unknown): Error =>
  Object.assign(new Error(`HTTP ${status}`), { status, body });

let server: Record<string, unknown> = settings();
function serveSettings(): void {
  req.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    // run (WN-5): 202 {started:true} — проход начат, его читает опрос GET
    if (url === '/wiki/settings/nightly/run') return { started: true };
    if (url !== '/wiki/settings') return null;
    if (method === 'PUT') {
      const body = JSON.parse((init?.body ?? '{}') as string);
      if (body.nightly !== undefined) {
        // названное поле — менять (частичный мердж, WikiSettingsController)
        const patch = Object.fromEntries(
          Object.entries(body.nightly as Record<string, unknown>).filter(([, v]) => v !== null));
        server = { ...server, nightly: { ...(server.nightly as Record<string, unknown>), ...patch } };
      }
      // ответ PUT — формы реального бэка: lastNight в него не входит (N7c — только GET)
      return { ...server, lastNight: null };
    }
    return server;
  });
}

const roots: Root[] = [];

function render(props?: { onOpenInbox?: () => void; onOpenJournal?: () => void }): Cont {
  installFakeDom();
  const { root, container } = mount(createElement(WikiNightlyBlock, props));
  roots.push(root);
  return container;
}

async function settle(times = 20) {
  for (let i = 0; i < times; i++) await act(async () => { await Promise.resolve(); });
}

function texts(container: AnyNode): string[] {
  return textNodes(container).map(t => t.trim()).filter(Boolean);
}

function has(container: AnyNode, needle: string): boolean {
  return texts(container).join(' ').includes(needle);
}

function click(node: AnyNode, what: string): void {
  const props = reactProps(node) as { onClick?: (e: unknown) => void } | null;
  if (!props?.onClick) throw new Error(`у «${what}» нет onClick`);
  act(() => { props.onClick(undefined); });
}

function callProp(node: AnyNode, name: string, arg?: unknown): void {
  const props = reactProps(node) as Record<string, ((e: unknown) => void) | undefined> | null;
  const fn = props?.[name];
  if (!fn) throw new Error(`у контрола нет ${name}`);
  act(() => { fn(arg); });
}

const putCalls = (): unknown[][] => req.mock.calls.filter((c) => ((c[1] as RequestInit | undefined)?.method ?? 'GET') === 'PUT');
const sentBody = (call: unknown[]): Record<string, unknown> => JSON.parse(((call[1] as RequestInit).body ?? '') as string);

beforeEach(() => {
  wikiStore.reset();
  req.mockReset();
  server = settings();
  serveSettings();
});

afterEach(() => {
  for (const root of roots.splice(0)) void root.unmount();
  uninstallFakeDom();
  wikiStore.reset();
});

describe('блок «Ночной разбор» (F2)', () => {
  it('нет итога: выкл. — «ещё не было» и подсказка включить; вкл. — первая ночь в этом окне', async () => {
    const c = render();
    await settle();
    expect(has(c, 'Ночного разбора ещё не было')).toBe(true);
    expect(has(c, 'Включите разбор — первая ночь пройдёт в ближайшее окно, утром придёт уведомление с итогом.')).toBe(true);
    expect(has(c, 'Ночью ничего не разбирается. Отбор чатов всё равно считается — его видно в «Отборе чатов».')).toBe(true);
    // поля видны и при выключенном (затемнены, но правятся — затемнение это стиль, не отсутствие)
    expect(has(c, 'Пакетов за ночь')).toBe(true);
    expect(has(c, 'Бюджет за ночь')).toBe(true);

    server = settings({ nightly: { enabled: true } });
    const c2 = render();
    await settle();
    expect(has(c2, 'Первый пройдёт ближайшей ночью с 03:00 до 06:00. Утром придёт уведомление: что применилось само и что ждёт вас.')).toBe(true);
    expect(has(c2, 'Первый пройдёт сегодня')).toBe(false);
    expect(has(c2, 'Ночью ничего не разбирается')).toBe(false);
    expect(has(c2, 'Включите разбор')).toBe(false);
  });

  it('completed: карточка с числами и оценочным расходом, без предупреждений', async () => {
    server = settings({ lastNight: LAST({}) });
    const c = render();
    await settle();
    expect(has(c, '· 26 → 27.10')).toBe(true);
    expect(has(c, '7 чатов отобрано')).toBe(true);
    expect(has(c, '11 пакетов применено само')).toBe(true);
    expect(has(c, '2 ждут вас в «Решениях»')).toBe(true);
    expect(has(c, '≈ 512 000 из 700 000')).toBe(true);
    expect(has(c, 'Разобрано всё отобранное.')).toBe(true);
    expect(has(c, 'Не хватило бюджета')).toBe(false);
    expect(has(c, 'Остановились')).toBe(false);
  });

  it('смена бюджета: «≈ N из M» и полоса против нового значения, не прежнего', async () => {
    server = settings({ lastNight: LAST({}) });
    const c = render();
    await settle();
    expect(has(c, '≈ 512 000 из 700 000')).toBe(true);
    const budgetInput = findNodeByAttr(c, 'data-testid', 'wiki-nightly-input-inputTokenBudget')!
      .querySelectorAll('input')[0];
    callProp(budgetInput, 'onFocus');
    callProp(budgetInput, 'onChange', { target: { value: '1000000' } });
    await settle();
    callProp(budgetInput, 'onBlur');
    await settle();
    const puts = putCalls();
    expect(puts.length).toBe(1);
    expect(sentBody(puts[0])).toEqual({ nightly: { inputTokenBudget: 1000000 } });
    expect(getWikiSettingsSnapshot()!.nightly.inputTokenBudget).toBe(1000000);
    // карточка итога остаётся в снимке: PUT не несёт lastNight, он сохраняется от GET-чтения
    // (wiki.ts:1084) — и расход после смены считается НОВЫМ значением (решение F4)
    expect(has(c, '≈ 512 000 из 1 000 000')).toBe(true);
    expect(has(c, '≈ 512 000 из 700 000')).toBe(false);
  });

  it('budget: предупреждение с числами чатов и полным расходом', async () => {
    server = settings({ lastNight: LAST({ selected: 14, analyzed: 9, applied: 13, toInbox: 3, estTokens: 700000, outcome: 'budget' }) });
    const c = render();
    await settle();
    expect(has(c, 'Ночь остановилась на своём лимите')).toBe(true);
    expect(has(c, 'Разобрали 9 чатов из 14 отобранных. Остальные 5 разберём следующей ночью — сначала они. Лимиты заданы в «Пакетах за ночь» и «Бюджете за ночь» — если так каждую ночь, проверьте их.')).toBe(true);
    // старой формулировки-совета про бюджет в тексте нет: она не применима к упору в лимит пакетов
    expect(has(c, 'поднимите бюджет')).toBe(false);
    expect(has(c, '≈ 700 000 из 700 000')).toBe(true);
    expect(has(c, '13 пакетов применено само')).toBe(true);
  });

  it('open_limit: предупреждение с потолком и кнопка «Открыть «Решения»» зовёт контейнер', async () => {
    server = settings({ lastNight: LAST({ selected: 12, analyzed: 4, applied: 5, toInbox: 6, estTokens: 218000, outcome: 'open_limit' }) });
    let inbox = 0;
    const c = render({ onOpenInbox: () => { inbox += 1; }, onOpenJournal: () => {} });
    await settle();
    expect(has(c, `Остановились: в «Решениях» ${NIGHTLY_MAX_PACKAGES} пакетов ждут вашего решения`)).toBe(true);
    expect(has(c, `Больше ${NIGHTLY_MAX_PACKAGES} спорных пакетов сразу Хранитель не копит — иначе их не разобрать. Решите часть, и следующая ночь продолжит с того же места.`)).toBe(true);
    expect(has(c, '≈ 218 000 из 700 000')).toBe(true);
    expect(has(c, 'Открыть «Решения»')).toBe(true);
    click(findNodeByAttr(c, 'data-testid', 'wiki-nightly-open-inbox')!, 'Открыть «Решения»');
    expect(inbox).toBe(1);
    click(findNodeByAttr(c, 'data-testid', 'wiki-nightly-open-journal')!, 'Открыть «Журнал»');
  });

  it('window_closed / disabled_midway / error: info-тексты без кнопки «Входящие»', async () => {
    server = settings({ lastNight: LAST({ outcome: 'window_closed' }) });
    const c = render();
    await settle();
    expect(has(c, 'Окно закончилось раньше, чем разбор: остальное следующей ночью.')).toBe(true);
    expect(findNodeByAttr(c, 'data-testid', 'wiki-nightly-open-inbox')).toBeNull();

    server = settings({ lastNight: LAST({ analyzed: 3, outcome: 'disabled_midway' }) });
    const c2 = render();
    await settle();
    expect(has(c2, 'Вы выключили разбор посреди ночи: 3 чата разобрано, чего не успели — следующей ночью.')).toBe(true);
    expect(has(c2, 'остановились на 3-м чате')).toBe(false);

    // отключение до первого чата (CheckStop перед каждым чатом): «на 0-м чате» не про что
    server = settings({ lastNight: LAST({ selected: 0, analyzed: 0, applied: 0, toInbox: 0, outcome: 'disabled_midway' }) });
    const c4 = render();
    await settle();
    expect(has(c4, 'Вы выключили разбор до первого чата — ничего не разобрано.')).toBe(true);
    expect(has(c4, '0-м чате')).toBe(false);

    server = settings({ lastNight: LAST({ outcome: 'error' }) });
    const c3 = render();
    await settle();
    expect(has(c3, 'Ночь прервалась из-за сбоя. Повторим следующей ночью.')).toBe(true);
  });

  it('«Чем разбирать» — текст без контролов: ноль select/input/button внутри блока', async () => {
    const c = render();
    await settle();
    const eng = findNodeByAttr(c, 'data-testid', 'wiki-nightly-engine')!;
    expect(eng.querySelectorAll('select,button,input').length).toBe(0);
    expect(texts(eng).includes('Отбор спорных чатов')).toBe(true);
    expect(has(c, 'Назначает администратор в «Поставщиках моделей».')).toBe(true);
  });

  it('клик по тумблеру: оптимистично до ответа и ровно один PUT {nightly:{enabled:true}}', async () => {
    const c = render();
    await settle();
    const sw = findNodeByAttr(c, 'data-testid', 'wiki-nightly-switch')!;
    const toggle = findNodeByAttr(sw, 'role', 'switch')!;
    // по умолчанию — выключен (умолчание NA-2)
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    click(toggle, 'Разбирать по ночам');
    // до ответа: новое значение уже в сторе — UI тумблера не ждёт сети (мутация 1)
    expect(getWikiSettingsSnapshot()!.nightly.enabled).toBe(true);
    await settle();
    const puts = putCalls();
    expect(puts.length).toBe(1);
    expect(sentBody(puts[0])).toEqual({ nightly: { enabled: true } });
    expect(getWikiSettingsSnapshot()!.nightly.enabled).toBe(true);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  it('400 сохранения: текст записки, оптимистичное откатано, тумблер снова выключен', async () => {
    const c = render();
    await settle();
    req.mockImplementation(async (_url: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'PUT') throw httpError(400, { code: 'wiki_nightly', message: 'merged-блок ночного раздела кривой' });
      return server;
    });
    const sw = findNodeByAttr(c, 'data-testid', 'wiki-nightly-switch')!;
    const toggle = findNodeByAttr(sw, 'role', 'switch')!;
    click(toggle, 'Разбирать по ночам');
    expect(getWikiSettingsSnapshot()!.nightly.enabled).toBe(true); // оптимистично
    await settle();
    expect(has(c, 'Не сохранилось — попробуйте ещё раз.')).toBe(true);
    // откат стора (putWikiNightly, F1): снимок и тумблер — прежние
    expect(getWikiSettingsSnapshot()!.nightly.enabled).toBe(false);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
  });

  it("ошибки ввода: равные часы и 41 > 40 — текст у поля, PUT нет", async () => {
    const c = render();
    await settle();
    // Окно: конец = началу (3) — ошибка у поля, запроса нет
    const win = findNodeByAttr(c, 'data-testid', 'wiki-nightly-window')!;
    const selects = win.querySelectorAll('select');
    expect(selects.length).toBe(2);
    callProp(selects[1], 'onChange', { target: { value: '3' } });
    await settle();
    expect(has(c, 'Начало и конец окна совпадают')).toBe(true);
    expect(putCalls().length).toBe(0);

    // «Пакетов за ночь» 41 > 40: ошибка у поля при наборе; blur не отправляет невалидное
    const wrap = findNodeByAttr(c, 'data-testid', 'wiki-nightly-input-maxPackagesPerNight')!;
    const input = wrap.querySelectorAll('input')[0];
    callProp(input, 'onFocus');
    callProp(input, 'onChange', { target: { value: '41' } });
    await settle();
    expect(has(c, `Не больше ${NIGHTLY_MAX_PACKAGES} — иначе ночь упрётся в лимит «Решений»`)).toBe(true);
    callProp(input, 'onBlur');
    await settle();
    expect(putCalls().length).toBe(0);
    expect(getWikiSettingsSnapshot()!.nightly.maxPackagesPerNight).toBe(20);
  });

  it('валидное число «Пакетов за ночь» 12: ровно один PUT {nightly:{maxPackagesPerNight:12}}', async () => {
    const c = render();
    await settle();
    const wrap = findNodeByAttr(c, 'data-testid', 'wiki-nightly-input-maxPackagesPerNight')!;
    const input = wrap.querySelectorAll('input')[0];
    callProp(input, 'onFocus');
    callProp(input, 'onChange', { target: { value: '12' } });
    await settle();
    expect(putCalls().length).toBe(0); // посреди набора PUT нет: коммит на blur
    callProp(input, 'onBlur');
    await settle();
    // мутация (4): без putWikiNightly в commitNum здесь 0 PUT'ов — тест красный
    const puts = putCalls();
    expect(puts.length).toBe(1);
    expect(sentBody(puts[0])).toEqual({ nightly: { maxPackagesPerNight: 12 } });
    // ответ подтверждён — новое значение в снимке (мок мержит названные поля, как бэк)
    expect(getWikiSettingsSnapshot()!.nightly.maxPackagesPerNight).toBe(12);
  });

  it('валидное окно 03–06 → 03–08: ровно один PUT, в теле обе границы', async () => {
    const c = render();
    await settle();
    const win = findNodeByAttr(c, 'data-testid', 'wiki-nightly-window')!;
    const selects = win.querySelectorAll('select');
    callProp(selects[1], 'onChange', { target: { value: '8' } });
    await settle();
    const puts = putCalls();
    expect(puts.length).toBe(1);
    // tryWindow всегда зовёт обе границы (WikiNightlyBlock.tsx:267) — зафиксировано как есть
    expect(sentBody(puts[0])).toEqual({ nightly: { windowStartHour: 3, windowEndHour: 8 } });
    expect(getWikiSettingsSnapshot()!.nightly.windowEndHour).toBe(8);
  });

  it('валидные бюджет и «Пакетов на раздел»: ровно один PUT на поле, только своё поле', async () => {
    const c = render();
    await settle();

    const budgetInput = findNodeByAttr(c, 'data-testid', 'wiki-nightly-input-inputTokenBudget')!
      .querySelectorAll('input')[0];
    callProp(budgetInput, 'onFocus');
    callProp(budgetInput, 'onChange', { target: { value: '500000' } });
    await settle();
    callProp(budgetInput, 'onBlur');
    await settle();
    let puts = putCalls();
    expect(puts.length).toBe(1);
    expect(sentBody(puts[0])).toEqual({ nightly: { inputTokenBudget: 500000 } });
    expect(getWikiSettingsSnapshot()!.nightly.inputTokenBudget).toBe(500000);

    const secInput = findNodeByAttr(c, 'data-testid', 'wiki-nightly-input-maxPackagesPerSection')!
      .querySelectorAll('input')[0];
    callProp(secInput, 'onFocus');
    callProp(secInput, 'onChange', { target: { value: '8' } });
    await settle();
    callProp(secInput, 'onBlur');
    await settle();
    puts = putCalls();
    expect(puts.length).toBe(2); // второе поле — второй PUT, первый не повторился
    expect(sentBody(puts[1])).toEqual({ nightly: { maxPackagesPerSection: 8 } });
    expect(getWikiSettingsSnapshot()!.nightly.maxPackagesPerSection).toBe(8);
  });
});

// ─── LI-3: подпись о незаведённой вики под тумблером ───
// Состояние — из стора дерева (поля «initialized» в DTO настроек нет). Вики заводится
// тем же PUT'ом, что включает тумблер (LI-2): после подтверждённого включения блок
// перечитывает дерево, и подпись уходит без перезагрузки экрана. Дерево ещё не читали —
// состояния не знаем, подписи нет (выдумывать нечем).
describe('подпись «вики ещё не создана» (LI-3)', () => {
  function serveTree(initialized: boolean): void {
    req.mockImplementation(async (url: string) => {
      if (url === '/wiki/settings') return server;
      if (url.startsWith('/wiki/tree')) return { initialized, sections: [] };
      return null;
    });
  }

  // Мок как бэк LI-2: PUT с nightly.enabled=true заводит вики — с этого момента
  // GET /wiki/tree отвечает initialized:true. failTreeAfter — с какого по счёту чтения
  // дерево падает (для «исключение наружу не уходит»)
  function serveTreeCreatedOnEnable(failTreeAfter = Infinity): void {
    const base = req.getMockImplementation()!; // serveSettings() уже стоит в beforeEach
    let treeReads = 0;
    req.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/wiki/tree')) {
        treeReads += 1;
        if (treeReads >= failTreeAfter) throw httpError(500);
        return { initialized: (server.nightly as Record<string, unknown>).enabled === true, sections: [] };
      }
      return base(url, init);
    });
  }

  const treeGets = (): unknown[][] => req.mock.calls.filter((c) => String(c[0]).startsWith('/wiki/tree'));

  it('дерево не заведено — подпись под тумблером; после заведения — нет', async () => {
    serveTree(false);
    await act(async () => { await loadWikiTree(); });
    const c = render();
    await settle();
    expect(has(c, 'Вики ещё не создана — она создастся, как только вы включите ночной разбор.')).toBe(true);
    // вики появилась (так же, как её заведёт сервер при включении разбора): подпись уходит
    serveTree(true);
    await act(async () => { await loadWikiTree(); });
    await settle();
    expect(has(c, 'Вики ещё не создана')).toBe(false);
  });

  it('включение тумблера: PUT подтверждён — дерево перечитано, подпись исчезает без перезагрузки', async () => {
    serveTreeCreatedOnEnable();
    await act(async () => { await loadWikiTree(); });
    const c = render();
    await settle();
    expect(has(c, 'Вики ещё не создана — она создастся, как только вы включите ночной разбор.')).toBe(true);
    const sw = findNodeByAttr(c, 'data-testid', 'wiki-nightly-switch')!;
    const toggle = findNodeByAttr(sw, 'role', 'switch')!;
    click(toggle, 'Разбирать по ночам');
    await settle();
    expect(putCalls().length).toBe(1);
    expect(sentBody(putCalls()[0])).toEqual({ nightly: { enabled: true } });
    // мутация (6): без перечитки дерева после PUT здесь одна запись /wiki/tree и
    // живая подпись — обе строки краснеют
    expect(treeGets().length).toBe(2);
    expect(getWikiTreeSnapshot()!.initialized).toBe(true);
    expect(has(c, 'Вики ещё не создана')).toBe(false);
  });

  it('отказ перечитки дерева: настройки сохранены, исключение наружу не идёт', async () => {
    serveTreeCreatedOnEnable(2); // первая перечитка (до рендера) удачна, вторая — после PUT — падает
    await act(async () => { await loadWikiTree(); });
    const c = render();
    await settle();
    expect(has(c, 'Вики ещё не создана')).toBe(true);
    const sw = findNodeByAttr(c, 'data-testid', 'wiki-nightly-switch')!;
    const toggle = findNodeByAttr(sw, 'role', 'switch')!;
    click(toggle, 'Разбирать по ночам');
    await settle();
    // мутация (7): без .catch отказ перечитки вошёл бы в runAction и дал бы плашку
    // «Не удалось сохранить настройки» на сохранённые настройки
    expect(getWikiSettingsSnapshot()!.nightly.enabled).toBe(true);
    expect(has(c, 'Не удалось сохранить настройки')).toBe(false);
    expect(has(c, 'Не сохранилось')).toBe(false);
    // дерево осталось неперечитанным: подпись живёт до следующей удачной перечитки
    expect(getWikiTreeSnapshot()!.initialized).toBe(false);
    expect(has(c, 'Вики ещё не создана')).toBe(true);
  });

  it('дерево ещё не читали — подписи нет', async () => {
    const c = render();
    await settle();
    expect(has(c, 'Вики ещё не создана')).toBe(false);
  });
});

// ─── WN-6b: «Запустить сейчас», состояния кнопки и «отказано» в итоге ───
// Диалог — портал в document.body (тот же приём, что «Журнал»): его узлы ищутся от body.
describe('«Запустить сейчас» (WN-6b)', () => {
  function docBody(): AnyNode {
    return (globalThis as { document: { body: AnyNode } }).document.body;
  }
  function allNodes(root: AnyNode, out: AnyNode[] = []): AnyNode[] {
    out.push(root);
    for (const c of root.childNodes) allNodes(c, out);
    return out;
  }
  // Точное совпадение: «Запустить» в диалоге не должно схватить «Запустить сейчас» кнопки
  function buttonByExactText(root: AnyNode, text: string): AnyNode | null {
    return allNodes(root).find(n => n.nodeName === 'BUTTON' && textNodes(n).join('').trim() === text) ?? null;
  }
  const runBtn = (c: Cont) => findNodeByAttr(c, 'data-testid', 'wiki-nightly-run')!;
  const isDisabled = (n: AnyNode): boolean => (reactProps(n) as { disabled?: boolean }).disabled === true;
  const postCalls = (): unknown[][] => req.mock.calls.filter((c) => ((c[1] as RequestInit | undefined)?.method ?? 'GET') === 'POST');

  it('клик «Запустить сейчас»: диалог с лимитом пакетов из снимка; «Запустить» → ровно один POST; «Отмена» → 0', async () => {
    // 7, а не потолок NIGHTLY_MAX_PACKAGES: текст диалога берёт значение из снимка, не константу
    server = settings({ nightly: { enabled: true, maxPackagesPerNight: 7 } });
    const c = render();
    await settle();
    expect(isDisabled(runBtn(c))).toBe(false);

    click(runBtn(c), 'Запустить сейчас');
    expect(has(docBody(), 'Запустить ночной разбор сейчас?')).toBe(true);
    expect(has(docBody(), 'Хранитель разберёт новые чаты — не больше 7 пакетов за проход — и при включённом автоприменении сразу запишет найденное в вики. Откатить можно из „Журнала“.')).toBe(true);
    click(buttonByExactText(docBody(), 'Отмена')!, 'отмена');
    expect(has(docBody(), 'Запустить ночной разбор сейчас?')).toBe(false);
    expect(postCalls().length).toBe(0);

    click(runBtn(c), 'Запустить сейчас');
    click(buttonByExactText(docBody(), 'Запустить')!, 'запустить');
    await settle();
    const posts = postCalls();
    expect(posts.length).toBe(1);
    expect(String(posts[0][0])).toBe('/wiki/settings/nightly/run');
    // успех: стор оптимистично ставит проход (WN-6a) — кнопка выключена и говорит «идёт»
    // (здесь же краснеет мутация (9): без nightlyRunning в disabled кнопка осталась бы активной)
    expect(getWikiSettingsSnapshot()!.nightlyRunning).toBe(true);
    expect(isDisabled(runBtn(c))).toBe(true);
    expect(has(c, 'Идёт разбор…')).toBe(true);
  });

  it('nightlyRunning: кнопка disabled с «Идёт разбор…», без «Запустить сейчас»', async () => {
    server = settings({ nightly: { enabled: true }, nightlyRunning: true });
    const c = render();
    await settle();
    // мутация (9): без snapshot.nightlyRunning в disabled здесь краснеют обе строки
    expect(isDisabled(runBtn(c))).toBe(true);
    expect(has(c, 'Идёт разбор…')).toBe(true);
    expect(has(c, 'Запустить сейчас')).toBe(false);
    expect(has(c, 'Ночной разбор выключен')).toBe(false);
  });

  it('тумблер выключен: кнопка disabled с подсказкой «Ночной разбор выключен»', async () => {
    const c = render(); // умолчание NA-2: enabled=false
    await settle();
    expect(isDisabled(runBtn(c))).toBe(true);
    expect(has(c, 'Ночной разбор выключен')).toBe(true);
  });

  it('rejected=2: «отказано 2» в строке чисел; rejected=0 или поля нет — слова «отказано» нет', async () => {
    server = settings({ lastNight: LAST({ rejected: 2 }) });
    const c = render();
    await settle();
    // мутация (10): без ячейки rejected в итоге этой строки нет — тест красный
    expect(has(c, 'отказано 2')).toBe(true);

    server = settings({ lastNight: LAST({ rejected: 0 }) });
    const c0 = render();
    await settle();
    expect(has(c0, 'отказано')).toBe(false);

    server = settings({ lastNight: LAST({}) }); // старый итог без поля (аддитивность WN-2)
    const cN = render();
    await settle();
    expect(has(cN, 'отказано')).toBe(false);
  });

  it('409 wiki_nightly_disabled: текст отказа у кнопки, кнопка снова активна, прохода нет', async () => {
    server = settings({ nightly: { enabled: true } });
    const c = render();
    await settle();
    req.mockImplementation(async (url: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'POST') {
        throw httpError(409, { code: 'wiki_nightly_disabled', message: 'ночной разбор этого владельца выключен' });
      }
      return server;
    });
    click(runBtn(c), 'Запустить сейчас');
    click(buttonByExactText(docBody(), 'Запустить')!, 'запустить');
    await settle();
    expect(postCalls().length).toBe(1);
    expect(has(c, 'Ночной разбор выключен — запустить его нельзя')).toBe(true);
    // отказ — не старт: стор не ставит проход, кнопка возвращается в активное состояние
    expect(getWikiSettingsSnapshot()!.nightlyRunning).toBe(false);
    expect(isDisabled(runBtn(c))).toBe(false);
  });
});

// ─── J-F3: итог судья и цена в карточке ночи (доработка по приёмке Веры b0065470) ───
// Две независимые строки: «Отклонено кодом: C» — только при codeRejected>0, «Судья: …» —
// только при judgeCalls>0; кодовые отказы в строку судья не входят. Предупреждение об
// отложенных — независимо от обеих. Поля в ответе бэка всегда (J-J4), старый файл
// читается нулями — и при нулевых, и при отсутствующих полях строк нет.
describe('итог судья и цена ночи (J-F3)', () => {
  it('судья работал и код отказывал: «Отклонено кодом: 2» отдельной строкой, строка судья без него', async () => {
    server = settings({ lastNight: LAST({ judgeApplied: 1, judgeRejected: 1, codeRejected: 2, judgeCalls: 1, judgeCostUsd: 0.04 }) });
    const c = render();
    await settle();
    // мутации (11)/(13): без строки судья или с codeRejected, возвращённым в неё,
    // эти проверки краснеют (в первом случае строки нет, во втором — точная строка не совпадёт)
    expect(has(c, 'Судья: принял 1, отклонил 1; вызовов 1, $0.04')).toBe(true);
    expect(has(c, 'Отклонено кодом: 2')).toBe(true);
    // старой формы («…отклонил L, отклонено кодом C…») в карточке быть не должно
    expect(has(c, 'отклонено кодом 2')).toBe(false);
  });

  it('codeRejected=3, judgeCalls=0: только «Отклонено кодом: 3», строки «Судья:» нет', async () => {
    server = settings({ lastNight: LAST({ judgeApplied: 0, judgeRejected: 0, codeRejected: 3, judgeCalls: 0, judgeCostUsd: 0 }) });
    const c = render();
    await settle();
    // мутация (13): при старой форме здесь краснеет обе строки
    expect(has(c, 'Отклонено кодом: 3')).toBe(true);
    expect(has(c, 'Судья:')).toBe(false);
  });

  it('judgeCalls=2, codeRejected=0: строка судья без «отклонено кодом»', async () => {
    server = settings({ lastNight: LAST({ judgeApplied: 1, judgeRejected: 1, codeRejected: 0, judgeCalls: 2, judgeCostUsd: 1.234 }) });
    const c = render();
    await settle();
    expect(has(c, 'Судья: принял 1, отклонил 1; вызовов 2, $1.23')).toBe(true);
    expect(has(c, 'Отклонено кодом')).toBe(false);
  });

  it('цена: 0.04 → «$0.04», 0.1 → «$0.10», 1.234 → «$1.23», 0.0065 → «<$0.01», 0 → «$0.00»', async () => {
    // два знака: 0.1 → $0.10, 1.234 → $1.23
    server = settings({ lastNight: LAST({ judgeApplied: 1, judgeRejected: 0, codeRejected: 0, judgeCalls: 1, judgeCostUsd: 0.1 }) });
    const c = render();
    await settle();
    expect(has(c, 'Судья: принял 1, отклонил 0; вызовов 1, $0.10')).toBe(true);

    server = settings({ lastNight: LAST({ judgeApplied: 1, judgeRejected: 1, codeRejected: 0, judgeCalls: 2, judgeCostUsd: 1.234 }) });
    const c2 = render();
    await settle();
    expect(has(c2, 'Судья: принял 1, отклонил 1; вызовов 2, $1.23')).toBe(true);

    // меньше цента, но больше нуля: округление toFixed дало бы «$0.01» — карточка
    // приписала бы ночи несуществующий цент (дефект приёмки Веры: $0.0065 показывалась как $0.01)
    // мутация (14): без ветки «<$0.01» в fmtUsd эта проверка краснеет
    server = settings({ lastNight: LAST({ judgeApplied: 1, judgeRejected: 0, codeRejected: 0, judgeCalls: 1, judgeCostUsd: 0.0065 }) });
    const c3 = render();
    await settle();
    expect(has(c3, 'Судья: принял 1, отклонил 0; вызовов 1, <$0.01')).toBe(true);

    // ровно ноль — «$0.00», не «<$0.01»
    server = settings({ lastNight: LAST({ judgeApplied: 0, judgeRejected: 0, codeRejected: 0, judgeCalls: 1, judgeCostUsd: 0 }) });
    const c4 = render();
    await settle();
    expect(has(c4, 'Судья: принял 0, отклонил 0; вызовов 1, $0.00')).toBe(true);
  });

  it('нет вызовов и нет кодовых отказов: обеих строк нет (и у старого итога без полей)', async () => {
    server = settings({ lastNight: LAST({ judgeApplied: 0, judgeRejected: 0, codeRejected: 0, judgeCalls: 0, judgeCostUsd: 0 }) });
    const c = render();
    await settle();
    expect(has(c, 'Судья:')).toBe(false);
    expect(has(c, 'Отклонено кодом')).toBe(false);

    // старый keeper/nightly-last.json без judge-полей (аддитивность J-J4): строк тоже нет
    server = settings({ lastNight: LAST({}) });
    const cOld = render();
    await settle();
    expect(has(cOld, 'Судья:')).toBe(false);
    expect(has(cOld, 'Отклонено кодом')).toBe(false);
  });

  it('judgeDeferred=3: «Судья недоступен — ждут решения: 3»; =0 и без поля — нет', async () => {
    server = settings({ lastNight: LAST({ judgeDeferred: 3 }) });
    const c = render();
    await settle();
    // мутация (12): без предупреждения об отложенных эти строки краснеют
    expect(has(c, 'Судья недоступен — ждут решения: 3')).toBe(true);
    // предупреждение независимо от сводки: при нулевых вызовах сводки нет
    expect(has(c, 'Судья:')).toBe(false);

    server = settings({ lastNight: LAST({ judgeDeferred: 0 }) });
    const c0 = render();
    await settle();
    expect(has(c0, 'Судья недоступен')).toBe(false);

    // старая карточка без поля — того же не показываем
    server = settings({ lastNight: LAST({}) });
    const cN = render();
    await settle();
    expect(has(cN, 'Судья недоступен')).toBe(false);
  });

  it('judgeDeferredCause=execution_frozen: «Среда исполнения была заморожена…»; без категории — прежняя строка (S5)', async () => {
    // S4 называет настоящую причину отложенных (бэк: «среда исполнения была заморожена —
    // ждут решения: N», WikiNightlyService.cs:807-811); карточка — той же мысли своей формой
    server = settings({ lastNight: LAST({ judgeDeferred: 3, judgeDeferredCause: 'execution_frozen' }) });
    const c = render();
    await settle();
    // мутация (21): всегда прежняя строка в judgeDeferredLine → эта проверка краснеет
    expect(has(c, 'Среда исполнения была заморожена — ждут решения: 3')).toBe(true);
    expect(has(c, 'Судья недоступен')).toBe(false);

    // неизвестная категория — будущее значение контракта: прежняя строка (тот же приём,
    // что у WikiChatAnalyzeOutcome)
    server = settings({ lastNight: LAST({ judgeDeferred: 2, judgeDeferredCause: 'other' }) });
    const cOther = render();
    await settle();
    expect(has(cOther, 'Судья недоступен — ждут решения: 2')).toBe(true);
    expect(has(cOther, 'была заморожена')).toBe(false);

    // старый keeper/nightly-last.json без поля (аддитивность): прежняя строка
    server = settings({ lastNight: LAST({ judgeDeferred: 4 }) });
    const cOld = render();
    await settle();
    expect(has(cOld, 'Судья недоступен — ждут решения: 4')).toBe(true);
    expect(has(cOld, 'была заморожена')).toBe(false);
  });
});

// ─── S4: диагностика судьи в карточке и настройках ───
// Бэк уже записывает диагностику (S3: judgeRoutes/judgeModels/judgeFirstFailure в файле
// итога и GET, WikiSettingsController.cs:363-365) — новых запросов и записей здесь нет,
// карточка только рендерит снимок. Состояния: «работы не было» — ни строк, ни warning;
// «все вызовы отказали» — warning (маршруты, ждущие, первая причина) вместо сводки;
// «частичный успех» — warning и с фактически ответившими моделями; «ночь упала до
// судьи» (error без вызовов) — ложного отказа судьи нет. Сводка без отказа называет
// модели в порядке DTO; 'unknown' — словами; старый итог с null-полями — прежняя строка.
describe('диагностика судьи в карточке ночи (S4)', () => {
  it('работы не было: ни строки судья, ни warning', async () => {
    server = settings({ lastNight: LAST({
      judgeCalls: 0, judgeApplied: 0, judgeRejected: 0, judgeDeferred: 0, codeRejected: 0, judgeCostUsd: 0,
      judgeRoutes: [], judgeModels: [], judgeFirstFailure: null,
    }) });
    const c = render();
    await settle();
    // иглы — формы строк итога («Судья:», «Судья («), а не голое «Судья»: read-only
    // строка «Судья спорных правок» в «Чем разбирать» есть всегда и не относится к итогу
    // (мутация (22) здесь же: с живым warning при пустом judgeFirstFailure «не доведён» краснеет)
    expect(has(c, 'Судья:')).toBe(false);
    expect(has(c, 'Судья (')).toBe(false);
    expect(has(c, 'не доведён')).toBe(false);
  });

  it('все вызовы отказали: warning с маршрутами, ждущими и первой причиной; сводки нет', async () => {
    // мутация (22) (критерий c4): не рендерить warning по judgeFirstFailure (оставить
    // только прежний judgeDeferred) — эти две проверки краснеют по маршруту и первой причине
    server = settings({ lastNight: LAST({
      judgeCalls: 3, judgeApplied: 0, judgeRejected: 0, judgeDeferred: 3, codeRejected: 0, judgeCostUsd: 0,
      judgeRoutes: ['local', 'cloud'], judgeModels: [], judgeFirstFailure: 'вызов модели не удался',
    }) });
    const c = render();
    await settle();
    expect(has(c, 'Судья не доведён (маршруты: local, cloud; ждут решения: 3; первая причина: вызов модели не удался)')).toBe(true);
    expect(findNodeByAttr(c, 'data-testid', 'wiki-nightly-judge-failure')).not.toBeNull();
    // сводка не показывается: числа вставшего прохода — не итог
    expect(has(c, 'Судья:')).toBe(false);
    expect(has(c, 'Судья (')).toBe(false);
    // строка об отложенных остаётся отдельной и прежней (S5): она про число, warning — про причину
    expect(has(c, 'Судья недоступен — ждут решения: 3')).toBe(true);
  });

  it('порядок строк «по ходу ночи»: кодовые отказы — над отложенными и отказом судьи', async () => {
    // R-S2/S4 (дельта-ревью 79be632e): все три строки сразу — порядок меряется по DOM
    // (индексы детей карточки по data-testid), а не наличием строк: перестановка любых
    // двух соседних блоков краснеет. Состояние — «все вызовы отказали» плюс кодовые
    // отказы: код отверг 2 сам, у судья 3 ждут решения, первая причина названа. Сводки
    // при warning нет — в порядке она не участвует.
    server = settings({ lastNight: LAST({
      judgeCalls: 3, judgeApplied: 0, judgeRejected: 0, judgeDeferred: 3, codeRejected: 2, judgeCostUsd: 0,
      judgeRoutes: ['local', 'cloud'], judgeModels: [], judgeFirstFailure: 'вызов модели не удался',
    }) });
    const c = render();
    await settle();
    // мутация (26): вернуть кодовые отказы под строку отложенных (прежний порядок) —
    // iCode > iDef, эти проверки краснеют; перестановка отложенных и warning судьи — iDef > iFail
    const card = findNodeByAttr(c, 'data-testid', 'wiki-nightly-card')!;
    const idx = (testid: string) => card.children.findIndex(ch => ch.getAttribute('data-testid') === testid);
    const iCode = idx('wiki-nightly-code-rejected');
    const iDef = idx('wiki-nightly-judge-deferred');
    const iFail = idx('wiki-nightly-judge-failure');
    // все три строки на месте: без этого порядок ниже тривиален на отсутствующих
    expect(iCode).toBeGreaterThanOrEqual(0);
    expect(iDef).toBeGreaterThanOrEqual(0);
    expect(iFail).toBeGreaterThanOrEqual(0);
    expect(iCode).toBeLessThan(iDef);
    expect(iDef).toBeLessThan(iFail);
    // сами строки — прежние форм (порядок их не меняет)
    expect(has(c, 'Отклонено кодом: 2')).toBe(true);
    expect(has(c, 'Судья недоступен — ждут решения: 3')).toBe(true);
    expect(has(c, 'Судья не доведён (маршруты: local, cloud; ждут решения: 3; первая причина: вызов модели не удался)')).toBe(true);
  });

  it('порядок без предупреждения судьи: кодовые отказы → отложенные → сводка', async () => {
    // R-S2/S4 дельта-2 (дельта-ревью 0e8499b7): прежний тест мерил порядок только в
    // warning-состоянии, где сводки нет. Здесь: судья работал (первого отказа нет,
    // сводка рендерится), код отказывал и часть работ осталась — все три строки на
    // месте, порядок меряется по DOM (индексы детей карточки по data-testid):
    // кодовые отказы → отложенные → сводка.
    server = settings({ lastNight: LAST({
      judgeCalls: 2, judgeApplied: 1, judgeRejected: 1, judgeDeferred: 3, codeRejected: 2, judgeCostUsd: 0.04,
      judgeRoutes: ['cloud'], judgeModels: ['gpt-5'], judgeFirstFailure: null,
    }) });
    const c = render();
    await settle();
    // мутация (27): переставить в коде строку отложенных и сводку — iDef > iLine, эти
    // проверки краснеют; вернуть кодовые отказы под отложенные — iCode > iDef
    const card = findNodeByAttr(c, 'data-testid', 'wiki-nightly-card')!;
    const idx = (testid: string) => card.children.findIndex(ch => ch.getAttribute('data-testid') === testid);
    const iCode = idx('wiki-nightly-code-rejected');
    const iDef = idx('wiki-nightly-judge-deferred');
    const iLine = idx('wiki-nightly-judge-line');
    // все три строки на месте: без этого порядок ниже тривиален на отсутствующих
    expect(iCode).toBeGreaterThanOrEqual(0);
    expect(iDef).toBeGreaterThanOrEqual(0);
    expect(iLine).toBeGreaterThanOrEqual(0);
    expect(iCode).toBeLessThan(iDef);
    expect(iDef).toBeLessThan(iLine);
    // сами строки — прежние форм (порядок их не меняет)
    expect(has(c, 'Отклонено кодом: 2')).toBe(true);
    expect(has(c, 'Судья недоступен — ждут решения: 3')).toBe(true);
    expect(has(c, 'Судья (gpt-5): принял 1, отклонил 1; вызовов 2, $0.04')).toBe(true);
  });

  it('частичный успех: warning и с фактически ответившими моделями; сводки нет', async () => {
    server = settings({ lastNight: LAST({
      judgeCalls: 4, judgeApplied: 2, judgeRejected: 1, judgeDeferred: 1, codeRejected: 0, judgeCostUsd: 0.12,
      judgeRoutes: ['cloud'], judgeModels: ['gpt-5', 'unknown'], judgeFirstFailure: 'пустой ответ модели',
    }) });
    const c = render();
    await settle();
    expect(has(c, 'Судья не доведён (маршруты: cloud; ответили: gpt-5, движок не сообщил имя; ждут решения: 1; первая причина: пустой ответ модели)')).toBe(true);
    expect(has(c, 'Судья (')).toBe(false);
    expect(has(c, 'unknown')).toBe(false);
  });

  it('ночь упала до судьи (error, вызовов не было): ложного отказа судьи нет', async () => {
    // outcome=error до первого вызова: бэк там диагностики не ставит (judgeFirstFailure=null,
    // judgeRoutes/judgeModels — пустые списки, Pass.cs:136-138) — карточка не выдумывает отказ
    server = settings({ lastNight: LAST({
      outcome: 'error', judgeCalls: 0, judgeApplied: 0, judgeRejected: 0, judgeDeferred: 0, codeRejected: 0, judgeCostUsd: 0,
      judgeRoutes: [], judgeModels: [], judgeFirstFailure: null,
    }) });
    const c = render();
    await settle();
    expect(has(c, 'Судья:')).toBe(false);
    expect(has(c, 'Судья (')).toBe(false);
    expect(has(c, 'не доведён')).toBe(false);
    expect(has(c, 'Ночь прервалась из-за сбоя. Повторим следующей ночью.')).toBe(true);
  });

  it('сводка без отказа: модели в порядке DTO; unknown словами; старый итог — прежняя строка', async () => {
    server = settings({ lastNight: LAST({
      judgeCalls: 2, judgeApplied: 1, judgeRejected: 1, codeRejected: 0, judgeCostUsd: 0.04,
      judgeRoutes: ['cloud'], judgeModels: ['gpt-5', 'glm-4.6'], judgeFirstFailure: null,
    }) });
    const c = render();
    await settle();
    // мутация (23): без списка моделей в judgeSummaryLine эта проверка краснеет
    expect(has(c, 'Судья (gpt-5, glm-4.6): принял 1, отклонил 1; вызовов 2, $0.04')).toBe(true);

    // порядок списка — порядок DTO: обратный список даёт обратную строки
    server = settings({ lastNight: LAST({
      judgeCalls: 2, judgeApplied: 1, judgeRejected: 1, codeRejected: 0, judgeCostUsd: 0.04,
      judgeRoutes: ['cloud'], judgeModels: ['glm-4.6', 'gpt-5'], judgeFirstFailure: null,
    }) });
    const c2 = render();
    await settle();
    expect(has(c2, 'Судья (glm-4.6, gpt-5): принял 1, отклонил 1; вызовов 2, $0.04')).toBe(true);
    expect(has(c2, 'Судья (gpt-5, glm-4.6)')).toBe(false);

    // 'unknown' — метка бэка («вердикт вынесен, имени модель не назвала», WikiJudgeSweep.cs:105):
    // человеку — словами. Мутация (24): без перевода в judgeModelNames краснеет
    server = settings({ lastNight: LAST({
      judgeCalls: 1, judgeApplied: 1, judgeRejected: 0, codeRejected: 0, judgeCostUsd: 0.01,
      judgeRoutes: ['local'], judgeModels: ['unknown'], judgeFirstFailure: null,
    }) });
    const cU = render();
    await settle();
    expect(has(cU, 'Судья (движок не сообщил имя): принял 1, отклонил 0; вызовов 1, $0.01')).toBe(true);
    expect(has(cU, 'unknown')).toBe(false);

    // старый итог: null-поля («диагностики не собирали») — прежняя строка без скобок,
    // а не «не измерено»
    server = settings({ lastNight: LAST({
      judgeCalls: 1, judgeApplied: 1, judgeRejected: 0, codeRejected: 0, judgeCostUsd: 0.04,
      judgeRoutes: null, judgeModels: null, judgeFirstFailure: null,
    }) });
    const cOld = render();
    await settle();
    expect(has(cOld, 'Судья: принял 1, отклонил 0; вызовов 1, $0.04')).toBe(true);
    expect(has(cOld, 'Судья (')).toBe(false);
    expect(has(cOld, 'не измерено')).toBe(false);

    // кодовый отказ — и с моделью в сводке остаётся отдельной строкой (J-F3 не сломан)
    server = settings({ lastNight: LAST({
      judgeCalls: 2, judgeApplied: 1, judgeRejected: 1, codeRejected: 3, judgeCostUsd: 0.04,
      judgeRoutes: ['cloud'], judgeModels: ['gpt-5'], judgeFirstFailure: null,
    }) });
    const cC = render();
    await settle();
    expect(has(cC, 'Судья (gpt-5): принял 1, отклонил 1; вызовов 2, $0.04')).toBe(true);
    expect(has(cC, 'Отклонено кодом: 3')).toBe(true);
  });

  it('«Чем разбирать»: строка о судье и её подпись; ноль контролов и ноль записей маршрута', async () => {
    // мутация (25): без третьей строки и её подписи эти проверки краснеют
    const c = render();
    await settle();
    expect(has(c, 'Судья спорных правок')).toBe(true);
    expect(has(c, 'Настраивается в „Поставщиках моделей“ → „Применение“')).toBe(true);
    const eng = findNodeByAttr(c, 'data-testid', 'wiki-nightly-engine')!;
    expect(eng.querySelectorAll('select,button,input').length).toBe(0);
    const note = findNodeByAttr(c, 'data-testid', 'wiki-nightly-judge-route-note')!;
    expect(note.querySelectorAll('select,button,input').length).toBe(0);
    // ни одной записи настроек (PUT'ов) карточка не делает: редактор маршрута — не здесь
    expect(putCalls().length).toBe(0);
  });

  it('узкая раскладка: сетка «Чем разбирать» от narrow, строки диагностики — без nowrap и ширины', () => {
    // Сетка «Чем разбирать» строится той же nightlyFieldCols(narrow), что поля (М3):
    // узко — одна колонка, третья строка входит в неё же. Решения «узко» здесь нет —
    // оно у теста useWikiNarrow (M0); здесь — что новые строки не ломают перенос:
    // страж по образцу тестов порядка в WikiSettings.test.ts (поиск по исходнику), но
    // регулярками: ловит любую запись свойства, а не одну её форму — двойные кавычки
    // («nowrap»), 'minWidth'/'maxWidth' и отступ после «:» тоже краснеют. По ширине —
    // любое «*Width:» (и голое «width:»): строке read-only текста фиксированная ширина
    // не нужна ни в одной форме.
    expect(nightlyFieldCols(true)).toBe('1fr');
    const src = readFileSync(fileURLToPath(new URL('../WikiNightlyBlock.tsx', import.meta.url)), 'utf8');
    for (const id of ['wiki-nightly-judge-failure', 'wiki-nightly-judge-route-note']) {
      const i = src.indexOf(id);
      expect(i).toBeGreaterThanOrEqual(0);
      const openTag = src.slice(i, src.indexOf('>', i)); // style элемента — внутри его открывающего тега
      expect(openTag).not.toMatch(/whiteSpace:\s*['"]nowrap['"]/);
      expect(openTag).not.toMatch(/[Ww]idth:/);
    }
  });
});

// ─── W8b: список исполнителей только для чтения и разбивка последней ночи ───
// Те же снимки стора, новых запросов нет: nightly.executors (список места) и
// lastNight.executors (разбивка итога). Только текст, без контролов. Порядок — порядок
// списка, не сортировать. analyzed — попытки, не чаты (доработка бэка W5 №2).
describe('исполнители ночи и разбивка итога (W8b)', () => {
  const pad2 = (n: number) => String(n).padStart(2, '0');
  // ISO со смещением машины теста: бэк отдаёт DateTimeOffset со смещением, карточка
  // обязана показать локальное время — «00:41» на любой машине прогона
  const localIso = (h: number, m: number): string => {
    const off = -new Date(2026, 10, 12, h, m).getTimezoneOffset();
    const sign = off >= 0 ? '+' : '-';
    const a = Math.abs(off);
    return `2026-11-12T${pad2(h)}:${pad2(m)}:00${sign}${pad2(Math.floor(a / 60))}:${pad2(a % 60)}`;
  };

  it('непустой список: точная строка «Исполнители: Strata, Qwen 27B (назначает администратор)», в порядке списка', async () => {
    server = settings({ nightly: { executors: [{ engine: 'local', title: 'Strata' }, { engine: 'gml', title: 'Qwen 27B' }] } });
    const c = render();
    await settle();
    expect(has(c, 'Исполнители: Strata, Qwen 27B (назначает администратор)')).toBe(true);
    // общая подсказка при названных исполнителях не показывается: скобка строки говорит
    // то же самое (мутация 17: с живой подсказкой эта проверка краснеет)
    expect(has(c, 'Назначает администратор в «Поставщиках моделей».')).toBe(false);
    // только текст, без контролов
    const note = findNodeByAttr(c, 'data-testid', 'wiki-nightly-executors-note')!;
    expect(note.querySelectorAll('select,button,input').length).toBe(0);

    // порядок — списка стора: обратный список даёт обратную строку
    server = settings({ nightly: { executors: [{ engine: 'gml', title: 'Qwen 27B' }, { engine: 'local', title: 'Strata' }] } });
    const c2 = render();
    await settle();
    expect(has(c2, 'Исполнители: Qwen 27B, Strata (назначает администратор)')).toBe(true);
    expect(has(c2, 'Исполнители: Strata, Qwen 27B')).toBe(false);
  });

  it('пустой список или поля нет (старый бэк): строки «Исполнители:» нет, подсказка прежняя', async () => {
    server = settings({ nightly: { executors: [] } });
    const c = render();
    await settle();
    expect(has(c, 'Исполнители:')).toBe(false);
    expect(has(c, 'Назначает администратор в «Поставщиках моделей».')).toBe(true);

    server = settings(); // старый бэк без поля — то же «списка нет»
    const c2 = render();
    await settle();
    expect(has(c2, 'Исполнители:')).toBe(false);
    expect(has(c2, 'Назначает администратор в «Поставщиках моделей».')).toBe(true);
  });

  it('разбивка: «Qwen 27B: 7 попыток» и «…, выбыл в 00:41» у выбывшего; доживший — без суффикса', async () => {
    server = settings({ lastNight: LAST({ executors: [
      { engine: 'local', title: 'Strata', analyzed: 9, rejected: 0, inputTokens: 123000, withdrawnAt: null },
      { engine: 'gml', title: 'Qwen 27B', analyzed: 7, rejected: 1, inputTokens: 80000, withdrawnAt: localIso(0, 41) },
    ] }) });
    const c = render();
    await settle();
    expect(has(c, 'Strata: 9 попыток')).toBe(true);
    // мутация (15): без суффикса «, выбыл в …» эта строка краснеет
    expect(has(c, 'Qwen 27B: 7 попыток, выбыл в 00:41')).toBe(true);
    expect(has(c, 'Strata: 9 попыток, выбыл')).toBe(false);
    // порядок строк — порядок списка
    const t = texts(c).join(' ');
    expect(t.indexOf('Strata: 9 попыток')).toBeGreaterThanOrEqual(0);
    expect(t.indexOf('Strata: 9 попыток') < t.indexOf('Qwen 27B: 7 попыток')).toBe(true);
    // только текст, без контролов
    const block = findNodeByAttr(c, 'data-testid', 'wiki-nightly-executors')!;
    expect(block.querySelectorAll('select,button,input').length).toBe(0);
  });

  it('дубль имени движка: обе строки на месте, warning React о ключах не идёт', async () => {
    // правленный руками файл стора до дедупа (T1): два элемента с одним engine. Ключ
    // строки — engine + индекс (хвост R-W8b п.1): один engine дал бы равные ключи.
    // Мутация (18): вернуть key={e.engine} → проверка warning краснеет (React 19 печатает
    // «Encountered two children with the same key» в console.error, dev-сборка).
    server = settings({ lastNight: LAST({ executors: [
      { engine: 'local', title: 'Strata', analyzed: 9, rejected: 0, inputTokens: 123000, withdrawnAt: null },
      { engine: 'local', title: 'Strata', analyzed: 4, rejected: 0, inputTokens: 50000, withdrawnAt: null },
    ] }) });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const c = render();
      await settle();
      expect(has(c, 'Strata: 9 попыток')).toBe(true);
      expect(has(c, 'Strata: 4 попытки')).toBe(true);
      const block = findNodeByAttr(c, 'data-testid', 'wiki-nightly-executors')!;
      expect(block.children.length).toBe(2); // обе строки — элементы, не «одна вместо двух»
      const keyWarn = errSpy.mock.calls.some((args) => String(args[0] ?? '').includes('same key'));
      expect(keyWarn).toBe(false);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('withdrawnAt нечитаемый («not-a-date»): без суффикса «выбыл в», без «NaN», рендер не падает', async () => {
    // хвост R-W8b п.3: время строится только из читаемой даты (localClockText, тот же
    // приём, что у nightRangeText). Мутация (19): убрать ветку isNaN в localClockText →
    // суффикс «выбыл в NaN:NaN» вернулся бы.
    server = settings({ lastNight: LAST({ executors: [
      { engine: 'e1', title: 'M1', analyzed: 3, rejected: 0, inputTokens: 100, withdrawnAt: 'not-a-date' },
    ] }) });
    const c = render();
    await settle();
    expect(has(c, 'M1: 3 попытки')).toBe(true);
    expect(has(c, 'выбыл в')).toBe(false);
    expect(has(c, 'NaN')).toBe(false);
  });

  it('склонение через plural: 1 попытка / 2 попытки / 5 попыток / 11 попыток', async () => {
    // мутация (16): без plural (всегда «попытка») эти проверки краснеют
    server = settings({ lastNight: LAST({ executors: [
      { engine: 'e1', title: 'M1', analyzed: 1, rejected: 0, inputTokens: 1 },
      { engine: 'e2', title: 'M2', analyzed: 2, rejected: 0, inputTokens: 1 },
      { engine: 'e3', title: 'M3', analyzed: 5, rejected: 0, inputTokens: 1 },
      { engine: 'e4', title: 'M4', analyzed: 11, rejected: 0, inputTokens: 1 },
    ] }) });
    const c = render();
    await settle();
    expect(has(c, 'M1: 1 попытка')).toBe(true);
    expect(has(c, 'M2: 2 попытки')).toBe(true);
    expect(has(c, 'M3: 5 попыток')).toBe(true);
    expect(has(c, 'M4: 11 попыток')).toBe(true);
  });

  it('null «не измерено», пустой список, поля нет: блока нет, ошибки нет, итог читается как обычно', async () => {
    server = settings({ lastNight: LAST({ executors: null }) });
    const c = render();
    await settle();
    expect(has(c, 'попытк')).toBe(false);
    expect(has(c, '7 чатов отобрано')).toBe(true);

    server = settings({ lastNight: LAST({ executors: [] }) }); // путь без названных исполнителей
    const c2 = render();
    await settle();
    expect(has(c2, 'попытк')).toBe(false);
    expect(has(c2, '7 чатов отобрано')).toBe(true);

    server = settings({ lastNight: LAST({}) }); // старый файл итога без поля
    const c3 = render();
    await settle();
    expect(has(c3, 'попытк')).toBe(false);
    expect(has(c3, '7 чатов отобрано')).toBe(true);
  });
});

// ─── М3: сетки полей и итога ночи от узкости контейнера (П1) ───
// Чистые функции, без DOM: решение «узко» проверяет тест useWikiNarrow (M0), здесь —
// только отображение narrow → сетка. Узко: поля в одну колонку (в панели 340 px две
// колонки по ~145 px), итог 2×N (пять клеток по ~60 px ломают подписи по слогам).
describe('узкие сетки полей и итога (М3)', () => {
  it('сетка полей: узко — 1fr, широко — 1fr 1fr', () => {
    expect(nightlyFieldCols(true)).toBe('1fr');
    expect(nightlyFieldCols(false)).toBe('1fr 1fr');
  });

  it('сетка итога: узко — 1fr 1fr при любом числе клеток, широко — repeat(N, 1fr)', () => {
    // 5 клеток — с «отказано», 4 — без него: число передаёт вызывающий, функция его не придумывает
    expect(lastNightCols(true, 5)).toBe('1fr 1fr');
    expect(lastNightCols(true, 4)).toBe('1fr 1fr');
    expect(lastNightCols(false, 5)).toBe('repeat(5, 1fr)');
    expect(lastNightCols(false, 4)).toBe('repeat(4, 1fr)');
  });
});

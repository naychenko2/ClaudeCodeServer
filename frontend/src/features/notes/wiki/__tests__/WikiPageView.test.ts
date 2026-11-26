// Рендер-тест страницы вики (S5b + доработка + хвосты ревью S5b): обычная страница —
// заголовок, мета, плашка «только чтение»; порядок секций на экране — порядок ФАЙЛА,
// нарочно неканоничного в фикстуре (канонический порядок пишет Хранитель, ADR-035
// решение 3 — витрина не переупорядочивает); хроника — «О чём» строкой-описанием + три
// свои секции; сноска — маркер в тексте и блок «Источники» из определений; длинная строка
// без пробелов — стиль переноса задан; неразобранная шапка — плашка и имя файла, а не
// молчаливый pageKey; дрейф — поле ответа бэка (не шапка status): плашка + «Принять как
// есть» только при drift=true, после успешного adopt страница перечитывается и плашка
// уходит по drift=false нового ответа; отказ adopt называется, плашка остаётся; сирота —
// плашка «проект удалён»; на странице нет ни одного контрола правки текста (критерий c3).
//
// Стор S5a НЕ мокан: мокан только его транспорт (offline.request) и signalr — загрузка
// страницы и adopt идут по настоящему пути lib/wiki → request (тот же приём, что в
// WikiTab.test). Экран читает слот «последней прочитанной страницы» (доработка S5b M2),
// поэтому тест начинает с настоящей загрузки: моканный GET /wiki/page → стор → экран.
//
// Мутации этого прогона (вывод — в отчёте задачи):
//  (1) сортировать секции по каноническому порядку → «порядок секций» краснеет;
//  (2) снять overflowWrap у строки секции → «длинная строка» краснеет;
//  (3) убрать плашку нераспознанной шапки → «шапка не разобрана» краснеет;
//  (4) считать разобранной любую закрытую ограду (не проверять тип) → «тип вне десяти видов» краснеет;
//  (5) убрать state из PAGE_TYPE → «шапка rule/term/state разобрана» краснеет (d7ea8ba0).
// Прежние мутации шага S5b (дрейф из поля ответа, перечитывание после adopt) проверялись там.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createElement } from 'react';
import type { Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  mount, installFakeDom, uninstallFakeDom, findNodeByAttr, textNodes, reactProps,
} from '../../../../components/chat/__tests__/fakeDom';
import { WikiPageView, parseWikiPage } from '../WikiPageView';
import { ReplacementDot } from '../WikiUnifiedChrome';
import {
  __test as wikiStore, consumeOpenWikiPage, loadWikiPage, wikiActiveLines, wikiOverridesOf,
  type WikiPageDto, type WikiPageAuthoredDto, type WikiPageLinkDto, type WikiOverrideDto, type WikiPageOverriddenDto, type WikiRelatedGroupDto,
} from '../../../../lib/wiki';
import { FOOTNOTE_TEXT, fmtDayMonth } from '../WikiFootnotePopover';

// Мок с сохранением остальных экспортов: компонент берёт эти модули через кит хоста,
// а цепочка кита шире собственных импортов теста — full-replacement мок рвётся на
// первом недостающем имени. Паттерн — как в NotesPage.test.ts.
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

// Флаги управляются тестом: по умолчанию выключены — прежние тесты видят прежний вид;
// блок F3a включает и llm-wiki
const flags = vi.hoisted(() => ({ on: new Set<string>() }));
vi.mock('../../../../lib/featureFlags', async (orig) => ({
  ...await orig<typeof import('../../../../lib/featureFlags')>(),
  useFeature: (k: string) => flags.on.has(k),
}));
const openChat = vi.hoisted(() => vi.fn());
vi.mock('../../../../lib/openChat', async (orig) => ({
  ...await orig<typeof import('../../../../lib/openChat')>(),
  openChatById: openChat,
}));
// useIsMobile мокан (приём WikiPurgeBlock.test): тач-цель пункта «Связанных» проверяется
// на телефоне. Мок по относительному пути ловит и цепочку через кит. По умолчанию false —
// прежние тесты видят прежний (десктопный) вид.
const { mobileFlag } = vi.hoisted(() => ({ mobileFlag: { v: false } }));
vi.mock('../../../../lib/breakpoints', async (orig) => ({
  ...await orig<typeof import('../../../../lib/breakpoints')>(),
  useIsMobile: () => mobileFlag.v,
}));

import { request } from '../../../../lib/offline';

type MockFn = ReturnType<typeof vi.fn>;
const req = request as unknown as MockFn;

const SECTION = {
  key: 'projects/p1', name: 'AI Home', orphan: false, local: false, sphereReserved: false, pageCount: 5,
};
const ORPHAN_SECTION = { ...SECTION, key: 'projects/dead', name: null, orphan: true };
const PAGE_KEY = 'projects/p1/gleb';
const ORPHAN_PAGE_KEY = 'projects/dead/gleb';

// Обычная страница — как её пишет Хранитель (5 сносок — та же плотность, что в c4)
const PAGE_PLAIN = `---
type: entity
kind: person
summary: Ревьюер AI Home: находки по severity, фронт и звук
aliases: [Глеб, @gleb]
sources: [карточка-1, карточка-2, карточка-3, карточка-4, карточка-5]
updated: 2026-10-27
status: active
---

# Глеб (ревьюер)

## Сводка
- Ведёт код-ревью AI Home: находки по severity, соглашения проекта.[^s1]
- Закрывает ревью фронта и звука до пятницы.[^s2]
- Ревью заметного UI идёт после прогона субагента.[^s3]

## Хронология
- 01.09.2026 Взял ревью линии «Персоны-Fold».[^s1]
- 20.10.2026 Принял ревью звука.[^s2]

## Противоречия
- Кто ревьюит звук: источник говорит «Глеб».[^s2]

## История
- 01.09.2026 → 20.10.2026 Глеб ревьюит только бэкенд.[^s4] · заменено[^s5]

[^s1]: [[Чат «Ревью фронта»]] — «Глеб ведёт код-ревью фронта с августа»
[^s2]: [[Чат «Ревью звука»]] — «закрываю ревью фронта и звука до пятницы»
[^s3]: [[Задача «Ревью UI»]] — «сначала прогон designer, потом ревью»
[^s4]: [[Досье «волна 1»]] — «Глеб ревьюит только бэкенд»
[^s5]: [[Чат «Ревью звука»]] — «звук тоже на Глебе»`;

// Та же страница с status: drift в шапке. Шапку пишет модель, и сама по себе она плашку не
// поднимает: сигнал дрейфа — поле ответа бэка (доработка S5b M1)
const PAGE_DRIFT = PAGE_PLAIN.replace('status: active', 'status: drift');

const PAGE_CHRONICLE = `---
type: chronicle
summary: Кто берёт ревью звука
sources: [карточка-1]
updated: 2026-10-23
status: active
---

# Ревью звука · 20.10.2026

## О чём
Кто берёт ревью звука, пока Вера на QA редактора видео.

## Что решили
- Глеб закрывает ревью фронта и звука до пятницы.[^s1]
- Вера ведёт QA редактора видео.[^s1]

## Что выяснили
- Без отдельного ревьюера находки по звуку копились две недели.[^s1]

## Открытые вопросы
- Кто ревьюит звук после пятницы — не решили.

[^s1]: [[Чат «Ревью звука»]] — «закрываю ревью фронта и звука до пятницы»`;

// Та же страница, но секции нарочно НЕ в каноническом порядке (Противоречия и История
// раньше Сводки и Хронологии): так тест видит, что экран отдаёт порядок файла, а не
// пересобирает его по канону (канон пишет Хранитель — ADR-035, решение 3)
const PAGE_SCRAMBLED = `---
type: entity
kind: person
summary: Ревьюер AI Home
updated: 2026-10-27
status: active
---

# Глеб (ревьюер)

## Противоречия
- Кто ревьюит звук: источник говорит «Глеб».

## История
- 01.09.2026 → 20.10.2026 Глеб ревьюит только бэкенд.

## Сводка
- Ведёт код-ревью AI Home.

## Хронология
- 01.09.2026 Взял ревью линии «Персоны-Fold».
`;

// Страница без шапки вовсе (ни ограды, ни заголовка): витрина её всё равно показывает,
// но называет: плашка + имя файла в заголовке вместо молчаливого pageKey
const PAGE_NO_FM = `## Сводка
- Ведёт код-ревью AI Home.
`;

// Ограда есть, но тип вне десяти видов — бэк такую шапку не принимает (WikiFrontmatter.cs:146),
// и витрина не притворяется, что прочитала её
const PAGE_BAD_TYPE = `---
type: mystery
status: active
---

# Загадка

## Сводка
- Типа из десяти здесь нет.
`;

// Новые виды синтеза rule/term/state (ADR-039, решение 3): бэк принимает их шапки
// (WikiFrontmatter.cs:33-35), и витрина обязана читать их как разобранные — плашка
// на валидной шапке была дефектом d7ea8ba0. Заголовки и текст страниц не содержат
// подписей словаря — чтобы проверка «подпись на экране» ловила кикер, а не текст страницы.
const PAGE_RULE = `---
type: rule
summary: Порядок, по которому витрина читает шапку
status: active
---

# Чтение шапки

## Сводка
- Ключ словаря — значение поля type.
`;

const PAGE_TERM = `---
type: term
summary: Что значит слово «прочитанная» на этой странице
status: active
---

# Прочитанная

## Сводка
- Так витрина называет шапку с известным типом.
`;

const PAGE_STATE = `---
type: state
as_of: 2026-11-11
summary: Как обстоит дело с видами страниц сейчас
status: active
---

# Виды страниц сейчас

## Сводка
- Бэк знает десять видов, витрина читает все десять.
`;

// Строка из 200 символов без пробелов — и в секции, и вне секций: без заданного переноса
// она расходится за панель (тот же класс, что у заголовка h2 и целей «Источников»)
const LONG_LINE = 'и'.repeat(200);
const PAGE_LONG = `---
type: entity
status: active
---

# Длинная строка

${LONG_LINE}

## Сводка
- ${LONG_LINE}
`;

// «Связанные» (2Б, Q1-S7): две непустые группы — сосед по сноске (source) и обратные ссылки,
// одна из них из «Общего» (цепочка вверх). Пути — форма бэка (путь под pages/,
// WikiController.cs:309): «Проекты/{id}/…», «Общее/…»; порядок — бэковый (по приоритету kind)
// section — ключ раздела цели (очередь 2, B3): его отдаёт бэк, экран его не выводит из пути
const RELATED_TWO: WikiRelatedGroupDto[] = [
  {
    kind: 'source',
    items: [{ pageKey: 'Проекты/p1/Источники/Чат.md', title: 'Чат «Ревью фронта»', type: 'source', section: 'projects/p1' }],
  },
  {
    kind: 'backlinks',
    items: [
      { pageKey: 'Проекты/p1/Решения/р1.md', title: 'Ревюить звук до пятницы', type: 'rule', section: 'projects/p1' },
      { pageKey: 'Общее/Термины/звук.md', title: 'Ревью звука', type: null, section: 'common' },
    ],
  },
];

// Ссылки текста страницы (очередь 2, B4): [[…]] в строках секций — с подписью («|форма»),
// без неё и неразрешённая («вбок», вне раздела и цепочки вверх). Формулировки текста
// ссылок — ровно те, что отдаёт бэк в links[].text: внутренность скобок как написана.
const PAGE_LINKS = `---
type: entity
status: active
---

# Конвейер

## Сводка
- См. [[Конвейер сборки|конвейер]]. И боковое [[Вбок]].
- Другая страница [[Прочная]] без подписи.
`;

// Пустая подпись (тот же формат, что тестит бэковый автосвязыватель): показывается цель
const PAGE_LINK_EMPTY = `---
type: entity
status: active
---

# Пустая подпись

## Сводка
- Идёт по [[Пустая|]] дальше.
`;

// Дубль текста: одна цель названа дважды в одной строке (B4, доработка 1)
const PAGE_LINK_DUP = `---
type: entity
status: active
---

# Дубль

## Сводка
- Первый раз [[Дубль]]. И второй раз [[Дубль]].
`;

const LINKS_MIXED: WikiPageLinkDto[] = [
  { text: 'Конвейер сборки|конвейер', path: 'Проекты/p1/Конвейер.md', section: 'projects/p1' },
  { text: 'Прочная', path: 'Общее/Термины/прочное.md', section: 'common' },
  { text: 'Вбок', path: null, section: null },
];

type Cont = ReturnType<typeof mount>['container'];
type AnyNode = Cont;

const roots: Root[] = [];

// Мок транспорта и настоящая загрузка страницы в стор: экран читает слот «последней
// прочитанной страницы» (доработка S5b M2), поэтому страница попадает в него тем же
// путём, что в приложении. extra — чем отвечать на прочие вызовы (POST adopt, перечитанный
// ответ), если это нужно тесту; без него страница всегда та же, что в dto
async function seedPage(
  dto: WikiPageDto | WikiPageAuthoredDto,
  sectionKey = SECTION.key,
  pageKey = PAGE_KEY,
  extra?: (url: string, init?: { method?: string }) => unknown,
): Promise<void> {
  req.mockImplementation((url: string, init?: { method?: string }) => {
    const viaExtra = extra?.(url, init);
    if (viaExtra !== undefined) return viaExtra as Promise<unknown>;
    if (url.startsWith('/wiki/page')) return Promise.resolve(dto);
    if (url.startsWith('/wiki/tree')) return Promise.resolve({ initialized: true, sections: [] });
    return Promise.resolve(null);
  });
  await act(async () => { await loadWikiPage(sectionKey, pageKey); });
}

function renderPage(section = SECTION, pageKey = PAGE_KEY, onBack = () => {}): Cont {
  installFakeDom();
  const { root, container } = mount(createElement(WikiPageView, { section, pageKey, onBack }));
  roots.push(root);
  return container;
}

// Было ли перечитывание страницы — видно по числу её GET-запросов
const pageGets = () => req.mock.calls.filter(([u]) => String(u).startsWith('/wiki/page'));

async function settle(times = 10) {
  for (let i = 0; i < times; i++) await act(async () => { await Promise.resolve(); });
}

function texts(container: Cont): string[] {
  return textNodes(container).map(t => t.trim()).filter(Boolean);
}

function has(container: Cont, needle: string): boolean {
  return texts(container).join(' ').includes(needle);
}

function allNodes(root: AnyNode, out: AnyNode[] = []): AnyNode[] {
  out.push(root);
  for (const c of root.childNodes) allNodes(c, out);
  return out;
}

// Инлайн-стиль узла — из props React (в fakeDom он не дублируется в атрибут): тест читает
// ровно то, что задал компонент
function styleOf(n: AnyNode): Record<string, string> {
  return ((reactProps(n) ?? {}).style ?? {}) as Record<string, string>;
}

function buttonByText(root: AnyNode, text: string): AnyNode | null {
  return allNodes(root).find(n => n.nodeName === 'BUTTON' && textNodes(n).join('').includes(text)) ?? null;
}

function click(node: AnyNode | null, what: string) {
  if (!node) throw new Error(`нет узла: ${what}`);
  const props = reactProps(node) as { onClick?: (e: unknown) => void } | null;
  if (!props?.onClick) throw new Error(`у «${what}» нет onClick`);
  act(() => { props.onClick!(undefined); });
}

// Порядок секций на экране — по обходу DOM, не по тексту: порядок — свойство разметки
function sectionNames(container: Cont): string[] {
  return allNodes(container)
    .filter(n => n.getAttribute('data-testid') === 'wiki-section')
    .map(n => String(n.getAttribute('data-section-name')));
}

beforeEach(() => {
  flags.on.clear();
  openChat.mockReset();
  mobileFlag.v = false;
  wikiStore.reset();
  req.mockReset();
  req.mockImplementation(() => Promise.resolve(null));
});

afterEach(() => {
  for (const r of roots) act(() => r.unmount());
  roots.length = 0;
  uninstallFakeDom();
});

describe('Страница вики (S5b)', () => {
  it('обычная страница: заголовок, мета, плашка «только чтение»', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_PLAIN });
    const c = renderPage();
    await settle();
    expect(has(c, 'Глеб (ревьюер)')).toBe(true);
    expect(has(c, 'Ревьюер AI Home: находки по severity, фронт и звук')).toBe(true);
    expect(has(c, 'Проекты / AI Home /')).toBe(true);
    expect(has(c, 'обновлено 27.10.2026')).toBe(true);
    expect(has(c, '5 ист.')).toBe(true);
    expect(findNodeByAttr(c, 'data-testid', 'wiki-readonly')).not.toBeNull();
    expect(has(c, 'Только чтение')).toBe(true);
    // Порядок секций здесь не проверяется: фикстура канонична и проверка была бы
    // тавтологией — порядок ловится тестом на неканоничной фикстуре ниже
    expect(has(c, 'Шапка страницы не разобрана')).toBe(false);
    // status: active — кнопки решения дрейфа нет
    expect(buttonByText(c, 'Принять как есть')).toBeNull();
  });

  it('порядок секций — порядок файла, а не канонический (витрина не переупорядочивает)', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_SCRAMBLED });
    const c = renderPage();
    await settle();
    // Фикстура нарочно неканонична (Противоречия и История раньше Сводки и Хронологии):
    // экран отдаёт её как в файле — канонический порядок пишет Хранитель (ADR-035,
    // решение 3). Мутация «сортировать по канону» краснит ровно этот тест
    expect(sectionNames(c)).toEqual(['Противоречия', 'История', 'Сводка', 'Хронология']);
  });

  it('шапка не разобрана: плашка и имя файла вместо молчаливого pageKey', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_NO_FM });
    const c = renderPage();
    await settle();
    expect(has(c, 'Шапка страницы не разобрана — показано имя файла')).toBe(true);
    // заголовок — имя файла (фолбэк h2), содержимое видно как есть
    expect(has(c, PAGE_KEY)).toBe(true);
    expect(has(c, 'Ведёт код-ревью AI Home.')).toBe(true);
  });

  it('шапка с типом вне десяти видов — тоже не разобрана', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_BAD_TYPE });
    const c = renderPage();
    await settle();
    expect(has(c, 'Шапка страницы не разобрана — показано имя файла')).toBe(true);
  });

  // rule/term/state — валидные виды бэка (WikiFrontmatter.cs:33-35): плашка на них —
  // дефект d7ea8ba0. Мутация «убрать state из PAGE_TYPE» краснит ровно этот тест
  it('шапка с типом rule/term/state разобрана: плашки нет, тип назван подписью', async () => {
    for (const [content, label] of [[PAGE_RULE, 'Правило'], [PAGE_TERM, 'Термин'], [PAGE_STATE, 'Состояние']] as const) {
      await seedPage({ pageKey: PAGE_KEY, content });
      const c = renderPage();
      await settle();
      expect(has(c, 'Шапка страницы не разобрана')).toBe(false);
      // кикер называет тип подписью словаря, а не «Страница»
      expect(has(c, label)).toBe(true);
    }
  });

  it('длинная строка без пробелов: перенос задан и в секции, и вне секций', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_LONG });
    const c = renderPage();
    await settle();
    const li = allNodes(c).find(n => n.nodeName === 'LI' && textNodes(n).join('').includes(LONG_LINE));
    expect(li).not.toBeNull();
    expect(styleOf(li!).overflowWrap).toBe('anywhere');
    const stray = allNodes(c).find(n =>
      n.nodeName === 'DIV' && n.childNodes.some(ch => ch.nodeType === 3 && ch.nodeValue.includes(LONG_LINE)));
    expect(stray).not.toBeNull();
    expect(styleOf(stray!).overflowWrap).toBe('anywhere');
  });

  it('сноски: маркеры в тексте вместо [^sN], «Источники» из определений сносок', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_PLAIN });
    const c = renderPage();
    await settle();
    // сырой маркер в тексте не остаётся — он становится надстрочником
    expect(has(c, '[^s1]')).toBe(false);
    expect(has(c, 's1')).toBe(true);
    expect(findNodeByAttr(c, 'data-testid', 'wiki-sources')).not.toBeNull();
    expect(has(c, 'Чат «Ревью фронта»')).toBe(true);
    expect(has(c, 'закрываю ревью фронта и звука до пятницы')).toBe(true);
    expect(has(c, 'Блок собирается из сносок')).toBe(true);
  });

  it('хроника: «О чём» описанием и три свои секции; «Сводки» и «Хронологии» нет', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_CHRONICLE });
    const c = renderPage();
    await settle();
    expect(has(c, 'хроника · чат')).toBe(true);
    expect(has(c, 'О чём:')).toBe(true);
    expect(has(c, 'Кто берёт ревью звука, пока Вера на QA редактора видео.')).toBe(true);
    expect(sectionNames(c)).toEqual(['Что решили', 'Что выяснили', 'Открытые вопросы']);
    expect(has(c, 'Хроника пишется сама')).toBe(true);
    expect(has(c, 'Сводка')).toBe(false);
    expect(has(c, 'Хронология')).toBe(false);
  });

  it('дрейф — поле ответа, не шапка: status: drift без drift=true — ни плашки, ни кнопки', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_DRIFT, drift: false });
    const c = renderPage();
    await settle();
    expect(has(c, 'Расходится с журналом Хранителя')).toBe(false);
    expect(buttonByText(c, 'Принять как есть')).toBeNull();
  });

  it('дрейф — поле ответа, не шапка: drift=true с обычной шапкой — плашка и кнопка есть', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_PLAIN, drift: true });
    const c = renderPage();
    await settle();
    expect(has(c, 'Расходится с журналом Хранителя')).toBe(true);
    expect(findNodeByAttr(c, 'data-testid', 'wiki-adopt-btn')).not.toBeNull();
  });

  it('успешный принимается: страница перечитывается, плашка снимается по drift=false ответа', async () => {
    let accepted = false;
    let resolveAdopt: (v: unknown) => void = () => {};
    const adopt = new Promise<unknown>(r => { resolveAdopt = r; });
    await seedPage(
      { pageKey: PAGE_KEY, content: PAGE_PLAIN, drift: true },
      SECTION.key,
      PAGE_KEY,
      (url, init) => {
        if (init?.method === 'POST') return adopt;
        // После принятого бэк отдаёт ту же страницу без дрейфа: файл == манифест
        if (accepted && url.startsWith('/wiki/page')) {
          return Promise.resolve({ pageKey: PAGE_KEY, content: PAGE_PLAIN, drift: false });
        }
        return undefined;
      },
    );
    const c = renderPage();
    await settle();
    expect(has(c, 'Расходится с журналом Хранителя')).toBe(true);
    const btn = findNodeByAttr(c, 'data-testid', 'wiki-adopt-btn');
    expect(btn).not.toBeNull();
    click(btn, 'Принять как есть');
    await settle();
    // пока запрос идёт — кнопка блокируется (урок постановки: не повторить нажатие)
    expect(reactProps(btn!)!.disabled).toBe(true);
    accepted = true;
    resolveAdopt({ status: 'applied' });
    await settle(16);
    const postCalls = req.mock.calls.filter(([, init]) => (init as { method?: string } | undefined)?.method === 'POST');
    expect(postCalls).toHaveLength(1);
    expect(String(postCalls[0][0])).toContain('/wiki/adopt');
    // Страницу перечитали вторым GET: без перечитывания плашка осталась бы на принятой
    // странице, а «Назад» → открыть снова показал бы дрейф (ревью S5b M2)
    expect(pageGets()).toHaveLength(2);
    // принято — плашки и кнопки нет: их снял ответ бэка, а не локальный флаг витрины
    expect(has(c, 'Расходится с журналом')).toBe(false);
    expect(findNodeByAttr(c, 'data-testid', 'wiki-adopt-btn')).toBeNull();
  });

  it('отказ adopt называется русским текстом, плашка остаётся, страницу не перечитываем', async () => {
    await seedPage(
      { pageKey: PAGE_KEY, content: PAGE_PLAIN, drift: true },
      SECTION.key,
      PAGE_KEY,
      (url, init) => (init?.method === 'POST'
        ? Promise.reject({ status: 409, body: { code: 'wiki_refused', message: 'x' } })
        : undefined),
    );
    const c = renderPage();
    await settle();
    click(findNodeByAttr(c, 'data-testid', 'wiki-adopt-btn'), 'Принять как есть');
    await settle();
    expect(has(c, 'Правку нельзя применить к этому состоянию страницы')).toBe(true);
    expect(has(c, 'wiki_refused')).toBe(false);
    // отказ — дрейф не решён: плашка на месте, перечитывания не было
    expect(has(c, 'Расходится с журналом Хранителя')).toBe(true);
    expect(pageGets()).toHaveLength(1);
  });

  it('сирота: плашка «проект удалён»', async () => {
    await seedPage({ pageKey: ORPHAN_PAGE_KEY, content: PAGE_PLAIN }, ORPHAN_SECTION.key, ORPHAN_PAGE_KEY);
    const c = renderPage(ORPHAN_SECTION, ORPHAN_PAGE_KEY);
    await settle();
    expect(has(c, 'Проект удалён')).toBe(true);
    expect(has(c, 'Раздел скрыт от всех чатов, агентов и персон')).toBe(true);
  });

  it('«Назад» возвращает к каталогу', async () => {
    let back = 0;
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_PLAIN });
    const c = renderPage(SECTION, PAGE_KEY, () => { back += 1; });
    await settle();
    click(findNodeByAttr(c, 'data-testid', 'wiki-page-back'), 'Назад');
    expect(back).toBe(1);
  });

  it('на странице нет ни одного контрола правки текста (c3)', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_PLAIN });
    const c = renderPage();
    await settle();
    const editors = allNodes(c).filter(n =>
      n.nodeName === 'TEXTAREA' || n.nodeName === 'INPUT' || n.getAttribute('contenteditable') !== null);
    expect(editors).toEqual([]);
  });
});


// ─── F3a: авторство страницы, сноска ✎ и поповер источника ───
// Мутации этого шага (вывод прогонов — в отчёте задачи):
//  (1) снять проверку ключа в WikiFootnotePopover (ответ применяется без сверки) → «гонка» краснеет;
//  (2) отдавать авторство без флага → «без флага» краснеет;
//  (3) править дословный текст humanBody → «тексты совпадают с ADR» краснеет.

const ADR_PATH = resolve(dirname(fileURLToPath(import.meta.url)),
  '../../../../../../docs/adr/ADR-038-notes-wiki-human-ai-coauthoring.md');

const PAGE_AUTHORED = PAGE_PLAIN;
const FOOTNOTES = [
  { label: 's1', card: 'Ревью фронта', cardPage: 'projects/p1/Источники/Чат Ревью фронта', origin: 'session', captured: '2026-10-28T09:00:00Z' },
  { label: 's2', card: 'Правка человека', cardPage: 'projects/p1/Источники/Правка человека ab12cd34', origin: 'human', captured: '2026-11-02T10:15:00Z', author: 'Андрей' },
  { label: 's3', card: 'Задача Ревью UI', cardPage: 'projects/p1/Источники/Задача Ревью UI', origin: 'note', captured: '2026-10-30T09:00:00Z' },
];
const authored = (over: Partial<WikiPageAuthoredDto> = {}): WikiPageAuthoredDto =>
  ({ pageKey: PAGE_KEY, content: PAGE_AUTHORED, authorship: 'together', footnotes: FOOTNOTES, ...over });

const cardText = (name: string, ref: string) => `---\ntype: source\nref: ${ref}\n---\n\n# ${name}\n`;

function unifiedOn() { flags.on.add('llm-wiki'); }
const plates = (c: Cont) => allNodes(c).filter(n => n.getAttribute('data-testid') === 'wiki-footnote');
const popover = (c: Cont) => findNodeByAttr(c, 'data-testid', 'wiki-footnote-popover');
function press(node: AnyNode | null, what: string) {
  if (!node) throw new Error(`нет узла: ${what}`);
  const p = reactProps(node) as { onClick?: (e: unknown) => void } | null;
  if (!p?.onClick) throw new Error(`у «${what}» нет onClick`);
  act(() => { p.onClick!({ currentTarget: node }); });
}

describe('Страница с авторством (F3a)', () => {
  it('без флага вид прежний: ни плашек, ни бейджа авторства', async () => {
    await seedPage(authored());
    const c = renderPage();
    await settle();
    expect(plates(c)).toHaveLength(0);
    expect(findNodeByAttr(c, 'data-testid', 'wiki-authorship')).toBeNull();
  });

  it('с флагами, но без footnotes в ответе: старые надстрочники, бейдж по умолчанию «Ведёт ИИ»', async () => {
    unifiedOn();
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_AUTHORED });
    const c = renderPage();
    await settle();
    expect(plates(c)).toHaveLength(0);
    expect(has(c, 'Ведёт ИИ')).toBe(true);
  });

  it.each([
    ['ai', 'Ведёт ИИ'], ['together', 'Ведёте вместе'], ['human', 'Написали вы'],
  ] as const)('бейдж авторства %s → «%s»', async (authorship, text) => {
    unifiedOn();
    await seedPage(authored({ authorship }));
    const c = renderPage();
    await settle();
    const b = findNodeByAttr(c, 'data-testid', 'wiki-authorship');
    expect(b).not.toBeNull();
    expect(texts(b!).join(' ')).toBe(text);
  });

  it('сноска ИИ — прежний номер, сноска человека — «✎ имя, дд.мм»', async () => {
    unifiedOn();
    await seedPage(authored());
    const c = renderPage();
    await settle();
    const label = (n: AnyNode) => textNodes(n).join('');
    const all = plates(c).map(label);
    expect(all).toContain('s1');
    expect(all).toContain('✎ Андрей, 02.11');
    expect(fmtDayMonth('2026-11-02T10:15:00Z')).toBe('02.11');
  });

  it('клик по сноске ИИ: цитата, источник из карточки и «Открыть в чате»', async () => {
    unifiedOn();
    await seedPage(authored(), SECTION.key, PAGE_KEY, (url) => {
      if (url.includes(encodeURIComponent(FOOTNOTES[0].cardPage))) {
        return Promise.resolve({ pageKey: FOOTNOTES[0].cardPage, content: cardText('Ревью фронта', 'session:abc123#m1-9') });
      }
      return undefined;
    });
    const c = renderPage();
    await settle();
    press(plates(c).find(n => textNodes(n).join('') === 's1') ?? null, 'сноска s1');
    await settle();
    const pop = popover(c)!;
    expect(pop).not.toBeNull();
    expect(texts(pop).join(' ')).toContain('Сноска 1 · записал ИИ, 28.10');
    expect(texts(pop).join(' ')).toContain('Глеб ведёт код-ревью фронта с августа');
    expect(texts(pop).join(' ')).toContain(FOOTNOTE_TEXT.sourceChat('Ревью фронта'));
    click(findNodeByAttr(c, 'data-testid', 'wiki-footnote-open-chat'), 'Открыть в чате');
    expect(openChat).toHaveBeenCalledWith('abc123');
    expect(popover(c)).toBeNull();
  });

  it('сноска ИИ без cardPage: «Источник сейчас не прочитать.» без запроса', async () => {
    unifiedOn();
    await seedPage(authored({ footnotes: [{ ...FOOTNOTES[0], cardPage: null }] }));
    const c = renderPage();
    await settle();
    const before = pageGets().length;
    press(plates(c).find(n => textNodes(n).join('') === 's1') ?? null, 'сноска s1');
    await settle();
    expect(texts(findNodeByAttr(c, 'data-testid', 'wiki-footnote-source')!).join(' ')).toBe(FOOTNOTE_TEXT.sourceFailed);
    expect(pageGets().length).toBe(before);
  });

  it('клик по сноске человека: пояснение про замену, без чтения источника', async () => {
    unifiedOn();
    await seedPage(authored());
    const c = renderPage();
    await settle();
    const before = pageGets().length;
    press(plates(c).find(n => textNodes(n).join('').startsWith('✎')) ?? null, 'сноска человека');
    await settle();
    const t = texts(popover(c)!).join(' ');
    expect(t).toContain('Написал Андрей, 02.11');
    expect(t).toContain(FOOTNOTE_TEXT.humanBody);
    expect(findNodeByAttr(c, 'data-testid', 'wiki-footnote-open-chat')).toBeNull();
    expect(pageGets().length).toBe(before);
  });

  it('Esc закрывает поповер, фокус возвращается на сноску', async () => {
    unifiedOn();
    await seedPage(authored());
    const c = renderPage();
    await settle();
    const plate = plates(c).find(n => textNodes(n).join('').startsWith('✎'))!;
    plate.focus();
    press(plate, 'сноска человека');
    await settle();
    const doc = (globalThis as unknown as { document: { activeElement: unknown; listeners: Record<string, Set<(e: unknown) => void>> } }).document;
    expect(doc.activeElement).toBe(popover(c));
    act(() => { doc.listeners.keydown.forEach(f => f({ key: 'Escape', defaultPrevented: false, preventDefault() {} })); });
    expect(popover(c)).toBeNull();
    expect(doc.activeElement).toBe(plate);
  });

  it('гонка: поздний ответ по прежней сноске не подменяет источник новой', async () => {
    unifiedOn();
    let resolveA!: (v: unknown) => void;
    const slowA = new Promise(r => { resolveA = r; });
    await seedPage(authored(), SECTION.key, PAGE_KEY, (url) => {
      if (url.includes(encodeURIComponent(FOOTNOTES[0].cardPage))) return slowA;
      if (url.includes(encodeURIComponent(FOOTNOTES[2].cardPage))) {
        return Promise.resolve({ pageKey: FOOTNOTES[2].cardPage, content: cardText('Задача Ревью UI', 'note:n1') });
      }
      return undefined;
    });
    const c = renderPage();
    await settle();
    press(plates(c).find(n => textNodes(n).join('') === 's1') ?? null, 'сноска s1');
    await settle();
    // не закрывая, открываем другую сноску: подложка перехватила бы клик, но поповер
    // держит открытым кнопка плашки — меняем сноску тем же путём, что и пользователь с клавиатуры
    press(plates(c).find(n => textNodes(n).join('') === 's3') ?? null, 'сноска s3');
    await settle();
    resolveA({ pageKey: FOOTNOTES[0].cardPage, content: cardText('Ревью фронта', 'session:abc123') });
    await settle();
    const src = texts(findNodeByAttr(c, 'data-testid', 'wiki-footnote-source')!).join(' ');
    expect(src).toBe(FOOTNOTE_TEXT.source('Задача Ревью UI'));
    expect(src).not.toContain('Ревью фронта');
  });

  it('тексты поповера совпадают с ADR-038', () => {
    const adr = readFileSync(ADR_PATH, 'utf8');
    expect(adr).toContain(FOOTNOTE_TEXT.humanBody.replace('Ваша правка. ', ''));
    expect(adr).toContain(FOOTNOTE_TEXT.openChat);
  });
});

// ─── Метки «ИИ заменил / оспаривает» и «Вернуть мою» (F3b) ───

const PAGE_OVR = `---
type: entity
status: active
updated: 2026-11-02
---

# Очередь GPU

## Сводка
- Для черновиков снимаем размер 864×480. [^s1]
- Резину меняем в конце октября. [^s2]

## История
- Для черновиков снимаем половинный размер. [^s2]

[^s1]: [[Источники/Чат]] — «размер 864×480»
[^s2]: [[Источники/Правка]] — «половинный размер»
`;
// Страница после «Вернуть мою»: формулировка человека на месте, утверждение ИИ ушло в «Историю»
const PAGE_RESTORED = PAGE_OVR
  .replace('- Для черновиков снимаем размер 864×480. [^s1]', '- Для черновиков снимаем половинный размер. [^s2]')
  .replace('- Для черновиков снимаем половинный размер. [^s2]\n\n[^s1]', '- Для черновиков снимаем размер 864×480. [^s1]\n\n[^s1]');
const OVR_REPLACED: WikiOverrideDto = {
  op: 'supersede', statement: 'Для черновиков снимаем размер 864×480.', previous: 'Для черновиков снимаем половинный размер.',
  at: '2026-11-02T05:48:00Z', packageId: 'pk1',
};
const OVR_DISPUTED: WikiOverrideDto = {
  op: 'conflict', statement: 'Резину меняем в начале ноября.', previous: null, target: 'Резину меняем в конце октября.',
  at: '2026-11-02T05:31:00Z', packageId: 'pk2',
};
const withOvr = (overrides: WikiOverrideDto[], over: Partial<WikiPageOverriddenDto> = {}): WikiPageOverriddenDto =>
  ({ pageKey: PAGE_KEY, content: PAGE_OVR, authorship: 'together', footnotes: FOOTNOTES, hash: 'h1', overrides, ...over });
const tag = (c: Cont) => allNodes(c).filter(n => n.getAttribute('data-testid') === 'wiki-override-tag');
const restoreBtn = (c: Cont) => findNodeByAttr(c, 'data-testid', 'wiki-restore-btn');
const restorePosts = () => req.mock.calls.filter(([u]) => String(u).startsWith('/wiki/pages/restore'));

describe('Метки замен и «Вернуть мою» (F3b)', () => {
  it('без флагов меток и плашек нет, даже если сервер отдал overrides', async () => {
    await seedPage(withOvr([OVR_REPLACED]));
    const c = renderPage();
    await settle();
    expect(tag(c)).toHaveLength(0);
    expect(findNodeByAttr(c, 'data-testid', 'wiki-override-replaced')).toBeNull();
  });

  it('замена: плашка, метка с датой у нового утверждения, подпись у прежней строки «Истории», кнопка', async () => {
    unifiedOn();
    await seedPage(withOvr([OVR_REPLACED]));
    const c = renderPage();
    await settle();
    expect(has(c, 'ИИ заменил вашу формулировку')).toBe(true);
    expect(has(c, 'Прежняя — в «Истории».')).toBe(true);
    const t = tag(c);
    expect(t).toHaveLength(1);
    expect(t[0].getAttribute('data-kind')).toBe('replaced');
    expect(texts(t[0]).join('')).toBe('ИИ заменил вашу формулировку · 02.11');
    expect(styleOf(t[0]).color).toBe('var(--c-info)');
    const cap = findNodeByAttr(c, 'data-testid', 'wiki-history-caption');
    expect(cap).not.toBeNull();
    expect(texts(cap!).join('')).toContain('Ваша формулировка, заменена ИИ');
    expect(restoreBtn(c)).not.toBeNull();
    expect(texts(restoreBtn(c)!).join('')).toContain('Вернуть мою');
  });

  it('previous = null: плашка есть, «Вернуть мою» не предлагается', async () => {
    unifiedOn();
    await seedPage(withOvr([{ ...OVR_REPLACED, previous: null }]));
    const c = renderPage();
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'wiki-override-replaced')).not.toBeNull();
    expect(restoreBtn(c)).toBeNull();
    expect(findNodeByAttr(c, 'data-testid', 'wiki-history-caption')).toBeNull();
  });

  it('спор: плашка-предупреждение и метка «ИИ оспаривает» у утверждения человека, без «Вернуть мою»', async () => {
    unifiedOn();
    await seedPage(withOvr([OVR_DISPUTED]));
    const c = renderPage();
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'wiki-override-disputed')).not.toBeNull();
    expect(has(c, 'ИИ оспаривает ваше утверждение')).toBe(true);
    const t = tag(c);
    expect(t).toHaveLength(1);
    expect(t[0].getAttribute('data-kind')).toBe('disputed');
    expect(texts(t[0]).join('')).toBe('⚠ ИИ оспаривает');
    expect(restoreBtn(c)).toBeNull();
  });

  it('окно 14 дней считает сервер: нет в ответе — нет метки (15-й день); есть в ответе — рисуем без своей проверки даты', async () => {
    unifiedOn();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-17T09:00:00Z')); // 15-й день после замены 02.11
      await seedPage(withOvr([]));
      const gone = renderPage();
      await settle();
      expect(tag(gone)).toHaveLength(0);
      expect(findNodeByAttr(gone, 'data-testid', 'wiki-override-replaced')).toBeNull();
      // Те же часы, но сервер замену отдал (его окно шире нашего представления) — фронт её не прячет
      for (const r of roots) act(() => r.unmount());
      roots.length = 0;
      uninstallFakeDom();
      wikiStore.reset();
      await seedPage(withOvr([OVR_REPLACED]));
      const shown = renderPage();
      await settle();
      expect(tag(shown)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('«Вернуть мою»: POST с парой statement → current, previous → restore; страница перечитана, плашка снята, сообщение', async () => {
    unifiedOn();
    let restored = false;
    await seedPage(withOvr([OVR_REPLACED]), SECTION.key, PAGE_KEY, (url, init) => {
      if (init?.method === 'POST') { restored = true; return Promise.resolve({ status: 'applied', hash: 'h2', content: PAGE_RESTORED }); }
      // Реальный бэк после возврата override не убирает: пакет ИИ остаётся, previous становится null
      if (restored && url.startsWith('/wiki/page')) {
        return Promise.resolve(withOvr([{ ...OVR_REPLACED, previous: null }], { hash: 'h2', content: PAGE_RESTORED }));
      }
      return undefined;
    });
    const c = renderPage();
    await settle();
    click(restoreBtn(c), 'Вернуть мою');
    await settle(16);
    expect(restorePosts()).toHaveLength(1);
    const body = JSON.parse((restorePosts()[0][1] as { body: string }).body);
    expect(body).toEqual({
      section: SECTION.key, page: PAGE_KEY, baseHash: 'h1',
      current: OVR_REPLACED.statement, restore: OVR_REPLACED.previous,
    });
    expect(findNodeByAttr(c, 'data-testid', 'wiki-override-replaced')).toBeNull();
    expect(tag(c)).toHaveLength(0);
    expect(has(c, 'Вернули вашу формулировку. 7 дней ИИ не меняет ваше на этой странице сам.')).toBe(true);
  });

  it('двойной клик «Вернуть мою» — один запрос', async () => {
    unifiedOn();
    let resolve!: (v: unknown) => void;
    await seedPage(withOvr([OVR_REPLACED]), SECTION.key, PAGE_KEY, (_u, init) =>
      (init?.method === 'POST' ? new Promise(r => { resolve = r; }) : undefined));
    const c = renderPage();
    await settle();
    const p = reactProps(restoreBtn(c)!) as { onClick: (e: unknown) => void };
    act(() => { p.onClick(undefined); p.onClick(undefined); });
    expect(restorePosts()).toHaveLength(1);
    await act(async () => { resolve({ status: 'applied', hash: 'h2', content: PAGE_OVR }); });
    await settle();
    expect(restorePosts()).toHaveLength(1);
  });

  it('409 wiki_page_changed: страница перечитана, ничего не перезаписано, плашка и кнопка остаются, текст сказан', async () => {
    unifiedOn();
    await seedPage(withOvr([OVR_REPLACED]), SECTION.key, PAGE_KEY, (_u, init) =>
      (init?.method === 'POST'
        ? Promise.reject({ status: 409, body: { code: 'wiki_page_changed', message: 'изменилась', page: { pageKey: PAGE_KEY, content: PAGE_OVR, hash: 'h9' } } })
        : undefined));
    const c = renderPage();
    await settle();
    const gets = () => pageGets().filter(([u]) => String(u).startsWith('/wiki/page?')).length;
    const before = gets();
    click(restoreBtn(c), 'Вернуть мою');
    await settle(16);
    expect(restorePosts()).toHaveLength(1);
    expect(gets()).toBe(before + 1);
    expect(findNodeByAttr(c, 'data-testid', 'wiki-restore-error')).not.toBeNull();
    expect(has(c, 'Страница изменилась, пока вы возвращали')).toBe(true);
    expect(restoreBtn(c)).not.toBeNull();
  });

  it('400 wiki_edit_invalid: причина бэка в Notice, rejection наружу не выходит', async () => {
    unifiedOn();
    await seedPage(withOvr([OVR_REPLACED]), SECTION.key, PAGE_KEY, (_u, init) =>
      (init?.method === 'POST'
        ? Promise.reject({ status: 400, body: { code: 'wiki_edit_invalid', message: 'формулировка не человека', violations: [] } })
        : undefined));
    const c = renderPage();
    await settle();
    click(restoreBtn(c), 'Вернуть мою');
    await settle(16);
    expect(has(c, 'формулировка не человека')).toBe(true);
  });

  it('точка C.info на «Журнале»: есть при замене в открытой странице, гаснет после «Вернуть мою» (override остаётся, утверждение ИИ ушло в «Историю»)', async () => {
    unifiedOn();
    await seedPage(withOvr([OVR_REPLACED]));
    installFakeDom();
    const { root, container } = mount(createElement(ReplacementDot));
    roots.push(root);
    await settle();
    const dot = findNodeByAttr(container, 'data-testid', 'wiki-replacement-dot');
    expect(dot).not.toBeNull();
    expect(styleOf(dot!).background).toBe('var(--c-info)');
    req.mockImplementation(() => Promise.resolve(withOvr([{ ...OVR_REPLACED, previous: null }], { hash: 'h2', content: PAGE_RESTORED })));
    await act(async () => { await loadWikiPage(SECTION.key, PAGE_KEY); });
    await settle();
    expect(findNodeByAttr(container, 'data-testid', 'wiki-replacement-dot')).toBeNull();
  });

  // Как пишет RenderApply: строки утверждений без маркера списка
  const plain = (t: string) => t.replace(/^- /gm, '');

  it('строки без маркера (как пишет бэк): плашка и точка есть, после «Вернуть мою» гаснут', async () => {
    unifiedOn();
    await seedPage(withOvr([OVR_REPLACED], { content: plain(PAGE_OVR) }));
    const c = renderPage();
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'wiki-override-replaced')).not.toBeNull();
    expect(tag(c)).toHaveLength(1);
    installFakeDom();
    const { root, container } = mount(createElement(ReplacementDot));
    roots.push(root);
    await settle();
    expect(findNodeByAttr(container, 'data-testid', 'wiki-replacement-dot')).not.toBeNull();
    req.mockImplementation(() => Promise.resolve(withOvr([{ ...OVR_REPLACED, previous: null }], { hash: 'h2', content: plain(PAGE_RESTORED) })));
    await act(async () => { await loadWikiPage(SECTION.key, PAGE_KEY); });
    await settle();
    expect(findNodeByAttr(container, 'data-testid', 'wiki-replacement-dot')).toBeNull();
    expect(findNodeByAttr(c, 'data-testid', 'wiki-override-replaced')).toBeNull();
    expect(tag(c)).toHaveLength(0);
  });

  it('паритет: действующие строки фильтра = строки не-«История» секций, что рисует парсер витрины', () => {
    for (const text of [PAGE_OVR, plain(PAGE_OVR), PAGE_RESTORED, plain(PAGE_RESTORED)]) {
      const rendered = parseWikiPage(text).sections.filter(x => x.name !== 'История').flatMap(x => x.lines);
      expect(wikiActiveLines(text)).toEqual(rendered);
      expect(rendered.length).toBeGreaterThan(0);
    }
  });

  const PAGE_DISPUTE = `---
type: entity
status: active
updated: 2026-11-02
---

# Шины

## Сводка
Резину меняем в конце октября. [^s1]

## Противоречия
Резину меняем в начале ноября. [^s2]

## История

[^s1]: [[Источники/Правка]] — «конец октября»
[^s2]: [[Источники/Чат]] — «начало ноября»
`;
  const tagsIn = (c: Cont, name: string) => {
    const sec = allNodes(c).find(n => n.getAttribute('data-testid') === 'wiki-section' && n.getAttribute('data-section-name') === name);
    return sec ? tag(sec as unknown as Cont) : [];
  };

  it('спор на формате бэка (строки без маркера): ⚠ на строке человека, не на доводе ИИ в «Противоречиях»', async () => {
    unifiedOn();
    await seedPage(withOvr([OVR_DISPUTED], { content: PAGE_DISPUTE }));
    const c = renderPage();
    await settle();
    expect(tag(c)).toHaveLength(1);
    expect(tagsIn(c, 'Сводка')).toHaveLength(1);
    expect(tagsIn(c, 'Противоречия')).toHaveLength(0);
    expect(tagsIn(c, 'Сводка')[0].getAttribute('data-kind')).toBe('disputed');
  });

  it('спор с target = null: меток на строках нет, плашка сверху есть', async () => {
    unifiedOn();
    await seedPage(withOvr([{ ...OVR_DISPUTED, target: null }], { content: PAGE_DISPUTE }));
    const c = renderPage();
    await settle();
    expect(tag(c)).toHaveLength(0);
    expect(findNodeByAttr(c, 'data-testid', 'wiki-override-disputed')).not.toBeNull();
    expect(has(c, 'ИИ оспаривает ваше утверждение')).toBe(true);
  });

  // Страница после переписи оспоренного утверждения (формат бэка): строка человека ушла в «Историю»
  // со сноской, довод ИИ остался в «Противоречиях», на живых строках её нет
  const PAGE_DISPUTE_REWRITTEN = PAGE_DISPUTE
    .replace('Резину меняем в конце октября. [^s1]', 'Резину меняем в ноябре.')
    .replace('## История\n', '## История\n\nРезину меняем в конце октября. [^s1]\n');
  const OVR_DISPUTED_REWRITTEN: WikiOverrideDto = { ...OVR_DISPUTED, target: null, previous: 'Резину меняем в конце октября. [^s1]' };

  it('человек переписал оспоренное утверждение (target: null, previous в «Истории»): карточка есть, метки на строке нет', async () => {
    unifiedOn();
    await seedPage(withOvr([OVR_DISPUTED_REWRITTEN], { content: PAGE_DISPUTE_REWRITTEN }));
    const c = renderPage();
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'wiki-override-disputed')).not.toBeNull();
    expect(tag(c)).toHaveLength(0);
  });

  it('wikiOverridesOf: переписал — запись остаётся; довод ИИ тоже убран — записи нет; спор с target — по target; замена — по утверждению ИИ', () => {
    const rewritten = { content: PAGE_DISPUTE_REWRITTEN, overrides: [OVR_DISPUTED_REWRITTEN] };
    expect(wikiOverridesOf(rewritten)).toHaveLength(1);
    const noArgument = PAGE_DISPUTE_REWRITTEN.replace('Резину меняем в начале ноября. [^s2]\n', '');
    expect(wikiOverridesOf({ ...rewritten, content: noArgument })).toHaveLength(0);
    // с target: живая строка есть — запись есть; переписана — записи нет, хотя довод ИИ на месте
    expect(wikiOverridesOf({ content: PAGE_DISPUTE, overrides: [OVR_DISPUTED] })).toHaveLength(1);
    expect(wikiOverridesOf({ content: PAGE_DISPUTE_REWRITTEN, overrides: [OVR_DISPUTED] })).toHaveLength(0);
    // supersede: без изменений — по утверждению ИИ
    expect(wikiOverridesOf({ content: PAGE_OVR, overrides: [OVR_REPLACED] })).toHaveLength(1);
    expect(wikiOverridesOf({ content: PAGE_RESTORED, overrides: [OVR_REPLACED] })).toHaveLength(0);
  });

  it('человек переписал строку с target (target исчез со страницы): метка и плашка спора гаснут', async () => {
    unifiedOn();
    await seedPage(withOvr([OVR_DISPUTED], { content: PAGE_DISPUTE_REWRITTEN }));
    const c = renderPage();
    await settle();
    expect(tag(c)).toHaveLength(0);
    expect(findNodeByAttr(c, 'data-testid', 'wiki-override-disputed')).toBeNull();
  });

  it('ИИ заменил, потом человек переписал строку: плашки и точки нет', async () => {
    unifiedOn();
    const rewritten = PAGE_OVR.replace('Для черновиков снимаем размер 864×480.', 'Для черновиков снимаем 720p.');
    await seedPage(withOvr([OVR_REPLACED], { content: rewritten }));
    const c = renderPage();
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'wiki-override-replaced')).toBeNull();
    expect(tag(c)).toHaveLength(0);
    installFakeDom();
    const { root, container } = mount(createElement(ReplacementDot));
    roots.push(root);
    await settle();
    expect(findNodeByAttr(container, 'data-testid', 'wiki-replacement-dot')).toBeNull();
  });

  it('спор точку не зажигает: она про замены', async () => {
    await seedPage(withOvr([OVR_DISPUTED]));
    installFakeDom();
    const { root, container } = mount(createElement(ReplacementDot));
    roots.push(root);
    await settle();
    expect(findNodeByAttr(container, 'data-testid', 'wiki-replacement-dot')).toBeNull();
  });
});

// ─── Плашка «только чтение» и правка (F3a-qa, дефект QA a16c6167; TL-6 — без флагов) ───
// Плашка противоречит кнопке «Править»: при доступной правке её нет; она остаётся без
// флагов (прежние тесты выше) и там, где править нельзя: хроника — свой текст, локальный
// раздел и сфера — «нельзя править здесь» с причиной отказа (тексты — в wikiLabels),
// сирота — прежний текст (он верен).
// TL-6: причина — устройство раздела, а не флаг: в локальном разделе / разделе сферы
// плашка не приписывает ведение Хранителю и без флагов (та же формулировка словаря).
// Мутации этого прогона: «показывать плашку всегда» (снять условие !canEdit в
// WikiPageView) → «с обоими флагами и доступной правкой» краснеет; «вернуть привязку
// к флагам» (unified && перед section.local || section.sphereReserved) →
// «локальный раздел без флага» краснеет.

const LOCAL_SECTION = { ...SECTION, local: true };
const SPHERE_SECTION = { ...SECTION, sphereReserved: true };

describe('Плашка «только чтение» и правка (F3a-qa)', () => {
  it('с обоими флагами и доступной правкой: плашки нет, кнопка «Править» есть', async () => {
    unifiedOn();
    await seedPage(withOvr([]));
    const c = renderPage();
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'wiki-readonly')).toBeNull();
    expect(has(c, 'Только чтение')).toBe(false);
    expect(buttonByText(c, 'Править')).not.toBeNull();
  });

  it('без флагов плашка прежняя, даже когда сервер отдал hash', async () => {
    await seedPage(withOvr([]));
    const c = renderPage();
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'wiki-readonly')).not.toBeNull();
    expect(has(c, 'Только чтение')).toBe(true);
    expect(buttonByText(c, 'Править')).toBeNull();
  });

  it('хроника под флагами: плашка остаётся со своим объяснением, кнопки правки нет', async () => {
    unifiedOn();
    await seedPage(withOvr([], { content: PAGE_CHRONICLE }));
    const c = renderPage();
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'wiki-readonly')).not.toBeNull();
    expect(has(c, 'Хроника пишется сама')).toBe(true);
    expect(buttonByText(c, 'Править')).toBeNull();
  });

  it('локальный раздел под флагами: «нельзя править здесь» с причиной отказа', async () => {
    unifiedOn();
    await seedPage(withOvr([]));
    const c = renderPage(LOCAL_SECTION);
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'wiki-readonly')).not.toBeNull();
    expect(has(c, 'Эту страницу нельзя править здесь')).toBe(true);
    expect(has(c, 'Вики локальных проектов — отдельной фичей')).toBe(true);
    expect(has(c, 'Только чтение')).toBe(false);
    expect(buttonByText(c, 'Править')).toBeNull();
  });

  it('раздел сферы под флагами: «нельзя править здесь» с причиной отказа', async () => {
    unifiedOn();
    await seedPage(withOvr([]));
    const c = renderPage(SPHERE_SECTION);
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'wiki-readonly')).not.toBeNull();
    expect(has(c, 'Эту страницу нельзя править здесь')).toBe(true);
    expect(has(c, 'Раздел сферы — следующая фича')).toBe(true);
    expect(has(c, 'Только чтение')).toBe(false);
    expect(buttonByText(c, 'Править')).toBeNull();
  });

  // TL-6: без флагов плашка локального раздела / сферы не приписывает ведение Хранителю:
  // причина — устройство раздела, а не флаг; формулировка — та же, что под флагами
  it('локальный раздел без флага: плашка без «Хранителя», та же причина, что под флагами', async () => {
    await seedPage(withOvr([]));
    const c = renderPage(LOCAL_SECTION);
    await settle();
    const plate = findNodeByAttr(c, 'data-testid', 'wiki-readonly');
    expect(plate).not.toBeNull();
    const t = texts(plate!).join(' ');
    expect(t).toContain('Эту страницу нельзя править здесь');
    expect(t).toContain('Вики локальных проектов — отдельной фичей');
    expect(t).not.toContain('Хранитель');
    expect(buttonByText(c, 'Править')).toBeNull();
  });

  it('раздел сферы без флага: плашка без «Хранителя», та же причина, что под флагами', async () => {
    await seedPage(withOvr([]));
    const c = renderPage(SPHERE_SECTION);
    await settle();
    const plate = findNodeByAttr(c, 'data-testid', 'wiki-readonly');
    expect(plate).not.toBeNull();
    const t = texts(plate!).join(' ');
    expect(t).toContain('Эту страницу нельзя править здесь');
    expect(t).toContain('Раздел сферы — следующая фича');
    expect(t).not.toContain('Хранитель');
    expect(buttonByText(c, 'Править')).toBeNull();
  });

  it('сирота под флагами: плашка остаётся с прежним текстом (он верен)', async () => {
    unifiedOn();
    await seedPage(withOvr([]), ORPHAN_SECTION.key, ORPHAN_PAGE_KEY);
    const c = renderPage(ORPHAN_SECTION, ORPHAN_PAGE_KEY);
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'wiki-readonly')).not.toBeNull();
    expect(has(c, 'Только чтение')).toBe(true);
    expect(buttonByText(c, 'Править')).toBeNull();
  });
});

// ─── «Связанные» (2Б, Q1-S7) ───
// Блок под текстом страницы, из поля related того же ответа GET /wiki/page (своего запроса
// нет): группы — порядок с бэка, подписи — по постановке шага; пустая группа не рисуется;
// поля нет или групп 0 — блока нет. Пункт ведёт существующим каналом стора requestOpenWikiPage
// (тот же, что у «Журнала», «Решений» и дерева): раздел пункта отдаёт бэк полем section
// (очередь 2, B3) — своего разбора пути на фронте нет (B4); без поля строка неактивна.
// Мутации этого прогона (вывод — в отчёте задачи): «передать title вместо pageKey» →
// «пункт ведёт…» краснеет; «не фильтровать пустые группы» → «пустая группа…» краснеет;
// «не фильтровать related вовсе (рисовать пустой блок)» → «без поля…» краснеет;
// «вывести раздел пункта из его пути» → «раздела section нет…» краснеет.

const relatedRows = (c: Cont) => allNodes(c).filter(n => n.getAttribute('data-testid') === 'wiki-related-item');
const relatedGroupKinds = (c: Cont) => allNodes(c)
  .filter(n => n.getAttribute('data-testid') === 'wiki-related-group')
  .map(n => String(n.getAttribute('data-kind')));

describe('«Связанные» (2Б, Q1-S7)', () => {
  it('две группы: заголовки — подписи из постановки, порядок групп и пунктов — бэковый', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_PLAIN, related: RELATED_TWO });
    const c = renderPage();
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'wiki-related')).not.toBeNull();
    // порядок групп — порядок массива с бэка (source раньше backlinks), не сортировка
    expect(relatedGroupKinds(c)).toEqual(['source', 'backlinks']);
    expect(has(c, 'Тот же источник')).toBe(true);
    expect(has(c, 'Ссылаются сюда')).toBe(true);
    // групп этой фикстуры нет — их подписей на экране нет
    expect(has(c, 'Та же хроника')).toBe(false);
    expect(has(c, 'Упоминают эту страницу')).toBe(false);
    expect(has(c, 'Упомянуты здесь')).toBe(false);
    // порядок пунктов — Ordinal пути с бэка; экран не переупорядочивает
    expect(relatedRows(c).map(n => n.getAttribute('data-page-key')))
      .toEqual([
        'Проекты/p1/Источники/Чат.md',
        'Проекты/p1/Решения/р1.md',
        'Общее/Термины/звук.md',
      ]);
    // заголовок соседа и его вид — внутри своей строки: вид подписью словаря типов,
    // type null — «Страница», не пусто. (По всему экрану «Источник» дал бы и заголовок
    // блока «Источники» — здесь проверка по строке пункта.)
    const rowText = (n: AnyNode) => textNodes(n).map(t => t.trim()).join(' ');
    const rows = relatedRows(c);
    expect(rows).toHaveLength(3);
    expect(rowText(rows[0])).toContain('Чат «Ревью фронта»');
    expect(rowText(rows[0])).toContain('Источник');
    expect(rowText(rows[1])).toContain('Ревюить звук до пятницы');
    expect(rowText(rows[1])).toContain('Правило');
    expect(rowText(rows[2])).toContain('Ревью звука');
    expect(rowText(rows[2])).toContain('Страница');
  });

  it('пункт ведёт существующим каналом открытия страницы: раздел — из поля section пункта', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_PLAIN, related: RELATED_TWO });
    const c = renderPage();
    await settle();
    const rows = relatedRows(c);
    expect(rows).toHaveLength(3);
    // Мутация «передать title вместо pageKey» краснит ровно этот тест
    click(rows[0], 'пункт «Тот же источник»');
    expect(consumeOpenWikiPage()).toEqual({ section: 'projects/p1', path: 'Проекты/p1/Источники/Чат.md' });
    // сосед из цепочки вверх («Общее») — СВОЙ раздел из поля бэка, а не тот, где открыта
    // страница: бэк проверяет пару (раздел, страница), чужой раздел дал бы 400 wiki_page_key
    click(rows[2], 'пункт из «Общего»');
    expect(consumeOpenWikiPage()).toEqual({ section: 'common', path: 'Общее/Термины/звук.md' });
  });

  // Мутация «вывести раздел пункта из его пути» (фронтовая копия правил, которая выведена
  // из файла) краснит ровно этот кейс: путь читается как «свой раздел» — запрос ушёл бы
  // чужим разделом и получил 400
  it('section нет (старый бэк без поля): строка неактивна, запроса нет — путь сам не читается', async () => {
    await seedPage({
      pageKey: PAGE_KEY,
      content: PAGE_PLAIN,
      related: [{ kind: 'backlinks', items: [{ pageKey: 'Общее/Термины/звук.md', title: 'Ревью звука', type: null }] }],
    });
    const c = renderPage();
    await settle();
    const rows = relatedRows(c);
    expect(rows).toHaveLength(1);
    expect(rows[0].getAttribute('aria-disabled')).toBe('true');
    click(rows[0], 'пункт без section');
    expect(consumeOpenWikiPage()).toBeNull();
  });

  it('пустая группа не рисуется; из одних пустых групп — блока нет', async () => {
    await seedPage({
      pageKey: PAGE_KEY,
      content: PAGE_PLAIN,
      related: [
        { kind: 'mentions', items: [] },
        { kind: 'source', items: [{ pageKey: 'Проекты/p1/Источники/Чат.md', title: 'Чат «Ревью фронта»', type: 'source' }] },
        { kind: 'backlinks', items: [] },
      ],
    });
    const c = renderPage();
    await settle();
    expect(relatedGroupKinds(c)).toEqual(['source']);
    expect(has(c, 'Упоминают эту страницу')).toBe(false);
    expect(has(c, 'Ссылаются сюда')).toBe(false);
  });

  it('related с единственной пустой группой — блока «Связанные» нет', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_PLAIN, related: [{ kind: 'mentions', items: [] }] });
    const c = renderPage();
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'wiki-related')).toBeNull();
    expect(has(c, 'Связанные')).toBe(false);
  });

  it('поля related нет (старый бэк) — блока нет', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_PLAIN });
    const c = renderPage();
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'wiki-related')).toBeNull();
    expect(has(c, 'Связанные')).toBe(false);
  });

  it('related: [] — блока нет', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_PLAIN, related: [] });
    const c = renderPage();
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'wiki-related')).toBeNull();
    expect(has(c, 'Связанные')).toBe(false);
  });

  // «По теме» (очередь 2, T2): та же группа под тем же заголовком, строка — тот же RelatedRow;
  // kind 'topic' бэк отдаёт как есть (WikiRelated.cs:35), порядок — бэковый
  it('группа «По теме»: подпись есть, порядок групп — бэковый', async () => {
    await seedPage({
      pageKey: PAGE_KEY,
      content: PAGE_PLAIN,
      related: [
        { kind: 'topic', items: [{ pageKey: 'Проекты/p1/Решения/р1.md', title: 'Ревюить звук до пятницы', type: 'rule' }] },
        { kind: 'backlinks', items: [{ pageKey: 'Общее/Термины/звук.md', title: 'Ревью звука', type: null }] },
      ],
    });
    const c = renderPage();
    await settle();
    expect(relatedGroupKinds(c)).toEqual(['topic', 'backlinks']);
    expect(has(c, 'По теме')).toBe(true);
    expect(has(c, 'Ссылаются сюда')).toBe(true);
    // строка пункта — та же, что у прочих групп: заголовок соседа и его вид
    const rows = relatedRows(c);
    expect(rows).toHaveLength(2);
    const rowText = (n: AnyNode) => textNodes(n).map(t => t.trim()).join(' ');
    expect(rowText(rows[0])).toContain('Ревюить звук до пятницы');
    expect(rowText(rows[0])).toContain('Правило');
  });

  // мутация «убрать пропуск по RELATED_LABELS» краснит ровно этот кейс (обе загрузки)
  it('неизвестный фронту kind (новый бэндл бэка): группа не рисуется; из одних неизвестных — блока нет', async () => {
    // на проводе kind — строка; тест моделирует новый бэндл вне известного контракта
    const unknownGroup = {
      kind: 'graphNeighbours',
      items: [{ pageKey: 'Проекты/p1/Решения/р1.md', title: 'Ревюить звук до пятницы', type: 'rule' }],
    } as unknown as WikiRelatedGroupDto;
    await seedPage({
      pageKey: PAGE_KEY,
      content: PAGE_PLAIN,
      related: [unknownGroup, { kind: 'source', items: [{ pageKey: 'Проекты/p1/Источники/Чат.md', title: 'Чат «Ревью фронта»', type: 'source' }] }],
    });
    const c = renderPage();
    await settle();
    expect(relatedGroupKinds(c)).toEqual(['source']);
    expect(relatedRows(c)).toHaveLength(1);
    // ни «undefined» в заголовке, ни исключения: чужой группы на экране нет вовсе
    expect(has(c, 'undefined')).toBe(false);
    expect(has(c, 'graphNeighbours')).toBe(false);
    // из одних неизвестных групп — блока нет вовсе (тот же приём, что у одних пустых)
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_PLAIN, related: [unknownGroup] });
    const c2 = renderPage();
    await settle();
    expect(findNodeByAttr(c2, 'data-testid', 'wiki-related')).toBeNull();
    expect(has(c2, 'Связанные')).toBe(false);
  });

  // Guard через Object.hasOwn, не `in`: 'toString' — имя прототипа, `in` его пропускает,
  // и RELATED_LABELS['toString'] (функция из прототипа) попал бы в JSX как подпись группы:
  // react-dom 19.2.8 function-ребёнка не роняет — печатает console.error «Functions are not
  // valid as a React child» и рендерит пусто, т.е. группа осталась бы без подписи, но с
  // пунктами. Мутация «g.kind in RELATED_LABELS» краснит ровно этот кейс по ассертам
  // relatedGroupKinds/relatedRows (в DOM появилась бы группа data-kind="toString"), а не
  // крахом рендера; известная группа за ней рисуется как раньше.
  it('kind — имя прототипа («toString»): группа не рисуется, известная — рисуется', async () => {
    const protoGroup = {
      kind: 'toString',
      items: [{ pageKey: 'Проекты/p1/Решения/р1.md', title: 'Ревюить звук до пятницы', type: 'rule' }],
    } as unknown as WikiRelatedGroupDto;
    await seedPage({
      pageKey: PAGE_KEY,
      content: PAGE_PLAIN,
      related: [protoGroup, { kind: 'source', items: [{ pageKey: 'Проекты/p1/Источники/Чат.md', title: 'Чат «Ревью фронта»', type: 'source' }] }],
    });
    const c = renderPage();
    await settle();
    expect(relatedGroupKinds(c)).toEqual(['source']);
    expect(relatedRows(c)).toHaveLength(1);
    expect(has(c, 'Тот же источник')).toBe(true);
    expect(has(c, 'toString')).toBe(false);
  });

  it('на телефоне тач-цель пункта ≥ 40 px', async () => {
    mobileFlag.v = true;
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_PLAIN, related: RELATED_TWO });
    const c = renderPage();
    await settle();
    const rows = relatedRows(c);
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(Number(styleOf(r).minHeight)).toBeGreaterThanOrEqual(40);
  });
});

// ─── Ссылки [[…]] в тексте страницы (очередь 2, B4) ───
// [[…]] в строках секций — по полю links того же ответа GET /wiki/page: сопоставление по
// тексту записи (text — внутренность скобок как написана, с «|подписью»), не по индексу
// массива. Есть резолв (path + section) — кликабельная ссылка, её клик — тот же канал стора,
// что у «Связанных», «Журнала» и дерева; резолва нет — текст без скобок, без клика. Резолв и
// раздел цели считает бэк (B3): здесь нет ни поиска по имени, ни разбора пути. Записей,
// которых нет в теле (цели сносок), на экране нет — это не ошибка.
// Мутации этого прогона (вывод — в отчёте задачи): «открыть по разделу открытой страницы» →
// «ведёт РАЗДЕЛ ЦЕЛИ» краснеет; «ссылка и без резолва» → «без резолва…» краснеет;
// «брать запись по индексу массива» → «по тексту, не по индексу» краснеет.

const linkNodes = (c: Cont) => allNodes(c).filter(n => n.getAttribute('data-testid') === 'wiki-link');
const linkText = (n: AnyNode) => textNodes(n).map(t => t.trim()).join('');
const linkByPath = (c: Cont, path: string) => linkNodes(c).find(n => n.getAttribute('data-page-key') === path) ?? null;

describe('Ссылки [[…]] в тексте страницы (очередь 2, B4)', () => {
  it('[[цель|подпись]] с резолвом: в тексте — подпись без скобок, клик зовёт пару (section, path)', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_LINKS, links: LINKS_MIXED });
    const c = renderPage();
    await settle();
    expect(has(c, 'конвейер')).toBe(true);
    expect(has(c, 'Конвейер сборки')).toBe(false);
    expect(has(c, '[[')).toBe(false);
    const link = linkByPath(c, 'Проекты/p1/Конвейер.md');
    expect(link).not.toBeNull();
    expect(linkText(link!)).toBe('конвейер');
    click(link, 'ссылка «конвейер»');
    expect(consumeOpenWikiPage()).toEqual({ section: 'projects/p1', path: 'Проекты/p1/Конвейер.md' });
  });

  // Мутация «открыть по section открытой страницы» краснит ровно этот кейс: цель из «Общего»
  // открылась бы чужим разделом и получила 400 wiki_page_key (WikiController.cs:241)
  it('цель без подписи ведёт РАЗДЕЛ ЦЕЛИ, а не тот, где открыта страница', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_LINKS, links: LINKS_MIXED });
    const c = renderPage();
    await settle();
    const link = linkByPath(c, 'Общее/Термины/прочное.md');
    expect(link).not.toBeNull();
    expect(linkText(link!)).toBe('Прочная');
    click(link, 'ссылка «Прочная»');
    expect(consumeOpenWikiPage()).toEqual({ section: 'common', path: 'Общее/Термины/прочное.md' });
  });

  // Мутация «рисовать ссылку и без резолва» краснит ровно этот кейс
  it('без резолва (path и section null): текст подписи без скобок, ссылки и запроса нет', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_LINKS, links: LINKS_MIXED });
    const c = renderPage();
    await settle();
    expect(has(c, 'Вбок')).toBe(true);
    expect(has(c, '[[')).toBe(false);
    expect(linkNodes(c).some(n => linkText(n) === 'Вбок')).toBe(false);
    expect(consumeOpenWikiPage()).toBeNull();
  });

  it('несогласованный ответ (path есть, section нет): не кликабельно', async () => {
    await seedPage({
      pageKey: PAGE_KEY,
      content: PAGE_LINKS,
      links: [{ text: 'Конвейер сборки|конвейер', path: 'Проекты/p1/Конвейер.md', section: null }],
    });
    const c = renderPage();
    await settle();
    expect(has(c, 'конвейер')).toBe(true);
    expect(linkNodes(c)).toHaveLength(0);
  });

  it('пустая подпись [[цель|]]: показывается цель, ссылка работает', async () => {
    await seedPage({
      pageKey: PAGE_KEY,
      content: PAGE_LINK_EMPTY,
      links: [{ text: 'Пустая|', path: 'Проекты/p1/Пустая.md', section: 'projects/p1' }],
    });
    const c = renderPage();
    await settle();
    const links = linkNodes(c);
    expect(links).toHaveLength(1);
    expect(linkText(links[0])).toBe('Пустая');
    click(links[0], 'ссылка «Пустая»');
    expect(consumeOpenWikiPage()).toEqual({ section: 'projects/p1', path: 'Проекты/p1/Пустая.md' });
  });

  // Мутация «брать запись по индексу массива links» краснит ровно этот кейс
  it('сопоставление по тексту, не по индексу; записей, которых нет в теле, на экране нет', async () => {
    const shuffled: WikiPageLinkDto[] = [
      { text: 'Прочная', path: 'Общее/Термины/прочное.md', section: 'common' },
      // цель сноски: её нет в тексте этой страницы — на экране её быть не должно
      { text: 'Чат «Ревью фронта»', path: 'Проекты/p1/Источники/Чат.md', section: 'projects/p1' },
      { text: 'Конвейер сборки|конвейер', path: 'Проекты/p1/Конвейер.md', section: 'projects/p1' },
      { text: 'Вбок', path: null, section: null },
    ];
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_LINKS, links: shuffled });
    const c = renderPage();
    await settle();
    // порядок ссылок — порядок текста строки, не порядок links[]
    expect(linkNodes(c).map(n => n.getAttribute('data-page-key')))
      .toEqual(['Проекты/p1/Конвейер.md', 'Общее/Термины/прочное.md']);
    expect(has(c, 'Чат «Ревью фронта»')).toBe(false);
  });

  it('поля links нет (старый бэк): прежний текст без скобок, ссылок нет', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_LINKS });
    const c = renderPage();
    await settle();
    expect(linkNodes(c)).toHaveLength(0);
    expect(has(c, '[[')).toBe(false);
    expect(has(c, 'Конвейер сборки|конвейер')).toBe(true);
  });

  // «Дубль текста держит первое значение» (!idx.has в linkIndex): одна цель названа дважды,
  // запись в links[] одна — обе подстановки резолвятся в неё и кликаются на ту же цель
  it('дубль текста: [[Дубль]] дважды, запись одна — обе ссылки кликаются на ту же цель', async () => {
    await seedPage({
      pageKey: PAGE_KEY,
      content: PAGE_LINK_DUP,
      links: [{ text: 'Дубль', path: 'Проекты/p1/Дубль.md', section: 'projects/p1' }],
    });
    const c = renderPage();
    await settle();
    const links = linkNodes(c);
    expect(links).toHaveLength(2);
    expect(links.map(n => n.getAttribute('data-page-key')))
      .toEqual(['Проекты/p1/Дубль.md', 'Проекты/p1/Дубль.md']);
    click(links[0], 'первая ссылка «Дубль»');
    expect(consumeOpenWikiPage()).toEqual({ section: 'projects/p1', path: 'Проекты/p1/Дубль.md' });
    click(links[1], 'вторая ссылка «Дубль»');
    expect(consumeOpenWikiPage()).toEqual({ section: 'projects/p1', path: 'Проекты/p1/Дубль.md' });
  });

  it('ссылка живёт в строке текста: перенос задан, горизонтального переполнения нет', async () => {
    mobileFlag.v = true;
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_LINKS, links: LINKS_MIXED });
    const c = renderPage();
    await settle();
    const link = linkNodes(c)[0] ?? null;
    expect(link).not.toBeNull();
    const st = styleOf(link!);
    expect(st.display).toBe('inline-block');
    expect(st.maxWidth).toBe('100%');
    expect(st.overflowWrap).toBe('break-word');
  });
});

// ─── Хвост R-B4: ссылки в «О чём» хроник и в строках вне разделов ───
// Эти два пути раньше шли мимо renderLine и печатали [[…]] сырым текстом со скобками.
// Теперь — тот же разбор, что у секций: разрешённая — кликабельная (тот же канал стора),
// неразрешённая — текст без скобок; обычный текст и «- » маркеры строк — без изменений.
// Мутации этого прогона (вывод — в отчёте задачи): «aboutText и strayLines рисовать
// plain-текстом, как было» → «в «О чём»… резолвится» и «вне разделов…» краснеют.

const PAGE_CHRONICLE_LINKS = `---
type: chronicle
summary: Кто берёт ревью звука
sources: [карточка-1]
updated: 2026-11-20
status: active
---

Вне разделов: боковая [[Вбок]] и своя [[Конвейер сборки|конвейер]].

# Ревью звука · 20.11.2026

## О чём
Глеб ведёт [[Конвейер сборки|конвейер]] и боковое [[Вбок]].

## Что решили
- Глеб закрывает ревью.
`;

const CHRONICLE_LINKS: WikiPageLinkDto[] = [
  { text: 'Конвейер сборки|конвейер', path: 'Проекты/p1/Конвейер.md', section: 'projects/p1' },
  { text: 'Вбок', path: null, section: null },
];

// Summary в шапке обычной страницы (продолжение хвоста R-B4): frontmatter пишет модель при
// синтезе и человек при правке — [[…]] в нём не исключение: тот же разбор, что у тела и «О чём»
const PAGE_SUMMARY_LINKS = `---
type: entity
summary: Ревьюер: ведёт [[Конвейер сборки|конвейер]] и боковое [[Вбок]]
status: active
---

# Глеб (ревьюер)

## Сводка
- Ревью ведётся по соглашению.
`;

describe('Ссылки в «О чём» и вне разделов (хвост R-B4)', () => {
  it('«О чём» и строки вне разделов резолвятся общим разбором: ссылки кликабельны, скобок нет', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_CHRONICLE_LINKS, links: CHRONICLE_LINKS });
    const c = renderPage();
    await settle();
    // одна цель названа в обоих блоках — обе подстановки резолвятся в неё
    const links = linkNodes(c);
    expect(links.map(n => n.getAttribute('data-page-key')))
      .toEqual(['Проекты/p1/Конвейер.md', 'Проекты/p1/Конвейер.md']);
    for (const l of links) expect(linkText(l)).toBe('конвейер');
    click(links[0], 'ссылка «конвейер» в «О чём»');
    expect(consumeOpenWikiPage()).toEqual({ section: 'projects/p1', path: 'Проекты/p1/Конвейер.md' });
    // неразрешённая — текст без скобок, не ссылка (в обоих блоках)
    expect(has(c, 'Вбок')).toBe(true);
    expect(links.some(n => linkText(n) === 'Вбок')).toBe(false);
    // вики-разметки на экране нет нигде
    expect(has(c, '[[')).toBe(false);
    expect(has(c, 'Глеб ведёт')).toBe(true);
    expect(has(c, 'Вне разделов: боковая')).toBe(true);
  });

  // Мутация «aboutText и strayLines оставить plain-текстом» краснит ровно этот кейс:
  // без поля links прежний вид — цель текстом без скобок, ссылок нет
  it('без поля links (старый бэк): «О чём» и строки вне разделов — прежний текст без скобок', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_CHRONICLE_LINKS });
    const c = renderPage();
    await settle();
    expect(linkNodes(c)).toHaveLength(0);
    expect(has(c, '[[')).toBe(false);
    expect(has(c, 'Глеб ведёт')).toBe(true);
    expect(has(c, 'Конвейер сборки|конвейер')).toBe(true);
    expect(has(c, 'Вбок')).toBe(true);
    expect(has(c, 'Вне разделов: боковая')).toBe(true);
  });

  // Мутация «summary в шапке оставить plain-текстом» краснит ровно этот кейс:
  // шапка разбирается тем же путём, что тело и «О чём»
  it('summary в шапке резолвится общим разбором: ссылка кликабельна, скобок нет', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_SUMMARY_LINKS, links: CHRONICLE_LINKS });
    const c = renderPage();
    await settle();
    const links = linkNodes(c);
    expect(links.map(n => n.getAttribute('data-page-key'))).toEqual(['Проекты/p1/Конвейер.md']);
    expect(linkText(links[0])).toBe('конвейер');
    click(links[0], 'ссылка «конвейер» в summary');
    expect(consumeOpenWikiPage()).toEqual({ section: 'projects/p1', path: 'Проекты/p1/Конвейер.md' });
    // неразрешённая — текст без скобок, не ссылка и не кнопка
    expect(has(c, 'Вбок')).toBe(true);
    expect(links.some(n => linkText(n) === 'Вбок')).toBe(false);
    expect(has(c, '[[')).toBe(false);
    expect(has(c, 'Ревьюер: ведёт')).toBe(true);
  });

  // Мутация «summary оставить plain-текстом» краснит ровно этот кейс: без поля links —
  // прежний вид, цель текстом без скобок, ссылок нет
  it('без поля links (старый бэк): summary в шапке — прежний текст без скобок', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_SUMMARY_LINKS });
    const c = renderPage();
    await settle();
    expect(linkNodes(c)).toHaveLength(0);
    expect(has(c, '[[')).toBe(false);
    expect(has(c, 'Ревьюер: ведёт')).toBe(true);
    expect(has(c, 'Конвейер сборки|конвейер')).toBe(true);
    expect(has(c, 'Вбок')).toBe(true);
  });

  // Обычный summary (без вики-разметки) — без изменений, даже когда поле links есть:
  // в его тексте резолвить нечего (тот же случай, что S5b :417, здесь — с links)
  it('обычный summary без изменений: ссылок и следов разбора нет', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_PLAIN, links: CHRONICLE_LINKS });
    const c = renderPage();
    await settle();
    expect(has(c, 'Ревьюер AI Home: находки по severity, фронт и звук')).toBe(true);
    expect(linkNodes(c)).toHaveLength(0);
  });
});

// ─── Хвост R-B4 (продолжение 2): сноска в «О чём», в строке вне разделов и в summary шапки ───
// Эти три пути идут через общий renderLine (ad24f6c3, 8b19f078), и сноска в них получает тот
// же рендер, что у секций: без авторства — надстрочник, с ним — плашка. Раньше все три
// печатали [^sN] сырым текстом. Маркеры в фикстурах нарочно РАЗНЫЕ («О чём» — s1, строка вне
// разделов — s2) и в теле страницы их нет: найденный надстрочник или плашка принадлежит
// именно названному месту, а не секции. Сноски и footnotes[] — из PAGE_PLAIN/FOOTNOTES выше.
// Мутации этого прогона (вывод — в отчёте задачи): «aboutText / summary рисовать
// plain-текстом» → соответствующие кейсы краснеют.

const PAGE_CHRONICLE_FN = `---
type: chronicle
summary: Кто берёт ревью звука
sources: [карточка-1]
updated: 2026-11-20
status: active
---

Вне разделов: Глеб закрыл ревью звука.[^s2]

# Ревью звука · 20.11.2026

## О чём
Кто берёт ревью звука сейчас.[^s1]

## Что решили
- Глеб закрывает ревью.

[^s1]: [[Чат «Ревью фронта»]] — «Глеб ведёт код-ревью фронта с августа»
[^s2]: [[Чат «Ревью звука»]] — «закрываю ревью фронта и звука до пятницы»`;

// Summary с маркером сноски (frontmatter пишет модель при синтезе и человек при правке):
// в теле маркеров нет — найденная сноска принадлежит шапке
const PAGE_SUMMARY_FN = `---
type: entity
summary: Ревьюер AI Home: ведёт ревью фронта.[^s1]
status: active
---

# Глеб (ревьюер)

## Сводка
- Ревью ведётся по соглашению.

[^s1]: [[Чат «Ревью фронта»]] — «Глеб ведёт код-ревью фронта с августа»`;

// Надстрочники страницы (сноски без авторства) — по узлу sup, не по тексту: id сноски
// печатает и блок «Источники», текстовая проверка приписала бы ему чужое
const supTexts = (c: Cont) => allNodes(c).filter(n => n.nodeName === 'SUP').map(n => textNodes(n).join(''));

describe('Сноски в «О чём», вне разделов и в summary (хвост R-B4, продолжение 2)', () => {
  it('без авторства: сноска в «О чём» и в строке вне разделов — надстрочник, как в секциях', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_CHRONICLE_FN });
    const c = renderPage();
    await settle();
    // сырой маркер не остаётся ни в одном из двух мест
    expect(has(c, '[^s1]')).toBe(false);
    expect(has(c, '[^s2]')).toBe(false);
    // порядок — порядок страницы: сначала «О чём», затем строка вне разделов
    expect(supTexts(c)).toEqual(['s1', 's2']);
    expect(plates(c)).toHaveLength(0);
    expect(has(c, 'Кто берёт ревью звука сейчас.')).toBe(true);
    expect(has(c, 'Вне разделов: Глеб закрыл ревью звука.')).toBe(true);
  });

  it('с авторством: те же места — плашки, как в секциях (ИИ — номер, человек — «✎ имя, дата»)', async () => {
    unifiedOn();
    await seedPage(authored({ content: PAGE_CHRONICLE_FN }));
    const c = renderPage();
    await settle();
    expect(has(c, '[^s1]')).toBe(false);
    expect(has(c, '[^s2]')).toBe(false);
    // s1 — сессия (прежний номер), s2 — правка человека: та же форма плашки, что у секций
    expect(plates(c).map(n => textNodes(n).join(''))).toEqual(['s1', '✎ Андрей, 02.11']);
    expect(supTexts(c)).toHaveLength(0);
  });

  it('summary шапки без авторства: сноска — надстрочник, как в теле', async () => {
    await seedPage({ pageKey: PAGE_KEY, content: PAGE_SUMMARY_FN });
    const c = renderPage();
    await settle();
    expect(has(c, '[^s1]')).toBe(false);
    expect(supTexts(c)).toEqual(['s1']);
    expect(plates(c)).toHaveLength(0);
    expect(has(c, 'Ревьюер AI Home: ведёт ревью фронта.')).toBe(true);
  });

  it('summary шапки с авторством: сноска — плашка, как в теле', async () => {
    unifiedOn();
    await seedPage(authored({ content: PAGE_SUMMARY_FN }));
    const c = renderPage();
    await settle();
    expect(has(c, '[^s1]')).toBe(false);
    expect(plates(c).map(n => textNodes(n).join(''))).toEqual(['s1']);
    expect(supTexts(c)).toHaveLength(0);
  });

  // Регрессия (c3): в тех же трёх местах текста без маркеров разбор не оставляет следа —
  // ни надстрочников, ни плашек, даже когда footnotes[] страницы есть (с авторством)
  it('обычный текст без сносок в этих местах: ни надстрочников, ни плашек', async () => {
    unifiedOn();
    for (const [content, about] of [
      [PAGE_CHRONICLE_LINKS, 'Глеб ведёт'],
      [PAGE_SUMMARY_LINKS, 'Ревьюер: ведёт'],
    ] as const) {
      await seedPage(authored({ content }));
      const c = renderPage();
      await settle();
      expect(supTexts(c)).toHaveLength(0);
      expect(plates(c)).toHaveLength(0);
      expect(has(c, '[^')).toBe(false);
      expect(has(c, about)).toBe(true);
    }
  });
});

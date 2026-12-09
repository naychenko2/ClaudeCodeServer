// FP-C3: фича — часть шапки (вариант А макета chat-feature-fit-v1), а не отдельная полоса.
// Проп feature = три части от FeatureChatCard: subtitle (на месте подзаголовка героя),
// edge (нижние 2 px шапки — абсолютная полоса на нижней кромке последнего ряда, не строка
// в потоке: высота шапки от неё не растёт, дефект 04277468), alarm (кнопка тревоги первой
// в правом кластере).
// «Задано» = «у чата есть фича»: чат БЕЗ фичи — шапка ровно как раньше (линия тулбара на
// месте, подзаголовок со своими бейджами); у чата С фичей подзаголовок занят строкой фичи,
// а линия «при прокрутке» заменена кромкой-трекером — две кромки разом не рисуем. У закрытой
// фичи кромки нет (edge=null) — остаётся обычная линия шапки.
//
// Окружение node: renderToStaticMarkup. Пиксели высоты здесь не меряются — структурные
// признаки (узлы частей, линия тулбара, абсолютность кромки и её якорь) их прямые следствия;
// живой замер — ui_probe/Playwright.
// Первый div ответа в тулбарной ветке — корень Toolbar (без строки контекста возвращается
// ровно он, и при кромке он же — кромка внутри него), поэтому его style — то, что рисует
// линию шапки и держит якорь кромки.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { setThemeMode } from '../../lib/themeMode';
import { ChatHeaderBar } from './ChatHeaderBar';
import { ChatOriginBadge } from '../ChatOriginBadge';
import { agentDotColor } from '../AgentSelector';
import { C } from '../../lib/design';
import { __test as backNav } from '../../lib/featureBackNav';
import { projectColor } from '../../lib/tasks';
import { CHAT_ACTION_ORDER, CHAT_ACTION_LABELS, CARD_ACTIONS_HIDDEN_BY_DEFAULT, HEADER_ACTIONS_HIDDEN_BY_DEFAULT } from '../../lib/chatActions';
import type { Persona, Project, Session } from '../../types';

// Значения темы — из theme.css (источник правды), как в projectTone.test: мок
// согласованной темы держит ровно те значения, что вернул бы браузер после applyTheme.
const THEME_CSS = fileURLToPath(new URL('../../lib/theme.css', import.meta.url));

// Линия «при прокрутке» тулбара — маркер того, что шапка живёт как раньше: её ставит
// ChatHeaderBar (transparent в начале ленты, C.borderLight при прокрутке). При кромке-трекере
// тулбар гасит свою (noBorder).
const SCROLL_LINE = `border-bottom:1px solid ${C.borderLight}`;

// Стор аккаунта провайдера — не предмет теста, а его useSyncExternalStore не отдаёт
// server snapshot (для SSR-рендера в тесте нужен). Мок — пустой ответ.
vi.mock('../../lib/accountUsage', () => ({
  useAccountUsage: () => null,
  accountSnapshotsFor: () => [],
}));

const session = {
  id: 's-1', mode: 'default', status: 'active', messageCount: 0,
  createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z',
} as Session;

// Проект с выбранной палитрой (icon.color) — для теста цвета заголовка ключевого
// чата: тон обязан идти из палитры проекта, а не из резервного хеша по id.
const paletteProject = {
  id: 'p1', name: 'П', rootPath: '', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z',
  icon: { kind: 'initials', color: 'cyan' },
} as Project;

const base = {
  session,
  hasMessages: false,
  online: true,
  cost: { cost: 0, input: 0, output: 0, cacheRead: 0, cacheCreate: 0, turns: 0, results: 0 },
  falCost: { total: 0, count: 0, byModel: new Map() },
  glifCost: { count: 0, credits: 0, hasCredits: false, byType: new Map() },
  rateWindows: [],
  ctxEstimate: { window: 200000, fresh: false, level: 'normal' as const },
  isWaiting: false,
  isCompacting: false,
  canCompact: false,
  onCompact: () => {},
};

// Стиль ПЕРВОГО div ответа (корень тулбара в тулбарной ветке) — по нему видно, где линия.
// Без строки контекста возвращается ровно тулбар, и при кромке он же — кромка внутри него.
function rootStyle(html: string): string {
  const m = html.match(/^<div[^>]*style="([^"]*)"/);
  return m ? m[1] : '';
}

// Стиль обёртки кромки (chat-feature-edge) — по её открывающему тегу: по нему видно,
// что кромка абсолютная на нижней кромке якоря, а не строка в потоке.
function edgeStyle(html: string): string {
  const m = html.match(/data-testid="chat-feature-edge"[^>]*style="([^"]*)"/);
  return m ? m[1] : '';
}
const EDGE_ABS_MARKS = ['position:absolute', 'left:0', 'right:0', 'bottom:0', 'pointer-events:none'];

function render(over: Record<string, unknown>): string {
  return renderToStaticMarkup(createElement(ChatHeaderBar, { ...base, ...over }));
}

// Части фичи — маркеры вместо настоящих (их рисует FeatureChatCard, тут важно ЧТО и ГДЕ).
const metaNode = createElement('span', { 'data-testid': 'feature-meta' }, 'ссылка на фичу');
const edge = createElement('i', { 'data-testid': 'feature-edge' });
const alarm = createElement('b', { 'data-testid': 'feature-alarm' }, 'Ответить');
const titleFeature = {
  name: 'Имя фичи из keyChat', featureId: 'f1', projectId: 'p1',
  ariaLabel: 'Фича «Имя фичи из keyChat» — ключевой чат фичи, открыть страницу фичи. Состояние: идёт', open: () => {},
};
const parts = (over: Partial<{ titleFeature: unknown; metaLink: unknown; edge: unknown; alarm: unknown }> = {}) =>
  ({ titleFeature: null, metaLink: { node: metaNode, title: 'Моя фича', hasCycle: false }, edge, alarm, ...over });

describe('ChatHeaderBar: фича как часть шапки', () => {
  it('без фичи: ни кромки, ни частей фичи — ответ это один тулбар со своей линией', () => {
    const html = render({ scrolled: true });
    expect(html).not.toContain('chat-feature-edge');
    expect(html).not.toContain('feature-sub');
    expect(rootStyle(html)).toContain(SCROLL_LINE);
    // Якорь под абсолютную кромку ставится только при кромке: без неё тулбар не позиционируется
    expect(rootStyle(html)).not.toContain('position:relative');
  });

  it('фича передана как null (так делает FeatureChatCard у чата без фичи): то же, что «не задана»', () => {
    const html = render({ scrolled: true, feature: null });
    expect(html).not.toContain('chat-feature-edge');
    expect(rootStyle(html)).toContain(SCROLL_LINE);
  });

  it('без фичи, но со строкой контекста: линия тулбара не пропадает', () => {
    const html = render({ scrolled: true, contextBar: createElement('span', { 'data-testid': 'ctx' }, 'материалы') });
    expect(html).toContain('data-testid="ctx"');
    expect(rootStyle(html)).toContain(SCROLL_LINE);
  });

  it('с фичей: тихая ссылка в мета-строке, кромка на нижней кромке тулбара ВНУТРИ его высоты, тревога в правом кластере; своей линии у тулбара нет', () => {
    const html = render({ scrolled: true, feature: parts() });
    expect(html).toContain('data-testid="feature-meta"');
    expect(html).toContain('data-testid="feature-alarm"');
    expect(html).toContain('data-testid="chat-feature-edge"');
    expect(html).not.toContain('chat-feature-bar'); // отдельной полосы больше нет
    const style = rootStyle(html);
    expect(style).toContain('border-bottom:none');
    expect(style).not.toContain(SCROLL_LINE);
    // Кромка — нижние 2 px шапки, а не строка под тулбаром (дефект 04277468): абсолютная
    // полоса на нижней кромке тулбара; тулбар — её якорь (position:relative только при кромке).
    expect(style).toContain('position:relative');
    const edge = edgeStyle(html);
    for (const mark of EDGE_ABS_MARKS) expect(edge, `кромка не абсолютная на нижней кромке: ${mark}`).toContain(mark);
    // Кромка — последний ребёнок тулбара: её низ совпадает с низом шапки.
    expect(html.indexOf('data-testid="chat-feature-edge"')).toBeGreaterThan(html.indexOf('data-testid="feature-meta"'));
    expect(html.indexOf('data-testid="chat-feature-edge"')).toBeGreaterThan(html.indexOf('data-testid="feature-alarm"'));
  });

  // П3д (Major 3, c4): на мобиле под шапкой рисуется строка фичи (FeatureChatStrip) —
  // тихая ссылка в мете становится дублем и гасится пропом hideFeatureMeta
  // (ChatPanel передаёт его по тому же условию, что строку: featureChatStripShown).
  // Мутация: убрать `&& !hideFeatureMeta` из кандидатов мета-строки → контроль краснеет.
  it('hideFeatureMeta: тихой ссылки в мете нет (строка фичи под шапкой); без пропа — на месте', () => {
    const html = render({ feature: parts(), hideFeatureMeta: true });
    expect(html, 'metaLink нарисован при строке фичи').not.toContain('data-testid="feature-meta"');
    // Контроль: то же состояние без пропа — ссылка в мете есть.
    expect(render({ feature: parts() })).toContain('data-testid="feature-meta"');
  });

  it('кромки нет (edge=null): обычная линия шапки при прокрутке остаётся', () => {
    const html = render({ scrolled: true, feature: parts({ edge: null, alarm: null }) });
    expect(html).toContain('data-testid="feature-meta"');
    expect(html).not.toContain('chat-feature-edge');
    expect(rootStyle(html)).toContain(SCROLL_LINE);
    expect(rootStyle(html)).not.toContain('position:relative');
  });

  it('мета чата фичи — ordinary: ссылка стоит В НЕЙ рядом со служебными метками, а не заменяет их', () => {
    const agent = { name: 'Агент-Икс', color: 'blue' };
    const html = render({ agent, feature: parts() });
    expect(html, 'метка агента не вытеснена фичей').toContain('Агент-Икс');
    expect(html).toContain('feature-meta');
  });

  it('ключевой чат: заголовок — имя фичи со ссылкой и полным aria; тихой ссылки в мете нет (дубль)', () => {
    const titleOf = (html: string) => /data-testid="chat-title"[^>]*>([^<]*)</.exec(html)?.[1] ?? null;
    const html = render({ session: { ...session, name: 'Имя чата' }, feature: parts({ titleFeature, metaLink: null }) });
    expect(titleOf(html), 'заголовок остался именем чата').toBe('Имя фичи из keyChat');
    expect(html).toContain('aria-label="Фича «Имя фичи из keyChat» — ключевой чат фичи');
    expect(html, 'тихой ссылки в ключевом чате нет').not.toContain('feature-meta');
    // Обычный чат (titleFeature=null) — заголовок именем чата, без ссылки-заголовка.
    expect(titleOf(render({ session: { ...session, name: 'Имя чата' }, feature: parts() }))).toBe('Имя чата');
  });

  it('цвет заголовка ключевого чата — палитра проекта фичи, не резервный хеш по id (R-Ф2, Major 3)', () => {
    // Палитра проекта = текущий проект: тон идёт из общей формулы projectTone
    // (icon.color → палитра, иначе projectColor(id)), как у обычного заголовка этого
    // проекта. Прежний код для ключевой ссылки всегда брал projectColor(id).main —
    // видимая рассогласованность внутри одного проекта.
    // Доводка до 4,5:1 работает только с вычисленными значениями темы — здесь мок
    // согласованной светлой темы (тот же приём, что projectTone.test): в markup
    // остаётся тон-источник (сразу или внутри color-mix) — по нему и проверяем.
    const cyan = agentDotColor('cyan');
    const fallback = projectColor('p1').main;
    expect(cyan === fallback, 'фикстура бессмысленна: палитровый цвет совпал с резервом').not.toBe(true);
    const lightBg = /--c-bg-main:\s*(#[0-9a-f]{6})/i.exec(readFileSync(THEME_CSS, 'utf8'))?.[1] ?? '';
    const lightHeading = /--c-text-heading:\s*(#[0-9a-f]{6})/i.exec(readFileSync(THEME_CSS, 'utf8'))?.[1] ?? '';
    (globalThis as Record<string, unknown>).document = { documentElement: { dataset: { theme: 'light' } } };
    (globalThis as Record<string, unknown>).getComputedStyle = () => ({
      getPropertyValue: (v: string) => (v === '--c-bg-main' ? lightBg : v === '--c-text-heading' ? lightHeading : ''),
    });
    setThemeMode('light');
    try {
      const titleColorOf = (html: string) => /data-testid="chat-title"[^>]*style="[^"]*color:([^;"]+)/.exec(html)?.[1] ?? null;
      const html = render({
        project: paletteProject,
        session: { ...session, name: 'Имя чата' },
        feature: parts({ titleFeature, metaLink: null }),
      });
      const keyColor = titleColorOf(html);
      expect(keyColor, 'у заголовка ключевого чата нет цвета').not.toBeNull();
      expect(keyColor, 'заголовок ключевого чата не взял цвет палитры проекта').toContain(cyan);
      expect(keyColor, 'резервный хеш по id вместо палитры').not.toContain(fallback);
      // Тот же чат БЕЗ фичи — обычный заголовок берёт тот же тон палитры: внутри
      // проекта один цвет, с фичей и без.
      expect(titleColorOf(render({
        project: paletteProject,
        session: { ...session, name: 'Имя чата' },
        feature: parts({ titleFeature: null }),
      })), 'ключевой заголовок разошёлся с обычным заголовком того же проекта').toContain(cyan);
      // Чужой проект (палитры его Project в шапке нет) — прежний резерв по id эпика.
      const foreign = projectColor('p-outer').main;
      expect(titleColorOf(render({
        project: paletteProject,
        session: { ...session, name: 'Имя чата' },
        feature: parts({ titleFeature: { ...titleFeature, projectId: 'p-outer' }, metaLink: null }),
      })), 'чужой проект не получил детерминированный тон по id').toContain(foreign);
    } finally {
      delete (globalThis as Record<string, unknown>).document;
      delete (globalThis as Record<string, unknown>).getComputedStyle;
      setThemeMode('system');
    }
  });

  it('остров (hero) с фичей: кромка на нижней кромке колонки шапки ВНУТРИ её высоты вместо линии, ссылка и тревога на местах', () => {
    const html = render({ island: true, scrolled: true, feature: parts() });
    expect(html).toContain('data-testid="chat-feature-edge"');
    expect(html).toContain('data-testid="feature-meta"');
    expect(html).toContain('data-testid="feature-alarm"');
    expect(rootStyle(html)).toContain('border-bottom:none');
    const edge = edgeStyle(html);
    for (const mark of EDGE_ABS_MARKS) expect(edge, `кромка острова не абсолютная: ${mark}`).toContain(mark);
  });

  // Кромка — нижние 2 px шапки: в DOM она последний элемент ПОСЛЕ строки контекста (материалов),
  // а не режет шапку между заголовком и чипами; стоит абсолютной полосой на нижней кромке
  // своего якоря (при контексте — строки контекста, без него — тулбара). Мутация «вернуть кромку
  // до contextBar» или «вернуть кромку строкой в потоке» краснит эти тесты.
  const ctx = createElement('span', { 'data-testid': 'ctx' }, 'материалы');
  const EDGE = 'data-testid="chat-feature-edge"';

  it('остров: при feature.edge и contextBar кромка после строки контекста', () => {
    const html = render({ island: true, scrolled: true, feature: parts(), contextBar: ctx });
    expect(html.indexOf(EDGE)).toBeGreaterThan(html.indexOf('data-testid="ctx"'));
  });

  it('тулбар: при feature.edge и contextBar кромка после строки контекста ВНУТРИ её высоты, у строки контекста нет своей линии', () => {
    const html = render({ scrolled: true, feature: parts(), contextBar: ctx });
    expect(html.indexOf(EDGE)).toBeGreaterThan(html.indexOf('data-testid="ctx"'));
    const ctxRow = html.slice(0, html.indexOf('data-testid="ctx"')).match(/<div[^>]*style="([^"]*)"[^>]*>(?:(?!<div)[\s\S])*$/);
    expect(ctxRow?.[1]).toContain('border-bottom:none');
    expect(ctxRow?.[1]).not.toContain(`border-bottom:1px solid ${C.border}`);
    // строка контекста — якорь кромки (position:relative), сама кромка — абсолютная на её низу
    expect(ctxRow?.[1]).toContain('position:relative');
    const edge = edgeStyle(html);
    for (const mark of EDGE_ABS_MARKS) expect(edge, `кромка при контексте не абсолютная: ${mark}`).toContain(mark);
  });

  it('без feature.edge строка контекста сохраняет свою линию, порядок прежний', () => {
    const html = render({ scrolled: true, feature: parts({ edge: null }), contextBar: ctx });
    expect(html).not.toContain(EDGE);
    expect(html).toContain(`border-bottom:1px solid ${C.border}`);
  });

  it('остров без фичи: узла кромки нет — hero-шапка не обрастает пустым div, линия при прокрутке на месте', () => {
    const html = render({ island: true, scrolled: true });
    expect(html).not.toContain('chat-feature-edge');
    expect(rootStyle(html)).toContain(SCROLL_LINE);
  });
});

// FS-FC-chip (макет v5 §4): при строке фичи в шапке чип «к фиче» в тулбаре не рисуется —
// возврат ведёт «К фиче» поповера (список фич даёт ChatPanel). Скрытие только по совпадению
// featureId указателя. Мутация «не передавать hideForFeatureIds в FeatureBackChip» — первый
// тест красный (чип рисуется). Чипу нужен projectId чата — он в chatSession ниже.
describe('ChatHeaderBar: скрытие чипа возврата при строке фичи', () => {
  const chatSession = { ...session, projectId: 'p1' } as Session;
  beforeEach(() => { backNav.reset(); });
  function renderWith(over: Record<string, unknown>): string {
    return renderToStaticMarkup(createElement(ChatHeaderBar, { ...base, session: chatSession, ...over }));
  }
  const withFeature = { feature: parts() };
  it('featureBarFeatureIds=[f1] и указатель на f1: чипа нет', () => {
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 's-1' }, 'Моя фича');
    const html = renderWith({ ...withFeature, featureBarFeatureIds: ['f1'] });
    expect(html, 'вторая кнопка возврата рядом со строкой фичи').not.toContain('feature-back-chip');
  });
  it('тот же указатель без пропа: чип рисуется (контроль: гасит проп, а не указатель)', () => {
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 's-1' }, 'Моя фича');
    expect(renderWith(withFeature)).toContain('feature-back-chip');
  });
  it('указатель на другую фичу (f2), строка на f1: чип рисуется', () => {
    backNav.recordFeatureReturn('f2', { kind: 'chat', id: 's-1' }, 'Другая фича');
    expect(renderWith({ ...withFeature, featureBarFeatureIds: ['f1'] })).toContain('feature-back-chip');
  });
});

// V5+ (Д5–Д6): заголовок — имя чата (пустое/пробельное → «Новый чат»), мета — данные
// чата (проект, теги, действующие служебные метки). Имя, роль и зона персоны строку
// не занимают: имя — в доступном имени аватара, вход к карточке — сам аватар.
// Мутации (доказаны в копии дерева): «вернуть собеседника в заголовок»
// (titleText = personaLines…) — краснит тесты персоны и группы; «убрать aria-label
// стека» — краснит тест группы; «вернуть !isCompact к слоту проекта» — краснит
// тест меты на мобиле (в turnStatus-спеке).
describe('V5+: заголовок — имя чата, мета — данные чата', () => {
  const project = { id: 'p-1', name: 'Рабочая среда', rootPath: '', createdAt: '', updatedAt: '' } as Project;
  const kira = { id: 'per-k', name: 'Кира', role: 'Фронтенд', scope: 'project', projectId: 'p-1', avatar: { kind: 'initials', color: 'purple' } } as Persona;
  const egor = { id: 'per-e', name: 'Егор', role: 'Планировщик', scope: 'project', projectId: 'p-1' } as Persona;
  // Текст заголовка — ровно содержимое узла chat-title (до первого тега): прежний
  // хвост «· Имя» или список участников сделали бы его другим
  const titleOf = (html: string) => /data-testid="chat-title"[^>]*>([^<]*)</.exec(html)?.[1] ?? null;

  it('пустое или пробельное имя → «Новый чат»; дефолтное «Новый чат» остаётся как есть', () => {
    for (const name of [undefined, '', '   ', 'Новый чат']) {
      const html = render({ session: { ...session, name } });
      expect(titleOf(html), `имя ${JSON.stringify(name)}`).toBe('Новый чат');
    }
  });

  it('заголовок совпадает с именем чата: личный, проектный, групповой', () => {
    expect(titleOf(render({ session: { ...session, name: 'Личный чат' } }))).toBe('Личный чат');
    expect(titleOf(render({ session: { ...session, name: 'Проектный чат' }, project }))).toBe('Проектный чат');
    expect(titleOf(render({ session: { ...session, name: 'Групповой чат' }, project, participants: [kira, egor] }))).toBe('Групповой чат');
  });

  it('имя персоны строку не занимает: заголовок — имя чата, имя персоны — в доступном имени аватара', () => {
    const html = render({ session: { ...session, name: 'Сверка перед выпуском' }, project, persona: kira });
    expect(titleOf(html)).toBe('Сверка перед выпуском');
    expect(html, 'аватар — вход к карточке с именем персоны').toContain('aria-label="Карточка персоны: Кира"');
    // в «Стене» (compact) аватар — просто лицо: вести отсюда некуда
    const wall = render({ session: { ...session, name: 'Чат стены' }, project, persona: kira, compact: true });
    expect(wall).not.toContain('aria-label="Карточка персоны: Кира"');
  });

  it('группа: заголовок — не список имён; доступное имя стека перечисляет участников', () => {
    const html = render({ session: { ...session, name: 'Согласование шапки' }, project, participants: [kira, egor] });
    expect(titleOf(html)).toBe('Согласование шапки');
    expect(html).toContain('aria-label="Участники чата: Кира, Егор"');
  });

  it('мета: проект, теги и метка «В архиве»; при пустом содержимом второй строки нет', () => {
    const archived = { ...session, name: 'Итоги прошлой недели', tags: ['Поиск'], isArchived: true } as Session;
    const withMeta = render({ session: archived, project });
    expect(withMeta).toContain('data-testid="chat-meta"');
    expect(withMeta).toContain('Рабочая среда');
    expect(withMeta).toContain('data-testid="chat-tag"');
    expect(withMeta, 'архив — действующая служебная метка').toContain('В архиве');
    const plain = render({ session: { ...session, name: 'Просто чат' } });
    expect(plain, 'нет видимой меты — нет второй строки').not.toContain('data-testid="chat-meta"');
    // живой (неархивный) чат метки «В архиве» не получает
    expect(render({ session: { ...session, name: 'Живой чат' }, project })).not.toContain('В архиве');
  });

  // Дефект 1c63b3de: бейдж происхождения с общей строкой 1.5 × 11 + паддинг 2 = 18,5
  // держал мета-строку чата исполнителя выше 16, и блок шапки на 1280 был 78,5 вместо 76.
  // Правка — только в шапке (style поверх общего бейджа); сам ChatOriginBadge не меняется.
  // Тест считает ИТОГОВЫЙ бокс бейджа из его же inline-стиля: убрать lineHeight в шапке —
  // красный (18,5 > 16), поменять общий бейдж — красный второй проверкой.
  it('бейдж происхождения в шапке не выше 16 px, общий бейдж не тронут (78,5 → 76)', () => {
    const html = render({ session: { ...session, name: 'Чат исполнителя', origin: 'task', taskId: 't-none' } as Session });
    const st = /<span style="([^"]*)"[^>]*aria-label="Задача/.exec(html)?.[1];
    expect(st, 'бейджа происхождения в мета-строке нет').toBeTruthy();
    const num = (prop: string) => parseFloat(new RegExp(`${prop}:([0-9.]+)`).exec(st!)?.[1] ?? 'NaN');
    const fs = num('font-size');
    const lh = num('line-height');
    const padY = parseFloat(/(?:^|;)padding:([0-9.]+)px/.exec(st!)?.[1] ?? 'NaN');
    expect(Number.isFinite(fs) && Number.isFinite(lh) && Number.isFinite(padY), `не разобрал стиль бейджа: ${st}`).toBe(true);
    const box = lh * fs + padY * 2;
    expect(box, `мета-строка вырастет до ${box} px вместо 16`).toBeLessThanOrEqual(16);
    const shared = renderToStaticMarkup(createElement(ChatOriginBadge, {
      origin: { kind: 'task', label: 'Задача', shortLabel: 'Задача', tone: 'info' },
    }));
    expect(shared, 'общий ChatOriginBadge изменён — затронуты список чатов и панель артефактов').toContain('line-height:1.5');
  });
});

describe('ChatHeaderBar: действие «Вики» каталога', () => {
  it('ключ wiki стоит сразу после dossier, подпись «Вики»', () => {
    expect(CHAT_ACTION_ORDER[CHAT_ACTION_ORDER.indexOf('dossier') + 1]).toBe('wiki');
    expect(CHAT_ACTION_LABELS.wiki).toBe('Вики');
  });
  it('умолчания: в плитке «Вики» под глазиком, в шапке/мобиле/на стене — на виду', () => {
    expect(CARD_ACTIONS_HIDDEN_BY_DEFAULT).toContain('wiki');
    expect(HEADER_ACTIONS_HIDDEN_BY_DEFAULT).not.toContain('wiki');
  });
  it('без подсистемы «Заметки» и флага в шапке нет ни кнопки, ни экземпляра меню «Вики»', () => {
    const html = renderToStaticMarkup(createElement(ChatHeaderBar, base as never));
    expect(html).not.toContain('wiki-chat-menu');
    expect(html).not.toContain('Действия «Вики»');
  });
});

// Тесты блока «Нужно от тебя / Что мешает» (FS-FY, Ш4б): три вида по ask.source,
// порядок строк, кнопки по видам, отсутствие кнопки без onAnswer, подстрока только
// при personaId, мобильная кнопка (100 % ширины, minHeight 40) и ровно один вызов
// onAnswer по клику. Пустое «От тебя» (Ш4б) — тихая строка: без рамки, фона и role=status;
// тревожный вид — плашка с рамкой. Окружение node: разметка — renderToStaticMarkup, клик — fakeDom.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FeatureAskBlock, ASK_LABEL } from './FeatureAskBlock';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr, reactProps } from '../chat/__tests__/fakeDom';
import type { FeatureAsk } from '../../lib/featurePage';

const NAME_OF = (id: string): string => ({ 'p-alex': 'Александр', 'p-denis': 'Денис' })[id] ?? id;

// since — «25 мин назад» от момента ренера: давность в компоненте считается от
// Date.now() (useNow), тест детерминирован по целым минутам.
const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();

function ask(over: Partial<FeatureAsk> = {}): FeatureAsk {
  return { text: 'Нужен ответ по объёму работ', source: 'wait', since: ago(25), personaId: 'p-alex', ...over };
}

const html = (a: FeatureAsk | null, isMobile = false, onAnswer?: () => void): string =>
  renderToStaticMarkup(createElement(FeatureAskBlock, { ask: a, nameOf: NAME_OF, isMobile, onAnswer }));

// Кнопка в разметке — нативный <button> (implicit role=button): их и считаем.
const buttonCount = (h: string): number => (h.match(/<button/g) ?? []).length;

describe('FeatureAskBlock', () => {
  it('markdown в тексте запроса выводится плоским текстом, без символов разметки', () => {
    const h = html(ask({ text: '## Нужен **ответ** по `объёму`\n- пункт' }));
    expect(h).toContain('Нужен ответ по объёму пункт');
    expect(h).not.toContain('##');
    expect(h).not.toContain('**');
  });

  // Ш4б (c4): тихий вид — одна строка без рамки, фона и role=status; мутация
  // «вернуть рамку тихому» (background/border в стиле calm) краснит этот тест.
  it('ask = null: тихая строка «От тебя: ничего не нужно — работа идёт», без рамки/фона/role=status, 0 кнопок', () => {
    const h = html(null);
    expect(h).toContain('От тебя: ничего не нужно — работа идёт');
    expect(h).not.toContain(ASK_LABEL.need);
    expect(h).not.toContain(ASK_LABEL.blocker);
    expect(buttonCount(h)).toBe(0);
    expect(h).toContain('data-tone="calm"');
    expect(h).not.toContain('background:');
    expect(h).not.toContain('border:');
    expect(h).not.toContain('role="status"');
  });

  it('source = wait: «Нужно от тебя», фраза, «Александр ждёт 25 мин», «Ответить Александру»', () => {
    const h = html(ask(), false, () => {});
    expect(h).toContain(ASK_LABEL.need);
    expect(h).toContain('Нужен ответ по объёму работ');
    expect(h).toContain('Александр ждёт 25 мин');
    expect(h).toContain('Ответить Александру');
    expect(h).toContain('data-tone="warning"');
    // Ш4б: тревожный вид остаётся плашкой — рамка и фон на месте.
    expect(h).toContain('border:1px solid');
    expect(h).toContain('background:');
  });

  it('source = merge: «Нужно от тебя» и «Решить по мержу»', () => {
    const h = html(ask({ source: 'merge', text: 'Фича ждёт решения по мержу' }), false, () => {});
    expect(h).toContain(ASK_LABEL.need);
    expect(h).toContain('Решить по мержу');
    expect(h).not.toContain(ASK_LABEL.blocker);
    expect(h).toContain('data-tone="warning"');
  });

  it('source = stopped: «Что мешает», «Денис стоит 40 мин», «Открыть чат Дениса»', () => {
    const h = html(ask({ source: 'stopped', text: 'Денис не стартует: движок недоступен', since: ago(40), personaId: 'p-denis' }), false, () => {});
    expect(h).toContain(ASK_LABEL.blocker);
    expect(h).toContain('Денис не стартует: движок недоступен');
    expect(h).toContain('Денис стоит 40 мин');
    expect(h).toContain('Открыть чат Дениса');
    expect(h).not.toContain(ASK_LABEL.need);
    expect(h).toContain('data-tone="danger"');
  });

  it('без onAnswer при wait: 0 элементов role=button (кнопки нет вовсе)', () => {
    const h = html(ask());
    expect(buttonCount(h)).toBe(0);
    // текст и подстрока остаются
    expect(h).toContain('Нужен ответ по объёму работ');
    expect(h).toContain('Александр ждёт 25 мин');
  });

  it('нет personaId: подстроки нет (имени нет в разметке); у wait кнопка «Открыть чат»', () => {
    const h = html(ask({ personaId: null }), false, () => {});
    // Точнее: имя не встречается нигде — ни в подстроке, ни в кнопке
    // («ждёт» по всей разметке ловило бы и законный текст фразы с этим словом).
    expect(h).not.toContain('Александр');
    expect(h).toContain('Открыть чат');
    expect(h).not.toContain('Ответить');
  });

  it('нет since: подстрока ровно «Александр ждёт», без «null»/«undefined»', () => {
    const h = html(ask({ since: null }), false, () => {});
    // Точный текст подстроки целиком: она обрывается сразу после «ждёт» —
    // «Александр ждёт null» (снятый guard давности) сюда не попадает.
    expect(h).toContain('Александр ждёт</div>');
    expect(h).not.toContain('null');
    expect(h).not.toContain('undefined');
  });

  it('мобила: кнопка на 100 % ширины и min-height 40; десктоп — без этих свойств', () => {
    const mob = html(ask(), true, () => {});
    expect(mob).toContain('width:100%');
    expect(mob).toContain('min-height:40px');
    const desk = html(ask(), false, () => {});
    expect(desk).not.toContain('width:100%');
    expect(desk).not.toContain('min-height:40px');
  });

  it('ASK_LABEL — общий словарь: ровно «Нужно от тебя» и «Что мешает»', () => {
    expect(ASK_LABEL.need).toBe('Нужно от тебя');
    expect(ASK_LABEL.blocker).toBe('Что мешает');
  });
});

// Ш9: действие соответствует состоянию. При ожидании — «Ответить {имя}»; «Открыть чат {имя}»
// — только при остановке (при согласии на мерж своё действие, не переход в чат).
// Мутация «дать «Открыть чат {имя}» и при ожидании» краснит первый случай этого теста.
describe('FeatureAskBlock: действие по состоянию (Ш9)', () => {
  it('wait → «Ответить Александру», без «Открыть чат Александра»', () => {
    const h = html(ask(), false, () => {});
    expect(h).toContain('Ответить Александру');
    expect(h).not.toContain('Открыть чат Александра');
  });

  it('merge → «Решить по мержу»: ни перехода в чат, ни «Ответить»', () => {
    const h = html(ask({ source: 'merge', text: 'Фича ждёт решения по мержу', personaId: 'p-alex' }), false, () => {});
    expect(h).toContain('Решить по мержу');
    expect(h).not.toContain('Открыть чат');
    expect(h).not.toContain('Ответить');
  });

  it('stopped → «Открыть чат Александра»: только здесь действие — переход в чат стоящего', () => {
    const h = html(ask({ source: 'stopped', text: 'Движок недоступен', personaId: 'p-alex' }), false, () => {});
    expect(h).toContain('Открыть чат Александра');
    expect(h).not.toContain('Ответить');
  });
});

describe('FeatureAskBlock: клик', () => {
  beforeEach(() => { installFakeDom(); });
  afterEach(() => { uninstallFakeDom(); });

  it('клик кнопки — ровно один вызов onAnswer', () => {
    const onAnswer = vi.fn();
    const { container } = mount(createElement(FeatureAskBlock, { ask: ask(), nameOf: NAME_OF, isMobile: false, onAnswer }));
    const btn = findNodeByAttr(container, 'data-testid', 'feature-ask-answer');
    expect(btn).not.toBeNull();
    (reactProps(btn!)!.onClick as (e: unknown) => void)({});
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });
});

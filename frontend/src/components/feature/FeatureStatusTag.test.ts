// Тег статуса фичи: глиф очереди и моно-цифры «N из M» (макет feature-queue-1.md, «Тег и
// глиф»); подпись закрытия — «закрыта без мержа» (Ш1c, единая подпись, решена с Майей);
// словарь состояний на обе поверхности и короткие формы 360 (Ш9).
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';
import { StatusTag, featureRunStatusTag, featurePageStatusTag, shortRunTagLabel } from './FeatureStatusTag';
import { featureDisplayState } from '../../lib/chatGroups';
import { FONT } from '../../lib/design';
import type { FeatureIndexFeature } from '../../types/featureIndex';
import type { FeatureState } from '../../types/featureRun';

const html = (tag: ReturnType<typeof featureRunStatusTag>) => renderToStaticMarkup(createElement(StatusTag, { tag }));
const queueHtml = html(featureRunStatusTag('paused', null, { holdReason: 'queue', queue: { position: 2, length: 3 } }));

describe('StatusTag: очередь', () => {
  it('глиф: три полосы 12×2.4 rx 1.2 по y 2.5/6.8/11.1, currentColor, нижние opacity .55, 10 px', () => {
    expect(queueHtml).toMatch(/<svg[^>]*width="10"[^>]*height="10"/);
    const rects = queueHtml.match(/<rect[^>]*>/g) ?? [];
    expect(rects).toHaveLength(3);
    const ys = ['2.5', '6.8', '11.1'];
    rects.forEach((r, i) => {
      expect(r).toContain('width="12"');
      expect(r).toContain('height="2.4"');
      expect(r).toContain('rx="1.2"');
      expect(r).toContain(`y="${ys[i]}"`);
      expect(r).toContain('fill="currentColor"');
      if (i === 0) expect(r).not.toContain('opacity');
      else expect(r).toContain('opacity="0.55"');
    });
  });

  it('цифры «N из M» набраны FONT.mono, подпись целиком сохранена', () => {
    const m = /<span[^>]*data-testid="queue-nums"[^>]*>([^<]*)<\/span>/.exec(queueHtml);
    expect(m?.[1]).toBe('2 из 3');
    expect(queueHtml).toContain(FONT.mono.replace(/'/g, '&#x27;'));
    expect(queueHtml.replace(/<[^>]+>/g, '')).toBe('в очереди · 2 из 3');
  });

  it('очередь без цифр: глиф есть, моно-спана нет', () => {
    const h = html(featureRunStatusTag('paused', null, { holdReason: 'queue' }));
    expect(h).toContain('queue-glyph');
    expect(h).not.toContain('queue-nums');
  });

  it('holdReason=manual: без глифа очереди, подпись «на паузе»', () => {
    const h = html(featureRunStatusTag('paused', null, { holdReason: 'manual' }));
    expect(h).not.toContain('queue-glyph');
    expect(h.replace(/<[^>]+>/g, '')).toBe('на паузе');
  });
});

// R-Q5C-A: один источник подписи — хелпер chatGroups.queueLabel. Тег статуса и статус
// строки индекса (featureDisplayState) для одной строки индекса дают побайтно одно и то же.
function queuedFeature(over: Partial<FeatureIndexFeature> = {}): FeatureIndexFeature {
  return {
    featureId: 'f1', title: 'Фича', projectId: 'p1',
    bucket: 'attention', attention: null, state: 'paused',
    holdReason: 'queue', queue: { position: 2, length: 3 },
    rail: [], chips: ['open'],
    stepsAccepted: 0, stepsTotal: 0, loops: 0,
    now0: null, lastActivityAt: null, summary: null,
    keySessionId: null, keyArchived: false, keyProjectId: null, chatCount: 0,
    ...over,
  };
}

describe('queueLabel: единый источник подписи (тег = строка индекса)', () => {
  it('«в очереди · 2 из 3» побайтно из featureRunStatusTag и из featureDisplayState', () => {
    const tag = featureRunStatusTag('paused', null, { holdReason: 'queue', queue: { position: 2, length: 3 } });
    expect(tag.label).toBe('в очереди · 2 из 3');
    const st = featureDisplayState(queuedFeature());
    expect(st.kind).toBe('queue');
    expect(st.status).toBe(tag.label);
  });

  it('queue=null: «в очереди» без цифр и нулей — побайтно в обоих местах', () => {
    const tag = featureRunStatusTag('paused', null, { holdReason: 'queue' });
    expect(tag.label).toBe('в очереди');
    expect(featureDisplayState(queuedFeature({ queue: null })).status).toBe(tag.label);
  });
});

// Ш1c: одна подпись закрытия — «закрыта без мержа» (с маленькой буквы), решена с Майей.
describe('закрытие фичи', () => {
  it('тег closed — «закрыта без мержа», тон closed, без точки', () => {
    const tag = featureRunStatusTag('closed');
    expect(tag.label).toBe('закрыта без мержа');
    expect(tag.tone).toBe('closed');
    expect(tag.dot).toBeUndefined();
    // И в рендере — та же строка, целиком.
    expect(html(tag).replace(/<[^>]+>/g, '')).toBe('закрыта без мержа');
  });
});

describe('featurePageStatusTag: тег страницы — только состояние (Ш4, Ш4б)', () => {
  it('waiting — «в работе», тон wait; running — «идёт» без этапа; остальные состояния как у featureRunStatusTag; общий тег прежний', () => {
    expect(featurePageStatusTag('waiting').label).toBe('в работе');
    expect(featurePageStatusTag('waiting').tone).toBe('wait');
    // Ш4б: имени этапа в теге нет — его говорит один раз метастрока шапки; параметра
    // stageName у тега страницы больше нет (у индекса/рельсы — featureRunStatusTag — он остаётся).
    expect(featurePageStatusTag('running')).toEqual({ label: 'идёт', tone: 'run' });
    expect(featurePageStatusTag('stopped')).toEqual(featureRunStatusTag('stopped'));
    expect(featureRunStatusTag('waiting').label).toBe('ждёт вас');
    expect(featureRunStatusTag('running', 'Производство').label).toBe('идёт · Производство');
  });
});

// Ш9: один словарь на обе поверхности. Тег страницы и слово строки чата — выход
// featureRunStatusTag (единственной точки правды); своего словаря у потребителя нет.
// Единственное расхождение — waiting: на страницы слово «ждёт вас» говорит плашка тревоги,
// поэтому её тег называет работу («в работе»); в чате плашки нет — там слово говорит строка.
describe('Ш9: словарь состояний (одна точка правды)', () => {
  const LIVE: FeatureState[] = ['not_started', 'idle', 'draft', 'running', 'merging', 'waiting', 'merge_pending', 'stopped', 'paused'];
  // [state, слово словаря = метка тега] — служебные подписи (имя, «мерж», «N из M», дата)
  // к слову добавляет потребитель, здесь — только главное слово.
  const WORDS: [FeatureState, string][] = [
    ['not_started', 'не начата'], ['idle', 'не начата'], ['draft', 'черновик'],
    ['running', 'идёт'], ['merging', 'мерж · идёт'], ['waiting', 'ждёт вас'],
    ['merge_pending', 'ждёт согласия на мерж'], ['stopped', 'стоит'], ['paused', 'на паузе'],
    ['merged', 'смержена'], ['closed', 'закрыта без мержа'],
  ];
  // Главные слова пятёрки не подменяют остальные живые состояния.
  const MAIN_FIVE = ['идёт', 'ждёт вас', 'на паузе', 'смержена', 'закрыта'];

  it('9 живых состояний + merged/closed: метка тега — слово словаря, тег страницы совпадает, кроме waiting', () => {
    for (const [state, word] of WORDS) {
      expect(featureRunStatusTag(state).label, `state=${state}`).toBe(word);
      const page = featurePageStatusTag(state).label;
      if (state === 'waiting') {
        // «ждёт вас» на страницы звучит один раз (в плашке) — тег называет работу.
        expect(page).toBe('в работе');
      } else {
        expect(page, `тег страницы расходится со словарем: state=${state}`).toBe(word);
      }
    }
  });

  it('не начата и черновик не подменяются словами пятёрки; расхождение по поверхностям одно (waiting)', () => {
    for (const state of LIVE) {
      const word = featureRunStatusTag(state).label;
      const page = featurePageStatusTag(state).label;
      if (state === 'not_started' || state === 'idle' || state === 'draft') {
        expect(MAIN_FIVE, `«${word}» не из пятёрки`).not.toContain(word);
        expect(MAIN_FIVE, `тег «${page}» не из пятёрки`).not.toContain(page);
      }
      // Одно состояние — одно слово: тег страницы отличается от словаря только при waiting.
      expect(page === word, `state=${state}`).toBe(state !== 'waiting');
    }
  });

  it('служебные подписи остаются при слове: этап — только в мете, очередь — с позицией, мерж — со словом «мерж»', () => {
    // Имя этапа в теге страницы нет (Ш4б), у общего тега — есть: «идёт · {этап}».
    expect(featurePageStatusTag('running').label).toBe('идёт');
    expect(featureRunStatusTag('running', 'Производство').label).toBe('идёт · Производство');
    // merging — слово работы + служебное «мерж».
    expect(featureRunStatusTag('merging').label).toContain('мерж');
    expect(featureRunStatusTag('merging').label).toContain('идёт');
    // Пауза с очередью — слово паузы остаётся, позиция добавляется (тот же хелпер, что индекс).
    expect(featureRunStatusTag('paused', null, { holdReason: 'queue', queue: { position: 2, length: 3 } }).label).toBe('в очереди · 2 из 3');
    expect(featureRunStatusTag('paused', null, { holdReason: 'queue' }).label).toBe('в очереди');
    expect(featureRunStatusTag('paused', null, { holdReason: 'manual' }).label).toBe('на паузе');
  });

  it('shortRunTagLabel: короткая форма одного слова на каждую метку; полный текст — в title (мутация «срез по первым символам» краснеет)', () => {
    const short: [string, string][] = [
      ['не начата', 'новая'], ['черновик', 'черновик'], ['идёт · Производство', 'идёт'],
      ['мерж · идёт', 'мерж'], ['ждёт вас', 'ждёт'], ['ждёт согласия на мерж', 'ждёт'],
      ['стоит', 'стоит'], ['на паузе', 'пауза'], ['в очереди · 2 из 3', 'в очереди'],
      ['в очереди', 'в очереди'], ['смержена', 'смержена'], ['закрыта без мержа', 'закрыта'],
      ['статус неизвестен', 'неясно'], ['в работе', 'в работе'],
    ];
    for (const [label, word] of short) {
      expect(shortRunTagLabel(label), label).toBe(word);
      expect(shortRunTagLabel(label), label).not.toContain('·');
    }
    // Мутация «срез по первым символам» (label.slice(0, word.length)) краснит таблицу на
    // строках, где короткая форма не префикс метки: «не начата»→«не н», «на паузе»→«на па»,
    // «статус неизвестен»→«стату» — ни одно из ожидаемых слов не даёт.
    expect('не начата'.slice(0, 'новая'.length)).not.toBe('новая');
    expect('на паузе'.slice(0, 'пауза'.length)).not.toBe('пауза');
    expect('статус неизвестен'.slice(0, 'неясно'.length)).not.toBe('неясно');
    // Короткая форма — не подмена состояния: у «не начата» и «черновика» свои слова.
    expect(shortRunTagLabel('не начата')).not.toBe('идёт');
    // Полный текст — в title обёртки (на 360 виден короткий срез).
    const h = renderToStaticMarkup(createElement(StatusTag, { tag: featureRunStatusTag('closed'), clip: true }));
    expect(h).toContain('title="закрыта без мержа"');
  });
});

// b8e4874c, шаг 3: «Финал устарел» — принятый финал принят по другому списку
// требований эпика (run.finalStaleRequirements непуст). Тег страницы говорит
// «финал устарел» вместо «не начата» (тон wait с точкой — ждём решения человека);
// короткая форма 360 — «устарел». Слово owns chatGroups (FINAL_STALE_STATUS),
// модуль копии не держит; индекс и чат-группы не меняются (featureRunStatusTag
// не тронут). Мутации (в отчёте): убрать ветку finalStale из featurePageStatusTag
// → краснеет «финал устарел»; убрать строку из shortRunTagLabel → краснеет «устарел».
describe('«Финал устарел» (b8e4874c, шаг 3): тег страницы и короткая форма', () => {
  it('featurePageStatusTag: idle/not_started + непустой список — «финал устарел» (wait, с точкой)', () => {
    expect(featurePageStatusTag('idle', undefined, true)).toEqual({ label: 'финал устарел', tone: 'wait', dot: true });
    expect(featurePageStatusTag('not_started', undefined, true)).toEqual({ label: 'финал устарел', tone: 'wait', dot: true });
  });

  it('подмена только у «не начата»: остальные состояния говорят своё слово; без признака — тег прежний', () => {
    expect(featurePageStatusTag('running', undefined, true)).toEqual({ label: 'идёт', tone: 'run' });
    expect(featurePageStatusTag('merge_pending', undefined, true)).toEqual({ label: 'ждёт согласия на мерж', tone: 'merge', dot: true });
    expect(featurePageStatusTag('waiting', undefined, true)).toEqual({ label: 'в работе', tone: 'wait', dot: true });
    expect(featurePageStatusTag('idle')).toEqual({ label: 'не начата', tone: 'notStarted' });
    expect(featurePageStatusTag('idle', undefined, false)).toEqual({ label: 'не начата', tone: 'notStarted' });
  });

  it('shortRunTagLabel: короткая форма — «устарел»; полный текст остаётся в title обёртки', () => {
    expect(shortRunTagLabel('финал устарел')).toBe('устарел');
    const h = renderToStaticMarkup(createElement(StatusTag, { tag: featurePageStatusTag('idle', undefined, true), clip: true }));
    expect(h).toContain('title="финал устарел"');
  });
});

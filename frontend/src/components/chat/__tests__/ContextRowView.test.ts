import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

// Без DOM: чипы строки читаем по data-атрибутам статической разметки

import type { FormatModel } from '../../../lib/chatContext/formatTypes';
import { ContextRowView, ExecMenuBody, MobileModelChip, rowFacts, showsRow, type ContextRowViewProps, type RowExec, type RowGit } from '../ContextRowView';
import { dimmedKindItem } from '../../../lib/chatContext/disabledKind';
import type { ChatContextPrimary, ChatContextRef, ContextKindApi } from '../../../lib/chatContext/types';

const base = { id: 'x', ref: {}, addedAt: '', thumb: null, missing: false };
const primary = (over: Partial<ChatContextPrimary> = {}): ChatContextPrimary =>
  ({ ...base, id: 'p', kind: 'image', by: 'human', label: 'hero.png', version: 'v2', role: null, ...over });
const ref = (id: string, over: Partial<ChatContextRef> = {}): ChatContextRef =>
  ({ ...base, id, kind: 'image', by: 'human', label: id, version: null, role: 'style', usedBy: ['edit'], ...over });
const git: RowGit = {
  label: 'feat/video-editor', changes: 3, ahead: 1, publishN: 1,
  onCommitOwn: () => {}, onCommitAll: () => {}, onPublish: () => {}, onShowChanges: () => {},
};
const exec: RowExec = {
  rows: [{ id: 'auto', group: 'auto', name: 'Qwen-Image Edit', sub: 'локально', price: 'бесплатно · ~40 с', free: true, amount: null, unit: 'free', etaSeconds: 40 }],
  value: 'auto', onChange: () => {}, title: 'Чем выполнить',
};
const props = (over: Partial<ContextRowViewProps> = {}): ContextRowViewProps => ({
  width: 926, isMobile: false, git, primary: primary(), refs: [], exec: null, actionLabel: null,
  iconOf: () => null, offer: null, onUndo: () => {}, onRelease: () => {}, onDetach: () => {}, onClear: () => {}, ...over,
});
const html = (p: ContextRowViewProps) => renderToStaticMarkup(createElement(ContextRowView, p));
const has = (h: string, chip: string) => h.includes(`data-chip="${chip}"`);

describe('ContextRowView', () => {
  it('«Чем» в «Чате» не рисуется, при выбранном действии — есть', () => {
    expect(has(html(props({ exec: null })), 'exec')).toBe(false);
    expect(has(html(props({ exec })), 'exec')).toBe(true);
  });

  it('«Чат» с разделами вида: чип «Чем» есть и подписан, для чего выбор («Править:»), подсказка называет оба раздела', () => {
    const cloud = { ...exec.rows[0], id: 'fal|nb2', group: 'cloud' as const, name: 'fal · Nano Banana 2', free: false };
    const chat: RowExec = {
      ...exec, sections: [
        { rows: exec.rows, value: 'auto', onChange: () => {}, head: 'Править эту картинку', chip: 'Править' },
        { rows: [...exec.rows, cloud], value: 'fal|nb2', onChange: () => {}, head: 'Новая картинка', chip: 'Создать' },
      ],
    };
    const h = html(props({ exec: chat }));
    expect(has(h, 'exec')).toBe(true);
    expect(h).toContain('>Править:<');
    expect(h).not.toContain('>Чем:<');
    expect(h).toContain('title="Править эту картинку: ');
    expect(h).toContain('новая картинка — в том же меню');
    // Узкая строка: чип не пропадает, ужимается до значка
    expect(has(html(props({ exec: chat, width: 300 })), 'exec')).toBe(true);
    // Меню «Чем выполнить»: оба раздела под своими заголовками, у каждого свой выбранный исполнитель
    const menu = renderToStaticMarkup(createElement(ExecMenuBody, { e: chat, close: () => {} }));
    expect(menu).toContain('data-exec-section="Править"');
    expect(menu).toContain('data-exec-section="Создать"');
    expect(menu.indexOf('Править эту картинку')).toBeLessThan(menu.indexOf('Новая картинка'));
    expect(menu).toContain('Nano Banana 2');
  });

  it('«Чем» не бывает без объекта', () => {
    expect(has(html(props({ primary: null, exec })), 'exec')).toBe(false);
  });

  it('личный чат без объекта: строки нет; с объектом — начинается с объекта, без ветки', () => {
    const empty = props({ git: null, primary: null });
    expect(showsRow(empty)).toBe(false);
    expect(html(empty)).toBe('');
    const h = html(props({ git: null }));
    expect(has(h, 'primary')).toBe(true);
    expect(has(h, 'git')).toBe(false);
  });

  it('проект без объекта: только чип ветки', () => {
    const h = html(props({ primary: null }));
    expect(has(h, 'git')).toBe(true);
    expect(has(h, 'primary')).toBe(false);
  });

  it('десктоп, только ветка: подпись ветки без меню; есть что делать — пилюля и кнопки справа', () => {
    const git = props({}).git!;
    const clean = html(props({ primary: null, refs: [], git: { ...git, changes: 0, publishN: 0 } }));
    expect(clean).toContain('data-git-bare');
    expect(clean).not.toContain('lucide-chevron-down');
    expect(clean).not.toContain('data-git-actions');
    expect(clean).toContain('data-git-clean');
    expect(clean).toContain('>нет изменений<');
    const dirty = html(props({ primary: null, refs: [], git: { ...git, changes: 3, added: 12, deleted: 4, publishN: 1 } }));
    expect(dirty).toContain('data-git-actions');
    expect(dirty).toContain('>3<');
    expect(dirty).toContain('>+12<');
    expect(dirty).toContain('>−4<');
    expect(dirty).not.toContain('изменения<');
    expect(dirty).toContain('Зафиксировать');
    expect(dirty).toContain('Опубликовать');
    expect(dirty).not.toContain('data-git-clean');
  });

  it('с объектом ветка — полным чипом строки, кнопок Git справа нет', () => {
    const h = html(props({}));
    expect(h).not.toContain('data-git-bare');
    expect(h).not.toContain('data-git-actions');
  });

  it('строка не форматирует подписи: label и version — ровно из DTO', () => {
    const h = html(props({ primary: primary({ label: 'Подпись из dto', version: 'версия из dto' }), refs: [ref('r1', { label: 'реф из dto' })] }));
    expect(h).toContain('>Подпись из dto<');
    expect(h).toContain('· версия из dto');
    expect(h).toContain('>реф из dto<');
    // версия без значения — ничего не выдумываем
    expect(html(props({ primary: primary({ version: null }) }))).not.toContain('· null');
  });

  it('✦ у объекта агента — отдельная кнопка; у человека её нет', () => {
    expect(html(props({ primary: primary({ by: 'agent' }) }))).toContain('data-agent-mark');
    expect(html(props())).not.toContain('data-agent-mark');
  });

  it('серый референс только при выбранном действии; в «Чате» серых нет', () => {
    const refs = [ref('voice', { usedBy: [] }), ref('style', { usedBy: ['edit'] })];
    const inChat = html(props({ refs, actionLabel: null }));
    expect(inChat).not.toContain('line-through');
    const withAction = html(props({ refs, actionLabel: 'Стемы' }));
    expect(withAction).toContain('line-through');
    expect(withAction).toContain('Не используется в операции «Стемы»');
  });

  it('серость считается по операции действия: голос при «Стемы» серый, а при «Озвучить» нет', () => {
    const voice = ref('voice', { usedBy: ['speak', 'dialogue', 'convertVoice'] });
    expect(html(props({ refs: [voice], actionLabel: 'Стемы', actionOp: 'separate' }))).toContain('line-through');
    expect(html(props({ refs: [voice], actionLabel: 'Озвучить', actionOp: 'speak' }))).not.toContain('line-through');
  });

  it('ступень лестницы: 360 px — прокрутка, 926 — всё на виду', () => {
    const many = props({ refs: [ref('a'), ref('b')], exec });
    expect(html({ ...many, width: 300 })).toContain('data-ladder-scroll="1"');
    expect(html({ ...many, width: 1200 })).toContain('data-ladder-scroll="0"');
    expect(html({ ...many, width: 1200 })).toContain('data-ladder-step="0"');
  });

  it('референсы, не влезшие в строку, уходят в «+N ›»', () => {
    const refs = [ref('a'), ref('b'), ref('c'), ref('d')];
    const h = html(props({ refs, exec, width: 620 }));
    expect(h.match(/data-chip="ref"/g)?.length ?? 0).toBeLessThan(4);
    expect(h).toContain('data-chip="more"');
  });

  it('телефон: главная строка одна («Где · С чем · Чем»), refs отдельной строкой сверху, прокрутки нет', () => {
    const h = html(props({ isMobile: true, width: 342, refs: [ref('a')], exec }));
    expect(h).toContain('data-ladder-scroll="0"');
    expect(h).not.toContain('overflow-x:auto');
    const lines = [...h.matchAll(/data-row-line="(\w+)"/g)].map(m => m[1]);
    // Р-2: референсы — отдельная строка над главной; всё прочее (ветка, объект, «Чем») — в одной
    expect(lines).toEqual(['refs', 'main']);
    expect(h).toContain('feat/video-editor');
    // Тач-цель: чипы на телефоне 28px
    expect(h).toContain('height:28px');
  });

  it('телефон: референсы не клипаются — у строки refs нет overflow:hidden (2555fa12)', () => {
    const h = html(props({ isMobile: true, width: 342, refs: [ref('a')] }));
    const tag = (h.match(/<div\b[^>]*data-row-line="refs"[^>]*>/) ?? [])[0];
    expect(tag, 'строка refs не найдена').toBeTruthy();
    expect(tag).toContain('overflow:visible');
    expect(tag).not.toContain('overflow:hidden');
  });

  // 2555fa12: тап-слой чипа выходит за визуальные 28 на 6 вверх и вниз. Строки разведены
  // зазором 12 (`SP.md`) — ровно на эти два выхода, поэтому зоны соседей не пересекаются.
  // Мутация «вернуть gap: SP.xs (4)» краснит кейс: кромка верхней строки попадает в зону нижней.
  it('телефон: зазор строк губы разводит тап-зоны соседей (2555fa12)', () => {
    const h = html(props({ isMobile: true, width: 342, refs: [ref('a')] }));
    const tag = (h.match(/<div\b[^>]*data-context-row=""[^>]*>/) ?? [])[0];
    expect(tag, 'губа (data-context-row) не найдена').toBeTruthy();
    const style = /style="([^"]*)"/.exec(tag!)![1];
    expect(style, `зазор губы: ${style}`).toContain('gap:12px');
  });

  it('телефон + формат: чип «Чем» голый — имя модели без бейджа цены', () => {
    const format = { kind: 'generate', title: 'Формат', state: null, by: null, footer: () => '', onChange: () => {},
      chip: { main: '16:9', tone: 'normal' } } as FormatModel;
    const withFormat = html(props({ isMobile: true, width: 342, exec, format }));
    expect(has(withFormat, 'exec')).toBe(true);
    expect(withFormat).not.toContain('>бесплатно<');
    // без строки «Формат» бейдж цены на месте
    expect(html(props({ isMobile: true, width: 342, exec }))).toContain('>бесплатно<');
  });

  it('телефон: без объекта и референсов главная строка держится веткой', () => {
    const h = html(props({ isMobile: true, width: 342, primary: null, exec: null, refs: [] }));
    expect([...h.matchAll(/data-row-line="(\w+)"/g)].map(m => m[1])).toEqual(['main']);
  });

  it('телефон, чистое дерево: ветка подписью без меню; надписи «нет изменений» в одной строке нет', () => {
    const clean = html(props({ isMobile: true, width: 342, git: { ...git, changes: 0, publishN: 0 } }));
    expect(clean).toContain('data-git-bare');
    // Р-2: главная строка одна — подпись «нет изменений» в неё не встаёт
    expect(clean).not.toContain('data-git-clean');
    expect(clean).not.toContain('lucide-chevron-down');
    const dirty = html(props({ isMobile: true, width: 342 }));
    expect(dirty).not.toContain('data-git-bare');
  });

  it('плашка «Вернуть» после снятия объекта: текст по макету, отсчёт от срока из стора', () => {
    const h = html(props({ offer: { text: 'hero.png', until: Date.now() + 3200 } }));
    expect(h).toContain('Вернуть');
    expect(h).toContain('Выбор снят — поле снова «Чат»');
    expect(h).toContain('>4 с<');
    expect(html(props())).not.toContain('data-undo');
  });

  it('чип «Чем» берёт цену и тон из полей строки, а не из подписи price', () => {
    const cloud: RowExec = {
      ...exec, value: 'k',
      rows: [{ id: 'k', group: 'cloud', name: 'FLUX Kontext', price: 'бесплатно · но это подпись', free: false, amount: 0.04, unit: 'usd' }],
    };
    const h = html(props({ exec: cloud }));
    expect(h).toContain('$0.04');
    expect(h).not.toContain('бесплатно');
    // Тон «бесплатно» (зелёный) — от free, а не от слова в подписи
    expect(h).not.toContain('var(--c-success-bg)');
    const free = html(props({ exec }));
    expect(free).toContain('бесплатно');
    expect(free).toContain('var(--c-success-bg)');
  });

  it('«Авто» с моделью в now: «Авто · локально · модель»; строка auto с другим именем («Без ИИ») называется по имени', () => {
    const auto: RowExec = { ...exec, rows: [{ ...exec.rows[0], name: 'Авто', sub: 'сейчас: локально · Qwen', now: 'локально · Qwen' }] };
    expect(html(props({ exec: auto }))).toContain('Чем: Авто · локально · Qwen');
    const noAi: RowExec = { ...exec, rows: [{ ...exec.rows[0], name: 'Без ИИ', sub: 'на сервере', now: undefined }] };
    expect(html(props({ exec: noAi }))).toContain('Без ИИ');
  });

  it('факты лестницы собираются из модели', () => {
    expect(rowFacts(props({ refs: [ref('a')], exec }))).toEqual({ project: true, hasPrimary: true, hasExec: true, refs: 1, mobile: false });
  });
});

// Дефект 3e02c624: крестик снятия объекта в строке контекста был 16×16 — тап-цель меньше
// порога 40. Зона нажатия расширена до 40×40 отрицательным margin (визуал и footprint в
// чипе прежние — 16). Мутация: вернуть XBtn width/height 16 без margin — кейс краснеет.
describe('ContextRowView: тап-цель крестика объекта (дефект 3e02c624)', () => {
  const styleOfChipX = (h: string): string => {
    const tag = (h.match(/<button\b[^>]*>/g) ?? []).find(t => t.includes('data-chip-x'));
    expect(tag, 'крестик (data-chip-x) не найден в разметке').toBeTruthy();
    const m = /style="([^"]*)"/.exec(tag!);
    expect(m, 'у крестика нет style').toBeTruthy();
    return m![1];
  };

  it('крестик снятия объекта — тап-цель ≥ 40×40 при визуальных 16', () => {
    const style = styleOfChipX(html(props({ primary: primary() })));
    const w = Number(/(?:^|;)width:([\d.]+)px/.exec(style)?.[1] ?? 0);
    const h = Number(/(?:^|;)height:([\d.]+)px/.exec(style)?.[1] ?? 0);
    expect(w, `ширина крестика ${w}`).toBeGreaterThanOrEqual(40);
    expect(h, `высота крестика ${h}`).toBeGreaterThanOrEqual(40);
    // Зона расширена отрицательным margin — footprint в чипе прежний (16), чип не раздувается
    expect(style).toContain('margin:-12px');
  });

  it('крестик и у референса (отключить) — тап-цель ≥ 40×40', () => {
    const style = styleOfChipX(html(props({ primary: primary(), refs: [ref('r1')] })));
    const w = Number(/(?:^|;)width:([\d.]+)px/.exec(style)?.[1] ?? 0);
    expect(w).toBeGreaterThanOrEqual(40);
  });
});

// Хвост QA-5 (карточка 849bcfe3): чипы строки контекста были 28 px высотой (git-чип 34×28,
// чип объекта 108×28) — малые цели для пальца (порог ui_probe — 40). Тап-зона расширена
// внешним слоем RowChip: box наружного span 40×≥40 с отрицательным margin (footprint в ряду
// прежний — 28), визуальный чип остаётся 28 во внутреннем слое. Неинтерактивные чипы
// (реф-пилюля без onClick) не расширяются — они не тап-цели.
// Мутация: вернуть RowChip одиночный span без тап-слоя — кейсы краснеют.
describe('ContextRowView: тап-цель чипов строки контекста (хвост QA-5)', () => {
  const chipTag = (h: string, kind: string): string => {
    const tag = (h.match(/<span\b[^>]*>/g) ?? []).find(t => t.includes(`data-chip="${kind}"`));
    expect(tag, `чип ${kind} не найден в разметке`).toBeTruthy();
    return tag!;
  };
  const styleOf = (tag: string): string => {
    const m = /style="([^"]*)"/.exec(tag);
    expect(m, 'у чипа нет style').toBeTruthy();
    return m![1];
  };
  const num = (style: string, prop: string) =>
    Number(new RegExp(`(?:^|;)${prop}:(-?[\\d.]+)px`).exec(style)?.[1] ?? 0);
  // Внутренний слой тап-зоны — первый span после наружного box чипа
  const innerStyleOf = (h: string, kind: string): string => {
    const tag = chipTag(h, kind);
    const inner = /<span\b[^>]*style="([^"]*)"/.exec(h.slice(h.indexOf(tag) + tag.length));
    expect(inner, `у чипа ${kind} нет внутреннего слоя`).toBeTruthy();
    return inner![1];
  };

  it('телефон, git-чип: тап-зона ≥ 40×40 при визуальной высоте 28 и footprint прежнем', () => {
    const h = html(props({ isMobile: true, width: 342 }));
    const style = styleOf(chipTag(h, 'git'));
    expect(num(style, 'height'), `высота тап-зоны git-чипа ${num(style, 'height')}`).toBeGreaterThanOrEqual(40);
    expect(num(style, 'min-width'), `ширина тап-зоны git-чипа ${num(style, 'min-width')}`).toBeGreaterThanOrEqual(40);
    // Footprint в ряду прежний: отрицательный margin компенсирует расширение (6 по вертикали, 3 по горизонтали)
    expect(style).toContain('margin:-6px -3px');
    // Визуальный чип остался 28 — его несёт внутренний слой
    expect(num(innerStyleOf(h, 'git'), 'height')).toBe(28);
  });

  it('телефон, чип объекта: тап-зона ≥ 40×40 при визуальной высоте 28', () => {
    const h = html(props({ isMobile: true, width: 342, onOpenPrimary: () => {} }));
    const style = styleOf(chipTag(h, 'primary'));
    expect(num(style, 'height'), `высота тап-зоны чипа объекта ${num(style, 'height')}`).toBeGreaterThanOrEqual(40);
    expect(num(style, 'min-width'), `ширина тап-зоны чипа объекта ${num(style, 'min-width')}`).toBeGreaterThanOrEqual(40);
    expect(style).toContain('margin:-6px -3px');
    expect(num(innerStyleOf(h, 'primary'), 'height')).toBe(28);
  });

  it('чип «Чем» на телефоне: тап-зона ≥ 40×40', () => {
    const style = styleOf(chipTag(html(props({ isMobile: true, width: 342, exec })), 'exec'));
    expect(num(style, 'height')).toBeGreaterThanOrEqual(40);
    expect(num(style, 'min-width')).toBeGreaterThanOrEqual(40);
  });

  it('неинтерактивный чип (референс без onClick) не расширяется: высота прежняя 28', () => {
    const style = styleOf(chipTag(html(props({ isMobile: true, width: 342, refs: [ref('r1')] })), 'ref'));
    expect(num(style, 'height')).toBe(28);
    expect(style).not.toContain('margin:-6px');
  });
});

// Проводка «неактивный вид → плашка» (хвост b39c753a, п. 2a): dimmedKindItem (проводка, та же,
// что зовёт ContextRow) подставляет в объект текст причины вместо label, гасит версию и ставит
// missing; вью по missing гасит чип (RowChip: opacity) и по label строит и текст, и title.
// Держится вся связка, а не отдельные функции: проба «убрать missing: true (или label) в
// dimmedKindItem» краснит эти кейсы. Чистые признаки (isKindDisabled/disabledKindReason/
// disabledKindText) сторожит disabledKind.test.ts рядом с lib.
describe('неактивный вид → плашка в строке (S2b-3a)', () => {
  const kindApi = (): ContextKindApi => ({ kinds: ['image'], icon: () => null, actions: () => [], preview: () => null });
  const emptyRegistry = new Map<string, ContextKindApi>();
  const withImage = new Map<string, ContextKindApi>([['image', kindApi()]]);
  // Объект звуковой вертикали: её вида нет в реестре при любом здесь наборе
  const audioItem = (missing: boolean): ChatContextPrimary =>
    primary({ kind: 'audio', label: 'озвучка.wav', version: 'v3', missing });

  it('вид выключен администратором: вместо подписи и версии — текст причины, чип погашен', () => {
    const dimmed = dimmedKindItem(audioItem(true), emptyRegistry);
    expect(dimmed.label).toBe('Раздел выключен администратором');
    expect(dimmed.version).toBeNull();
    expect(dimmed.missing).toBe(true);
    const h = html(props({ primary: dimmed }));
    expect(h).toContain('Раздел выключен администратором');
    expect(h).not.toContain('озвучка.wav');
    expect(h).not.toContain('v3');
    expect(h).toContain('opacity:0.55');
  });

  it('вертикаль не загрузилась: свой текст причины; чип гасит именно подстановка (вход — не missing)', () => {
    const dimmed = dimmedKindItem(audioItem(false), emptyRegistry);
    expect(dimmed.label).toBe('Раздел не загрузился');
    expect(dimmed.version).toBeNull();
    expect(dimmed.missing).toBe(true);
    const h = html(props({ primary: dimmed }));
    expect(h).toContain('Раздел не загрузился');
    expect(h).not.toContain('озвучка.wav');
    expect(h).not.toContain('v3');
    // без missing=true от подстановки чип остался бы ярким: этот кейс и бьёт проба c2
    expect(h).toContain('opacity:0.55');
  });

  it('активный вид: обычная строка — подпись и версия на месте, текста причины нет', () => {
    const item = primary();
    expect(dimmedKindItem(item, withImage)).toBe(item);
    const h = html(props({ primary: item }));
    expect(h).toContain('hero.png');
    expect(h).toContain('· v2');
    expect(h).not.toContain('Раздел выключен администратором');
    expect(h).not.toContain('Раздел не загрузился');
    expect(h).not.toContain('opacity:0.55');
  });
});

// Ш10 (спецификация 2f814f26, п. 2 аудита chat-audit-2026-11): чип ветки — роль-слово «ветка»
// перед идентификатором в развёрнутых формах; доступное имя и title всегда начинаются с
// «ветка {имя}» — и в формах, где имени нет вовсе (телефон). Мутация: убрать GIT_ROLE из
// развёрнутой формы или вернуть «Ветка» в gitTitle — краснеет соответствующий кейс ниже.
describe('ContextRowView: чип ветки (Ш10)', () => {
  const pickFull = { form: { g: 3 as const, o: 2 as const, e: 3 as const, k: 0 }, index: 0, count: 1, need: 0, scroll: false };

  it('полная форма (1280): роль-слово «ветка» перед именем, title начинается с «ветка {имя}»', () => {
    const h = html(props({ pick: pickFull }));
    expect(has(h, 'git')).toBe(true);
    expect(h).toContain('title="ветка feat/video-editor · 3 изменения · 1 к публикации"');
    expect(h).toContain('>ветка<');
    // слово-роль стоит перед идентификатором, а не после него
    expect(h.indexOf('>ветка<')).toBeLessThan(h.indexOf('feat/video-editor</span>'));
  });

  it('одна ветка (bare): «ветка» перед именем и в title — идентификатор не читается путём', () => {
    const h = html(props({ primary: null, refs: [] }));
    expect(h).toContain('data-git-bare');
    expect(h).toContain('>ветка<');
    expect(h).toContain('title="ветка feat/video-editor · 3 изменения · 1 к публикации"');
  });

  it('телефон (предельно сжатая форма): имени в разметке нет, доступное имя — «ветка {имя}»', () => {
    const h = html(props({ isMobile: true, width: 342 }));
    expect(has(h, 'git')).toBe(true);
    expect(h).not.toContain('>feat/video-editor<');
    // доступное имя — aria-label, а не title: содержимое телефонного чипа — глиф и счётчик,
    // без aria-label экранное чтение дало бы «3 button» (R-Ш10); удаление aria-label краснит этот кейс
    expect(h).toContain('aria-label="ветка feat/video-editor · 3 изменения · 1 к публикации"');
  });
});

// ДР-2 (К3, дизайн-сверка 87845a16): чип «Чем отвечает» — часть мобильной губы, а не нижнего
// ряда композера. Р-2: он встаёт в главную строку «Где · С чем · Чем», а не отдельной строкой.
// Мутация «вынести trailing в отдельную строку data-row-line=model» краснит кейсы ниже.
describe('Р-2: главная строка мобильной губы', () => {
  const trailing = createElement('button', { type: 'button', 'data-chip-answer': '' }, 'gpt-5');
  const lines = (h: string) => [...h.matchAll(/data-row-line="(\w+)"/g)].map(m => m[1]);

  it('на телефоне чип модели стоит в главной строке, третьей по смыслу', () => {
    const h = html(props({ isMobile: true, trailing }));
    expect(lines(h)).toEqual(['main']);
    expect(h).toContain('data-chip-answer');
    // порядок не нарушен: ветка, объект, чип модели — всё в одной строке, между ними нет других строк
    expect(h.indexOf('data-chip="git"')).toBeLessThan(h.indexOf('data-chip="primary"'));
    expect(h.indexOf('data-chip="primary"')).toBeLessThan(h.indexOf('data-chip-answer'));
  });

  it('личный чат без ветки и объекта: губа держится ради «Чем» — модель на телефоне не сменить иначе', () => {
    const h = html(props({ isMobile: true, git: null, primary: null, trailing }));
    expect(lines(h)).toEqual(['main']);
    expect(has(h, 'git')).toBe(false);
    expect(has(h, 'primary')).toBe(false);
  });

  it('без trailing и без ветки/объекта строки нет', () => {
    expect(html(props({ isMobile: true, git: null, primary: null }))).toBe('');
  });

  // Пути инварианта «на мобиле одна смысловая строка при любом составе контекста»
  it('один main при любом составе контекста (пути 1–6)', () => {
    const refs2 = [ref('a'), ref('b')];
    const refs5 = [ref('a'), ref('b'), ref('c'), ref('d'), ref('e')];
    const cases: [string, Partial<ContextRowViewProps>][] = [
      ['1: личный чат без ветки и объекта', { git: null, primary: null }],
      ['2: ветка без объекта', { primary: null }],
      ['3: ветка + объект', { primary: primary() }],
      ['4: объект без ветки', { git: null, primary: primary() }],
      ['5: ветка + объект + 2 refs', { refs: refs2 }],
      ['6: 5+ refs', { refs: refs5 }],
    ];
    for (const [name, over] of cases) {
      const h = html(props({ isMobile: true, width: 390, trailing, exec, ...over }));
      const ls = lines(h);
      expect(ls.filter(x => x === 'main'), `${name}: главная строка одна`).toHaveLength(1);
      // единственная вторая строка — референсы, и только когда они есть
      expect(ls.filter(x => x === 'refs'), `${name}: refs отдельной строкой`).toHaveLength(over.refs?.length ? 1 : 0);
    }
  });

  it('чип модели: визуал 28, тап-цель 40, footprint 28 — строка не раздувается', () => {
    // Настоящий чип, а не заглушка trailing: проверяем геометрию компонента
    const chipNode = createElement(MobileModelChip, {
      model: 'gpt-5',
      answerBy: {} as Parameters<typeof MobileModelChip>[0]['answerBy'],
    });
    const h = html(props({ isMobile: true, trailing: chipNode }));
    const tag = (h.match(/<button\b[^>]*data-chip-answer[^>]*>/) ?? [])[0];
    expect(tag, 'чип модели не найден').toBeTruthy();
    const style = /style="([^"]*)"/.exec(tag!)![1];
    expect(Number(/height:([\d.]+)px/.exec(style)?.[1])).toBe(40);
    expect(style).toContain('margin:-6px');
  });
});

// Приоритет сжатия главной строки мобильной губы (вердикт ревью b8f2f5cc): при нехватке ширины
// имя ветки отдаётся первым (до значка и роли «ветка»), объект при наличии «Чем» держится до 60 %
// и не ужимается, затем дефицит забирает «Чем», чип модели не сжимается. Flex-движка в vitest нет,
// поэтому приоритет проверяется по объявленным весам, сжимаемости и потолкам в разметке: мутация
// «вернуть объекту flexShrink: 1» краснит первый кейс на проверке flex-shrink объекта, а мутация
// «убрать min-width: 0 у чипа ветки» — на проверке его сжимаемости.
describe('Р-2: приоритет сжатия главной строки (b8f2f5cc)', () => {
  const longBranch: RowGit = { ...git, changes: 0, publishN: 0, label: 'feat/very-long-branch-name-for-the-mobile-row' };
  const shortPrimary = primary({ label: 'Аня', version: null });
  const longPrimary = primary({ label: 'Очень длинное имя объекта, которое не влезает в строку', version: null });

  const styleOf = (h: string, marker: string) => {
    const tag = (h.match(new RegExp(`<span\\b[^>]*${marker}[^>]*>`)) ?? [])[0];
    expect(tag, `узел ${marker} не найден`).toBeTruthy();
    return /style="([^"]*)"/.exec(tag!)![1];
  };
  // Разметка узла целиком (открывающий тег и содержимое) — до следующего слота главной строки
  const chunkOf = (h: string, marker: string) => {
    const at = h.indexOf(marker);
    expect(at, `узел ${marker} не найден`).toBeGreaterThan(-1);
    const end = h.indexOf('data-row-slot="primary"');
    return h.slice(h.lastIndexOf('<', at), end === -1 ? undefined : end);
  };
  const shrinkOf = (style: string) => Number(/flex-shrink:([\d.]+)/.exec(style)?.[1]);

  it('360, чистое дерево: короткий объект полон, пока у ветки есть имя; ветка ужимается первой', () => {
    const h = html(props({ isMobile: true, width: 360, git: longBranch, primary: shortPrimary, exec }));
    // Подпись объекта целиком в разметке, wrapper не ужимается и держит потолок 60 %
    expect(h).toContain('data-chip-label');
    expect(h).toContain('>Аня<');
    expect(shrinkOf(styleOf(h, 'data-row-slot="primary"'))).toBe(0);
    expect(styleOf(h, 'data-row-slot="primary"')).toContain('max-width:60%');
    // «Чем» забирает остаток дефицита
    expect(shrinkOf(styleOf(h, 'data-row-slot="exec"'))).toBe(1);
    // Имя ветки в строке есть. Чипу ветки сжимаемость даёт min-width: 0 (без него flex-минимум
    // равен min-content — полной ширине имени, и доминирующий вес 1000 ни на что не влияет).
    // Пол держат значок и слово-роль: у обоих flex-shrink: 0, поэтому ветка отдаёт имя до них
    expect(h).toContain('feat/very-long-branch-name-for-the-mobile-row');
    const branch = styleOf(h, 'data-git-bare');
    expect(shrinkOf(branch)).toBe(1000);
    expect(branch).toContain('min-width:0');
    const chip = chunkOf(h, 'data-git-bare');
    expect(chip, 'значок ветки не сжимается').toMatch(/<svg[^>]*style="[^"]*flex-shrink:0/);
    expect(chip, 'слово-роль «ветка» не сжимается').toMatch(/<span style="flex-shrink:0[^"]*">ветка<\/span>/);
  });

  it('длинный объект ужимается до 60 % строки, дальше дефицит забирает «Чем»', () => {
    const h = html(props({ isMobile: true, width: 360, git: longBranch, primary: longPrimary, exec }));
    const obj = styleOf(h, 'data-row-slot="primary"');
    expect(obj).toContain('flex-shrink:0');
    expect(obj).toContain('max-width:60%');
    expect(shrinkOf(styleOf(h, 'data-row-slot="exec"'))).toBe(1);
  });
});

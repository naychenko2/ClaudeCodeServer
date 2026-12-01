// Панель «Контекст» (ADR-023 §Д1): секции, пустые состояния и закрытый набор параметров.
// Окружение node: рисуем в строку, как тест каркаса GenerationPanel.
import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

vi.stubGlobal('window', Object.assign(new EventTarget(), {
  innerWidth: 1440, innerHeight: 900,
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
}));
vi.mock('../../pages/workspace/panelFill', () => ({ useRequestPanelFill: () => {} }));

const { ContextPanel, EMPTY } = await import('./ContextPanel');
type Props = import('./ContextPanel').ContextPanelProps;
const { stubActionRun } = await import('../../lib/chatContext/actionRunStub');

const base = { id: 'p1', kind: 'image', ref: { threadId: 't', versionId: 'v2' }, by: 'human' as const, addedAt: '2026-10-03T10:00:00Z', label: 'hero.png', version: 'v2 из 2 · 1024×768', thumb: null, missing: false };
const primary = { ...base, role: null };
const ref = (id: string, label: string, usedBy: string[] = ['edit']) => ({ ...base, id, ref: { path: label }, label, version: null, role: 'style', usedBy });
const edit = { id: 'edit', kind: 'run' as const, label: 'Изменить', hint: 'Изменить картинку', op: 'edit' };
const row = { id: 'auto', group: 'auto' as const, name: 'Авто', sub: 'локально', price: 'бесплатно · ~40 с' };

const panel = (o: Partial<Props> = {}) => renderToStaticMarkup(createElement(ContextPanel, {
  isMobile: false, git: null, primary: null, refs: [], iconOf: () => null, editor: null, step: null,
  ret: null, onReturn: () => {}, action: null, exec: null, params: [], onParam: () => {}, addFrom: [],
  run: stubActionRun(null), flash: 0, onRelease: () => {}, onDetach: () => {}, onClear: () => {}, layout: 'column', ...o,
}));

const git = { label: 'feat/video-editor', changes: 3, ahead: 1, publishN: 1, onCommitOwn: () => {}, onCommitAll: () => {}, onPublish: () => {}, onShowChanges: () => {} };

describe('секции панели «Контекст»', () => {
  it('пустая панель: одно пустое состояние вместо разделов (подробно — ContextPanel.empty.test.tsx)', () => {
    const html = panel();
    expect(html).toContain('data-testid="context-empty"');
    expect(html).toContain(EMPTY.panel);
    expect(html).not.toContain('data-ctx-section="with"');
    expect(html).not.toContain('data-ctx-section="by"');
    expect(html).not.toContain('data-ctx-section="params"');
    expect(html).not.toContain('data-ctx-section="plus"');
    expect(html).not.toContain('data-ctx-section="where"');
    expect(html).toContain('aria-label="Контекст"');
  });

  it('в проекте «Где» показывает ветку и число изменений', () => {
    const html = panel({ git });
    expect(html).toContain('data-ctx-section="where"');
    expect(html).toContain('feat/video-editor');
    expect(html).toContain('3 изменения');
  });

  it('«С чем» рисует подписи из DTO без форматирования; в «Чате» «Чем» — пустое состояние Р2', () => {
    const html = panel({ primary });
    expect(html).toContain('hero.png');
    expect(html).toContain('v2 из 2 · 1024×768');
    expect(html).toContain(EMPTY.execChat);
    expect(html).toContain(EMPTY.footChat);
  });

  it('«Открыть редактор» и ссылка «назад» берутся из вида и ContextReturn', () => {
    const html = panel({
      primary, editor: { label: 'Открыть редактор', hint: 'маска и «Без ИИ»', open: () => {} },
      ret: { prev: { ...primary, id: 'p0' }, label: 'К сцене «Утро»' },
    });
    expect(html).toContain('Открыть редактор');
    expect(html).toContain('маска и «Без ИИ»');
    expect(html).toContain('К сцене «Утро»');
  });

  it('стрелки версий есть только когда вид их отдал', () => {
    expect(panel({ primary })).not.toContain('Предыдущая версия');
    expect(panel({ primary, step: { prev: () => {}, next: null } })).toContain('Предыдущая версия');
  });

  it('при выбранном действии «Чем» — сводка исполнителя, серый референс — с причиной', () => {
    const html = panel({
      primary, action: edit, run: stubActionRun(edit),
      exec: { rows: [row], value: 'auto', onChange: () => {} },
      refs: [ref('r1', 'Аня'), ref('r2', 'palette.png', [])],
    });
    expect(html).toContain('Чем · для «Изменить»');
    expect(html).toContain('Авто');
    expect(html).toContain('data-ctx-ref="gray"');
    expect(html).toContain('не используется в «Изменить»');
    expect(html).toContain('✦ Изменить');
  });

  it('«Чем»: в покое одна строка — имя, группа и цена выбранного, списка нет (цена от exec.value)', () => {
    const cloud = { ...row, id: 'k', group: 'cloud' as const, name: 'FLUX', price: '$0.04 / шт.', free: false };
    const html = panel({ primary, action: edit, run: stubActionRun(edit), exec: { rows: [row, cloud], value: 'k', onChange: () => {} } });
    expect(html).toContain('data-ctx-exec');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('FLUX');
    expect(html).toContain('Облако');
    expect(html).toContain('$0.04 / шт.');
    expect(html).not.toContain('role="radiogroup"');
  });

  it('секции идут в порядке «С чем → Чем → Параметры → Плюс → Где»', () => {
    const html = panel({ primary, action: edit, run: stubActionRun(edit), git });
    const at = (n: string) => html.indexOf(`data-ctx-section="${n}"`);
    expect([at('with'), at('by'), at('params'), at('plus'), at('where')].every(i => i >= 0)).toBe(true);
    expect([at('with'), at('by'), at('params'), at('plus'), at('where')]).toEqual([at('with'), at('by'), at('params'), at('plus'), at('where')].sort((x, y) => x - y));
  });

  it('действие выбрано, а исполнителей ещё нет (executors = null): текст про расчёт цены, не про «Чат»', () => {
    const html = panel({ primary, action: edit, run: stubActionRun(edit), exec: null });
    expect(html).toContain(EMPTY.execPending);
    expect(html).not.toContain(EMPTY.execChat);
  });

  it('кнопка низа панели: имя ужимается, «параметры · цена» в отдельном нешринкуемом куске', () => {
    const run = { ...stubActionRun(edit), labelParts: { name: '✦ Изменить', tail: ' · ×3 · $0.12' } };
    const html = panel({ primary, action: edit, run });
    expect(html).toMatch(/data-run-label-name[^>]*text-overflow:ellipsis/);
    expect(html).toMatch(/data-run-label-tail[^>]*white-space:pre;flex-shrink:0[^>]*> · ×3 · \$0\.12/);
  });

  it('в «Чате» серых референсов нет', () => {
    const html = panel({ primary, refs: [ref('r1', 'Аня', [])] });
    expect(html).not.toContain('data-ctx-ref="gray"');
  });
});

describe('параметры запуска — закрытый набор', () => {
  it('известные kind рисуются', () => {
    const html = panel({
      primary, action: edit,
      params: [
        { kind: 'variants', min: 1, max: 4, value: 3 },
        { kind: 'duration', options: [4, 6, 8], value: 8 },
        { kind: 'aspect', options: ['16:9', '9:16'], value: '16:9' },
        { kind: 'fromQuestion', label: '9:16 · выбирается под чипами' },
      ],
    });
    for (const k of ['variants', 'duration', 'aspect', 'fromQuestion']) expect(html).toContain(`data-ctx-param="${k}"`);
    expect(html).toContain('9:16 · выбирается под чипами');
  });

  it('style — плашки: выбранная отмечена, «Без стиля» первой', () => {
    const html = panel({
      primary, action: edit,
      params: [{ kind: 'style', options: [{ value: '', label: 'Без стиля' }, { value: 'darkbrush', label: 'Тёмная кисть' }], value: 'darkbrush' }],
    });
    expect(html).toContain('data-ctx-param="style"');
    expect(html).toMatch(/data-ctx-style="none"[^>]*aria-checked="false"|aria-checked="false"[^>]*data-ctx-style="none"/);
    expect(html).toMatch(/data-ctx-style="darkbrush"[^>]*aria-checked="true"|aria-checked="true"[^>]*data-ctx-style="darkbrush"/);
  });

  it('до 4 значений — сегмент, больше — кнопка с меню; «Вариантов» и «Длительность» в одной строке', () => {
    const few = panel({ primary, action: edit, params: [{ kind: 'variants', min: 1, max: 4, value: 1 }, { kind: 'duration', options: [4, 6, 8, 10], value: 8 }] });
    expect(few).not.toContain('data-ctx-options');
    expect(few).toContain('data-ctx-param-pair');
    const many = panel({ primary, action: edit, params: [{ kind: 'duration', options: [4, 5, 6, 8, 10], value: 8 }] });
    expect(many).toContain('data-ctx-options="Длительность"');
    expect(many).not.toContain('data-ctx-param-pair');
  });

  it('неизвестный kind не рисуется, а пустой набор даёт «параметров нет»', () => {
    const alien = { kind: 'seed', value: 7 } as unknown as Props['params'][number];
    const html = panel({ primary, action: edit, params: [alien] });
    expect(html).not.toContain('data-ctx-param');
    expect(html).not.toContain('seed');
    expect(html).toContain(EMPTY.paramsNone('Изменить'));
  });
});

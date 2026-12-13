// F24: поля настройки этапа — имя со счётчиком, присутствие, промпт со счётчиком и ошибкой,
// модели «как у специальности»/«своя», радио-карточки молчания, порог с ошибкой, MCP «не выдан персоне».
// Шаг 2F: флаг требований фичи (requireRequirements) — «Требования: по ситуации / запросить список»
// у interview|cut, пустое значение — «по ситуации», у прочих ролей контрола нет.
// Статический рендер (паттерн WorkflowStageSettings.test).
import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { WorkflowStage } from './types';
import type { Persona } from '../personas/types';

vi.stubGlobal('window', Object.assign(new EventTarget(), {
  innerWidth: 1280, innerHeight: 900,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
}));
vi.mock('../../lib/breakpoints', async orig => ({ ...(await orig<object>()), useIsMobile: () => false }));
vi.mock('../../lib/models', async orig => ({ ...(await orig<object>()), useModels: () => [] }));
vi.mock('../../lib/presets', async orig => ({ ...(await orig<object>()), usePresets: () => [] }));
vi.mock('../../lib/modelTiers', async orig => ({
  ...(await orig<object>()), useTierModels: () => ({ strong: 'Opus 5.5', medium: 'Sonnet 5.5', weak: 'Flash' }),
}));

const { StageFields, mcpNotGranted } = await import('./WorkflowStageFields');
const { templateSnapshot, canSave, normalizeForSave } = await import('./workflowEditorLogic');

const noop = () => {};
const base: WorkflowStage = { role: 'review', presence: 'on', after: ['cut'] };
const cut: WorkflowStage = { role: 'cut', presence: 'on' };
const html = (stage: WorkflowStage, extra: Record<string, unknown> = {}, stages: WorkflowStage[] = [cut, stage]) =>
  renderToStaticMarkup(createElement(StageFields, {
    stage, stages, index: stages.indexOf(stage), readOnly: false, specialties: [], personas: [], mcpChoices: [],
    onChange: noop, onRenameId: noop, onRemove: noop, ...extra,
  })).replace(/<!-- -->/g, '');

describe('поля этапа', () => {
  it('имя: «— необязательно» и счётчик «0 / 40»; при общей паре роль+линия — «— обязательно», «14 / 40»', () => {
    const h = html(base);
    expect(h).toContain('— необязательно');
    expect(h).toContain('0 / 40');
    const a: WorkflowStage = { role: 'qa', presence: 'on', id: 'qa-plan', title: 'Проверка плана' };
    const b: WorkflowStage = { role: 'qa', presence: 'optional', id: 'qa', after: ['qa-plan'] };
    const h2 = html(a, {}, [a, b]);
    expect(h2).toContain('— обязательно');
    expect(h2).toContain('14 / 40');
  });

  it('присутствие: Всегда / По решению / Нет', () => {
    const h = html({ ...base, role: 'qa' });
    for (const t of ['Всегда', 'По решению', 'Нет']) expect(h).toContain(t);
  });

  it('промпт: счётчик «212 / 4000»; сверх лимита — ошибка «…на 120» и красный счётчик', () => {
    expect(html({ ...base, prompt: 'x'.repeat(212) })).toContain('212 / 4000');
    const over = html({ ...base, prompt: 'x'.repeat(4120) });
    expect(over).toContain('4120 / 4000');
    expect(over).toContain('на 120');
  });

  it('модели: пустая — «как у специальности · Opus 5.5», своя — «Medium · своя»', () => {
    const h = html({ ...base, tierMedium: 'sonnet' });
    expect(h).toContain('как у специальности · Opus 5.5');
    expect(h).toContain('Medium · своя');
    expect(h).not.toContain('Strong · своя');
  });

  it('усилие: под каждой из трёх моделей EffortPicker; пустое — «не задано», выбранное — подпись уровня', () => {
    const h = html(base);
    // Считаем именно контролы EffortPicker: слово «Усилие» встречается и в aria-label,
    // поэтому считаем по aria-label триггеров, а не по всему тексту.
    expect((h.match(/aria-label="Усилие этапа/g) ?? []).length).toBe(3);
    expect(h).toContain('не задано');
    const h2 = html({ ...base, effortStrong: 'xhigh' });
    expect(h2).toContain('Очень высокий');
  });

  it('уровень по умолчанию: Strong/Medium/Weak/как у спец.', () => {
    const h = html(base);
    for (const t of ['Strong', 'Medium', 'Weak', 'как у спец.']) expect(h).toContain(t);
  });

  it('порог: подсказка «Пусто — как в проекте: 20 мин»; вне диапазона — «От 5 до 240 минут»', () => {
    expect(html(base)).toContain('Пусто — как в проекте: 20 мин');
    expect(html(base)).not.toContain('От 5 до 240 минут');
    expect(html({ ...base, stallMinutes: 300 })).toContain('От 5 до 240 минут');
  });

  it('молчание: три радио-карточки, выбранная — aria-checked=true', () => {
    const h = html({ ...base, stallPolicy: 'stop-alert' });
    for (const t of ['Подтолкнуть и сообщить', 'Только сообщить', 'Остановить и сообщить']) expect(h).toContain(t);
    expect((h.match(/role="radio"/g) ?? []).length).toBe(3);
    expect((h.match(/aria-checked="true"/g) ?? []).length).toBe(1);
  });

  it('запреты: чипы с «×» и поле «+ Инструмент»', () => {
    const h = html({ ...base, disallowedTools: ['Edit', 'Write'] });
    expect(h).toContain('Edit');
    expect(h).toContain('Убрать «Write»');
    expect(h).toContain('+ Инструмент');
  });

  it('MCP: сетка видна при суженном списке; ключ с выключенной привязкой персоны — «не выдан персоне»', () => {
    const persona = {
      id: 'p1', name: 'Глеб', bindings: [{ id: 'b', type: 'tool', target: 'mcp:higgsfield', mode: 'off' }],
    } as unknown as Persona;
    const stage = { ...base, personaId: 'p1', mcpAllow: ['tasks'] };
    const h = html(stage, { personas: [persona], mcpChoices: ['tasks', 'higgsfield'] });
    expect(h).toContain('не выдан персоне');
    expect(h).toContain('data-mcp-key="tasks"');
    expect(html(base, { mcpChoices: ['tasks'] })).not.toContain('data-mcp-key');
    expect(mcpNotGranted(persona, 'higgsfield')).toBe(true);
    expect(mcpNotGranted(persona, 'tasks')).toBe(false);
  });

  it('снимок dirty учитывает defaultTier', () => {
    const t = (tier: 'strong' | null) => templateSnapshot({
      id: 'g', name: 'n', version: 1, stages: [{ ...cut, defaultTier: tier }],
    });
    expect(t('strong')).not.toBe(t(null));
  });

  it('снимок dirty учитывает ячейки усилия этапа', () => {
    const t = (effort: string | null) => templateSnapshot({
      id: 'g', name: 'n', version: 1, stages: [{ ...cut, effortStrong: effort }],
    });
    expect(t('xhigh')).not.toBe(t(null));
    expect(t(null)).toBe(t(null));
  });

  it('порог 300 блокирует «Сохранить», 30 — нет; defaultTier уходит в тело сохранения', () => {
    const tpl = (n: number) => ({ id: 'g', name: 'n', version: 1, stages: [{ ...cut, stallMinutes: n, defaultTier: 'weak' as const }] });
    expect(canSave(tpl(300))).toBe(false);
    expect(canSave(tpl(30))).toBe(true);
    expect(normalizeForSave(tpl(30)).stages[0].defaultTier).toBe('weak');
  });

  // ─── Шаг 2F: флаг требований фичи (requireRequirements) ───

  // Сегмент InlineSegmented: нажатие видно по aria-pressed на самой кнопке;
  // стили кнопки (min-height и пр.) — в её открывающем теге.
  const buttonTag = (h: string, label: string): string => {
    const i = h.indexOf(`>${label}</button>`);
    return i < 0 ? '' : h.slice(h.lastIndexOf('<button', i), i);
  };
  const pressedOf = (h: string, label: string): string | null =>
    /aria-pressed="(true|false)"/.exec(buttonTag(h, label))?.[1] ?? null;

  it('требования: у interview и cut выбор есть; пустое значение и false — «по ситуации», true — «запросить список»', () => {
    const iv: WorkflowStage = { role: 'interview', presence: 'on' };
    const h = html(iv);
    expect(h).toContain('Требования');
    expect(pressedOf(h, 'По ситуации')).toBe('true');
    expect(pressedOf(h, 'Запросить список')).toBe('false');
    const hTrue = html({ ...iv, requireRequirements: true });
    expect(pressedOf(hTrue, 'Запросить список')).toBe('true');
    expect(pressedOf(hTrue, 'По ситуации')).toBe('false');
    expect(pressedOf(html({ ...iv, requireRequirements: false }), 'По ситуации')).toBe('true');
    // cut — тот же контрол: нарезка уточняет список на своём результате
    const hc = html({ role: 'cut', presence: 'on', requireRequirements: true });
    expect(hc).toContain('Требования');
    expect(pressedOf(hc, 'Запросить список')).toBe('true');
  });

  it('требования: тач-цель — высота сегментов ≥40 и на десктопе (отклонение c3: было 32)', () => {
    const h = html({ role: 'interview', presence: 'on' });
    // Сегменты поля «Требования» с пропом touch: min-height 40 даже на десктопе
    // (замер Веры, c3-requirements.qa.spec.ts: boundingBox ≥40×40 при вьюпорте 1280).
    expect(buttonTag(h, 'По ситуации')).toContain('min-height:40px');
    expect(buttonTag(h, 'Запросить список')).toContain('min-height:40px');
    // Прочие компактные InlineSegmented формы (исполнитель, уровень) остаются
    // на дефолте кита 32 — touch это проп конкретного поля, не сдвиг кита.
    expect(buttonTag(h, 'Специальность')).toContain('min-height:32px');
    expect(buttonTag(h, 'Strong')).toContain('min-height:32px');
  });

  it('требования: не привязаны к включению этапа — контрол есть и у выключенного (presence=off)', () => {
    const h = html({ role: 'interview', presence: 'off', requireRequirements: true });
    expect(pressedOf(h, 'Запросить список')).toBe('true');
  });

  it('требования: у прочих ролей контрола нет — флаг не отправляется; чужой флаг из записи canSave ловит', () => {
    for (const role of ['plan', 'review', 'step']) {
      const h = html({ role, presence: 'on' });
      expect(h).not.toContain('Требования');
      expect(h).not.toContain('Запросить список');
    }
    // Чужой флаг (битая/старая запись) не доходит до сервера: stageErrors блокирует «Сохранить»
    const tpl = { id: 'g', name: 'n', version: 1, stages: [{ role: 'plan', presence: 'on', requireRequirements: true }] };
    expect(canSave(tpl)).toBe(false);
    // interview/cut с флагом (true и false) — легальны
    expect(canSave({ ...tpl, stages: [{ role: 'interview', presence: 'on', requireRequirements: true }] })).toBe(true);
    expect(canSave({ ...tpl, stages: [{ role: 'cut', presence: 'on', requireRequirements: false }] })).toBe(true);
  });

  it('снимок dirty знает флаг требований; normalizeForSave проносит его в тело сохранения', () => {
    const snap = (v: boolean | null) => templateSnapshot({
      id: 'g', name: 'n', version: 1, stages: [{ role: 'interview', presence: 'on', requireRequirements: v }],
    });
    expect(snap(true)).not.toBe(snap(null));
    expect(snap(false)).not.toBe(snap(null));
    expect(snap(null)).toBe(snap(null));
    const tpl = { id: 'g', name: 'n', version: 1, stages: [{ role: 'cut', presence: 'on', requireRequirements: true }] };
    expect(normalizeForSave(tpl).stages[0].requireRequirements).toBe(true);
  });
});

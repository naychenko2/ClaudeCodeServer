// F2b: клиентская валидация админ-формы специальности-данных и тело записи §2.
// Покрывает: key regex/резерв/занятость, подпись 1–60, база ≠ none и только
// встроенная, значок/цвет из белых списков, сборку payload (контракт, свои секции,
// типовые умения «как у базы»/«свои»).
//
// Мутация, на которой краснеет кейс ключа: убрать проверку SPECIALTY_KEY_RE в
// validateSpecialtyDraft → «Ключ не подходит» перестаёт появляться.

import { describe, expect, it } from 'vitest';
import type { SpecialtyCatalogEntry } from '../../types';
import {
  EMPTY_CONTRACT,
  buildSpecialtyPayload,
  draftFromEntry,
  emptyDraft,
  parseLines,
  validateSpecialtyDraft,
  type SpecialtyDraft,
} from './SpecialtyCustomForm';

const CATALOG: SpecialtyCatalogEntry[] = [
  { key: 'none', label: 'Не задана', executorFamily: false, template: null },
  { key: 'reviewer', label: 'Ревьюер', executorFamily: false, template: null, icon: 'shield', color: 'red' },
  { key: 'planner', label: 'Планировщик', executorFamily: false, template: null, icon: 'list-checks', color: 'purple' },
  {
    key: 'localCorrectnessReviewer', label: 'Локальный ревьюер корректности',
    executorFamily: false, template: null, custom: true, base: 'reviewer',
    icon: 'scan-search', color: 'blue',
  },
];

const ICONS = ['shield', 'list-checks', 'scan-search', 'search-check'];
const COLORS = ['red', 'purple', 'blue'];

function draft(patch: Partial<SpecialtyDraft> = {}): SpecialtyDraft {
  return { ...emptyDraft(CATALOG), ...patch };
}

function errorsOf(d: SpecialtyDraft, mode: 'create' | 'edit' = 'create') {
  return validateSpecialtyDraft(d, { mode, catalog: CATALOG, allowedIcons: ICONS, allowedColors: COLORS });
}

describe('SpecialtyCustomForm — валидация ключа', () => {
  it('принимает ключ по шаблону ^[a-z][a-zA-Z0-9]{2,47}$', () => {
    expect(errorsOf(draft({ key: 'localReviewer2' })).key).toBeUndefined();
  });

  it('отклоняет ключ не по шаблону', () => {
    for (const key of ['LocalReviewer', '_reviewer', '1reviewer', 'ab', 're viewer', 'ревьюер']) {
      expect(errorsOf(draft({ key })).key, `ключ «${key}»`).toMatch(/Ключ/);
    }
  });

  it('отклоняет занятые маршрутом и каталогом ключи', () => {
    expect(errorsOf(draft({ key: 'new' })).key).toMatch(/зарезервирован/);
    expect(errorsOf(draft({ key: 'any' })).key).toMatch(/зарезервирован/);
    expect(errorsOf(draft({ key: 'reviewer' })).key).toMatch(/занят/);
    expect(errorsOf(draft({ key: 'localCorrectnessReviewer' })).key).toMatch(/занят/);
  });

  it('при правке ключ не проверяется (не меняется после создания)', () => {
    expect(errorsOf(draft({ key: 'reviewer' }), 'edit').key).toBeUndefined();
  });
});

describe('SpecialtyCustomForm — подпись и описание', () => {
  it('подпись 1–60', () => {
    expect(errorsOf(draft({ key: 'validKey', label: '' })).label).toBeTruthy();
    expect(errorsOf(draft({ key: 'validKey', label: '   ' })).label).toBeTruthy();
    expect(errorsOf(draft({ key: 'validKey', label: 'x'.repeat(60) })).label).toBeUndefined();
    expect(errorsOf(draft({ key: 'validKey', label: 'x'.repeat(61) })).label).toBeTruthy();
  });

  it('описание не длиннее 200', () => {
    expect(errorsOf(draft({ key: 'validKey', label: 'Роль', description: 'x'.repeat(200) })).description).toBeUndefined();
    expect(errorsOf(draft({ key: 'validKey', label: 'Роль', description: 'x'.repeat(201) })).description).toBeTruthy();
  });
});

describe('SpecialtyCustomForm — база, значок, цвет', () => {
  it('base ≠ none и только встроенная специальность', () => {
    expect(errorsOf(draft({ key: 'validKey', label: 'Роль', base: 'none' })).base).toBeTruthy();
    expect(errorsOf(draft({ key: 'validKey', label: 'Роль', base: '' })).base).toBeTruthy();
    expect(errorsOf(draft({ key: 'validKey', label: 'Роль', base: 'localCorrectnessReviewer' })).base).toBeTruthy();
    expect(errorsOf(draft({ key: 'validKey', label: 'Роль', base: 'reviewer' })).base).toBeUndefined();
  });

  it('значок и цвет — из белых списков', () => {
    expect(errorsOf(draft({ key: 'validKey', label: 'Роль', icon: 'no-such-icon' })).icon).toBeTruthy();
    expect(errorsOf(draft({ key: 'validKey', label: 'Роль', icon: 'shield' })).icon).toBeUndefined();
    expect(errorsOf(draft({ key: 'validKey', label: 'Роль', color: 'magenta' })).color).toBeTruthy();
    expect(errorsOf(draft({ key: 'validKey', label: 'Роль', color: 'red' })).color).toBeUndefined();
  });
});

describe('SpecialtyCustomForm — тело записи §2', () => {
  it('собирает все поля записи в camelCase, пустое — наследование', () => {
    const body = buildSpecialtyPayload(draft({
      key: 'localReviewer2',
      label: '  Локальный ревьюер  ',
      description: ' Пилот ',
      base: 'reviewer',
      icon: 'shield',
      color: 'red',
      contract: {
        ...EMPTY_CONTRACT,
        character: ' Ты — ревьюер. ',
        mustDo: 'Проверяй граничные случаи\n\nНе хвали из вежливости',
        speechExamples: [' Реплика 1 ', '', 'Реплика 2'],
        instructions: 'Регламент',
      },
    }));

    expect(body).toMatchObject({
      label: 'Локальный ревьюер',
      description: 'Пилот',
      base: 'reviewer',
      icon: 'shield',
      color: 'red',
      contract: {
        character: 'Ты — ревьюер.',
        tone: '',
        mustDo: ['Проверяй граничные случаи', 'Не хвали из вежливости'],
        mustNot: [],
        outputFormat: '',
        speechExamples: ['Реплика 1', 'Реплика 2'],
        instructions: 'Регламент',
      },
      promptSections: null,
      defaultBindings: null,
    });
  });

  it('в секции уходят только «свои», «как у базы» — null', () => {
    const body = buildSpecialtyPayload(draft({
      key: 'validKey', label: 'Роль',
      sections: {
        history: { own: false, enabled: true },
        codeGraph: { own: true, enabled: true },
        processes: { own: true, enabled: false },
        roleRules: { own: false, enabled: false },
      },
    }));
    expect(body.promptSections).toEqual([
      { id: 'codeGraph', enabled: true, text: null },
      { id: 'processes', enabled: false, text: null },
    ]);
  });

  it('типовые умения: «как у базы» → null, «свои» → массив', () => {
    const bindings = [{
      type: 'knowledge' as const, mode: 'auto' as const,
      condition: 'когда правишь слой', skillName: null,
    }];
    expect(buildSpecialtyPayload(draft({ key: 'validKey', label: 'Роль', bindingsMode: 'base', bindings })).defaultBindings)
      .toBeNull();
    expect(buildSpecialtyPayload(draft({ key: 'validKey', label: 'Роль', bindingsMode: 'own', bindings })).defaultBindings)
      .toEqual(bindings);
  });

  it('parseLines режет по строкам и выбрасывает пустые', () => {
    expect(parseLines(' а \n\n б \n')).toEqual(['а', 'б']);
  });
});

describe('SpecialtyCustomForm — черновик правки', () => {
  it('переносит контракт, свои секции и умения записи', () => {
    const entry: SpecialtyCatalogEntry = {
      key: 'localCorrectnessReviewer', label: 'Локальный ревьюер корректности',
      description: 'Пилот', executorFamily: false, template: null, custom: true,
      base: 'reviewer', icon: 'scan-search', color: 'blue',
      contract: {
        character: 'Ты — пилот.', tone: 'сухо',
        mustDo: ['Правило'], mustNot: [], outputFormat: '', speechExamples: ['Реплика'],
        instructions: '',
      },
      promptSections: [{ id: 'codeGraph', enabled: true, text: null }],
      defaultBindings: [{ type: 'knowledge', mode: 'auto', condition: 'условие', skillName: null }],
    };
    const d = draftFromEntry(entry, ['history', 'codeGraph', 'processes', 'roleRules']);
    expect(d).toMatchObject({
      key: 'localCorrectnessReviewer', label: 'Локальный ревьюер корректности',
      base: 'reviewer', icon: 'scan-search', color: 'blue',
    });
    expect(d.contract.character).toBe('Ты — пилот.');
    expect(d.contract.mustDo).toBe('Правило');
    expect(d.sections.codeGraph).toEqual({ own: true, enabled: true });
    expect(d.sections.history).toEqual({ own: false, enabled: false });
    expect(d.bindingsMode).toBe('own');
  });
});

// Черновик мастера персоны: схема, разбор повреждённых значений, ключ и круговорот
// через хранилище. Ключевая гарантия для задачи — черновик переживает размонтирование
// (смену вкладки), поэтому save → load обязан вернуть ВСЕ поля и флаг «несохранённое».
//
// Мутации, на которых кейсы краснеют:
//  • убрать проверку версии в parseDraft — «чужую версию не поднимаем» станет зелёным
//    на неверных данных;
//  • убрать `dirty` из сериализации — кейс «правка переживает перезагрузку» покраснеет;
//  • вернуть personaId в draftKey — ключ перестанет быть стабильным после создания.

import { describe, expect, it } from 'vitest';
import type { Persona } from '../../../types';
import {
  clearDraft,
  createDraft,
  draftKey,
  emptyFields,
  hydrateFields,
  loadDraft,
  normalizeFields,
  parseDraft,
  saveDraft,
  WIZARD_DRAFT_VERSION,
  type WizardDraftStorage,
} from './draft';

function memoryStorage(): WizardDraftStorage & { size: () => number } {
  const m = new Map<string, string>();
  return {
    getItem: k => m.get(k) ?? null,
    setItem: (k, v) => { m.set(k, v); },
    removeItem: k => { m.delete(k); },
    size: () => m.size,
  };
}

const PERSONA = {
  id: 'p-1', ownerId: 'o-1', name: 'Светлана', role: 'Дизайнер', handle: '@sveta',
  description: 'Рисует', scope: 'project', projectId: 'proj-1',
  contract: {
    character: 'Ты — дизайнер.', tone: 'тепло', mustDo: ['Показывай варианты'], mustNot: ['Не спорь'],
    outputFormat: 'Кратко', speechExamples: ['Смотри вариант'], instructions: 'Регламент',
  },
  modelTier: 'medium', effort: 'high', lightContext: true,
  tierStrong: 'opus', tierMedium: '', tierWeak: 'preset:fast',
  effortStrong: 'max', effortMedium: '', effortWeak: '',
  specialty: 'designer', greeting: 'Привет!', gender: 'female',
  tools: ['tasks', 'web'], access: 'readOnly', inheritsAccess: false,
  disallowedTools: ['Bash'], memoryEnabled: false,
  avatar: { kind: 'initials', color: 'blue' },
  createdAt: '', updatedAt: '',
} as Persona;

describe('draft — поля и начальная запись', () => {
  it('пустые поля дают безопасные значения по умолчанию', () => {
    const f = emptyFields();
    expect(f.name).toBe('');
    expect(f.specialty).toBe('none');
    expect(f.access).toBe('full');
    expect(f.memoryEnabled).toBe(true);
    expect(f.tools).toEqual(['tasks', 'notes', 'web']);
    expect(f.rightsTouched).toBe(false);
  });

  it('создание: шаг 1, пустые поля, id записи нет', () => {
    const d = createDraft({ scope: 'global' });
    expect(d.v).toBe(WIZARD_DRAFT_VERSION);
    expect(d.step).toBe(1);
    expect(d.personaId).toBeNull();
    expect(d.dirty).toBe(false);
    expect(d.fields.name).toBe('');
  });

  it('правка: поля поднимаются из персоны, включая контракт и свои права', () => {
    const d = createDraft({ scope: 'global', persona: PERSONA });
    expect(d.personaId).toBe('p-1');
    expect(d.scope).toBe('project');
    expect(d.projectId).toBe('proj-1');
    expect(d.fields.name).toBe('Светлана');
    expect(d.fields.mustDo).toBe('Показывай варианты');
    expect(d.fields.mustNot).toBe('Не спорь');
    expect(d.fields.speechExamples).toEqual(['Смотри вариант']);
    expect(d.fields.modelTier).toBe('medium');
    expect(d.fields.rightsTouched).toBe(true);
    expect(d.fields.disallowedText).toBe('Bash');
    expect(d.fields.lightContext).toBe(true);
    expect(d.fields.gender).toBe('female');
    expect(d.dirty).toBe(false);
  });

  it('hydrateFields без контракта берёт legacy systemPrompt', () => {
    const legacy = { ...PERSONA, contract: null, systemPrompt: 'Старый текст' } as Persona;
    expect(hydrateFields(legacy).character).toBe('Старый текст');
  });
});

describe('draft — ключ и хранилище', () => {
  it('ключ различает зону и проект, но не созданную по ходу запись', () => {
    const a = draftKey({ scope: 'global' });
    const b = draftKey({ scope: 'project', projectId: 'p1' });
    const c = draftKey({ scope: 'project', projectId: 'p2' });
    expect(a).not.toBe(b);
    expect(b).not.toBe(c);
    expect(draftKey({ scope: 'global' })).toBe(a);
  });

  it('save → load возвращает все поля и флаг «несохранённое»', () => {
    const store = memoryStorage();
    const key = draftKey({ scope: 'global' });
    const d = createDraft({ scope: 'global' });
    const dirty = { ...d, step: 4, dirty: true, fields: { ...d.fields, name: 'Ася', character: 'Ты — Ася.' } };
    expect(saveDraft(store, key, dirty)).toBe(true);
    const loaded = loadDraft(store, key);
    expect(loaded).not.toBeNull();
    expect(loaded!.step).toBe(4);
    expect(loaded!.dirty).toBe(true);
    expect(loaded!.fields.name).toBe('Ася');
    expect(loaded!.fields.character).toBe('Ты — Ася.');
  });

  it('clearDraft убирает запись', () => {
    const store = memoryStorage();
    const key = draftKey({ scope: 'global' });
    saveDraft(store, key, createDraft({ scope: 'global' }));
    expect(store.size()).toBe(1);
    clearDraft(store, key);
    expect(store.size()).toBe(0);
    expect(loadDraft(store, key)).toBeNull();
  });

  it('сбой хранилища не роняет сохранение и разбор', () => {
    const broken: WizardDraftStorage = {
      getItem: () => { throw new Error('нет доступа'); },
      setItem: () => { throw new Error('квота'); },
      removeItem: () => { throw new Error('нет доступа'); },
    };
    expect(saveDraft(broken, 'k', createDraft({ scope: 'global' }))).toBe(false);
    expect(loadDraft(broken, 'k')).toBeNull();
    expect(() => clearDraft(broken, 'k')).not.toThrow();
  });
});

describe('draft — разбор чужих и повреждённых данных', () => {
  it('повреждённый JSON — null', () => {
    expect(parseDraft('{не json')).toBeNull();
    expect(parseDraft('')).toBeNull();
    expect(parseDraft(null)).toBeNull();
  });

  it('чужая версия схемы — null', () => {
    const d = createDraft({ scope: 'global' });
    expect(parseDraft(JSON.stringify({ ...d, v: WIZARD_DRAFT_VERSION + 1 }))).toBeNull();
    expect(parseDraft(JSON.stringify({ ...d, v: undefined }))).toBeNull();
  });

  it('недопустимый шаг, способ или зона — null', () => {
    const d = createDraft({ scope: 'global' });
    expect(parseDraft(JSON.stringify({ ...d, step: 0 }))).toBeNull();
    expect(parseDraft(JSON.stringify({ ...d, step: 10 }))).toBeNull();
    expect(parseDraft(JSON.stringify({ ...d, step: 2.5 }))).toBeNull();
    expect(parseDraft(JSON.stringify({ ...d, method: 'магия' }))).toBeNull();
    expect(parseDraft(JSON.stringify({ ...d, scope: 'луна' }))).toBeNull();
  });

  it('недостающие поля добираются значениями по умолчанию', () => {
    const d = createDraft({ scope: 'global' });
    const parsed = parseDraft(JSON.stringify({ ...d, fields: { name: 'Только имя', access: 'чужое', tools: [1, 'tasks'] } }));
    expect(parsed).not.toBeNull();
    expect(parsed!.fields.name).toBe('Только имя');
    expect(parsed!.fields.access).toBe('full');
    expect(parsed!.fields.tools).toEqual(['tasks']);
    expect(parsed!.fields.memoryEnabled).toBe(true);
  });

  it('normalizeFields не падает на мусоре вместо объекта', () => {
    expect(normalizeFields(null).name).toBe('');
    expect(normalizeFields('строка').specialty).toBe('none');
    expect(normalizeFields(42).access).toBe('full');
  });
});

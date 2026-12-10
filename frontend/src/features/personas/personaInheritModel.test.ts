import { describe, expect, it } from 'vitest';
import {
  TIER_KEYS,
  type AccessGroup,
  type TierCell,
  type TierKey,
  accessDiff,
  accessMode,
  ownTierCount,
  toInherited,
  toggleToolKey,
  wizardAccessFields,
  toOwn,
  tierCellView,
} from './personaInheritModel';

// Данные — те же формы, что приносит сервер: персона «как у специальности» уже
// содержит подставленный Hydrate'ом шаблон в полях (A1a), шаблон специальности —
// AccessGroup из каталога (features/specialties/api.ts).

describe('accessMode — режим группы по флагу', () => {
  it('inheritsAccess=true → «как у специальности»', () => {
    expect(accessMode({ inheritsAccess: true })).toBe('inherited');
  });
  it('inheritsAccess=false → «своё»', () => {
    expect(accessMode({ inheritsAccess: false })).toBe('own');
  });
  // Старый бэк флага не шлёт; его поведение — «права — поля самой персоны».
  it('поля нет (старый бэк) → «своё»', () => {
    expect(accessMode({})).toBe('own');
  });
});

describe('toOwn — «своё» из текущих эффективных значений', () => {
  // Шаблон темы из каталога специальностей (SpecialtyCatalogEntry.template).
  const TOPIC: AccessGroup = { access: 'custom', tools: null, disallowedTools: ['WebSearch'] };

  it('копирует effective группы: access/tools/disallowedTools и флаг false', () => {
    const persona: AccessGroup = { access: 'readOnly', tools: ['tasks'], disallowedTools: null };
    expect(toOwn(persona, TOPIC)).toEqual({
      access: 'custom', tools: null, disallowedTools: ['WebSearch'], inheritsAccess: false,
    });
  });

  // Персона «как у специальности»: сервер уже подставил шаблон в её поля —
  // она сама и есть источник эффективных значений, отдельный шаблон не нужен.
  it('без отдельного шаблона копирует поля персоны (уже эффективные с сервера)', () => {
    const hydrated: AccessGroup = { access: 'readOnly', tools: ['tasks'], disallowedTools: null };
    expect(toOwn(hydrated)).toEqual({
      access: 'readOnly', tools: ['tasks'], disallowedTools: null, inheritsAccess: false,
    });
  });

  // Та же читка «отсутствующего», что у подстановки бэка: нет access → full,
  // отсутствие списков → без ограничений. Иначе «своё» записало бы null туда,
  // где человеку показан full.
  it('отсутствующие поля материализуются дефолтами бэка', () => {
    expect(toOwn({}, {})).toEqual({
      access: 'full', tools: null, disallowedTools: null, inheritsAccess: false,
    });
  });

  it('массивы — копии: запись не делит один массив с прочитанной персоной', () => {
    const source: AccessGroup = { access: 'custom', tools: ['tasks'], disallowedTools: ['WebSearch'] };
    const own = toOwn(source);
    own.tools!.push('Notes');
    own.disallowedTools!.push('Bash');
    expect(source.tools).toEqual(['tasks']);
    expect(source.disallowedTools).toEqual(['WebSearch']);
  });
});

describe('toInherited — возврат «как у специальности»', () => {
  it('фрагмент записи — только флаг true, override не кладётся', () => {
    expect(toInherited()).toEqual({ inheritsAccess: true });
  });

  // Пара обратных: то, что поставил toOwn, тоInherited снимает — режим читается
  // по фрагменту записи так, как его прочитает бэк на следующей выдаче.
  it('после возврата режим читается «как у специальности»', () => {
    const own = toOwn({ access: 'full' }, { access: 'readOnly', tools: null, disallowedTools: null });
    expect(accessMode(own)).toBe('own');
    expect(accessMode(toInherited())).toBe('inherited');
  });
});

describe('tierCellView — ячейка матрицы: своё / унаследованное', () => {
  const TOPIC_MATRIX: TierCell = {
    tierStrong: 'preset:topic-strong', tierMedium: 'model-m', tierWeak: 'local',
  };
  // У матрицы специальности effort-ячеек нет — усилие пусто везде
  const NO_EFFORT = { value: null, inherited: false };

  it('своя ячейка персоны — своё (inherited=false)', () => {
    expect(tierCellView({ tierStrong: 'my-model' }, TOPIC_MATRIX, 'tierStrong'))
      .toEqual({ value: 'my-model', inherited: false, effort: NO_EFFORT });
  });

  // Пустая ячейка — null и '' и отсутствие поля: все три форма — «своего нет».
  it('пустая ячейка показывает значение специальности как унаследованное', () => {
    expect(tierCellView({ tierStrong: null }, TOPIC_MATRIX, 'tierStrong'))
      .toEqual({ value: 'preset:topic-strong', inherited: true, effort: NO_EFFORT });
    expect(tierCellView({ tierMedium: '' }, TOPIC_MATRIX, 'tierMedium'))
      .toEqual({ value: 'model-m', inherited: true, effort: NO_EFFORT });
    expect(tierCellView({}, TOPIC_MATRIX, 'tierWeak'))
      .toEqual({ value: 'local', inherited: true, effort: NO_EFFORT });
  });

  it('у специальности значения нет — пусто и не «унаследованное»', () => {
    expect(tierCellView({ tierStrong: null }, null, 'tierStrong'))
      .toEqual({ value: null, inherited: false, effort: NO_EFFORT });
  });

  // Каждый уровень независим (как резолв бэка по узкой матрице): унаследованный
  // strong не делает остальные ячейки своими.
  it('каждый уровень резолвится независимо', () => {
    const expected: Record<TierKey, string> = {
      tierStrong: 'preset:topic-strong', tierMedium: 'model-m', tierWeak: 'local',
    };
    for (const tier of TIER_KEYS) {
      expect(tierCellView({}, TOPIC_MATRIX, tier)).toEqual({ value: expected[tier], inherited: true, effort: NO_EFFORT });
    }
  });
});

describe('наследование усилия ячейки — своё / от специальности / пусто', () => {
  // Запись специальности с effort-ячейками (пара «модель + усилие»)
  const SPEC: TierCell = {
    tierStrong: 'model-s', tierMedium: 'model-m', tierWeak: null,
    effortStrong: 'high', effortMedium: 'medium', effortWeak: null,
  };

  it('своё усилие персоны — своё (inherited=false)', () => {
    expect(tierCellView({ effortMedium: 'low' }, SPEC, 'tierMedium').effort)
      .toEqual({ value: 'low', inherited: false });
  });

  it('пустая ячейка персоны берёт усилие специальности как унаследованное', () => {
    expect(tierCellView({ tierMedium: '' }, SPEC, 'tierMedium').effort)
      .toEqual({ value: 'medium', inherited: true });
    expect(tierCellView({}, SPEC, 'tierStrong').effort)
      .toEqual({ value: 'high', inherited: true });
  });

  it('пусто и у персоны, и у специальности — value null, не «унаследованное»', () => {
    expect(tierCellView({ tierWeak: null }, SPEC, 'tierWeak').effort)
      .toEqual({ value: null, inherited: false });
    expect(tierCellView({}, null, 'tierStrong').effort)
      .toEqual({ value: null, inherited: false });
  });

  // Модель и усилие — независимые состояния ячейки: у персоны своя модель,
  // а усилие — от специальности.
  it('модель своя + усилие от специальности резолвятся независимо', () => {
    expect(tierCellView({ tierMedium: 'my-model', effortMedium: null }, SPEC, 'tierMedium'))
      .toEqual({ value: 'my-model', inherited: false, effort: { value: 'medium', inherited: true } });
  });

  // Каждый уровень независим и по усилию: унаследованный strong не делает medium своим.
  it('усилие каждого уровня резолвится независимо', () => {
    const expected: Record<TierKey, { value: string | null; inherited: boolean }> = {
      tierStrong: { value: 'high', inherited: true },
      tierMedium: { value: 'medium', inherited: true },
      tierWeak: { value: null, inherited: false },
    };
    for (const tier of TIER_KEYS) {
      expect(tierCellView({}, SPEC, tier).effort).toEqual(expected[tier]);
    }
  });
});

describe('ownTierCount — ячейка своя, если задана модель ИЛИ усилие', () => {
  it('считает ячейку своей по усилию без модели', () => {
    expect(ownTierCount({ effortStrong: 'high' })).toBe(1);
    expect(ownTierCount({ tierStrong: 'a', effortStrong: 'high' })).toBe(1);
    expect(ownTierCount({ tierStrong: 'a', tierMedium: '', effortWeak: 'low' })).toBe(2);
  });
});

describe('accessDiff — отличия своих прав от специальности', () => {
  const tpl: AccessGroup = { access: 'custom', tools: ['tasks', 'notes', 'web'], disallowedTools: ['Edit'] };

  it('совпадение — ноль отличий', () => {
    expect(accessDiff(tpl, tpl).count).toBe(0);
  });
  it('считает профиль, возможности и запреты по отдельности', () => {
    const d = accessDiff({ access: 'custom', tools: ['tasks', 'notes'], disallowedTools: ['Bash'] }, tpl);
    expect(d.tools).toEqual(['web']);
    expect(d.extraDisallowed).toEqual(['Bash']);
    expect(d.missingDisallowed).toEqual(['Edit']);
    expect(d.access).toBe(false);
    expect(d.count).toBe(3);
  });
  it('запреты вне профиля «Свой» не сравниваются; null у tools = все', () => {
    const d = accessDiff({ access: 'readOnly', tools: null, disallowedTools: ['Bash'] }, { access: 'readOnly' });
    expect(d).toMatchObject({ access: false, tools: [], extraDisallowed: [], count: 0 });
  });
});

describe('toggleToolKey — чекбокс возможности меняет tools', () => {
  it('включение добавляет ключ без дублей, выключение убирает', () => {
    expect(toggleToolKey(['tasks'], 'web', true)).toEqual(['tasks', 'web']);
    expect(toggleToolKey(['tasks', 'web'], 'web', true)).toEqual(['tasks', 'web']);
    expect(toggleToolKey(['tasks', 'web'], 'web', false)).toEqual(['tasks']);
  });
});

describe('wizardAccessFields — права в теле мастера', () => {
  const own = { tools: ['Read'], access: 'custom' as const, disallowedTools: ['WebSearch'] };

  it('«С нуля» + специальность без ручных правок → inheritsAccess=true, права не скопированы', () => {
    const r = wizardAccessFields('analyst', false, own);
    expect(r).toEqual({ inheritsAccess: true });
    expect(r).not.toHaveProperty('access');
    expect(r).not.toHaveProperty('tools');
    expect(r).not.toHaveProperty('disallowedTools');
  });

  it('без специальности → копия значений формы, inheritsAccess=false', () => {
    expect(wizardAccessFields('none', false, own)).toEqual({ inheritsAccess: false, ...own });
  });

  it('специальность, но права правили руками («своё») → копия доступна', () => {
    expect(wizardAccessFields('analyst', true, own)).toEqual({ inheritsAccess: false, ...own });
  });
});

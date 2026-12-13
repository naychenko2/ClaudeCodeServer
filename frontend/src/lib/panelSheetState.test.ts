import { describe, it, expect, beforeEach } from 'vitest';
import {
  getPanelSheet, setPanelSheet, clearPanelSheet,
  getPersonalPanelSheet, setPersonalPanelSheet, clearPersonalPanelSheet,
  __test,
} from './panelSheetState';

describe('panelSheetState', () => {
  beforeEach(() => {
    __test.store.clear();
  });

  it('два проекта не делят шторку', () => {
    setPanelSheet('p1', { panel: 'tasks', height: 'half', folder: 'docs/' });
    setPanelSheet('p2', { panel: 'changes', height: 'full', folder: null });
    expect(getPanelSheet('p1')).toEqual({ panel: 'tasks', height: 'half', folder: 'docs/', sessionId: null });
    expect(getPanelSheet('p2')).toEqual({ panel: 'changes', height: 'full', folder: null, sessionId: null });
    setPanelSheet('p1', { height: 'full' });
    expect(getPanelSheet('p1').height).toBe('full');
    expect(getPanelSheet('p2').panel).toBe('changes');
  });

  it('возврат в ту же панель, высоту и папку', () => {
    setPanelSheet('p1', { panel: 'tasks', height: 'half', folder: 'src/' });
    expect(getPanelSheet('p1')).toEqual({ panel: 'tasks', height: 'half', folder: 'src/', sessionId: null });
  });

  it('битое состояние: шторка на «Файлах», исключений нет', () => {
    // Ключ области M2-S0: «project:{id}» — записи прежнего формата (голый ключ)
    // больше не читаются как проектные: это чужая запись, дефолт
    __test.store.set('project:pX', { panel: {}, height: 'tall', folder: 42 } as never);
    expect(getPanelSheet('pX')).toEqual({ panel: 'files', height: 'full', folder: null, sessionId: null });
  });

  it('битый projectId: исключений нет, запись не создаётся', () => {
    expect(() => setPanelSheet(null as unknown as string, { panel: 'tasks' })).not.toThrow();
    expect(__test.store.size).toBe(0);
  });

  it('clearPanelSheet стирает проект', () => {
    setPanelSheet('p1', { panel: 'tasks' });
    clearPanelSheet('p1');
    expect(getPanelSheet('p1')).toEqual({ panel: 'files', height: 'full', folder: null, sessionId: null });
  });

  // M2-S0 (K4): ключ области — «project:{id}» или «personal». Личная запись не
  // перетирает проектную и наоборот; проверка актуальности сессионной панели —
  // на стороне вызывающего (resolveSheetPanel), стор хранит sessionId как есть.
  it('личная область: ключ personal, проектные записи не трогает', () => {
    setPanelSheet('p1', { panel: 'tasks', height: 'half' });
    setPersonalPanelSheet({ panel: 'files', height: 'full' });
    expect(getPersonalPanelSheet()).toEqual({ panel: 'files', height: 'full', folder: null, sessionId: null });
    expect(getPanelSheet('p1')).toEqual({ panel: 'tasks', height: 'half', folder: null, sessionId: null });
    // Записи в сторе две и лежат под ключами областей
    expect(__test.store.has('personal')).toBe(true);
    expect(__test.store.has('project:p1')).toBe(true);
    clearPersonalPanelSheet();
    expect(__test.store.has('personal')).toBe(false);
    expect(__test.store.has('project:p1')).toBe(true);
  });

  it('сессионная панель хранит чат: запись с sessionId читается обратно', () => {
    setPanelSheet('p1', { panel: 'chatContext', sessionId: 'chatA' });
    expect(getPanelSheet('p1')).toEqual({ panel: 'chatContext', height: 'full', folder: null, sessionId: 'chatA' });
    // Битый sessionId (число) нормализуется в null — чужую сессию не держим
    __test.store.set('project:p2', { panel: 'chatContext', height: 'full', folder: null, sessionId: 42 } as never);
    expect(getPanelSheet('p2').sessionId).toBe(null);
  });
});
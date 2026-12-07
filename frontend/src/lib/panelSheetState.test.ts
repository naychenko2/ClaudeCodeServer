import { describe, it, expect, beforeEach } from 'vitest';
import { getPanelSheet, setPanelSheet, clearPanelSheet, __test } from './panelSheetState';

describe('panelSheetState', () => {
  beforeEach(() => {
    __test.store.clear();
  });

  it('два проекта не делят шторку', () => {
    setPanelSheet('p1', { panel: 'tasks', height: 'half', folder: 'docs/' });
    setPanelSheet('p2', { panel: 'changes', height: 'full', folder: null });
    expect(getPanelSheet('p1')).toEqual({ panel: 'tasks', height: 'half', folder: 'docs/' });
    expect(getPanelSheet('p2')).toEqual({ panel: 'changes', height: 'full', folder: null });
    setPanelSheet('p1', { height: 'full' });
    expect(getPanelSheet('p1').height).toBe('full');
    expect(getPanelSheet('p2').panel).toBe('changes');
  });

  it('возврат в ту же панель, высоту и папку', () => {
    setPanelSheet('p1', { panel: 'tasks', height: 'half', folder: 'src/' });
    expect(getPanelSheet('p1')).toEqual({ panel: 'tasks', height: 'half', folder: 'src/' });
  });

  it('битое состояние: шторка на «Файлах», исключений нет', () => {
    __test.store.set('pX', { panel: {}, height: 'tall', folder: 42 } as never);
    expect(getPanelSheet('pX')).toEqual({ panel: 'files', height: 'full', folder: null });
  });

  it('битый projectId: исключений нет, запись не создаётся', () => {
    expect(() => setPanelSheet(null as unknown as string, { panel: 'tasks' })).not.toThrow();
    expect(__test.store.size).toBe(0);
  });

  it('clearPanelSheet стирает проект', () => {
    setPanelSheet('p1', { panel: 'tasks' });
    clearPanelSheet('p1');
    expect(getPanelSheet('p1')).toEqual({ panel: 'files', height: 'full', folder: null });
  });
});

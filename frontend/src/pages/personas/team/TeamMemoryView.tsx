// Вкладка «Память» студии команды: та же общая память проекта, что в командном
// центре. Панель памяти не переписана — это тонкий адаптер над TeamMemoryPanel
// с загрузкой и мутациями через действующее API проектов.
import { useCallback, useEffect, useState } from 'react';
import type { Project, TeamMemoryEntry, TeamMemoryType } from '../../../types';
import { api } from '../../../lib/api';
import { showToast } from '../../../lib/toast';
import { onMessage } from '../../../lib/signalr';
import { C, FONT, FS } from '../../../lib/design';
import { TeamMemoryPanel } from '../../../features/personas/TeamMemoryPanel';
import { Hint } from '../shell/parts';

export function TeamMemoryView({ project, stripe }: { project: Project; stripe: string }) {
  const [mem, setMem] = useState<TeamMemoryEntry[] | null>(null);

  const reload = useCallback(async () => {
    try { setMem(await api.projects.teamMemory(project.id)); }
    catch { setMem([]); }
  }, [project.id]);

  useEffect(() => { void reload(); }, [reload]);

  // Общая память меняется и другими устройствами/персонами — слушаем тот же broadcast.
  useEffect(() => onMessage(msg => {
    if (msg.type === 'team_memory_changed') void reload();
  }), [reload]);

  const add = async (text: string, type: TeamMemoryType) => {
    const entry = await api.projects.addTeamMemory(project.id, text, type);
    setMem(prev => [entry, ...(prev ?? [])]);
  };
  const update = async (id: string, text: string) => {
    const updated = await api.projects.updateTeamMemory(project.id, id, text);
    setMem(prev => (prev ?? []).map(m => (m.id === id ? updated : m)));
  };
  const remove = async (id: string) => {
    try {
      await api.projects.removeTeamMemory(project.id, id);
      setMem(prev => (prev ?? []).filter(m => m.id !== id));
    } catch {
      showToast('Память команды', 'Не удалось удалить запись.');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <h2 style={{ margin: 0, fontFamily: FONT.serif, fontSize: FS.h2, fontWeight: 600, color: C.textHeading }}>
        Память команды
      </h2>
      <Hint>Общие факты и договорённости проекта: их вспоминают все персоны команды в каждом ходе.</Hint>
      <TeamMemoryPanel mem={mem} onAdd={add} onUpdate={update} onRemove={remove} stripe={stripe} />
    </div>
  );
}

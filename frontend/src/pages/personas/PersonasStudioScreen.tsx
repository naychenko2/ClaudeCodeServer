// Раздел хаба «Персоны» (#/personas): студия персон (pages/personas) под шапкой
// хаба — вместо старого PersonasPage. Действующие адреса и каналы диплинков
// сохранены (вехи интеграции, задача cac65e3b):
// • #/personas/{id}[/automation] — прямой заход по адресу (parseHash при монтировании);
// • cc_pending_persona_id + событие cc-open-persona — навигация изнутри приложения
//   (бэйдж автоматизации в чате, App.openNotificationUrl), когда раздел уже смонтирован;
// • cc_pending_persona_create — хинт «Новая персона» с дэшборда «Домой»: студия
//   открывает мастер создания (новый мастер из pages/personas/wizard);
// • popstate — «назад/вперёд» браузера восстанавливает выбранную персону из снимка.
// Снимок personaView ('automation') в студии не потребляется: у визитки студии
// отдельного вида проактивности нет, диплинк открывает саму персону.
import { useCallback, useEffect, useState } from 'react';
import type { AuthState, Persona, Project } from '../../types';
import type { HubTabValue } from '../../components/HubTabs';
import { HubHeader } from '../../components/HubHeader';
import { PageCanvas } from '../../components/ui/PageCanvas';
import { navPush, parseHash, type NavSnapshot } from '../../lib/nav';
import { PersonasStudio } from './index';

export function PersonasStudioScreen({ auth, onLogout, onHubTab, project = null }: {
  auth: AuthState;
  onLogout: () => void;
  onHubTab: (t: HubTabValue) => void;
  project?: Project | null;
}) {
  // Выбранная персона и хинт создания — только для инициализации студии:
  // смена любого из них перемонтирует студию по key, и она поднимает состояние
  // с нуля (данные персон кешируются в lib/personas, повторной загрузки нет).
  const [personaId, setPersonaId] = useState<string | null>(null);
  const [createScope, setCreateScope] = useState<Persona['scope'] | null>(null);

  // Потребление каналов: сначала хинт создания, затем id персоны (pending-канал
  // или адрес), затем адрес при прямом заходе. Порядок как у старого раздела.
  const consume = useCallback(() => {
    if (sessionStorage.getItem('cc_pending_persona_create')) {
      sessionStorage.removeItem('cc_pending_persona_create');
      setCreateScope('global');
      setPersonaId(null);
      return;
    }
    const pending = sessionStorage.getItem('cc_pending_persona_id');
    if (pending) {
      sessionStorage.removeItem('cc_pending_persona_id');
      // Вкладка (automation) в студии не отдельным экраном — хинт гасится вместе с id
      sessionStorage.removeItem('cc_pending_persona_view');
      setCreateScope(null);
      setPersonaId(pending);
      // Адрес обновляется на выбранную персону — тот же шаг, что делал старый раздел
      navPush({ screen: 'personas', persona: pending });
      return;
    }
    const t = parseHash();
    if (t?.screen === 'personas' && t.personaId) {
      setCreateScope(null);
      setPersonaId(t.personaId);
    }
  }, []);

  useEffect(() => {
    consume();
    // Раздел уже смонтирован, hash просто переключился на «#/personas» без id —
    // id приехал pending-каналом, будим потребление событием
    const onEvent = () => { consume(); };
    window.addEventListener('cc-open-persona', onEvent);
    return () => window.removeEventListener('cc-open-persona', onEvent);
  }, [consume]);

  // «Назад/вперёд» браузера внутри раздела: выбор персоны из снимка истории
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const s = e.state as NavSnapshot | null;
      if (s?.screen !== 'personas') return;
      setCreateScope(null);
      setPersonaId(s.persona ?? null);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  return (
    <PageCanvas style={{ height: '100%' }} project={project ?? undefined}>
      <HubHeader value="personas" onTab={onHubTab} auth={auth} onLogout={onLogout} />
      <PersonasStudio
        key={`${personaId ?? ''}|${createScope ?? ''}`}
        embedded
        project={project}
        initialPersonaId={personaId}
        initialCreate={createScope}
      />
    </PageCanvas>
  );
}
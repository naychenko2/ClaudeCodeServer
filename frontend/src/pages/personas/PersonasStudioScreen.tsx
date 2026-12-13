// Раздел хаба «Персоны» (#/personas): студия персон (pages/personas) под шапкой
// хаба — вместо старого PersonasPage. Действующие адреса и каналы диплинков
// сохранены (вехи интеграции, задача cac65e3b):
// • #/personas/{id}[/automation] — прямой заход по адресу (parseHash при монтировании);
// • cc_pending_persona_id + событие cc-open-persona — навигация изнутри приложения
//   (бэйдж автоматизации в чате, App.openNotificationUrl), когда раздел уже смонтирован;
// • cc_pending_persona_create — хинт «Новая персона» с дэшборда «Домой»: студия
//   открывает мастер создания (новый мастер из pages/personas/wizard);
// • popstate — «назад/вперёд» браузера восстанавливает выбранную персону из снимка.
// Снимок personaView ('automation') потребляется на всех трёх путях: студия
// открывает в визитке вкладку «Проактивность» (вкладки — tabs/PersonaStudioTabs).
// Выбор из каналов (бэйдж, popstate) применяется ВСЕГДА, даже когда id персоны
// совпадает с текущим: экран поднимает штамп selectStamp, студия перечитывает
// выбор (вердикт 072bcdb3, п.4).
import { useCallback, useEffect, useState } from 'react';
import type { AuthState, Persona, Project } from '../../types';
import type { HubTabValue } from '../../components/HubTabs';
import { HubHeader } from '../../components/HubHeader';
import { PageCanvas } from '../../components/ui/PageCanvas';
import { navPush, navReplace, parseHash, type NavSnapshot } from '../../lib/nav';
import { PersonasStudio } from './index';

export function PersonasStudioScreen({ auth, onLogout, onHubTab, project = null }: {
  auth: AuthState;
  onLogout: () => void;
  onHubTab: (t: HubTabValue) => void;
  project?: Project | null;
}) {
  // Выбранная персона и хинт создания — для инициализации студии: смена любого
  // из них перемонтирует студию по key, и она поднимает состояние с нуля (данные
  // персон кешируются в lib/personas, повторной загрузки нет). Смена-view при том же
  // id не перемонтирует — её несёт штамп selectStamp (ниже).
  const [personaId, setPersonaId] = useState<string | null>(null);
  const [personaView, setPersonaView] = useState<'automation' | null>(null);
  const [createScope, setCreateScope] = useState<Persona['scope'] | null>(null);
  // Штамп команд выбора: растёт при каждом потреблении канала/popstate — студия
  // применяет выбор всегда, даже когда id не сменился (вердикт 072bcdb3, п.4)
  const [selectStamp, setSelectStamp] = useState(0);

  // Потребление каналов: сначала хинт создания, затем id персоны (pending-канал
  // или адрес), затем адрес при прямом заходе. Порядок как у старого раздела.
  const consume = useCallback(() => {
    if (sessionStorage.getItem('cc_pending_persona_create')) {
      sessionStorage.removeItem('cc_pending_persona_create');
      setCreateScope('global');
      setPersonaId(null);
      setPersonaView(null);
      return;
    }
    const pending = sessionStorage.getItem('cc_pending_persona_id');
    if (pending) {
      sessionStorage.removeItem('cc_pending_persona_id');
      // Вкладка студии (automation) едет вместе с id — откроется в студией
      const view = sessionStorage.getItem('cc_pending_persona_view');
      sessionStorage.removeItem('cc_pending_persona_view');
      setCreateScope(null);
      setPersonaId(pending);
      setPersonaView(view === 'automation' ? 'automation' : null);
      // Выбор применяется всегда: id, равный текущему, не отменяет команду
      setSelectStamp(s => s + 1);
      // Адрес обновляется на выбранную персону (и вкладку) — тот же шаг, что делал
      // старый раздел
      navPush(view === 'automation'
        ? { screen: 'personas', persona: pending, personaView: 'automation' }
        : { screen: 'personas', persona: pending });
      return;
    }
    const t = parseHash();
    if (t?.screen === 'personas' && t.personaId) {
      setCreateScope(null);
      setPersonaId(t.personaId);
      setPersonaView(t.personaView === 'automation' ? 'automation' : null);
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
      setPersonaView(s.personaView === 'automation' ? 'automation' : null);
      // Снимок — команда выбора: применяется всегда, даже при том же id
      setSelectStamp(x => x + 1);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // «Специальности» — свой раздел хаба (#/specialties): реальный переключает
  // хост (onHubTab → switchHubTab), студия через navPush адрес бы лишь переписала
  // (вердикт 072bcdb3, п.1). Ключ роли ложится В ТУ ЖЕ запись истории, что и
  // переход раздела: при выбранной персоне switchHubTab пушит корневой адрес,
  // под-адрес его перезаписывает — уровень истории один, и одно «Назад» шагает
  // к источнику (визитке персоны), а не в промежуточный каталог
  // (вердикт 2b2205d7, п.2). SpecialtiesStudioScreen читает ключ при монтировании
  // (parseHash → specialty).
  const openSpecialtiesSection = useCallback((key?: string | null) => {
    onHubTab('specialties');
    if (key) navReplace({ screen: 'specialties', specialty: key });
  }, [onHubTab]);

  return (
    <PageCanvas style={{ height: '100%' }} project={project ?? undefined}>
      <HubHeader value="personas" onTab={onHubTab} auth={auth} onLogout={onLogout} />
      <PersonasStudio
        key={`${personaId ?? ''}|${createScope ?? ''}`}
        embedded
        project={project}
        initialPersonaId={personaId}
        initialCreate={createScope}
        initialSection={personaView}
        selectStamp={selectStamp}
        onOpenSpecialties={openSpecialtiesSection}
      />
    </PageCanvas>
  );
}
// Экран «Модули» (хаб Г, screens-hub.md): список внешних модулей платформы с
// per-user тумблерами видимости (ModulesList — ModuleHost.tsx). Вход — из «Ещё»
// (группа «Рабочее место») и диплинк #/modules; без строки в GROUPS экран был
// недостижим, а тумблеры — невидимы (Х8д, вердикт R-Х8 п.2).
import type { AuthState } from '../types';
import { SP } from '../lib/design';
import { useIsMobile } from '../lib/breakpoints';
import { useModules } from '../lib/modules';
import { PageCanvas } from '../components/ui/PageCanvas';
import { HubHeader } from '../components/HubHeader';
import { MobileToolbarHeader } from '../components/Toolbar';
import { ModulesList } from '../components/modules/ModuleHost';
import type { HubTabValue } from '../components/hubTabsModel';

interface Props {
  auth: AuthState;
  onLogout: () => void;
  onHubTab: (t: HubTabValue) => void;
}

export function ModulesPage({ auth, onLogout, onHubTab }: Props) {
  const isMobile = useIsMobile();
  const modules = useModules();

  return (
    <PageCanvas>
      {isMobile
        ? <MobileToolbarHeader title="Модули" onBack={() => onHubTab('more')} backLabel="Назад в «Ещё»" />
        : <HubHeader value="modules" onTab={onHubTab} auth={auth} onLogout={onLogout} />}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: SP.lg }}>
        <ModulesList modules={modules} />
      </div>
    </PageCanvas>
  );
}

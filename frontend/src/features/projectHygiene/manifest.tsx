// Манифест фичы «Гигиена проектов». Статическая фича (core): бэковой подсистемы
// с тумблером у неё нет — доступность решает isAvailable: панель и пункт рельса
// видны ТОЛЬКО админу (ручки S4 под [Authorize(Roles="admin")], не-админу входа
// нет вовсе — разрез §5, решение по карточке S5).
//
// Точка рельса (решение Андрея, 07.12): геттер indicator читает последний снимок
// S4 из модульного стора ВНЕ React (образец — «Ферма»: standDot/standHint в
// features/localModel/format.ts). Живой скан геттер не запускает: нет снимка —
// нет точки. Красная важнее янтарной: свободное место ниже порога хуже
// накопившегося объёма кандидатов.

import { HardDrive } from 'lucide-react';
import { lazy, Suspense } from 'react';
import type {
  SubsystemManifest, WorkspacePanelDefApi, WorkspacePanelDefCtx,
} from '../../lib/subsystems/registryCore';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { getMeSnapshot } from '../../lib/defaultPersona';
import { hygieneDot, hygieneHint } from './format';
import { getHygieneSnapshot } from './useHygieneSnapshot';

// Ленивая панель: чанк грузится при первом открытии. Хост (S10): в колонке
// рельса — тело без острова (его рисует PanelShell зоны), на ширине 360 —
// полноэкранная оболочка Modal.
const HygienePanelHost = lazy(() => import('./HygienePanel').then(m => ({ default: m.HygienePanelHost })));

// Ключ панели в каталоге (panelCatalog)
export const HYGIENE_PANEL = 'hygiene';

// Админ ли текущий пользователь: роль из стора /me (тот же источник, что у гейтов
// раздела «Персоны»). До загрузки /me роль пуста — пункта нет.
function isAdmin(): boolean {
  return getMeSnapshot().role === 'admin';
}

export const manifest: SubsystemManifest = {
  key: 'projecthygiene',
  title: 'Гигиена диска',
  icon: <HardDrive size={18} strokeWidth={2} />,
  order: 97,
  noPill: true,
  core: true,
  slots: {
    // Панель правого рельса (S10): тело живёт в колонке зоны; полноэкранная
    // форма — только там, где рельса нет (хост сам решает по ctx.isMobile).
    'workspace-panel-def': [
      {
        name: HYGIENE_PANEL,
        render: (ctx: WorkspacePanelDefCtx) => (
          <Suspense fallback={null}><HygienePanelHost ctx={ctx} /></Suspense>
        ),
        action: {
          title: 'Гигиена',
          icon: <HardDrive size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />,
          // Только админ: не-админу ни значка, ни точки (состояние — админское)
          isAvailable: () => isAdmin(),
          // Точка состояния на значке рельса: тон и подсказка из последнего
          // снимка S4. Снимка нет (опрос ещё не ответил / не-админ) — точки нет.
          indicator: () => {
            if (!isAdmin()) return null;
            const data = getHygieneSnapshot();
            if (!data) return null;
            const dot = hygieneDot(data);
            if (!dot) return null;
            return { dot, hint: hygieneHint(data) ?? undefined };
          },
        } satisfies WorkspacePanelDefApi as unknown as Record<string, unknown>,
      },
    ],
  },
};
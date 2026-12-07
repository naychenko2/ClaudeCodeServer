import { ChevronRight } from 'lucide-react';
import type { AuthState } from '../types';
import { C, FONT, FS, SP, R } from '../lib/design';
import { useIsMobile } from '../lib/breakpoints';
import { isSubsystemEnabled } from '../lib/subsystems';
import { useModules } from '../lib/modules';
import { subsystemKeyOf, subsystemTabValue } from '../components/hubTabsModel';
import { PageCanvas } from '../components/ui/PageCanvas';
import { HubHeader } from '../components/HubHeader';
import { tabIcon } from '../components/HubTabs';
import type { HubTabValue } from '../components/hubTabsModel';
import { ICON_SIZE, ICON_STROKE } from '../components/ui/icons';

interface Props {
  auth: AuthState;
  onLogout: () => void;
  onHubTab: (t: HubTabValue) => void;
}

// Строка «Ещё» — кнопка 48: иконка, подпись, шеврон. tab — значение для switchHubTab.
interface MoreRow {
  key: string;
  label: string;
  tab: HubTabValue;
}

// Группы «Ещё» (screens-hub.md «Ещё · раздел»): «Каждый день» — главная, заметки,
// персоны; «Данные» — знания, расход, телеметрия; «Рабочее место» — стена, модули.
// Иконки и гейты — в компоненте (реестр подсистем и модули готовы к рендеру, порядок — из спеки).
const GROUPS: { title: string; rows: MoreRow[] }[] = [
  {
    title: 'Каждый день',
    rows: [
      { key: 'home', label: 'Главная', tab: 'home' },
      { key: 'notes', label: 'Заметки', tab: subsystemTabValue('notes') },
      { key: 'personas', label: 'Персоны', tab: 'personas' },
    ],
  },
  {
    title: 'Данные',
    rows: [
      { key: 'knowledge', label: 'Знания', tab: 'knowledge' },
      { key: 'spend', label: 'Расход', tab: subsystemTabValue('spend') },
      { key: 'telemetry', label: 'Телеметрия', tab: 'telemetry' },
    ],
  },
  {
    title: 'Рабочее место',
    rows: [
      { key: 'wall', label: 'Стена', tab: 'wall' },
    ],
  },
];

export function MorePage({ auth, onLogout, onHubTab }: Props) {
  const isMobile = useIsMobile();
  const isAdmin = auth.role === 'admin';
  const modules = useModules();

  // Гейт строки: выключенная подсистема (notes/spend) пропадает; Телеметрия —
  // админ-only; «Модули» — один пункт на КАЖДЫЙ активный внешний модуль (пропадает
  // вместе с группой, если модулей нет).
  const enabled = (row: MoreRow): boolean => {
    const key = subsystemKeyOf(row.tab);
    if (key === 'notes' || key === 'spend') return isSubsystemEnabled(key);
    if (row.key === 'telemetry') return isAdmin;
    return true;
  };
  const moduleRows: MoreRow[] = modules.map(m => ({
    key: `module-${m.id}`,
    label: m.displayName,
    tab: `module:${m.id}` as HubTabValue,
  }));

  return (
    <PageCanvas>
      <HubHeader value="more" onTab={onHubTab} auth={auth} onLogout={onLogout} />
      {!isMobile && (
        <div style={{ maxWidth: 640, margin: '0 auto', width: '100%', padding: '0 22px' }}>
          {/* На десктопе раздел «Ещё» существует только по диплинку #/more: */}
          {/* рисуем те же группы под шапкой — без дубля навигации хаба */}
          <Groups enabled={enabled} moduleRows={moduleRows} onHubTab={onHubTab} />
        </div>
      )}
      {isMobile && (
        <Groups enabled={enabled} moduleRows={moduleRows} onHubTab={onHubTab} />
      )}
    </PageCanvas>
  );
}

// Группы строк 48: подпись-капс группы + строки. Строка — кнопка min-height 48:
// иконка 16, подпись FS.md, шеврон справа; нажатие — C.bgSelected (макет .row 48).
function Groups({ enabled, moduleRows, onHubTab }: {
  enabled: (row: MoreRow) => boolean;
  moduleRows: MoreRow[];
  onHubTab: (t: HubTabValue) => void;
}) {
  return (
    <div style={{ padding: '18px 22px 24px', display: 'flex', flexDirection: 'column', gap: 22 }}>
      {GROUPS.map(g => {
        const rows = g.rows.filter(enabled);
        if (rows.length === 0 && g.title !== 'Рабочее место') return null;
        return (
          <section key={g.title}>
            <div style={{
              fontSize: FS.xxs, fontWeight: 700, color: C.textMuted,
              letterSpacing: '0.08em', textTransform: 'uppercase', fontFamily: FONT.sans,
              marginBottom: SP.xs,
            }}>{g.title}</div>
            <div style={{ background: C.bgCard, borderRadius: R.xl, border: `1px solid ${C.borderLight}`, overflow: 'hidden' }}>
              {rows.map(r => <Row key={r.key} row={r} onHubTab={onHubTab} />)}
              {g.title === 'Рабочее место' && moduleRows.length > 0 && (
                moduleRows.map(r => <Row key={r.key} row={r} onHubTab={onHubTab} />)
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}

// Строка 48: иконка 16 (tabIcon раздела), подпись FS.md, шеврон.
function Row({ row, onHubTab }: {
  row: MoreRow;
  onHubTab: (t: HubTabValue) => void;
}) {
  const icon = tabIcon(row.tab);
  return (
    <button
      type="button"
      onClick={() => onHubTab(row.tab)}
      style={{
        width: '100%', minHeight: 48, border: 'none', background: 'transparent', cursor: 'pointer',
        display: 'flex', alignItems: 'center', gap: SP.lg, padding: `0 ${SP.lg}px`, fontFamily: FONT.sans,
        fontSize: FS.md, color: C.textHeading, textAlign: 'left',
      }}
    >
      <span style={{ width: 20, display: 'inline-flex', justifyContent: 'center', color: C.textSecondary }}>
        {icon}
      </span>
      <span style={{ flex: 1, minWidth: 0 }}>{row.label}</span>
      <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} color={C.textMuted} />
    </button>
  );
}


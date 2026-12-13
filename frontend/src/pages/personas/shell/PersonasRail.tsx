// Левый остров студии: каталог персон области. Заголовок, поиск, переключатель
// «Глобальные/Все», пункт «Обзор»/«Командный центр» и строки персон. На мобиле
// внизу — вход в «Связанные экраны».
import type { ReactNode } from 'react';
import { Layers, Plus, Search, User, Users } from 'lucide-react';
import type { Persona, Project } from '../../../types';
import { C, FONT, FS, R, SP } from '../../../lib/design';
import { Button } from '../../../components/ui/Button';
import { IconField } from '../../../components/ui/Field';
import { PillSwitch } from '../../../components/ui/PillSwitch';
import { ICON_STROKE } from '../../../components/ui/icons';
import type { GlobalListMode, PersonaGroup, StudioArea } from './studioModel';
import { PersonaRow } from './PersonaRow';
import { LinkRow } from './parts';

export function PersonasRail({ area, project, groups, query, onQueryChange, mode, onModeChange,
  selectedId, homeActive, onOpenHome, onOpenPersona, onNew, canCreate, onRelated, numbers, isMobile }: {
  area: StudioArea;
  project: Project | null;
  groups: PersonaGroup[];
  query: string;
  onQueryChange: (v: string) => void;
  mode: GlobalListMode;
  onModeChange: (m: GlobalListMode) => void;
  selectedId: string | null;
  homeActive: boolean;
  onOpenHome: () => void;
  onOpenPersona: (p: Persona) => void;
  onNew: () => void;
  canCreate: boolean;
  onRelated: () => void;
  numbers: ReadonlyMap<string, number>;
  isMobile: boolean;
}) {
  const title = area === 'global' ? 'Мои персоны' : (project?.name ?? 'Команда');
  const empty = groups.every(g => g.personas.length === 0);
  return (
    <aside style={{
      display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0,
      background: C.bgPanel,
    }} aria-label="Каталог персон">
      <div style={{
        display: 'flex', flexDirection: 'column', gap: SP.sm,
        padding: SP.md, borderBottom: `1px solid ${C.borderLight}`,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm }}>
          <strong style={{
            fontFamily: FONT.sans, fontSize: FS.md, fontWeight: 600, color: C.textHeading,
            minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>{title}</strong>
          {canCreate && (
            <Button variant="ghost" size="xs" onClick={onNew} title="Новая персона"
              leftIcon={<Plus size={13} strokeWidth={ICON_STROKE} />} style={{ marginLeft: 'auto' }}>
              Создать
            </Button>
          )}
        </div>
        <IconField
          icon={<Search size={15} strokeWidth={ICON_STROKE} />}
          value={query}
          onChange={onQueryChange}
          placeholder="Роль, имя или адрес…"
          height={38}
          radius={R.lg}
          fontSize={FS.base}
          isMobile={isMobile}
        />
        {area === 'global' && (
          <PillSwitch<GlobalListMode>
            value={mode}
            options={[{ value: 'global', label: 'Глобальные' }, { value: 'all', label: 'Все' }]}
            onChange={onModeChange}
            fill
            isMobile={isMobile}
          />
        )}
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: SP.sm }}>
        <LinkRow
          icon={area === 'global' ? <User size={16} strokeWidth={ICON_STROKE} /> : <Users size={16} strokeWidth={ICON_STROKE} />}
          title={area === 'global' ? 'Обзор' : 'Командный центр'}
          hint={area === 'global' ? 'Ассистент и разговоры' : 'Состав, память и активность'}
          onOpen={onOpenHome}
          ariaCurrent={homeActive}
        />
        {empty ? (
          <div style={{ padding: `${SP.lg}px ${SP.sm}px`, display: 'flex', flexDirection: 'column', gap: SP.sm }}>
            <small style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.textSecondary }}>
              Никого не нашли.
            </small>
            {query.trim() !== '' && (
              <Button variant="ghost" size="xs" onClick={() => onQueryChange('')}>Очистить поиск</Button>
            )}
          </div>
        ) : groups.map(g => (
          <div key={g.key} style={{ marginTop: SP.sm }}>
            {g.title && (
              <div style={{
                padding: `${SP.xs}px ${SP.sm}px`, fontFamily: FONT.sans, fontSize: FS.xs,
                letterSpacing: '0.04em', textTransform: 'uppercase', color: C.textMuted,
              }}>{g.title}</div>
            )}
            {g.personas.map(p => (
              <PersonaRow
                key={p.id}
                persona={p}
                number={numbers.get(p.id)}
                current={p.id === selectedId}
                onOpen={() => onOpenPersona(p)}
              />
            ))}
          </div>
        ))}
      </div>

      {isMobile && (
        <div style={{ padding: SP.sm, borderTop: `1px solid ${C.borderLight}` }}>
          <RailAction icon={<Layers size={16} strokeWidth={ICON_STROKE} />} title="Связанные экраны" onOpen={onRelated} />
        </div>
      )}
    </aside>
  );
}

function RailAction({ icon, title, onOpen }: { icon: ReactNode; title: string; onOpen: () => void }) {
  return (
    <button type="button" onClick={onOpen} style={{
      display: 'flex', alignItems: 'center', gap: SP.sm, width: '100%',
      padding: `${SP.sm}px`, background: 'transparent', border: 'none', borderRadius: R.lg,
      cursor: 'pointer', fontFamily: FONT.sans, fontSize: FS.base, color: C.textSecondary,
    }}>
      {icon}
      <span>{title}</span>
    </button>
  );
}

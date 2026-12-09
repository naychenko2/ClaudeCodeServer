// Мобильный экран «Персоны · Специальности» (screens-hub.md, строки personas/specs):
// хаб персон и специальности — ОДИН экран с сегментами вместо двух разделов.
//
// Персоны: чипы области (Глобальные / Все), строки 72 (аватар 44, имя, роль),
// главная кнопка «+ Персона» 48 над таббаром; мастер создания — шагами в шторке
// (шторку открывает родитель, здесь только вызов onCreate).
// Специальности: SpecialtiesMobileList (покрытие строкой сверху, строки 48).
//
// Десктопная ветка (рельса панелей, хаб-витрина, студия) живёт в PersonasPage —
// этот компонент рисуется только при useIsMobile.

import { useState, type ReactNode } from 'react';
import { ChevronRight, Plus, Users } from 'lucide-react';
import type { Persona } from '../../types';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { Button, Chip, EmptyState, SegmentedControl } from '../../components/ui';
import { PersonaAvatar } from './PersonaAvatar';
import { SpecialtiesMobileList } from './SpecialtiesMobileList';
import type { PersonaListMode } from './PersonaList';

type Segment = 'personas' | 'specs';

export function PersonasMobile({ personas, listMode, onModeChange, onSelect, onCreate, onOpenRole, invite }: {
  personas: Persona[];
  // Чипы области: тот же переключатель, что у сайдбарного списка (глобальные / все)
  listMode: PersonaListMode;
  onModeChange: (m: PersonaListMode) => void;
  onSelect: (id: string) => void;
  onCreate: () => void;
  // Тап по специальности — в раздел #/specialties (визитка роли — волна 3)
  onOpenRole: (key: string) => void;
  // Карточка-приглашение «знакомство» (онбординг) — над списком, если показана
  invite?: ReactNode;
}) {
  const [segment, setSegment] = useState<Segment>('personas');

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: C.bgPanel }}>
      {/* Сегменты «Персоны · Специальности» — меняют вид на месте, стек не растут */}
      <div style={{ flex: 'none', padding: `${SP.sm}px ${SP.md}px` }}>
        <SegmentedControl<Segment>
          value={segment}
          onChange={setSegment}
          options={[
            { value: 'personas', label: 'Персоны' },
            { value: 'specs', label: 'Специальности' },
          ]}
          isMobile
        />
      </div>

      {segment === 'personas' ? (
        <>
          {invite}
          {/* Чипы области */}
          <div style={{ flex: 'none', display: 'flex', gap: SP.xs, padding: `0 ${SP.md}px ${SP.xs}px` }}>
            <Chip selected={listMode === 'global'} onClick={() => onModeChange('global')} isMobile>
              Глобальные
            </Chip>
            <Chip selected={listMode === 'all'} onClick={() => onModeChange('all')} isMobile>
              Все
            </Chip>
          </div>
          <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: `0 ${SP.sm}px` }}>
            {personas.length === 0 ? (
              <EmptyState
                icon={<Users size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />}
                title="Персон пока нет"
                subtitle="Персона — собеседник с ролью, характером и памятью. Начните с шаблона."
                action={<Button variant="primary" size="md" onClick={onCreate}>Новая персона</Button>}
                isMobile
              />
            ) : (
              personas.map(p => <PersonaRow key={p.id} persona={p} onSelect={onSelect} />)
            )}
          </div>
          {/* «+ Персона» 48 — единственная главная кнопка экрана, над таббаром */}
          <div style={{ flex: 'none', padding: SP.md }}>
            <Button
              variant="primary" size="lg" fullWidth
              leftIcon={<Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
              onClick={onCreate}
            >
              Персона
            </Button>
          </div>
        </>
      ) : (
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
          <SpecialtiesMobileList onOpenRole={onOpenRole} />
        </div>
      )}
    </div>
  );
}

// Строка 72 (screens-hub.md, personas): аватар 44, имя (главная), роль под ней,
// шеврон справа. Вся строка — одна цель.
function PersonaRow({ persona, onSelect }: { persona: Persona; onSelect: (id: string) => void }) {
  const role = persona.role?.trim();
  return (
    <button
      type="button"
      onClick={() => onSelect(persona.id)}
      aria-label={role ? `${persona.name} — ${role}` : persona.name}
      style={{
        width: '100%', minHeight: 72, boxSizing: 'border-box',
        display: 'flex', alignItems: 'center', gap: SP.md,
        padding: `${SP.sm}px ${SP.sm}px`, margin: `0 0 ${SP.xs}px`,
        border: 'none', borderRadius: R.xl, background: 'transparent',
        cursor: 'pointer', textAlign: 'left', fontFamily: FONT.sans,
      }}
    >
      <PersonaAvatar persona={persona} size={44} />
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{
          display: 'block', fontSize: FS.md, fontWeight: 600, color: C.textHeading,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>
          {persona.name}
        </span>
        {role && (
          <span style={{
            display: 'block', fontSize: FS.sm, color: C.textMuted, marginTop: 2,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>
            {role}
          </span>
        )}
      </span>
      <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.textMuted }} />
    </button>
  );
}
// Мобильный список специальностей (screens-hub.md, строка specs): покрытие одной
// строкой сверху вместо таблицы, специальности строками 48 со счётчиком персон
// или меткой «не закрыта». Живёт в двух местах: мобильная ветка раздела
// #/specialties (витрина вместо сетки карточек) и сегмент «Специальности» на
// мобильном экране персон — отсюда onOpenRole наружу.
//
// Данные те же, что у десктопной витрины: каталог ролей, глобальный слой настроек
// и список персон (счётчик — кто работает по роли).

import { useMemo } from 'react';
import { ChevronRight } from 'lucide-react';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { specialtyOf, useSpecialtyCatalog } from '../../lib/specialties';
import { useMe } from '../../lib/defaultPersona';
import { usePersonas } from '../../lib/personas';
import { RoleAvatar } from '../../components/specialties/RoleAvatar';
import { EmptyState } from '../../components/ui';
import { plural } from '../../lib/plural';
import { useSpecialtiesCoverage } from './useSpecialtiesCoverage';

export function SpecialtiesMobileList({ onOpenRole }: {
  // Тап по строке — в визитку роли; не задан — строки некликабельны (сегмент персон
  // без вложенного экрана)
  onOpenRole?: (key: string) => void;
}) {
  const me = useMe();
  const catalog = useSpecialtyCatalog();
  const personas = usePersonas();
  const coverage = useSpecialtiesCoverage(me.role === 'admin');

  // Каталог без служебной «none» — та же выборка, что у десктопной витрины
  const roles = useMemo(
    () => (catalog ?? [])
      .filter(e => e.key !== 'none')
      .sort((a, b) => a.label.localeCompare(b.label, 'ru')),
    [catalog]);

  // Сколько персон работает по каждой роли (специальность персоны = ключ роли)
  const countOf = useMemo(() => {
    const m = new Map<string, number>();
    for (const p of personas) {
      // Эффективный ключ: запись реестра (specialtyKey) сильнее встроенной specialty
      const k = specialtyOf(p);
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return m;
  }, [personas]);

  // Загрузка — скелеты той же формы (строки 48), шапка на месте
  if (catalog === null) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, padding: `${SP.md}px ${SP.md}px 0` }}>
        <div style={{ height: 40, borderRadius: R.lg, background: C.bgInset, opacity: 0.6 }} />
        {[0, 1, 2, 3, 4].map(i => (
          <div key={i} style={{ height: 48, borderRadius: R.xl, background: C.bgInset, opacity: 0.6 }} />
        ))}
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, padding: `${SP.md}px ${SP.md}px 0` }}>
      {/* Покрытие — одной строкой сверху (вместо таблицы/бейджа у заголовка) */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: SP.sm,
        background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.xl,
        padding: `${SP.sm}px ${SP.md}px`, fontFamily: FONT.sans,
      }}>
        <span style={{ fontSize: FS.sm, color: C.textSecondary }}>Покрытие специальностей</span>
        <span style={{
          marginLeft: 'auto', fontFamily: FONT.mono, fontSize: FS.sm, fontWeight: 700,
          color: coverage ? C.textHeading : C.textMuted, whiteSpace: 'nowrap',
        }}>
          {coverage ?? 'пока без правил'}
        </span>
      </div>

      {roles.length === 0 ? (
        <EmptyState
          icon={<span aria-hidden>👥</span>}
          title="Специальностей нет"
          subtitle="Специальность — роль с привязками и пресетами, к ней прикрепляются персоны."
          isMobile
        />
      ) : (
        roles.map(r => {
          const n = countOf.get(r.key) ?? 0;
          const row = (
            <>
              <RoleAvatar catalog={r} roleKey={r.key} size={32} />
              <span style={{
                flex: 1, minWidth: 0, fontSize: FS.md, fontWeight: 600, color: C.textHeading,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}>
                {r.label}
              </span>
              {/* Незакрытая специальность видна словом-меткой, закрытая — счётчиком персон */}
              <span style={{
                flexShrink: 0, fontSize: FS.xs, fontWeight: 600, fontFamily: FONT.mono,
                color: n > 0 ? C.textSecondary : C.textMuted,
                background: n > 0 ? C.bgSelected : 'transparent',
                border: n > 0 ? 'none' : `1px dashed ${C.border}`,
                borderRadius: R.pill, padding: '2px 8px', whiteSpace: 'nowrap',
              }}>
                {n > 0
                  ? `${n} ${plural(n, 'персона', 'персоны', 'персон')}`
                  : 'не закрыта'}
              </span>
              {onOpenRole && (
                <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.textMuted }} />
              )}
            </>
          );
          return onOpenRole ? (
            <button
              key={r.key}
              type="button"
              onClick={() => onOpenRole(r.key)}
              style={rowStyle}
            >
              {row}
            </button>
          ) : (
            <div key={r.key} style={{ ...rowStyle, cursor: 'default' }}>
              {row}
            </div>
          );
        })
      )}
    </div>
  );
}

// Строка 48 (screens-hub.md, specs): иконка роли, подпись, метка справа.
// Минимальная высота — тач-цель каркаса Г.
const rowStyle: React.CSSProperties = {
  width: '100%', minHeight: 48, boxSizing: 'border-box',
  display: 'flex', alignItems: 'center', gap: SP.md,
  padding: `${SP.xs}px ${SP.md}px`,
  background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.xl,
  cursor: 'pointer', textAlign: 'left', fontFamily: FONT.sans,
};
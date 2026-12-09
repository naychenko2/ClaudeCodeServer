// Мелочи мобильных экранов из «Все панели» (П7): шапка с «назад», скелет строк и
// плитка ошибки. Общими стали потому, что шесть экранов (команда, навыки, граф,
// архитектура, инструменты, сервисы) рисуют одну и ту же форму: шапка, список
// строк 56/72, четыре состояния.
import type { ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { IconButton } from '../../components/ui';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';

// Шапка экрана шторки: «назад» (цель 40) и заголовок. «Назад» ведёт в каталог
// «Все панели» — экраны открываются из него (screens-project.md, «Переходы по экранам»).
export function SheetScreenHeader({ title, subtitle, onBack }: {
  title: string;
  subtitle?: string | null;
  onBack: () => void;
}) {
  return (
    <div style={{
      flexShrink: 0, display: 'flex', alignItems: 'center', gap: SP.xs,
      padding: `${SP.xs}px ${SP.sm}px`, borderBottom: `1px solid ${C.borderLight}`,
    }}>
      <IconButton isMobile size="md" tone="muted" ariaLabel="Назад" title="Назад" onClick={onBack}>
        <ArrowLeft size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
      </IconButton>
      <span style={{ flex: 1, minWidth: 0, fontSize: FS.md, fontWeight: 600, color: C.textHeading, fontFamily: FONT.sans, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {title}
      </span>
      {subtitle && (
        <span style={{ flexShrink: 0, fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.sans }}>{subtitle}</span>
      )}
    </div>
  );
}

// Экран шторки целиком: шапка с «назад» и тело списка. Шесть экранов П7 оборачиваются
// им в renderSheetPanelBody — «назад» ведёт в каталог «Все панели».
export function SheetScreen({ title, subtitle, onBack, children }: {
  title: string;
  subtitle?: string | null;
  onBack: () => void;
  children: ReactNode;
}) {
  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <SheetScreenHeader title={title} subtitle={subtitle} onBack={onBack} />
      {children}
    </div>
  );
}

// Скелет списка на время загрузки: те же строки, что у списка с данными (56 или 72)
export function SkeletonRows({ count, height = 56 }: { count: number; height?: number }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, padding: `${SP.sm}px ${SP.sm}px` }} aria-label="Загрузка">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} style={{
          minHeight: height, borderRadius: R.lg, background: C.bgInset,
          display: 'flex', alignItems: 'center', gap: SP.sm, padding: `0 ${SP.sm}px`,
        }}>
          <div style={{ width: height >= 72 ? 44 : 24, height: height >= 72 ? 44 : 24, borderRadius: '50%', background: C.bgWhite, flexShrink: 0 }} />
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ width: '45%', height: 11, borderRadius: R.sm, background: C.bgWhite }} />
            <div style={{ width: '70%', height: 9, borderRadius: R.sm, background: C.bgWhite }} />
          </div>
        </div>
      ))}
    </div>
  );
}

// Плитка ошибки с причиной и «Повторить» — четвёртое состояние экранов
export function ScreenErrorTile({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div style={{ padding: SP.md }}>
      <div style={{
        padding: `${SP.sm}px ${SP.md}px`, borderRadius: R.lg,
        background: C.dangerBg, border: `1px solid ${C.dangerBorder}`,
        fontSize: FS.sm, color: C.dangerText, fontFamily: FONT.sans, lineHeight: 1.5,
      }}>
        {message}
      </div>
      <button
        onClick={onRetry}
        style={{
          marginTop: SP.sm, width: '100%', minHeight: 48, borderRadius: R.lg,
          border: `1px solid ${C.border}`, background: C.bgWhite, cursor: 'pointer',
          fontSize: FS.md, fontWeight: 600, color: C.textHeading, fontFamily: FONT.sans,
        }}
      >
        Повторить
      </button>
    </div>
  );
}

// Подпись-капс группы списка («Хабы — с чего начать», «Не хватает» и т.п.)
export function ListCaption({ children }: { children: ReactNode }) {
  return (
    <div style={{
      padding: `${SP.sm}px 12px ${SP.xxs}px`, fontSize: FS.xs, fontWeight: 700,
      letterSpacing: 0.5, textTransform: 'uppercase', color: C.textSecondary, fontFamily: FONT.sans,
    }}>
      {children}
    </div>
  );
}
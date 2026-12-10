// Мелочи мобильных экранов из «Все панели» (П7): тело экрана, скелет строк и
// плитка ошибки. Общими стали потому, что шесть экранов (команда, навыки, граф,
// архитектура, инструменты, сервисы) рисуют одну и ту же форму: список строк 56/72
// и четыре состояния. Шапку (заголовок и «назад» в каталог) рисует ОБЩАЯ шапка
// шторки — MobileSheet; своя шапка в теле давала бы «окно в окне».
import type { ReactNode } from 'react';
import { C, FONT, FS, R, SP } from '../../lib/design';

// Тело экрана шторки: колонка во всю высоту, без своей шапки. «Назад» в каталог
// «Все панели» живёт в общей шапке MobileSheet (проп onBack у ProjectPanelSheet).
export function SheetBody({ children }: { children: ReactNode }) {
  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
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
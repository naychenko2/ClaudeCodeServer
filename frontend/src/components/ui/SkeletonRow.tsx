import type { CSSProperties } from 'react';
import { C, R, SP } from '../../lib/design';

// === Skeleton-ряд: строка-заполнитель, пока её содержимое грузится ===
// Готового примитива в ките не было (спецификация макета поиска, раздел «Контролы»):
// выдача поиска и любой список в загрузке рисуют ровно это — полосу заголовка и полосу
// мета, в нейтральной гамме (bgSelected/progressTrack), без акцента: загрузка — не событие.
// Дыхание — класс .cc-skeleton (index.css) с prefers-reduced-motion: полоса не должна
// пульсировать там, где человеку отключили движение.
export function SkeletonRow({ lines = 2, isMobile }: { lines?: 1 | 2; isMobile?: boolean }) {
  const bar = (w: string, h: number): CSSProperties => ({
    width: w, height: h, borderRadius: R.sm, background: C.bgSelected,
  });
  return (
    <div
      aria-hidden
      className="cc-skeleton"
      style={{
        display: 'flex', flexDirection: 'column', gap: SP.xs,
        padding: isMobile ? `${SP.sm}px ${SP.sm}px` : `${SP.xs + 2}px ${SP.sm}px`,
      }}
    >
      <div style={bar('58%', 12)} />
      {lines === 2 && (
        <div style={{ display: 'flex', gap: SP.xs }}>
          <div style={bar('72%', 10)} />
          <div style={{ ...bar('18%', 10), background: C.progressTrack }} />
        </div>
      )}
    </div>
  );
}

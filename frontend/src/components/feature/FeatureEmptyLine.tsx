import type { ReactNode } from 'react';
import { C, FS, SP, TB } from '../../lib/design';

// Компактное пустое состояние для плотного списка (строка этапа на «Ходе», экран этапа):
// ОДНА строка «маленькая иконка + текст», а не полноразмерный EmptyState: тот (круг 44 px,
// серифный заголовок, паддинг 24) раздувает плотный блок этапа на 121–174 px против строки
// ≈20 px (QA 3a5fe079). Полноразмерный EmptyState — для пустого экрана; здесь пустое —
// внутри списка. На мобиле тач-цель TB.iconHitMobile — как у самой строки.
export function FeatureEmptyLine({ icon, text, isMobile }: {
  icon: ReactNode;
  text: string;
  isMobile?: boolean;
}) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: SP.xs,
      minHeight: isMobile ? TB.iconHitMobile : undefined,
      fontSize: FS.sm, color: C.textSecondary,
    }}>
      {/* Иконка — только визуальная подсказка, смысл несёт текст. */}
      <span aria-hidden style={{ display: 'inline-flex', color: C.textMuted, flexShrink: 0 }}>{icon}</span>
      <span>{text}</span>
    </div>
  );
}

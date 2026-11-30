import { memo } from 'react';
import { Route } from 'lucide-react';
import type { ChatItem } from '../../types';
import { C, FS, R, SP } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../ui/icons';
import { roleLabel } from '../../lib/roleLabel';

type FeatureWorkflowConfirmedItem = Extract<ChatItem, { kind: 'feature_workflow_confirmed' }>;

// Подпись источника авто-выбора (бэковый словарь WorkflowConfirmationSources: model|default).
// Незнакомое значение (словарь бэка мог вырасти раньше фронта) показываем как есть:
// карточка обязана говорить правду, а не врать «по умолчанию» про неизвестное.
export function workflowConfirmationSourceLabel(source: string | null | undefined): string {
  switch (source) {
    case 'model': return 'по предложению модели';
    case 'default': return 'по умолчанию';
    default: return typeof source === 'string' && source ? source : 'источник не указан';
  }
}

// Подпись снятого этапа маршрута — та же лексика ролей, что roleLabel (одна точка подписи).
// Неизвестная роль (белый список ролей мог вырасти раньше фронта) — как есть.
export function skippedStageLabel(role: string): string {
  return roleLabel(role, null, null) || role;
}

// Карточка «маршрут фичи выбран автоматически» (B2, разрез 6c51a42a §4): снимок авто-выбора,
// сделанного при создании фичи (тот же FeatureWorkflowReport, что на задаче). Ничего не
// предлагает и ничего не запускает: ни платного хода оркестратора, ни тоста, ни нового чата —
// только факт в ленте чата-источника. Тон нейтральный: это штатное событие конвейера,
// не предупреждение и не ошибка — та же палитра, что у «Ход остановлен пользователем».
// Живая лента и запись истории несут один состав, поэтому карточка после перезагрузки та же.
// Поля могут прийти пустыми или незнакомыми (старая история, новый словарь бэка) — рендер
// деградирует до фолбэков, а не падает.
export const FeatureWorkflowConfirmedCard = memo(function FeatureWorkflowConfirmedCard({ item }: {
  item: FeatureWorkflowConfirmedItem;
}) {
  const featureTitle = typeof item.featureTitle === 'string' && item.featureTitle.trim()
    ? item.featureTitle.trim() : 'Фича без названия';
  // Имя шаблона на момент выбора; если шаблон удалён, бэкенд несёт его id — показываем то,
  // что пришло (карточка не должна врать про несуществующий шаблон)
  const templateName = typeof item.templateName === 'string' && item.templateName.trim()
    ? item.templateName.trim()
    : (typeof item.templateId === 'string' && item.templateId.trim() ? item.templateId.trim() : 'шаблон не указан');
  const skipped = Array.isArray(item.skipped)
    ? item.skipped.filter(r => typeof r === 'string' && r.trim()).map(r => skippedStageLabel(r.trim()))
    : [];

  return (
    <div style={{
      alignSelf: 'center', maxWidth: '100%', minWidth: 0,
      background: C.bgSelected, border: `1px solid ${C.border}`, borderRadius: R.md,
      padding: `${SP.sm}px ${SP.md}px`,
      display: 'flex', flexDirection: 'column', gap: SP.xs,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, minWidth: 0, flexWrap: 'wrap' }}>
        <Route size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} color={C.textMuted} style={{ flexShrink: 0 }} />
        <span style={{ fontSize: FS.sm, color: C.textSecondary }}>Маршрут фичи выбран автоматически</span>
        <span style={{ marginLeft: 'auto', fontSize: FS.xs, color: C.textMuted, whiteSpace: 'nowrap' }}>
          {workflowConfirmationSourceLabel(item.confirmationSource)}
        </span>
      </div>
      <div style={{
        fontSize: FS.base, fontWeight: 600, color: C.textHeading, minWidth: 0,
        overflowWrap: 'break-word',
      }}>
        {featureTitle}
      </div>
      <div style={{ fontSize: FS.sm, color: C.textSecondary, minWidth: 0, overflowWrap: 'break-word' }}>
        Шаблон «{templateName}»
        {skipped.length > 0 ? ` · снятые этапы: ${skipped.join(', ')}` : ''}
      </div>
    </div>
  );
});

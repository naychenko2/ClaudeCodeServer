// «Финал устарел» (фича «История решений» b8e4874c, шаг 3; по образцу
// FeatureCoverageNotice): принятый финал принят по другому списку требований эпика —
// с тех пор в эпике появилось новое требование или изменился текст существующего.
// Мерж закрыт, пока финал не примут по текущему списку: об этом говорят тег страницы
// («финал устарел», FeatureStatusTag) и тост 409 final_stale на попытку мержа
// (FeaturePage.confirmMerge); плашка — на месте, где жить будет решение.
//
// Контракт (как у FeatureCoverageNotice): данные — серверные (run.finalStaleRequirements,
// шаг 1 бэка). null/поля нет — устаревания нет, плашки нет; непустой список — порядок
// как вернул сервер (по эпику), фронт не пересортировывает и не пересчитывает.
// Длинный список переносится: текст и строки — обычный переносимый текст, без
// white-space nowrap и фиксированных ширин (Notice их не ставит).
//
// «Открыть финал» — тот же переход в задачу с точкой возврата, что у остальных мест
// страницы (образец FeatureChatsTab.tsx:98-99): сначала запись возврата к фиче
// (плашка «← к фиче {название}» в задаче), потом openTaskInSection.
import { AlertTriangle } from 'lucide-react';
import type { CSSProperties } from 'react';
import { Notice } from '../ui/Notice';
import { Button } from '../ui/Button';
import { recordFeatureReturn } from '../../lib/featureBackNav';
import { openTaskInSection } from '../../lib/tasks';
import type { FeatureFinalStaleRequirement } from '../../types/featureRun';

// Что случилось с требованием — строка под R-id (дословные формулировки задачи c1).
const CHANGE_WHY: Record<FeatureFinalStaleRequirement['change'], string> = {
  added: 'этого требования не было в приёмке финала',
  changed: 'изменился текст после приёмки финала',
};

export function FeatureFinalStaleNotice({ requirements, finalTask, featureId, featureTitle, projectId, style }: {
  // Устаревшие требования (run.finalStaleRequirements); null/поля нет/[] — плашки нет
  requirements?: FeatureFinalStaleRequirement[] | null;
  // Задача финала (run.final): переход ведёт в неё; нет задачи — кнопки нет
  finalTask?: { id: string; projectId?: string | null } | null;
  featureId: string;
  // Название фичи для записи точки возврата («← к фиче {название}»)
  featureTitle?: string | null;
  // Проект маршрута — фолбэк, если у задачи финала projectId нет
  projectId?: string | null;
  // Внешние отступы: страница расставляет плашку на месте плашки покрытия
  style?: CSSProperties;
}) {
  if (!requirements || requirements.length === 0) return null;
  const openFinal = () => {
    if (!finalTask) return;
    recordFeatureReturn(featureId, { kind: 'task', id: finalTask.id }, featureTitle ?? null);
    openTaskInSection({ id: finalTask.id, projectId: finalTask.projectId ?? projectId ?? undefined });
  };
  return (
    <Notice
      tone="warning"
      icon={AlertTriangle}
      data-testid="feature-final-stale-notice"
      style={style}
      title="Финал устарел"
      // Тач-цель ≥ 40 px на 360 (docs/design/target-devices.md): Button size md сам
      // держит minHeight 40 в обеих раскладках.
      action={finalTask ? (
        <Button size="md" variant="primary" dataTestId="feature-final-stale-open" onClick={openFinal}>
          Открыть финал
        </Button>
      ) : undefined}
    >
      {/* Текст, строки и совет — обычные переносимые блоки: длинный текст и список
          из 12 требований переносятся, фиксированных ширин нет. */}
      <div>
        Финальное ревью принято по другим требованиям: в эпике появились новые или
        изменился текст существующих. Мерж закрыт, пока финал не примут по текущему списку.
      </div>
      {requirements.map(r => (
        <div key={r.id} data-testid={`feature-final-stale-item-${r.id}`}>
          {`${r.id} · ${CHANGE_WHY[r.change]} — ${r.text}`}
        </div>
      ))}
      <div>
        Переоткройте финальное ревью и примите его заново — или уберите лишнее из эпика.
        После повторной приёмки мерж откроется сам.
      </div>
    </Notice>
  );
}
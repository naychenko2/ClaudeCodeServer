// Шторка «Переместить в…» (Х4, фича мобильного UI): колонки доски строками 56,
// текущая отмечена. Замена перетаскиванию на телефоне: перенос в один тап из
// карточки задачи (screens-project.md `move`).
//
// Смена колонки — существующий tasks_update с columnId (контракт соседей Х4).
// Гонка двух быстрых выборов гасится сверкой номера запроса: побеждает последний,
// устаревший ответ не перетирает колонку второго. Отказ — тост-ошибка и
// перезагрузка стора из источника истины (reloadTasks, как TaskBoard): локальный
// откат снимком пропса откатил бы карточку в устаревшую колонку, если успех
// первого выбора пришёл уже после ответа второго, и затёр бы правки, пришедшие
// за время жизни шторки.

import { useRef, useState } from 'react';
import { Check } from 'lucide-react';
import type { BoardColumn, Task } from '../../types';
import { C, FONT, FS, SP } from '../../lib/design';
import { MobileSheet } from '../../components/ui/MobileSheet';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { showToast } from '../../lib/toast';
import { reloadTasks, taskColumnKey, updateTask, upsertTaskLocal } from '../../lib/tasks';

interface Props {
  task: Task;
  // Колонки в порядке доски (resolveColumns(project.boardColumns))
  columns: BoardColumn[];
  onClose: () => void;
}

export function MoveToColumnSheet({ task, columns, onClose }: Props) {
  // Номер последнего запроса переноса: ответ применяется, только если он ещё
  // последний. Без сверки поздний ответ первого запроса перетёр бы колонку второго.
  const seqRef = useRef(0);
  const [pendingId, setPendingId] = useState<string | null>(null);

  const select = (col: BoardColumn) => {
    // Тап по текущей колонке — просто закрыть шторку
    if (col.id === taskColumnKey(task, columns)) { onClose(); return; }
    const seq = ++seqRef.current;
    setPendingId(col.id);
    // Оптимистично: карточка и доска видят новый колонку сразу, ответ сервера — следом
    upsertTaskLocal({ ...task, columnId: col.id });
    updateTask(task.id, { columnId: col.id })
      .then(updated => {
        // Устаревший ответ (пришёл позже более позднего запроса) — не перетираем
        if (seq !== seqRef.current) return;
        if (updated) upsertTaskLocal(updated);
        showToast('Перенесено', `Колонка: ${col.name}`);
        onClose();
      })
      .catch(e => {
        if (seq !== seqRef.current) return;
        // Отказ: тост-ошибка вместо rejection и перезагрузка из источника истины —
        // стор вернёт фактическое состояние сервера (в т.ч. успех более раннего
        // выбора, ответ которого уже пришёл и был отброшен как устаревший)
        showToast('Не удалось перенести',
          e instanceof Error ? e.message : 'Сервер отклонил перенос', 'error');
        void reloadTasks();
      })
      .finally(() => {
        if (seq === seqRef.current) setPendingId(null);
      });
  };

  const currentKey = taskColumnKey(task, columns);

  return (
    <MobileSheet onClose={onClose} defaultHeight="half" title="Переместить в…" ariaLabel="Переместить в…">
      <div data-testid="move-column-list" style={{ padding: `0 0 ${SP.lg}px` }}>
        {columns.map((col, i) => {
          const current = col.id === currentKey;
          return (
            <button
              key={col.id}
              type="button"
              role="radio"
              aria-checked={current}
              aria-label={current ? `${col.name}, текущая колонка` : `Перенести в «${col.name}»`}
              onClick={() => select(col)}
              style={{
                display: 'flex', alignItems: 'center', gap: 11,
                width: '100%', minHeight: 56, boxSizing: 'border-box',
                padding: '8px 16px', cursor: 'pointer', textAlign: 'left',
                background: 'transparent', border: 'none',
                borderBottom: i < columns.length - 1 ? `1px solid ${C.borderLight}` : 'none',
                opacity: pendingId && pendingId !== col.id ? 0.6 : 1,
              }}
            >
              <span style={{
                flex: 1, minWidth: 0,
                fontFamily: FONT.sans, fontSize: FS.md,
                fontWeight: current ? 600 : 400,
                color: current ? C.textHeading : C.textPrimary,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}>
                {col.name}
              </span>
              {current && (
                <span style={{ display: 'inline-flex', color: C.accent, flexShrink: 0 }}>
                  <Check size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                </span>
              )}
            </button>
          );
        })}
      </div>
    </MobileSheet>
  );
}
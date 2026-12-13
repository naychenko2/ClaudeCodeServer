// Шторка «Переместить в…» (Х4, фича мобильного UI): колонки доски строками 56,
// текущая отмечена. Замена перетаскиванию на телефоне: перенос в один тап из
// карточки задачи (screens-project.md `move`).
//
// Смена колонки — существующий tasks_update с columnId (контракт соседей Х4) плюс
// status категории цели, когда она отличается от статуса (M2-W2T): dto тот же, что
// и у перетаскивания (TaskBoard.applyBoardDrop). Без status перенос между категориями
// был бы визуальным no-op (taskColumnKey игнорирует columnId с чужой категорией),
// а переход в «Готово» через шторку не дошёл бы до серверной проверки свидетельств.
// Гонка двух быстрых выборов гасится сверкой номера запроса: запись стора
// защищена внутри updateTask (seq-гейт стора), тост и закрытие — компонентным
// seq шторки (M2-W2Tд-2, блокер 3: ответ в стор обходным путём больше не пишется —
// прошедший гейт updateTask уже применил его сам). Двойной тап по одной колонке
// гасится синхронным guard'ом in-flight (M2-W2T taskRace): одна запись на задачу
// и действие. Отказ — тост-ошибка и перезагрузка стора из источника истины
// (reloadTasks, как TaskBoard): локальный откат снимком пропса откатил бы карточку
// в устаревшую колонку, если успех первого выбора пришёл уже после ответа второго,
// и затёр бы правки, пришедшие за время жизни шторки. Шторка при отказе НЕ
// закрывается — выбор можно повторить, причина видна в тосте.

import { useRef, useState } from 'react';
import { Check } from 'lucide-react';
import type { BoardColumn, Task, UpdateTaskDto } from '../../types';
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
  // Синхронный guard двойного тапа (M2-W2T taskRace): тап по колонке, чей запрос
  // ещё в полёте, игнорируется — одна запись на задачу и действие. Реф, а не
  // состояние: два тапа в одном тике не ждут перерендера. Другая колонка —
  // новый запрос, старый ответ отбросит seq.
  const inflightRef = useRef<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);

  const select = (col: BoardColumn) => {
    // Тап по текущей колонке — просто закрыть шторку
    if (col.id === taskColumnKey(task, columns)) { onClose(); return; }
    if (inflightRef.current === col.id) return;
    const seq = ++seqRef.current;
    inflightRef.current = col.id;
    setPendingId(col.id);
    // Категория цели, если она отличается от статуса, едет в dto как status — тот
    // же состав, что у перетаскивания (TaskBoard.applyBoardDrop): без него перенос
    // между категориями не виден на доске, а переход в «Готово» обошёл бы
    // серверную проверку свидетельств (гейт срабатывает на смене status)
    const dto: UpdateTaskDto = { columnId: col.id };
    if (col.category !== task.status) dto.status = col.category;
    // Оптимистично: карточка и доска видят новую колонку сразу, ответ сервера — следом
    upsertTaskLocal({ ...task, columnId: col.id, ...(dto.status ? { status: dto.status } : {}) });
    updateTask(task.id, dto)
      .then(() => {
        // Устаревший ответ (шторка сама начала более новый запрос) — не тостим
        if (seq !== seqRef.current) return;
        // M2-W2Tд-2, блокер 3: обходной записи ответа в стор НЕТ. Прошедший гейт
        // updateTask уже применил ответ внутри (upsertOpened); компонентный seq
        // про акцию, начатую в другом месте (статус из деталей), не знает —
        // запись отсюда наложилась бы устаревшим снапшотом поверх новой акции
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
        // Guard снимается только со своей колонки: отказ устаревшего A не гасит
        // in-flight B, иначе повторный тап по B ушёл бы вторым запросом
        if (inflightRef.current === col.id) inflightRef.current = null;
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
import type { StartPhase } from '../../features/chat/types';
import { C, FONT, FS, SP } from '../../lib/design';
import { LiveDot } from './LiveDot';

// Тексты фаз старта хода. Утверждены Софьей 16.11.
export const START_PHASE_LABEL: Record<StartPhase, string> = {
  queued: 'В очереди — сначала доработает предыдущий ход',
  context: 'Собираю контекст…',
  launching: 'Запускаю…',
  waiting: 'Жду ответ модели…',
};

// Строка статуса старта хода: дышащая точка и подпись фазы, без таймера (секунды ожидание
// не сократят, а нервничать заставят). Текст переносится — на 360 px не выходит за ленту.
// Типографика — по строке «Размышление» (case 'thinking' в ChatItemView): 11 px, FONT.sans,
// C.textMuted, отступ 2px 0, gap 5, без рамки и фона; строка не кликабельна.
//
// retired — заглушка (tombstone, дефект 6bf8053c): первое событие ответа (done) больше не
// снимает строку из ленты, а прячет её через visibility:hidden — разметка и высота строки
// сохраняются, лента не дёргается в момент «статус → текст». Подпись при этом невидима
// человеку и скринридеру (visibility + aria-hidden). Убирает заглушку только конец хода
// (dropLocalTurnQueue) или смена чата. Исключение — done по ещё не начатому (queued) ходу:
// он снимает строку целиком (редьюсер) — ход, отменённый до старта, закрывать нечем.
export function TurnStartStatus({ phase, retired }: { phase: StartPhase; retired?: boolean }) {
  const label = START_PHASE_LABEL[phase];
  return (
    <div data-testid="turn-start-status" data-phase={phase} data-retired={retired === true ? '' : undefined}
      aria-hidden={retired === true ? true : undefined} style={{
      alignSelf: 'flex-start', maxWidth: '100%', display: 'flex', alignItems: 'center', gap: 5,
      padding: `${SP.xxs}px 0`, fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.sans,
      ...(retired === true ? { visibility: 'hidden' as const } : {}),
    }}>
      {/* Контейнер 11×11 под точкой — та же высота, что и иконка 11×11 у «Размышления»:
          строка не «прыгает» по вертикали рядом с блоком thinking */}
      <span style={{
        width: 11, height: 11, flexShrink: 0,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}>
        <LiveDot color={C.textMuted} label={label} />
      </span>
      <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{label}</span>
    </div>
  );
}

// Ч7 (фича b1bbcf43, screens-chat.md «Разговор без рук»): разговор без рук — отдельный
// экран вместо режима поля: телефон можно положить, всё читается издалека, два действия
// крупные. Решение Андрея — экран без таббара (маршрут в HIDE_TABBAR, таббар гасит
// shouldHideTabbar; сам экран — полноэкранный оверлей поверх чата, петля при этом
// остаётся в Composer: экран её VIEW, источник правды — useHandsFree, экран её не обходит).
//
// Фаза видна и цветом, и словом. Распознавание и озвучка не пересекаются: подпись это
// говорит, а гейт озвучки ниже (finishedRef + микрофонные фазы) не пускает озвучку
// ответа ни после «Завершить», ни под открытым микрофоном.
import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Mic, MicOff, Pause, Volume2, Hourglass } from 'lucide-react';
import { C, FONT, FS, R, SP, Z } from '../lib/design';
import { TOUCH_CALLOUT_GUARD } from '../lib/pointer';
import { ICON_SIZE, ICON_STROKE } from '../components/ui/icons';
import type { HandsFreePhase, SpeechPhase } from '../hooks/useHandsFree';

// Большой круг состояния: 168 по макету (screens-chat.md «Разговор без рук»)
const CIRCLE = 168;

interface PhaseVisual {
  // Фон круга и цвет значка/подписи — из токенов, обе темы
  bg: string;
  fg: string;
  label: string;
  icon: React.ReactNode;
  // Круг «живой»: медленная пульсация, пока петля слушает или говорит
  pulse: boolean;
}

function phaseVisual(phase: HandsFreePhase, voiceMode: boolean): PhaseVisual {
  switch (phase) {
    case 'listening':
      return { bg: C.accentLight, fg: C.accent, label: 'Слушаю…', icon: <Mic size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />, pulse: true };
    case 'pending':
      return { bg: C.accentLight, fg: C.accent, label: 'Договариваю…', icon: <Mic size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />, pulse: true };
    case 'sending':
      return { bg: C.planLight, fg: C.planText, label: 'Отправляю…', icon: <Hourglass size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />, pulse: false };
    case 'waiting':
      return { bg: C.planLight, fg: C.planText, label: 'Думает…', icon: <Hourglass size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />, pulse: false };
    case 'speaking':
      return { bg: C.successBg, fg: C.successText, label: 'Отвечает…', icon: <Volume2 size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />, pulse: true };
    default:
      // Петля выключена. Включённый голосовой режим — «пауза» (разговор прерван, но
      // режим жив, ответ всё ещё озвучивается); выключенный — экран закрыт владельцем
      return voiceMode
        ? { bg: C.bgSelected, fg: C.textMuted, label: 'Пауза', icon: <Pause size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />, pulse: false }
        : { bg: C.bgSelected, fg: C.textMuted, label: 'Разговор выключен', icon: <Pause size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />, pulse: false };
  }
}

export interface HandsFreePageProps {
  phase: HandsFreePhase;
  // Распознанное в петле (фаза pending): показываем, что услышали, до отправки
  buffer: string;
  // Голосовой режим чата: определяет, «пауза» ли перед нами или режим выключен
  voiceMode: boolean;
  // Нет доступа к микрофону (движок мёртв / запрет): экран не падает, предлагает повтор
  micDenied?: boolean;
  onRetryMic?: () => void;
  // Пауза: петля выключена, голосовой режим остаётся (ответы по-прежнему озвучиваются)
  onPause: () => void;
  // Продолжить: петля запускается заново (владельцем — с PUT голосового режима)
  onResume: () => void;
  // Завершить: петля выключена и голосовой режим погашен, экран закрывается
  onFinish: () => void;
  // Крестик шапки: то же, что «Пауза» (экран закрывается, режим жив) — если задан
  onClose?: () => void;
  // Фаза озвучки ответа (владелец хода): экран гейтит по ней сигнал озвучки наружу
  speechPhase?: SpeechPhase;
  // Сигнал владельцу: озвучка ответа стартовала. Экран зовёт его ТОЛЬКО пока разговор
  // жив и микрофон закрыт — устаревший ответ и ответ под распознаванием не озвучиваются
  onSpeakAnswer?: (phase: SpeechPhase) => void;
}

export function HandsFreePage({
  phase, buffer, voiceMode, micDenied, onRetryMic,
  onPause, onResume, onFinish, onClose,
  speechPhase, onSpeakAnswer,
}: HandsFreePageProps) {
  // Гейт озвучки. Два независимых «нет»:
  //  1. разговор завершён («Завершить» нажат) — ответ, пришедший после, не озвучивается:
  //     ход мог ещё доживать хвост, а человек уже вышел из разговора;
  //  2. микрофон открыт (listening/pending) — озвучка под распознаванием есть эхо:
  //     петля сама закрывает микрофон на время речи, экран — вторая линия защиты.
  // Проверки стоят ДО записи prevSpeechRef: пропущенный переход не «съедается», иначе
  // мутация «без проверки завершения» осталась бы зелёной.
  const finishedRef = useRef(false);
  const prevSpeechRef = useRef<SpeechPhase>('idle');
  useEffect(() => {
    const sp = speechPhase ?? 'idle';
    const prev = prevSpeechRef.current;
    if (finishedRef.current) return;
    if (phase === 'listening' || phase === 'pending') return;
    prevSpeechRef.current = sp;
    if (sp !== 'idle' && prev === 'idle') onSpeakAnswer?.(sp);
  }, [speechPhase, phase, onSpeakAnswer]);

  const visual = phaseVisual(phase, voiceMode);
  const loopActive = phase !== 'off';

  const handleFinish = () => {
    finishedRef.current = true;
    onFinish();
  };

  const buttonBase: React.CSSProperties = {
    ...TOUCH_CALLOUT_GUARD,
    minHeight: 56, flex: 1,
    borderRadius: R.xxl, border: 'none', cursor: 'pointer',
    fontFamily: FONT.sans, fontSize: FS.lg, fontWeight: 600,
    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: SP.sm,
  };

  // Портал в body: оверлей position:fixed не должен попадать внутрь трансформированного
  // предка (карточка композера, стена чатов) — как у MobileSheet
  return createPortal(
    <div
      data-handsfree-page=""
      style={{
        position: 'fixed', inset: 0, zIndex: Z.overlay,
        background: C.bgMain,
        display: 'flex', flexDirection: 'column',
        alignItems: 'center',
        padding: `${SP.lg}px ${SP.lg}px calc(${SP.lg}px + env(safe-area-inset-bottom, 0px))`,
        boxSizing: 'border-box',
      }}
    >
      {/* Шапка: название экрана и крестик 40 (пауза — режим жив, экран можно закрыть) */}
      <div style={{ width: '100%', maxWidth: 480, display: 'flex', alignItems: 'center', justifyContent: 'space-between', minHeight: 40 }}>
        <span style={{ fontFamily: FONT.serif, fontSize: FS.xl, color: C.textHeading }}>Разговор без рук</span>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Свернуть разговор"
            title="Свернуть: голосовой режим останется включённым"
            style={{
              ...TOUCH_CALLOUT_GUARD,
              width: 40, height: 40, borderRadius: R.full, border: 'none',
              background: C.bgSelected, color: C.textSecondary, cursor: 'pointer',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}
          >
            <Pause size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          </button>
        )}
      </div>

      {/* Тело: круг состояния либо отказ микрофона */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: SP.lg, width: '100%', maxWidth: 480 }}>
        {micDenied ? (
          <>
            <div style={{
              width: CIRCLE, height: CIRCLE, borderRadius: R.full,
              background: C.dangerBg, color: C.danger,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}>
              <MicOff size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />
            </div>
            <span style={{ fontFamily: FONT.serif, fontSize: FS.lg, color: C.textHeading, textAlign: 'center' }}>
              Нет доступа к микрофону
            </span>
            <span style={{ fontSize: FS.base, color: C.textSecondary, textAlign: 'center', maxWidth: 320 }}>
              Проверьте разрешение микрофона в настройках браузера
            </span>
            {onRetryMic && (
              <button
                type="button"
                onClick={onRetryMic}
                style={{ ...buttonBase, flex: 'none', minWidth: 160, background: C.accent, color: C.onAccent }}
              >
                Повторить
              </button>
            )}
          </>
        ) : (
          <>
            <div
              data-handsfree-circle=""
              style={{
                width: CIRCLE, height: CIRCLE, borderRadius: R.full,
                background: visual.bg, color: visual.fg,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                animation: visual.pulse ? 'pulsedot 2s ease-in-out infinite' : undefined,
                transition: 'background 0.3s, color 0.3s',
              }}
            >
              {visual.icon}
            </div>
            {/* Подпись фазы — PT Serif, как в макете: фазу видно и цветом, и словом */}
            <span style={{ fontFamily: FONT.serif, fontSize: FS.xl, color: C.textHeading }}>{visual.label}</span>
            {/* Что услышали: в окне отправки (pending) петля копит реплику — показываем её,
                чтобы человек видел, что именно уйдёт в чат */}
            {phase === 'pending' && buffer.trim() && (
              <span style={{
                fontSize: FS.base, color: C.textSecondary, textAlign: 'center',
                maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis',
                display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
              }}>
                {buffer}
              </span>
            )}
            {loopActive && (
              <span style={{ fontSize: FS.sm, color: C.textMuted, textAlign: 'center', maxWidth: 320 }}>
                Распознавание и озвучка не пересекаются: пока я говорю — микрофон закрыт
              </span>
            )}
          </>
        )}
      </div>

      {/* Нижние действия: «Пауза»/«Продолжить» и «Завершить» — по 56, во всю ширину */}
      <div style={{ width: '100%', maxWidth: 480, display: 'flex', gap: SP.md }}>
        <button
          type="button"
          data-handsfree-pause=""
          onClick={loopActive ? onPause : onResume}
          style={{ ...buttonBase, background: C.bgWhite, color: C.textSecondary, border: `1px solid ${C.border}` }}
        >
          {loopActive ? 'Пауза' : 'Продолжить'}
        </button>
        <button
          type="button"
          data-handsfree-finish=""
          onClick={handleFinish}
          style={{ ...buttonBase, background: C.danger, color: C.onAccent }}
        >
          Завершить
        </button>
      </div>
    </div>,
    document.body,
  );
}
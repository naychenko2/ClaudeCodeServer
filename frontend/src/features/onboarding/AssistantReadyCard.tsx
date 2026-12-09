// Финал личного знакомства (В2, screens-onboarding.md «Ассистент готов»): раньше
// знакомство молча кончалось репликой в ленте и кнопкой «Перейти в систему» —
// человек не понимал, что дальше. Здесь — явный следующий шаг: первый чат.
// Карточка презентационная: персону и действия передаёт вызывающий (IntroChatShell
// резолвит дефолт-персону из сторов me/personas).
import type { Persona } from '../../types';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { Button } from '../../components/ui';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { MessageCircle, Sparkles } from 'lucide-react';
import { PersonaAvatar } from '../personas/PersonaAvatar';

export interface AssistantReadyCardProps {
  // Дефолт-персона после знакомства; null — стор персон ещё не доехал
  // (заголовок и кнопка есть, портрет и подпись скрыты)
  persona: Persona | null;
  // Мобильная раскладка (высоты каркаса Г): значение из useIsMobile() вызывающего,
  // а не флаг — на десктопе кнопки получают десктопные высоты
  isMobile: boolean;
  // «Начать первый чат» — создать чат с ассистентом и открыть его
  onStartFirstChat: () => void;
  // «К чатам» — закрыть оверлей, не начиная чат
  onLater: () => void;
  starting?: boolean;
}

export function AssistantReadyCard({ persona, isMobile, onStartFirstChat, onLater, starting }: AssistantReadyCardProps) {
  return (
    <div style={{
      flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center',
      padding: SP.xl,
    }}>
      <div style={{
        maxWidth: 420, width: '100%',
        display: 'flex', flexDirection: 'column', alignItems: 'center',
        textAlign: 'center', gap: SP.md,
        padding: SP.xl,
        background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.xxl,
      }}>
        {persona && (
          <PersonaAvatar persona={persona} size={64} />
        )}
        <div>
          <div style={{
            fontFamily: FONT.serif, fontSize: FS.xl, fontWeight: 600,
            color: C.textHeading, letterSpacing: '-0.01em',
          }}>
            {persona ? `Знакомьтесь: ${persona.name}` : 'Ассистент готов'}
          </div>
          <div style={{ fontSize: FS.sm, color: C.textSecondary, marginTop: 4, lineHeight: 1.5 }}>
            Ассистент получил имя, характер и будет помнить, чем вы занимаетесь.
            Можно сразу начать первый чат.
          </div>
        </div>
        <Button
          variant="primary" size="lg" isMobile={isMobile} fullWidth glow
          loading={starting}
          leftIcon={<Sparkles size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
          onClick={onStartFirstChat}
        >
          Начать первый чат
        </Button>
        <Button
          variant="ghost" size="md" isMobile={isMobile} fullWidth
          leftIcon={<MessageCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
          onClick={onLater}
        >
          К чатам
        </Button>
      </div>
    </div>
  );
}
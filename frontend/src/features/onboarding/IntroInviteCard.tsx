// Карточка-приглашение знакомства на «Чатах» (В2, screens-onboarding.md
// «Первый вход · Чаты»): у новичка корень «Чатов» на телефоне — до раздела «Персоны»
// не дойти, приглашение переезжает сюда. Состояния (макет onboarding.html, S.start):
// обычное — «Ваш ассистент пока стандартный» + «Познакомиться» (48) и
// «Выбрать другого ассистента» (40); «на середине» (живая сессия знакомства) —
// «Знакомство на середине», «Разговор сохранён — продолжите с того же места.» и
// «Продолжить знакомство». Гейта нет: карточку можно не трогать, таймера и
// «скрыть навсегда» у неё нет (решение 1 спеки) — гаснет производной состояния
// (me.needsOnboarding), читается заново при перечтывании /me.
//
// Номер шага в состоянии «на середине» не показываем: шаг выводится из ленты
// сессии (см. OnboardingPage), а карточка на «Чатах» сессию не поднимает.
import type { Persona } from '../../types';
import { Sparkles } from 'lucide-react';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { Button } from '../../components/ui';
import { IntroDot } from '../../components/ui/IntroDot';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { PersonaAvatar } from '../personas/PersonaAvatar';

export interface IntroInviteCardProps {
  // Дефолт-персона-заготовка: аватар и имя в карточке
  persona: Persona;
  // Мобильная раскладка (высоты каркаса Г): значение из useIsMobile() вызывающего,
  // а не флаг — на десктопе кнопки получают десктопные высоты
  isMobile: boolean;
  // Идёт знакомство (me.onboardingSessionId): карточка «на середине»
  going?: boolean;
  // «Познакомиться» / «Продолжить знакомство» — открыть оверлей знакомства
  onStart: () => void;
  // «Выбрать другого ассистента» — в раздел «Персоны» (не поднимать пикер:
  // удалённый шаг-пикер не должен вернуться через заднюю дверь)
  onPickAnother: () => void;
  starting?: boolean;
}

export function IntroInviteCard({ persona, isMobile, going = false, onStart, onPickAnother, starting }: IntroInviteCardProps) {
  return (
    <div style={{
      display: 'flex', flexDirection: 'column', gap: SP.md,
      padding: SP.lg,
      background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.xl,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.md }}>
        <div style={{ position: 'relative', flexShrink: 0 }}>
          <PersonaAvatar persona={persona} size={40} />
          <IntroDot size={8} />
        </div>
        <div style={{ minWidth: 0 }}>
          <div style={{
            fontFamily: FONT.serif, fontSize: FS.lg, fontWeight: 600,
            color: C.textHeading, letterSpacing: '-0.01em',
          }}>
            {going ? 'Знакомство на середине' : 'Ваш ассистент пока стандартный'}
          </div>
          <div style={{ fontSize: FS.sm, color: C.textSecondary, marginTop: 2 }}>
            {going
              ? 'Разговор сохранён — продолжите с того же места.'
              : 'Познакомьтесь — он получит имя, характер и будет помнить, чем вы занимаетесь. Пара минут разговора.'}
          </div>
        </div>
      </div>
      <Button
        variant="primary" size="lg" isMobile={isMobile} fullWidth glow loading={starting}
        leftIcon={<Sparkles size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
        onClick={onStart}
      >
        {going ? 'Продолжить знакомство' : 'Познакомиться'}
      </Button>
      {!going && (
        <Button variant="ghost" size="md" isMobile={isMobile} fullWidth onClick={onPickAnother}>
          Выбрать другого ассистента
        </Button>
      )}
    </div>
  );
}
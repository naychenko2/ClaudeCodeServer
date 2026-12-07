import { Button } from './Button';
import type { ButtonVariant } from './Button';
import { useIsMobileModal } from './useIsMobileModal';

interface ModalActionsProps {
  // Основное действие
  confirmLabel: string;
  onConfirm: () => void;
  confirmVariant?: ButtonVariant;   // primary | danger
  loading?: boolean;
  confirmDisabled?: boolean;
  // Вторичное действие
  cancelLabel?: string;
  onCancel: () => void;
}

// Единая пара действий для футера диалога. Десктоп: ряд, «Отмена» слева, основное
// действие справа (акцент за счёт большей доли ширины). Мобильная ветка каркаса Г
// (primitives.md «Диалог подтверждения»): опасная кнопка 48 сверху, под ней «Отмена» 48,
// фокус при открытии на «Отмене» (Enter и Esc не сработают опасным действием).
export function ModalActions({
  confirmLabel, onConfirm, confirmVariant = 'primary',
  loading, confirmDisabled, cancelLabel = 'Отмена', onCancel,
}: ModalActionsProps) {
  const isMobile = useIsMobileModal();
  if (isMobile) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, width: '100%' }}>
        <Button
          variant={confirmVariant}
          size="lg"
          isMobile
          fullWidth
          loading={loading}
          disabled={confirmDisabled}
          onClick={onConfirm}
        >
          {confirmLabel}
        </Button>
        <Button variant="secondary" size="lg" isMobile fullWidth autoFocus onClick={onCancel}>
          {cancelLabel}
        </Button>
      </div>
    );
  }
  return (
    <div style={{ display: 'flex', gap: 10, width: '100%' }}>
      <div style={{ flex: 1 }}>
        <Button variant="secondary" size="md" fullWidth onClick={onCancel}>
          {cancelLabel}
        </Button>
      </div>
      <div style={{ flex: 1.5 }}>
        <Button
          variant={confirmVariant}
          size="md"
          fullWidth
          loading={loading}
          disabled={confirmDisabled}
          onClick={onConfirm}
        >
          {confirmLabel}
        </Button>
      </div>
    </div>
  );
}

// Подтверждение удаления чата с вводом имени (M2-B3) — одно на все входы:
// список проекта (SessionList), шапка открытого чата и мобильный сегмент. Удаление
// необратимо (транскрипт и вложения уходят с чатом), поэтому подтверждение — не
// галочка «ок», а набор имени: случайный тап по красной кнопке чат не убивает.
//
// Двойной тап «Удалить» — один запрос: замок держится до ответа (busy), второй тап
// в окно полёта уходит впустую; промис onConfirm показывает спиннер на кнопке —
// гасить диалог раньше ответа значит врать про результат.
import { useState } from 'react';
import { C, FONT, FS, MODAL_W } from '../../lib/design';
import { Field, Modal, ModalActions, TextField } from '../ui';

// Имя, которое человек должен набрать: как чат показан в списке и в заголовке
// (пустое имя — заглушка вызывающего, например «Новый чат»)
export function canConfirmChatDelete(displayName: string, typed: string): boolean {
  return typed.trim().length > 0 && typed.trim() === displayName.trim();
}

export function ChatDeleteDialog({ displayName, busy = false, onConfirm, onCancel }: {
  displayName: string;
  // Запрос в полёте: кнопка заблокирована, повторный тап ничего не шлёт
  busy?: boolean;
  // Промис: спиннер кнопки живёт до его исхода; отказ показывает вызывающий
  onConfirm: () => Promise<unknown> | void;
  onCancel: () => void;
}) {
  const [typed, setTyped] = useState('');
  const matched = canConfirmChatDelete(displayName, typed);
  return (
    <Modal
      title="Удалить чат?"
      width={MODAL_W.confirm}
      onClose={onCancel}
      footer={
        <ModalActions
          confirmLabel="Удалить"
          confirmVariant="danger"
          confirmDisabled={!matched || busy}
          loading={busy}
          onConfirm={() => { if (matched && !busy) void onConfirm(); }}
          onCancel={onCancel}
        />
      }
    >
      <p style={{ margin: '0 0 10px', fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.45 }}>
        Чат «<strong style={{ color: C.textPrimary, fontWeight: 600 }}>{displayName}</strong>» будет удалён
        без возможности восстановления.
      </p>
      <Field label="Введите название чата, чтобы подтвердить">
        <TextField
          autoFocus
          value={typed}
          onChange={setTyped}
          // Enter подтверждает только при совпадении имени — иначе та же, что у кнопки
          onEnter={() => { if (matched && !busy) void onConfirm(); }}
          placeholder={displayName}
          invalid={!!typed.trim() && !matched}
        />
      </Field>
      {!!typed.trim() && !matched && (
        <p data-testid="chat-delete-mismatch" role="alert"
          style={{ margin: '10px 0 0', fontSize: FS.xs, color: C.dangerText, lineHeight: 1.45, fontFamily: FONT.sans }}>
          Название не совпадает — подтверждение недоступно.
        </p>
      )}
    </Modal>
  );
}

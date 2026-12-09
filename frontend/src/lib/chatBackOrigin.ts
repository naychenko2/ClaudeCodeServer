// «Назад» из чата, открытого кнопкой «Написать» в профиле персоны, ведёт в профиль
// (screens-hub.md, «Переходы по экранам», строка persona: «Написать» → чат,
// «назад» из чата — сюда). Источник — адрес профиля (#/personas/{id}); запись
// валидна ТОЛЬКО для чата, который открыли этой кнопкой, поэтому привязана к chatId:
// «назад» из чата, открытого иначе, остаётся обычным возвратом к списку.
//
// Потребитель — ChatsPage.backToList: забирает адрес и шлёт его в App событием
// cc-open-url (тот же канал, что у диплинков уведомлений) — App переключит раздел
// на «Персоны», а PersonasPage откроет профиль по cc_pending_persona_id.
const KEY = 'cc_chat_back_origin';

export interface ChatBackOrigin {
  chatId: string;
  url: string;
}

// Записывает источник «назад» для чата, открытого «Написать».
export function setChatBackOrigin(chatId: string, url: string): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ chatId, url } satisfies ChatBackOrigin));
  } catch {
    // хранилище недоступно (приватный режим) — «назад» останется обычным, без падения
  }
}

// Забирает адрес профиля, если запись относится к ЭТОМУ чату. Чужая (устаревшая)
// запись снимается молча: «назад» из другого чата не должен вести в чужой профиль.
export function takeChatBackOrigin(chatId: string): string | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ChatBackOrigin | null;
    sessionStorage.removeItem(KEY);
    return parsed && typeof parsed.url === 'string' && parsed.chatId === chatId
      ? parsed.url
      : null;
  } catch {
    return null;
  }
}
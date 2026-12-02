// Хук удалённого поиска по чатам (CS-5): debounce 250 мс, один живой запрос,
// поздний ответ не затирает новый. q остаётся у владельца (filters.search в
// useChatFilters / FilterBar) — хук его не хранит и не чинит, только читает.
//
// Конкурентность (контракт шага): побеждает последний epoch+q+scope. Каждый запуск
// поднимает epoch; ответ и отказ проверяют свой epoch — чужой отбрасывается.
// AbortSignal хука доходит до fetch (request() объединяет его со своим таймером),
// поэтому отменённый запрос не доезжает до состояния вовсе. Отказ (429/503/таймаут/
// сеть) не роняет список: состояние 'error' — и вызывающий показывает title-only,
// прежним предикатом. Ничейный reject здесь невозможен: у then/catch есть обе ветки.
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../lib/api';
import type { ChatFilters } from '../../lib/chatFilters';
import {
  SEARCH_DEBOUNCE_MS, SEARCH_LIMIT,
  archivedAxisOf, dedupeByChatId, matchSearchItem, searchKey, shouldRunRemote,
  type ChatSearchItem, type SearchScope,
} from './search';

export type ChatSearchStatus = 'idle' | 'short' | 'loading' | 'results' | 'none' | 'error';

export interface ChatSearchState {
  status: ChatSearchStatus;
  // Строки выдачи: серверный порядок (не пересортировывается), дедуп по chatId,
  // оси фильтра применены. Пусто при 'error' — вызывающий в этот момент чатит сам.
  items: ChatSearchItem[];
  // Строк в ответе до осей фильтра: нужно для честной строки «N скрыто фильтрами»
  // вместо «ничего не найдено», когда нашёл сервер, а оси скрыли.
  rawCount: number;
  // complete=false — ответ усечён (догон индекса, ошибки, потолок): «возможно, не все».
  complete: boolean;
  // contentSearched=false — сервер честно искал только по названию.
  contentSearched: boolean;
}

// Ответ последнего запроса по своему ключу. Ключ — q+охват+ось архива: ответ,
// написанный под другим ключом, не читается никогда, даже если он пришёл позже.
type RawState =
  | { kind: 'loading'; key: string }
  | { kind: 'error'; key: string }
  | { kind: 'response'; key: string; items: ChatSearchItem[]; complete: boolean; contentSearched: boolean };

const IDLE: ChatSearchState = { status: 'idle', items: [], rawCount: 0, complete: true, contentSearched: false };

export function useChatSearch(opts: {
  // q из фильтров области (владелец — FilterBar); хук не пишет его обратно
  q: string;
  // Охват: SessionList — свой projectId, ChatList — явный global
  scope: SearchScope;
  // Оси фильтра, применяемые к ответу (title-предикат среди них нет — matchSearchItem)
  filters: ChatFilters;
  // Активна ли зона поиска: закрытая зона запрос не делает (пустая выдача без запроса)
  active: boolean;
}): { state: ChatSearchState; retry: () => void } {
  const { q, scope, filters, active } = opts;
  const [raw, setRaw] = useState<RawState | null>(null);
  // Ручка «Повторить» (состояние отказа): тот же ключ, новый запрос. В ключ он не
  // входит — менялся бы только попыт, а не смысл запроса.
  const [attempt, setAttempt] = useState(0);
  const epochRef = useRef(0);

  // Ключ запроса — ровно то, что меняет запрос. Прочие оси фильтра (персона, тип,
  // состояние, теги) его не меняют: они применяются к уже принятому ответу ниже.
  const key = searchKey(q, scope, archivedAxisOf(filters));
  const run = active && shouldRunRemote(q);

  useEffect(() => {
    if (!run) return;
    const epoch = epochRef.current + 1;
    epochRef.current = epoch;
    const ctrl = new AbortController();
    // Состояние ожидания — сразу, до debounce: поле уже принято, и молчание в этот
    // момент читалось бы «ничего не найдено». Повтор по тому же ключу без этой строки
    // остался бы в прежнем «отказе» до нового ответа.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- состояние синхронизируется с началом внешнего запроса, а не с другим состоянием React
    setRaw({ kind: 'loading', key });
    const timer = setTimeout(() => {
      api.chats
        .search({ q, scope, archived: archivedAxisOf(filters), limit: SEARCH_LIMIT }, ctrl.signal)
        .then((res) => {
          // Поздний ответ прежнего запроса: новый уже начат (или начат другой q) —
          // он не имеет права появиться под текущим.
          if (epochRef.current !== epoch) return;
          setRaw({
            kind: 'response', key,
            items: dedupeByChatId(res.items), complete: res.complete, contentSearched: res.contentSearched,
          });
        })
        .catch(() => {
          // Отменён этим же эффектом (смена q/охвата, закрытие зоны, unmount) — не отказ:
          // aborted именно нашего контроллера достаточно, чужого abort здесь быть не может.
          if (ctrl.signal.aborted) return;
          if (epochRef.current !== epoch) return;
          // 429/503/таймаут/сеть: title-only fallback, текст — у вызывающего.
          setRaw({ kind: 'error', key });
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      // Отмена доходит до fetch: висящий запрос не должен доехать до следующего.
      ctrl.abort();
    };
    // Исходные данные запроса (q/охват/ось архива) покрывает ключ: он и есть их
    // произведение. Остальные оси фильтра на запрос не влияют — не должны его и
    // перезапускать (иначе смена чипа статуса звала бы сервер заново).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, run, attempt]);

  const state = useMemo<ChatSearchState>(() => {
    if (!active) return IDLE;
    if (!shouldRunRemote(q)) {
      // Пустое поле — обычный список (зона рисует недавние и правило). Одно слово —
      // объяснение следующего шага, без запроса к серверу.
      return q.trim() ? { ...IDLE, status: 'short' } : IDLE;
    }
    if (!raw || raw.key !== key || raw.kind === 'loading') return { ...IDLE, status: 'loading' };
    if (raw.kind === 'error') return { ...IDLE, status: 'error' };
    const match = matchSearchItem(filters);
    const items = raw.items.filter(match);
    return {
      status: items.length ? 'results' : 'none',
      items,
      rawCount: raw.items.length,
      complete: raw.complete,
      contentSearched: raw.contentSearched,
    };
  }, [active, q, key, raw, filters]);

  // «Повторить» из состояния отказа: тот же q и охват, новый запрос.
  return { state, retry: () => setAttempt(a => a + 1) };
}

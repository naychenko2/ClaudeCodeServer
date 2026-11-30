// SessionSnapshot — read-only снимок живого сессии (CLI-TUI-5; §3 разреза полноэкранного
// клиента). Источник правды — ChatSessionController: снимок есть его состояние, а не вторая
// копия ленты. Ключ — sessionId; revision монотонно растёт на каждое изменение вида,
// epoch — поколение восстановления (connectionEpoch): поздняя работа старого поколения
// отбрасывается контроллером и в вид не входит.
//
// Снимок не живёт без контроллера: его собирает controller.snapshot() из своего состояния
// в момент вызова. Потребитель (inline-презентер, TUI) ничего в нём не меняет и не хранит
// как свою правду.

import type { PendingMessage } from '../protocol/serverMessages.ts';
import type { RendererStyle } from '../terminal/renderer.ts';

/**
 * Строка ленты в порядке её появления. `print` — содержимое ленты (реплики, ответы,
 * снимки очереди, служебные строки; `style: 'error'` — та же строка с маркером «! »,
 * но она остаётся в stdout, как делал print(x, 'error')), `error` — строка отказа в
 * stderr (то, что шло через renderer.error напрямую), `status` — строка состояния
 * (текущий ход), `stream` — кусок потока ответа, `endStream` — закрытие потока (оно
 * не строка, но без него порядок лент не полный: «Итог:» идёт после конца потока).
 * Виды разведены: inline-презентер выводит их в разные слоты терминала (stdout /
 * stderr / status / поток), TUI — в разные области кадра.
 * `event` у status — однократное событие состояния (итог хода, обрыв и восстановление
 * связи, orphaned): оно остаётся в истории чата и в ленте кадра; status без отметки —
 * транзиентный прогресс («Размышление…», «Инструмент…»), который в ленте не оставляют:
 * он описывал момент, а не событие. Различие знает только контроллер — здесь оно
 * записано, а не догадывается рендером по тексту.
 */
export type FeedLine =
  | { kind: 'print'; text: string; style: RendererStyle }
  | { kind: 'error'; text: string }
  | { kind: 'status'; text: string; style: RendererStyle; event?: boolean }
  | { kind: 'stream'; text: string }
  | { kind: 'endStream' };

/**
 * Read-only снимок живого сессии. Все поля — состояние контроллера на момент `revision`.
 */
export type SessionSnapshot = {
  /** Сейчас открытый чат; null — чат не открыт. */
  sessionId: string | null;
  /** Номер этого кадра вида: монотонно растёт на каждое изменение. */
  revision: number;
  /** Поколение восстановления: результат старого поколения контроллер отбрасывает сам. */
  epoch: number;
  /** Строки ленты в порядке их появления (print/status; поток — отдельно). */
  feed: readonly FeedLine[];
  /** Идёт ли сейчас поток ответа и его текст до текущего момента. */
  streaming: boolean;
  streamTail: string;
  /** Очередь сообщений: серверный порядок; потребитель ничего в нём не меняет и не изымает. */
  pending: readonly PendingMessage[];
  /** Число ожидающих ответов запросов разрешения. */
  permissionCount: number;
  /** Модель текущего чата; null — до session_started. */
  model: string | null;
};

/** Подписчик снимка. Отказ слушателя не обрывает ход контроллера (он ловится на вызове). */
export type SnapshotListener = (snapshot: SessionSnapshot) => void;

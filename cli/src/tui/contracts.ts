// Публичные контракты экрана (CLI-TUI-15): чем экран подключается к данным.
// Сигнатуры — ровно те, что держал app.ts до выделения: старый экран реэкспортирует
// их из этого файла, будущий JSVision-экран подключается к ним же. Здесь только
// типы-швы; поведение над ними — в actions.ts и snapshot-binding.ts.

import { type CatalogChat, type SearchOutcome, type Unsubscribe } from '../catalog/store.ts';
import type { RecentOpenRecord } from '../config.ts';
import type { LiveSession } from '../session/controller.ts';
import type { SessionSnapshot, SnapshotListener } from '../session/snapshot.ts';

/** Загрузка каталога выбранного scope (совпадает с CatalogLive.setProject). */
export type CatalogLoader = {
  setProject(projectId: string | null): Promise<void>;
};

/**
 * Экран читает живой вид: шов LiveSession (отправка, прерывание, разрешения) плюс
 * снимник и подписка на него — то, что публично отдаёт ChatSessionController.
 */
export type LiveScreen = LiveSession & {
  snapshot(): SessionSnapshot;
  subscribe(listener: SnapshotListener): () => void;
};

/** Read-only срез каталога, который читает экран (именно его getters, не мутации). */
export type CatalogSource = {
  scopeKeys(): string[];
  project(id: string): { id: string; name: string } | undefined;
  projectChatCount(projectId: string): number;
  chatsOf(scopeKey: string): string[];
  chat(id: string): Readonly<CatalogChat> | undefined;
  recentView(records: readonly RecentOpenRecord[], serverUrl: string, userId: string): RecentOpenRecord[];
  filterScope(scopeKey: string, filter: string): string[];
  searchChats(query: string): SearchOutcome;
  subscribe(listener: () => void): Unsubscribe;
};

/** Срез «Недавних» текущего профиля (тот же, что даёт RecentStore). */
export type RecentSource = {
  forProfile(): RecentOpenRecord[];
  record(chatId: string, projectId: string | null, openedAt: string): void;
};

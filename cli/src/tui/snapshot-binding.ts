// SnapshotBinding — единственное место, где снимник живой сессии входит в экран
// (CLI-TUI-15). Подписка на LiveScreen и revision-guard здесь, а не в экземпляре
// View: старый TuiApp и будущий JSVision FeedView одного процесса получают снимки
// через один binding, и поздний кадр старого поколения не перетирает свежий вид ни у
// одного из них.
//
// Что binding НЕ делает: не рисует и не знает про кадры. Он держит current —
// последний принятый снимник — и на каждый принятый зовит listener владельца.

import type { SessionSnapshot } from '../session/snapshot.ts';
import type { LiveScreen } from './contracts.ts';

export type SnapshotBindingOptions = {
  live: LiveScreen;
  /** Принятый снимник: владелец перечитывает своё состояние и перерисовывается. */
  onSnapshot: (snapshot: SessionSnapshot) => void;
};

export class SnapshotBinding {
  private readonly live: LiveScreen;
  private readonly onSnapshot: (snapshot: SessionSnapshot) => void;
  private current: SessionSnapshot;
  private unsubscribe: (() => void) | null = null;

  constructor(options: SnapshotBindingOptions) {
    this.live = options.live;
    this.onSnapshot = options.onSnapshot;
    this.current = this.live.snapshot();
  }

  /** Последний принятый снимник: его читает рендер на каждый кадр. */
  snapshot(): SessionSnapshot {
    return this.current;
  }

  /**
   * Подписаться на снимники (один раз на экран). Порядок в start(): ДО первого
   * кадра — чтобы первый кадр не был пустым.
   */
  subscribe(): () => void {
    if (this.unsubscribe !== null) return this.unsubscribe;
    const off = this.live.subscribe((snapshot) => this.apply(snapshot));
    this.unsubscribe = off;
    return off;
  }

  /** Отписаться. Идемпотентно. */
  unsubscribeNow(): void {
    if (this.unsubscribe === null) return;
    const off = this.unsubscribe;
    this.unsubscribe = null;
    off();
  }

  /**
   * Снимник применяется по revision: поздний кадр старого поколения для того же
   * чата не перетирает вид. Это ровно тот guard, что был в TuiApp.onSnapshot.
   */
  private apply(snapshot: SessionSnapshot): void {
    if (snapshot.revision < this.current.revision) return;
    this.current = snapshot;
    this.onSnapshot(snapshot);
  }
}

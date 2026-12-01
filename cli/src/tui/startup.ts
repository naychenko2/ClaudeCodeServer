// Защищённый подъём каталога для TUI-пути (CLI-TUI-10, доработка по вердикту 82420167).
// Инвариант: в TUI каталог поднят всегда (без start() список проектов пуст всегда —
// дефект 5a3ae5dd), а отказ хаба — строка ленты (startupNotice), не падение экрана
// (голый await на недоступном хабе ронял весь TUI reject'ом connect'а).
// Шаг поднят из runTui именно для того, чтобы этот инвариант проверялся тестом
// (test/catalog.test.ts): пропущенный или снятый start() краснит его, а не только
// opt-in PTY-smoke, который видит лишь ?1049h и заголовок.

import type { CatalogLive } from '../catalog/live.ts';

/** Ровно та поверхность живого каталога, которой пользуется страж: его start(). */
export type CatalogStarter = Pick<CatalogLive, 'start'>;

/**
 * Поднять каталог и вернуть замечание экрана: undefined — каталог поднят и список
 * загружен; непустая строка — причина, по которой хаб отказал. Сам вызов никогда не
 * reject'ит: экран входит в любом случае.
 */
export async function startCatalogSafely(catalog: CatalogStarter): Promise<string | undefined> {
  try {
    await catalog.start();
    return undefined;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    // Честно про этот случай: фоновой попытки подъёма каталога нет (автоподъём
    // транспорта действует на закрытие установленного соединения, hub/client.ts).
    // Обещание «связь восстановится сама» здесь было бы неправдой.
    return `Каталог не поднят: ${reason}. Список будет пуст, пока хаб не ответит.`;
  }
}

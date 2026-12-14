// M2-W1L: адаптеры и тела личной области мобильных панелей — «Файлы» личного чата,
// «Звук из Личного» и «Ферма» (локальные модели, только админу). Шов для интегратора:
// реестры K1/K2 (mobilePanels.ts, mobilePanelBodies.tsx) и общая шторка — шаги S0/S1,
// включение в реестр делает интегратор с отдельной сверкой ключей; этот файл их НЕ правит.
//
// Адаптер personalGate (строки K1 → цели): получает РАЗРЕШЁННЫЕ строки резолвера
// (resolveMobilePanels, kind:'personal') и накладывает личные гейты. Допуск не
// расширяет: строки нет — цели нет (тот же принцип, что у pluginGate в M2-W1X).
//   • files — папка «Личного» (псевдо-проект personal-files:{чат}, личный маршрут
//     api-слоя): нужен НАСТОЯЩИЙ id чата — до id не делается запрос по фиктивному
//     чату (sessionId null — цели нет);
//   • personal-sound — вклад манифеста audioEditor (isAvailable: projectId === null),
//     тело — листовая версия панели (PersonalSoundPanel layout='sheet');
//   • localModel («Ферма») — только админу (chatPanelDefAllowed) И при доступном
//     вкладе; цель — штатная модалка меню «⋯ ещё» (presentation 'modal'), не тело
//     шторки: своя модалка не заводится, запуск генерации не происходит.
// Строки остальных ключей (chatContext, plan, agents, …) — тела других шагов волны W1,
// адаптер их игнорирует. Проектный проводник здесь не выдаётся: единственный файловый
// путь — псевдо-проект personalFilesProject(sessionId), маршруты 'personal'.
//
// Конкурентность (personalRace): createPersonalRace — схлопывание двойного тапа по
// файлу/версии по паре (чат, путь): пока запрос в полёте, повторный тап цели не даёт.
// Поколение области: после A→B запоздалый ответ A не применяется; возврат в тот же
// чат A (A→B→A) поколение НЕ откатывает — старый ответ того же чата тоже
// отбрасывается. Отказ (apply с ok=false) операцию освобождает: причина показывается
// вызывающим, повтор возможен, ввод не теряется.
import type { ReactNode } from 'react';
import type { WorkspacePanelDefCtx } from '../../../lib/subsystems/registryCore';
import { PersonalFilesPanel } from '../../../features/files/PersonalFilesPanel';
import { PersonalSoundPanel } from '../../../features/audioEditor/panel/PersonalSoundPanel';

// Ключи личной области, которые обрабатывает этот адаптер
export const PERSONAL_KEYS = ['files', 'personal-sound', 'localModel'] as const;
export type PersonalGateKey = (typeof PERSONAL_KEYS)[number];

// Заголовки целей — тот же вывод, что у каталога и манифестов (panelCatalog.ts:189,
// manifest.tsx localModel «Ферма», personalFilesProject «Мои файлы»)
const TITLES: Record<PersonalGateKey, string> = {
  files: 'Мои файлы',
  'personal-sound': 'Звук из Личного',
  localModel: 'Ферма',
};

// Личные гейты адаптера: id чата, роль и доступность вкладов (те же геттеры, что
// держат модалку меню «⋯ ещё» — адаптер не перепроверяет их, а только применяет)
export interface PersonalGateCtx {
  // Id личного чата; null — чат не выбран: «Файлы» цели не дают (запрос по
  // фиктивному чату до id не делается)
  sessionId: string | null;
  // Роль владельца чата (chatPanelDefAllowed: «Ферма» в личном чате — только админу)
  isAdmin: boolean;
  // Доступность вклада personal-sound (WorkspacePanelDefApi.isAvailable(null))
  soundDefAvailable: boolean;
  // Доступность вклада localModel (тот же геттер, что у штатной модалки)
  farmDefAvailable: boolean;
}

// Цель адаптера: строка разрешённого набора, проверенная личным гейтом
export interface PersonalGateTarget {
  key: PersonalGateKey;
  // sheet — тело шторки (тела этого файла); modal — штатная модалка «⋯ ещё»
  presentation: 'sheet' | 'modal';
  title: string;
}

// Адаптер разрешённых строк K1 → цели. Порядок результата — исходный порядок строк;
// дубли ключей схлопываются. Чужой ключ (нет среди PERSONAL_KEYS — тела других шагов
// волны) цели не даёт.
export function personalGate(
  rows: readonly { key: string }[],
  ctx: PersonalGateCtx,
): PersonalGateTarget[] {
  const out: PersonalGateTarget[] = [];
  const seen = new Set<PersonalGateKey>();
  for (const row of rows) {
    if (!(PERSONAL_KEYS as readonly string[]).includes(row.key)) continue;
    const key = row.key as PersonalGateKey;
    switch (key) {
      case 'files':
        // Личная папка существует у чата: до id запрос не делается
        if (ctx.sessionId === null) continue;
        break;
      case 'personal-sound':
        if (!ctx.soundDefAvailable) continue;
        break;
      case 'localModel':
        if (!ctx.isAdmin || !ctx.farmDefAvailable) continue;
        break;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, presentation: key === 'localModel' ? 'modal' : 'sheet', title: TITLES[key] });
  }
  return out;
}

// Цель по ключу (сохранённая раскладка, REVEAL): точное совпадение, отката на
// первую цель нет. Ключа нет среди целей (чужая роль, выключенный вклад, чат не
// выбран) — null: ни открытия, ни запроса панели.
export function personalGateTarget(
  targets: readonly PersonalGateTarget[],
  key: string | null,
): PersonalGateTarget | null {
  if (!key) return null;
  return targets.find(t => t.key === key) ?? null;
}

// Ключ пары (чат, путь) — JSON-массив: путь с любым содержимым не склеится ложно
const raceKey = (sessionId: string, path: string): string => JSON.stringify([sessionId, path]);

// Гонка открытия файла/версии личной области (personalRace):
//   • двойной тап по (чат, путь) — вторая цель не получает, пока первая в полёте;
//   • смена чата (enter) поднимает поколение: запоздалые ответы прежней области
//     отбрасываются ДО применения; возврат в тот же чат (A→B→A) поколение не
//     откатывает — старый ответ того же чата тоже отбрасывается;
//   • отказ (apply ok=false) операцию освобождает: причина показывается вызывающим,
//     повтор возможен, ввод пользователя не теряется.
export interface PersonalRace {
  // Смена области/чата (A→B): новое поколение; прежние операции недействительны
  enter(sessionId: string | null): number;
  generation(): number;
  // Начало открытия: null — дубль в полёте или чужой/несуществующий чат
  begin(sessionId: string | null, path: string): number | null;
  // Применение ответа: true — только в ТЕКУЩЕМ поколении и текущего чата и только
  // если операция всё ещё в полёте; ok=false — отказ (операция освобождена)
  apply(gen: number, sessionId: string, path: string, ok: boolean): boolean;
  // Завершение без ответа (вьюер закрыт): операция освобождается для повтора.
  // Поколение из begin сверяется: поздний finish прежнего поколения (асинхронный
  // teardown вьюера, .finally прежнего запроса) НЕ трогает запись свежего
  // поколения — иначе свежее открытие теряется и дедуп новой операции исчезает
  finish(sessionId: string, path: string, gen: number): void;
}

export function createPersonalRace(): PersonalRace {
  let generation = 0;
  let current: string | null = null;
  const inflight = new Map<string, number>();
  return {
    enter(sessionId) {
      generation += 1;
      current = sessionId;
      return generation;
    },
    generation: () => generation,
    begin(sessionId, path) {
      if (sessionId === null || sessionId !== current) return null;
      const k = raceKey(sessionId, path);
      // Двойной тап: первая цель ещё в полёте ТЕКУЩЕГО поколения — вторая открытия
      // не даёт. Записи прежнего поколения (возврат A→B→A) не блокируют: они
      // замещаются свежей целью, а её запоздалый ответ отсекается проверкой
      // поколения в apply
      if (inflight.get(k) === generation) return null;
      inflight.set(k, generation);
      return generation;
    },
    apply(gen, sessionId, path, ok) {
      // Поколение и чат проверяются ДО применения: поздний A после A→B не доходит
      // до B, а прежняя генерация A после A→B→A — не оживает, хотя чат совпал
      if (gen !== generation) return false;
      if (sessionId !== current) return false;
      const k = raceKey(sessionId, path);
      if (inflight.get(k) !== gen) return false;
      inflight.delete(k);
      return ok;
    },
    finish(sessionId, path, gen) {
      // Проверка поколения: finish чужого (прежнего) поколения не освобождает
      // запись, поставленную свежим begin
      const k = raceKey(sessionId, path);
      if (inflight.get(k) !== gen) return;
      inflight.delete(k);
    },
  };
}

// Тело шторки «Мои файлы» (мобильный режим): панель сама переключает api-слой на
// личный маршрут псевдо-проектом personal-files:{чат} — проектный проводник сюда
// не приходит. Шапку рисует общая шапка шторки (hidePanelTitle внутри панели).
export function personalFilesBody(sessionId: string): ReactNode {
  return <PersonalFilesPanel sessionId={sessionId} isMobile />;
}

// Тело «Звук из Личного»: листовая версия панели — тот же вклад-рендер, что у
// десктопа (manifest.tsx: layout = ctx.isMobile ? 'sheet' : 'column'), здесь —
// явно 'sheet'. Запуск генерации панель не делает: только выбор основного звука
// и «В контекст».
export function personalSoundBody(ctx: WorkspacePanelDefCtx): ReactNode {
  return <PersonalSoundPanel ctx={ctx} layout="sheet" />;
}
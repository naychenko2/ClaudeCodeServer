// M2-W1P: шов мобильной шторки — ЕДИНЫЙ вход в тела «Заметки», «Персонажи»
// и «Голоса» (K2-реестр mobilePanelBodies.tsx, разрез 63897123 §2, волна W1-П).
// Каталог «Все панели» и событие REVEAL (K6, у хозяина) ведут в ОДНУ точку —
// projectLibraryBody(key, ctx): у модуля нет своих слушателей window,
// прослушивание события не становится выбором.
//
//   • notes — список заметок ТЕКУЩЕГО проекта (ProjectNotesPanel, фильтр
//     source === projectId): тап по заметке → заметка в центре, шторка
//     закрывается и ставится возврат хозяина (ctx.requestReturn), «назад»
//     возвращает шторку. В безымянный общий список заметка не отправляется
//     (макет 3f5980bb proposal.md:83).
//   • characters / voices — существующие вклады слота
//     (mobilePanelBodies.tsx:229-230, путь ContextSheet.LibrarySheet): тело
//     рисует подсистема через ctx.defRender, библиотека здесь НЕ копируется.
//
// Адаптер libraryGate НЕ расширяет допуск: в цели попадают только строки
// разрешённого набора K1 проектной области (личной области у проектных ключей
// нет вовсе) и только при доступном вкладе (isAvailable — роль/модуль).
//
// Конкурентность (libraryRace): выбор объекта — через контроллер
// createLibrarySelection. Двойной тап по одному объекту сливается в один
// вызов хозяина; после смены области (проект/чат/ревизия) запоздалый
// результат прежней области отбрасывается по поколению, а замещённой
// попытки (повторный выбор того же пути A→B→A#2) — по номеру попытки:
// маркер и баннер трогает только ТЕКУЩАЯ попытка; отказ (в том числе
// 409-конфликт заметки) отдаётся причине без автоматических повторов — ввод
// и выбор не теряются, повтор делает человек; отказ, пришедший после
// замещения выбора, отбрасывается молча — баннер не появляется поверх чужого
// успеха.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { MobileBodyCtx } from '../mobilePanelBodies';
import type { MobilePanelScope } from '../mobilePanels';
// Тело «Заметки» К2 переиспользует панель проекта — названный образец шага
// M2-W1P (карточка: features/notes/ProjectNotesPanel.tsx:19,76). У фичи нет
// index.ts: завести его — правка соседнего файла вне объёма шага («только два
// файла», реестр и каталог — интегратор). Доступ к панели заперт подсистемой
// notes (PANEL_SUBSYSTEM): резолвер K1 не выдаёт ключ без включённой подсистемы.
// eslint-disable-next-line module/no-cross-feature-import -- переиспользование панели проекта телом K2 по постановке шага
import { ProjectNotesPanel } from '../../../features/notes/ProjectNotesPanel';
import { C, FS, SP } from '../../../lib/design';

// ── Ключи проектной библиотеки ──
export type ProjectLibraryKey = 'notes' | 'characters' | 'voices';
export const PROJECT_LIBRARY_KEYS: readonly ProjectLibraryKey[] = ['notes', 'characters', 'voices'];

// ── Адаптер допуска (libraryGate): строки K1 → цели проектной библиотеки ──

// Цель: ключ библиотеки, привязанный к projectId (заметки — только текущего
// проекта; цели «в безымянный общий список» не бывает).
export interface ProjectLibraryTarget {
  key: ProjectLibraryKey;
  projectId: string;
}

// Строка разрешённого набора K1 (MobilePanelEntry резолвера — достаточно ключа).
export type ProjectLibraryRow = { key: string };

// Зависимости допуска: доступность вкладов слота (workspace-panel-def) — тот же
// предикат, которым резолвер спрашивает isAvailable (роль, модуль, состав).
export interface ProjectLibraryGateDeps {
  defAvailable(key: ProjectLibraryKey, projectId: string | null): boolean;
}

// Цели проектной библиотеки из строк K1. Порядок — исходный порядок строк;
// дубли схлопываются. Проверка ОБЛАСТИ: в личной области (scope.kind !==
// 'project') проектных ключей нет вовсе — 0 целей, 0 запросов панели.
// characters/voices становятся целью только при доступном вкладе; чужие
// ключи (files, pluginPanels, __tools__ и т.п.) цели не делают.
export function libraryGate(
  rows: readonly ProjectLibraryRow[],
  scope: MobilePanelScope,
  deps: ProjectLibraryGateDeps,
): ProjectLibraryTarget[] {
  if (scope.kind !== 'project') return [];
  const projectId = scope.project.id;
  const out: ProjectLibraryTarget[] = [];
  const seen = new Set<ProjectLibraryKey>();
  for (const row of rows) {
    const key = row?.key as ProjectLibraryKey | undefined;
    if (!key || !PROJECT_LIBRARY_KEYS.includes(key) || seen.has(key)) continue;
    if (key !== 'notes' && !deps.defAvailable(key, projectId)) continue;
    out.push({ key, projectId });
    seen.add(key);
  }
  return out;
}

// Выбранная по ключу цель: каталог и событие открывают ту же строку. Ключа
// нет среди целей (личная область, вклад недоступен, чужой ключ) — null:
// отката на первую цель нет, тело не рисуется и запросов не делает.
export function libraryGateTarget(
  targets: readonly ProjectLibraryTarget[],
  key: string | null,
): ProjectLibraryTarget | null {
  if (!key) return null;
  return targets.find(t => t.key === (key as ProjectLibraryKey)) ?? null;
}

// ── Контроллер выбора (libraryRace) ──

// Область выбора: проектная библиотека живёт в области проекта и чата.
// Ревизия списка/данных входит в сверку: смена ревизии — новая область
// применения, запоздалый результат прежней отбрасывается.
export interface LibrarySelectionScope {
  projectId: string;
  sessionId: string | null;
  revision?: string | number | null;
}

// Причина отказа для показывающего слой: conflict — 409-конфликт (заметку
// изменили, пока открыто): не перезаписываем, повтор — за человеком.
// В проводке тела «Заметки» 409 при открытии недостижим по построению
// (открытие — чтение; NoteConflictError приходит только при сохранении):
// ветка сохранена как страховка generic-контракта хозяина (open может
// вернуть обещание и отклониться чем угодно) — требование о конфликте
// закрыто на контроллере заметок при сохранении (хвост M2-W1P, п.4:
// решение — не удалять, задокументировать).
export interface LibrarySelectionReject {
  reason: string;
  conflict: boolean;
}

export interface LibrarySelectionHost {
  // Открыть объект (заметку): возврат к хозяину. Может вернуть обещание —
  // дождаться его необязательно, но запоздалый результат после смены
  // области отбрасывается.
  open: (path: string) => void | Promise<unknown>;
  onReject?: (reject: LibrarySelectionReject) => void;
}

export interface LibrarySelection {
  // Смена области (проект/чат/ревизия): поколение растёт, выбор не переносится.
  retarget(scope: LibrarySelectionScope): void;
  // Явный выбор объекта: true — применён в текущей области. Повторный выбор
  // того же объекта (двойной тап) — сливается, второй вызов false, хозяин
  // зовётся один раз. Повторный выбор после переключения маркера (A→B→A) —
  // новая попытка: гейт отказа/успеха идёт по номеру попытки, а не по пути.
  select(path: string): Promise<boolean>;
  // Снятие выбора (закрытие без ухода): состояние чистое, вызовов хозяину нет.
  deselect(): void;
  readonly selected: string | null;
}

// Контроллер выбора библиотеки. Инварианты:
//   • «прослушивание не выбор»: select зовётся ТОЛЬКО явным тапом; событие
//     K6 и перерендер состояние не меняют;
//   • двойной тап по тому же объекту — одна запись (один вызов хозяина);
//   • запоздалый результат A после смены области (проект, чат, ревизия) не
//     виден в B: сверка области и поколения перед применением;
//   • гейт — по НОМЕРУ ПОПЫТКИ, а не по пути: у каждого неслитого select свой
//     номер, catch и успешная ветка делают шаги только ТЕКУЩЕЙ попытки —
//     запоздалый результат замещённой попытки (A→B→A#2) не трогает маркер и
//     баннер более свежей;
//   • отказ (в том числе 409): выбор откатывается, причина уходит onReject —
//     но только если отказ пришёл для ТЕКУЩЕГО выбора; замещённый отказ
//     отбрасывается молча (баннер не появляется поверх чужого успеха),
//     автоматических повторов 0 — ничего чужого не сбрасываем и ввод не чистим.
export function createLibrarySelection(host: LibrarySelectionHost): LibrarySelection {
  let scope: LibrarySelectionScope | null = null;
  let generation = 0;
  let selected: string | null = null;
  // Номер попытки: растёт на каждый неслитый select. Повторный выбор того же
  // пути (A→B→A#2) — новая попытка: одного пути для гейта недостаточно
  // (блокер M2-W1Pд-2 — запоздалый отказ A#1 проходил сравнение по пути).
  let attemptSeq = 0;
  const sameScope = (a: LibrarySelectionScope, b: LibrarySelectionScope): boolean =>
    a.projectId === b.projectId
    && a.sessionId === b.sessionId
    && (a.revision ?? null) === (b.revision ?? null);
  return {
    retarget(next: LibrarySelectionScope): void {
      if (!scope || !sameScope(scope, next)) {
        generation++;
        selected = null;
      }
      scope = next;
    },
    async select(path: string): Promise<boolean> {
      // Области нет (тело ещё не привязано к области) — не открываем.
      if (!scope) return false;
      // Двойной тап: выбор уже этот — сливаем в первую запись.
      if (selected === path) return false;
      selected = path;
      const gen = generation;
      const attempt = ++attemptSeq;
      try {
        await host.open(path);
      } catch (e) {
        // Запоздалый отказ после смены области не показываем: баннер старой
        // области не имеет права появиться в новом теле (хвост M2-W1P, п.1);
        // выбор в этой ситуации уже откатан самим retarget.
        if (generation !== gen) return false;
        // Замещённая попытка (начался новый выбор — другой объект или
        // повторный выбор того же пути A→B→A#2): отказ отбрасывается молча,
        // маркер и баннер не трогаются. Гейт — по номеру попытки, а не по
        // пути: запоздалый отказ A#1 приходит, когда selected === path, и
        // сравнение по пути пропустило бы его — баннер появился бы поверх
        // заметки, открытой успехом A#2 (блокер M2-W1Pд-2).
        if (attempt !== attemptSeq) return false;
        // Свой отказ (попытка ещё текущая): откат и баннер причины. Сверка
        // selected === path остаётся для края deselect: после снятия выбора
        // — молчание (хвост R-M2-W1P-хвосты: чужой маркер не стираем и
        // не зовём onReject поверх чужого выбора).
        if (selected === path) {
          selected = null;
          const err = e as { status?: number; name?: string; message?: string };
          host.onReject?.({
            reason: err?.message ?? 'Не удалось открыть заметку',
            conflict: err?.status === 409 || err?.name === 'NoteConflictError',
          });
        }
        return false;
      }
      // Запоздалый результат: область сменилась, пока шло открытие — в B не
      // применяем (выбор уже принадлежит новой области).
      if (generation !== gen) return false;
      // Открытие применено: выбор не «залипает» — повторный тап по той же
      // заметке после возврата работает. Маркер снимаем, только если он всё
      // ещё наш: попытка ТЕКУЩАЯ и маркер наш (зеркало гейта отказа —
      // запоздалый успех A#1 не стирает маркер идущей A#2; хвост M2-W1P,
      // п.2: пока шло открытие, мог начаться выбор другого объекта).
      // Замещённый успех по-прежнему возвращает true — булев контракт не
      // меняем.
      if (attempt === attemptSeq && selected === path) selected = null;
      return true;
    },
    deselect(): void {
      selected = null;
    },
    get selected(): string | null {
      return selected;
    },
  };
}

// ── Тело K2: единый вход каталога и события ──

// Тело проектной библиотеки по ключу. Каталог («Все панели») и событие REVEAL
// (K6 — слушатель у хозяина, ensureMobilePanel) вызывают ОДНУ эту функцию:
// одно и то же тело, своих слушателей 0. characters/voices — существующий
// путь вкладов (ctx.defRender, WorkspacePage.renderSlotDef), не копия.
export function projectLibraryBody(key: ProjectLibraryKey, ctx: MobileBodyCtx): ReactNode {
  if (key === 'notes') return <ProjectNotesMobileBody ctx={ctx} />;
  if (key === 'characters' || key === 'voices') return ctx.defRender(key);
  return null;
}

// Тело «Заметки»: список текущего проекта + уход в заметку через контроллер
// выбора. Своя шапка не рисуется: имя панели и «назад» даёт общая шапка
// MobilePanelSheet («окна в окне» нет, MobilePanelSheet.tsx:10-11).
function ProjectNotesMobileBody({ ctx }: { ctx: MobileBodyCtx }) {
  const [reason, setReason] = useState<string | null>(null);
  const selRef = useRef<LibrarySelection | null>(null);
  // Колбэки хозяина читаются из АКТУАЛЬНОГО ctx: контроллер создаётся один раз,
  // а хост перерисовывает тело со свежими замыканиями.
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  if (!selRef.current) {
    selRef.current = createLibrarySelection({
      open: (path: string) => {
        // Заметка → назад: шторка закрывается и ставится возврат хозяина —
        // тот же путь, что у тел files/tasks реестра (mobilePanelBodies.tsx:119).
        ctxRef.current.requestReturn();
        ctxRef.current.openFileFromTree(path);
      },
      onReject: ({ reason: text }) => setReason(text),
    });
  }
  // Смена области (проект/чат) — новое поколение: запоздалое открытие
  // старой области отбрасывается, и старый баннер причины не переживает
  // смену области (хвост M2-W1P, п.5). Ревизия в тело не приходит —
  // хранится в scope по умолчанию (null): «отсев по ревизии» в этой
  // проводке всегда null===null. Источник ревизии даст интегратор при
  // включении projectLibraryBody в реестр K2 (шаг W3, хвост M2-W1P, п.6) —
  // контроллер сверяет её, едва она появится.
  useEffect(() => {
    setReason(null);
    selRef.current?.retarget({ projectId: ctx.project.id, sessionId: ctx.session?.id ?? null });
  }, [ctx.project.id, ctx.session?.id]);
  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {/* Причина отказа — строка под шапкой шторки, не модалка: ввод и список
          на месте, повтор — тапом по заметке (автоматических повторов нет) */}
      {reason && (
        <div data-library-reason="" role="alert" style={{
          flexShrink: 0, padding: `${SP.xs}px ${SP.md}px`, fontSize: FS.xs,
          color: C.dangerText, background: C.dangerBg, borderBottom: `1px solid ${C.dangerBorder}`,
        }}>
          {reason}
        </div>
      )}
      <ProjectNotesPanel
        projectId={ctx.project.id}
        activeFilePath={ctx.openFile}
        onOpenFile={path => {
          setReason(null);
          void selRef.current?.select(path);
        }}
      />
    </div>
  );
}
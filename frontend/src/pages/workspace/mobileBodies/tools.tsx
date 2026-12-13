// M2-W2O · инструменты на мобиле: вызов навыка из «Команд» (skillCall), терминал
// (termExit), сервис (serviceExit), причины отказа MCP-подключений (toolReason) и
// конкурентность (toolsRace). Шов для интегратора: реестр тел (mobilePanelBodies.tsx)
// и набор панелей (mobilePanels.ts) — шаги W3/S0, этот файл их НЕ правит и только
// экспортирует адаптеры и тела.
//
// Контракты соседей:
//   • Ключ: «проект + источник/имя навыка» (skillCallKey) либо id процесса —
//     замок операций toolsRace стоит по паре (проект, id, действие).
//   • События: onChanged (состав навыков перечитан — тело отдаёт его хосту, как
//     SkillsMobileList), onClose ОТДЕЛЬНО от onStop: закрытие экрана терминала или
//     сервиса процесс НЕ останавливает (termExit/serviceExit); подписки журнала
//     снимаются при уходе (ServiceJournal).
//   • Лимиты: допуск считает хост (матрица проекта + deviceOfflineLabel —
//     toolsGateFromProject), тело его НЕ перепроверяет и разрешения НЕ меняет —
//     только применяет готовый гейт: при запрете тело не монтируется (0 запросов,
//     0 запусков).
//   • Порядок: __tools__ (MCP-подключения) отдельно от terminal и preview
//     (proposal, «оставить отдельно от терминала») — причины MCP живут чистым
//     адаптером mcpToolReason, без своего тела и без слияния с другими разделами.
//
// Конкурентность (toolsRace): замок по проекту, id и действию (createToolsRace —
// двойной тап не даёт второго запуска/остановки); поколение области растёт при
// смене A→B и при уходе, поэтому старый журнал, ошибка и завершение A не меняют B
// (ServiceJournal, ToolsRace.apply). Отказ показывается тостом с причиной и
// ручным повтором: без автоповтора, без необработанных исключений, выбор и ввод
// пользователя сохраняются.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import {
  ChevronLeft, Clipboard, Play, Plus, Search, Server, Square, Terminal as TerminalIcon, X,
} from 'lucide-react';
import type { Project, ProjectService, SkillInfo, SkillsData } from '../../../types';
import type { TerminalInfo } from '../../../lib/terminalSignalr';
import { sendTerminalInput } from '../../../lib/terminalSignalr';
import { joinPreviewLog, leavePreviewLog, onPreviewMessage } from '../../../lib/signalr';
import { C, FONT, FS, R, SP } from '../../../lib/design';
import { CapabilityUnavailable } from '../../../components/CapabilityGate';
import { Button, EmptyState, IconButton, TextField, Toggle } from '../../../components/ui';
import { ICON_SIZE, ICON_STROKE } from '../../../components/ui/icons';
import { api } from '../../../lib/api';
import { showToast } from '../../../lib/toast';
import { useSkillMuted, setSkillMuted } from '../../../lib/skillsMute';
import { deviceOfflineLabel } from '../../../lib/projectCapabilities';
import { SkeletonRows, ScreenErrorTile } from '../sheetScreenKit';
import { TerminalView } from '../../../components/terminal/TerminalView';

// ── Допуск: гейт запуска по допуску (матрица проекта + агент устройства) ────────

export interface ToolsLaunchGate {
  // Матрица проекта (хост: useProjectFeature) — «разрешено ли вообще»
  allowed: boolean;
  // Агент устройства доступен (хост: deviceOfflineLabel(project) === null)
  agentOnline: boolean;
  // Причина матрицы (хост: featureReason) — показывается вместо общей
  reason?: string | null;
  // Причина офлайна (хост: deviceOfflineLabel) — по умолчанию «Устройство
  // проекта не в сети»
  offlineReason?: string | null;
}

// Запуск по допуску: и раздел разрешён, и агент устройства на связи. При запрете
// или офлайне тела не монтируются — 0 запросов, 0 запусков терминала и сервиса.
export function toolsLaunchAllowed(gate: ToolsLaunchGate): boolean {
  return gate.allowed && gate.agentOnline;
}

// Причина, по которой раздел недоступен СЕЙЧАС (null — работает). Офлайн
// устройства конкретнее и временен, матрица — постоянна.
export function toolsGateReason(gate: ToolsLaunchGate): string | null {
  if (!gate.agentOnline) return gate.offlineReason ?? 'Устройство проекта не в сети';
  if (!gate.allowed) return gate.reason ?? 'Раздел недоступен для этого проекта';
  return null;
}

// Гейт из проекта: агент онлайн, если deviceOfflineLabel не даёт причины. У
// серверных проектов устройства нет — label null, раздел уезжает на сервер.
export function toolsGateFromProject(project: Project | null | undefined, allowed: boolean): ToolsLaunchGate {
  const offline = deviceOfflineLabel(project);
  return { allowed, agentOnline: offline === null, offlineReason: offline };
}

// ── Адаптер: skillCall — вызов навыка из «Команд» (M2-B2) ─────────────────────

export type SkillSource = 'project' | 'global' | 'workflow' | 'plugin';

// Цель вызова: навык каталога под ключом «проект + источник + имя». Ключ
// составной: одноимённый проектный и глобальный навык — легальная ситуация
// (SkillsPanel.tsx:498-499), ключ по одному имени выбирал бы не тот навык.
export interface SkillCallTarget {
  key: string;
  projectId: string;
  source: SkillSource;
  skill: SkillInfo;
}

export function skillCallKey(projectId: string, source: SkillSource, name: string): string {
  return `${projectId}|${source}:${name}`;
}

// Цели вызова из состава навыков: порядок источников прежний (секции
// SkillsMobileList — проектные, глобальные, workflow, плагины), дубли ключей
// схлопнуты. Запрет (allowed=false) или нет данных — 0 целей.
export function skillCallTargets(
  projectId: string,
  data: SkillsData | null | undefined,
  allowed: boolean,
): SkillCallTarget[] {
  if (!allowed || !data) return [];
  const out: SkillCallTarget[] = [];
  const seen = new Set<string>();
  const push = (source: SkillSource, skills: SkillInfo[] | undefined) => {
    for (const skill of skills ?? []) {
      const key = skillCallKey(projectId, source, skill.name);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ key, projectId, source, skill });
    }
  };
  push('project', data.projectSkills);
  push('global', data.skills);
  push('workflow', data.workflows);
  push('plugin', data.plugins);
  return out;
}

// Цель по ключу: точное совпадение, отката на первую цель нет — чужой или
// устаревший ключ не должен вызывать чужой навык.
export function skillCallTarget(
  targets: readonly SkillCallTarget[],
  key: string | null,
): SkillCallTarget | null {
  if (!key) return null;
  return targets.find(t => t.key === key) ?? null;
}

export interface SkillCallDeps {
  allowed: boolean;
  // Вызов из «Команд» (B2): хост вставляет /имя в композер чата проекта. Тело
  // не отправляет ход само — только зовёт колбэк.
  invoke: (t: SkillCallTarget) => void;
}

// Вызов навыка: ровно ОДИН invoke по допуску и существующей цели. Недопущенный
// навык или пустая цель — 0 вызовов. Автоповтора нет.
export function skillCall(target: SkillCallTarget | null, deps: SkillCallDeps): boolean {
  if (!target || !deps.allowed) return false;
  deps.invoke(target);
  return true;
}

// Поиск по каталогу навыков: имя (с «/» и без) и описание. Пустой запрос — весь
// список без изменений.
export function skillSearch(targets: readonly SkillCallTarget[], query: string): SkillCallTarget[] {
  const q = query.trim().toLowerCase().replace(/^\//, '');
  if (!q) return [...targets];
  return targets.filter(t =>
    t.skill.name.toLowerCase().includes(q) || t.skill.description.toLowerCase().includes(q));
}

// ── Адаптер: toolReason — причины отказа MCP-подключений ───────────────────────

export type McpUnavailableReason = 'нужен вход' | 'нет ключа';

// Почему подключение сервера не работает. Зеркало authReason ToolsMobilePanel
// (components/tools/ToolsSidebar.tsx:873-877): адаптер экспортируется отдельно,
// чтобы интегратор __tools__ подключил его БЕЗ правки реестра и без тяжёлого
// импорта сайдбара в мобильное тело. Встроенным серверам без auth-блока причину
// даёт status ('needs-auth' → «нужен вход»).
export function mcpToolReason(
  auth: { kind: string; hasSecret: boolean; hasTokens: boolean },
  status?: { status?: string | null } | null,
): McpUnavailableReason | null {
  if (auth.kind === 'oauth2') return auth.hasTokens ? null : 'нужен вход';
  if ((auth.kind === 'apikey' || auth.kind === 'bearer') && !auth.hasSecret) return 'нет ключа';
  return status?.status === 'needs-auth' ? 'нужен вход' : null;
}

// ── Адаптер: toolsRace — замок по (проект, id, действию) и поколение области ──

export interface ToolsRace {
  // Смена области (проект/сервис/терминал; id=null — уход): новое поколение,
  // прежние операции недействительны
  enter(projectId: string, id: string | null): number;
  generation(): number;
  // Начало операции: null — дубль в полёте (замок по проекту, id и действию)
  // или чужая/несуществующая область
  begin(projectId: string, id: string, action: string): number | null;
  // Применение ответа: true — операция ТЕКУЩЕГО поколения и области consumed
  // (замок снят: и успех, и отказ освобождают повтор). false — запоздалый
  // ответ ушедшей области: он ничего не освобождает и не показывает
  apply(gen: number, projectId: string, id: string, action: string): boolean;
  // Завершение без ответа (экран ушёл): операция освобождается для повтора.
  // Поколение из begin сверяется: поздний finish прежнего поколения не трогает
  // запись свежего поколения
  finish(projectId: string, id: string, action: string, gen: number): void;
}

export function createToolsRace(): ToolsRace {
  let generation = 0;
  let current: { projectId: string; id: string } | null = null;
  const inflight = new Map<string, number>();
  const opKey = (projectId: string, id: string, action: string) =>
    `${projectId}|${id}|${action}`;
  return {
    enter(projectId, id) {
      generation += 1;
      current = id === null ? null : { projectId, id };
      return generation;
    },
    generation: () => generation,
    begin(projectId, id, action) {
      if (!current || current.projectId !== projectId || current.id !== id) return null;
      const k = opKey(projectId, id, action);
      // Двойной тап: та же операция в полёте ТЕКУЩЕГО поколения — второй тап
      // не даёт. Записи прежнего поколения не блокируют: замещаются свежей
      // целью, а её запоздалый ответ отсекается проверкой поколения в apply
      if (inflight.get(k) === generation) return null;
      inflight.set(k, generation);
      return generation;
    },
    apply(gen, projectId, id, action) {
      // Поколение и область проверяются ДО применения: запоздалый A после A→B
      // не доходит до B
      if (gen !== generation) return false;
      if (!current || current.projectId !== projectId || current.id !== id) return false;
      const k = opKey(projectId, id, action);
      if (inflight.get(k) !== gen) return false;
      inflight.delete(k);
      return true;
    },
    finish(projectId, id, action, gen) {
      const k = opKey(projectId, id, action);
      if (inflight.get(k) !== gen) return;
      inflight.delete(k);
    },
  };
}

// ── Тело «Навыки»: поиск, детали, настройка, вызов из «Команд» ────────────────

export interface ToolsSkillsBodyProps {
  projectId: string;
  // Допуск хоста (матрица + агент): при запрете тело не монтируется
  gate: ToolsLaunchGate;
  // Вызов из «Команд» (M2-B2): хост вставляет /имя навыка в композер чата
  invoke: (t: SkillCallTarget) => void;
  // Состав перечитан — хост обновляет свой снимок (контракт соседа, как у
  // SkillsMobileList onChanged)
  onChanged?: (d: SkillsData) => void;
}

const SKILL_SOURCE_LABEL: Record<SkillSource, string> = {
  project: 'Проект',
  global: 'Глобальный',
  workflow: 'Workflow',
  plugin: 'Плагин',
};

// Тело «Навыки»: поиск по каталогу, строки 56, детали навыка (описание,
// параметры, файл), разрешённая настройка — «скрыт в проекте» (стор skillsMute,
// как у SkillsMobileList) и вызов из «Команд». При запрете НЕ МОНТИРУЕТСЯ
// (ранний возврат до хуков): 0 запросов списка, 0 вызовов.
export function ToolsSkillsBody(props: ToolsSkillsBodyProps) {
  if (!toolsLaunchAllowed(props.gate)) {
    return <CapabilityUnavailable feature="skills" title="Навыки недоступны" reason={toolsGateReason(props.gate)} />;
  }
  return <ToolsSkillsBodyInner {...props} />;
}

function ToolsSkillsBodyInner({ projectId, gate, invoke, onChanged }: ToolsSkillsBodyProps) {
  const [data, setData] = useState<SkillsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  // Детали открыты по ТОЧНОМУ ключу цели (source:name в составе projectId):
  // одноимённые навыки разных источников не путаются
  const [openKey, setOpenKey] = useState<string | null>(null);
  const muted = useSkillMuted(projectId);

  // Колбэк через ref: инлайн-функция родителя не должна пересоздавать load
  const onChangedRef = useRef(onChanged);
  useEffect(() => { onChangedRef.current = onChanged; });

  const load = useCallback(() => {
    setLoading(true);
    return api.skills.list(projectId)
      .then(d => { setData(d); setError(null); onChangedRef.current?.(d); })
      .catch(() => setError('Не удалось загрузить скиллы и агенты'))
      .finally(() => setLoading(false));
  }, [projectId]);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- начальная загрузка списка навыков
  useEffect(() => { void load(); }, [load]);

  // Гейт уже применён обёрткой; состав пересобирается из АКТУАЛЬНЫХ данных,
  // allowed проверяется при вызове (допуск могут отозвать вживую)
  const targets = skillCallTargets(projectId, data, true);
  const filtered = skillSearch(targets, query);
  const open = skillCallTarget(targets, openKey);

  if (loading) return <SkeletonRows count={4} height={56} />;
  if (error) return <ScreenErrorTile message={error} onRetry={() => void load()} />;

  if (open) {
    return (
      <SkillDetail
        projectId={projectId}
        target={open}
        muted={muted.has(open.skill.name)}
        onBack={() => setOpenKey(null)}
        onCall={() => {
          // Вызов из «Команд»: ровно один invoke по допуску; после вызова —
          // возврат к списку (ход отправляет хост-композер)
          if (skillCall(open, { allowed: toolsLaunchAllowed(gate), invoke })) setOpenKey(null);
        }}
      />
    );
  }

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {/* Поиск по каталогу навыков: TextField из кита — тот же вид, что у
          ChatSearchField (type="search", тач-цель 40) */}
      <div style={{
        flexShrink: 0, display: 'flex', alignItems: 'center', gap: SP.xs,
        padding: `${SP.xs}px ${SP.sm}px`,
      }}>
        <div style={{ position: 'relative', flex: 1, minWidth: 0 }}>
          <Search size={ICON_SIZE.xs} strokeWidth={ICON_STROKE}
            style={{
              position: 'absolute', left: SP.sm, top: '50%', transform: 'translateY(-50%)',
              color: C.textMuted, pointerEvents: 'none',
            }} />
          <TextField
            type="search"
            value={query}
            onChange={setQuery}
            placeholder="Поиск навыка"
            ariaLabel="Поиск навыка"
            inputMode="search"
            style={{ height: 40, fontSize: FS.md, paddingLeft: 28 }}
          />
        </div>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: `0 ${SP.xs}px ${SP.sm}px` }}>
        {filtered.length === 0 ? (
          <EmptyState
            compact
            icon={<Search size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
            title={targets.length === 0 ? 'Навыков нет' : 'Ничего не найдено'}
            subtitle={targets.length === 0
              ? 'Навыки ставятся плагином или папкой .claude/skills — тогда их можно вызвать здесь.'
              : `По запросу «${query.trim()}» навыков нет. Попробуйте другое слово.`}
          />
        ) : filtered.map(t => (
          <button
            key={t.key}
            type="button"
            data-testid={`skill-row-${t.key}`}
            onClick={() => setOpenKey(t.key)}
            style={{
              width: '100%', minHeight: 56, display: 'flex', alignItems: 'center', gap: SP.sm,
              padding: `${SP.xs}px ${SP.sm}px`, borderRadius: R.lg, border: 'none',
              background: 'transparent', cursor: 'pointer', textAlign: 'left', fontFamily: FONT.sans,
            }}
          >
            <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: SP.xs, minWidth: 0 }}>
                <span style={{
                  fontFamily: FONT.mono, fontSize: FS.md, fontWeight: 600, color: C.textHeading,
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }}>
                  /{t.skill.name}
                </span>
                <span style={{
                  flexShrink: 0, fontSize: FS.xs, color: C.textMuted,
                  border: `1px solid ${C.borderLight}`, borderRadius: R.sm, padding: '0 5px',
                }}>
                  {SKILL_SOURCE_LABEL[t.source]}
                </span>
                {muted.has(t.skill.name) && (
                  <span style={{ flexShrink: 0, fontSize: FS.xs, color: C.textMuted }}>скрыт</span>
                )}
              </span>
              {t.skill.description && (
                <span style={{
                  fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.4,
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }}>
                  {t.skill.description}
                </span>
              )}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

// Детали навыка: описание, параметры (argumentHint), файл, разрешённая настройка
// «скрыт в проекте» и вызов из «Команд».
function SkillDetail({ projectId, target, muted, onBack, onCall }: {
  projectId: string;
  target: SkillCallTarget;
  muted: boolean;
  onBack: () => void;
  onCall: () => void;
}) {
  return (
    <div
      data-testid="skill-detail"
      style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
    >
      <div style={{
        flexShrink: 0, display: 'flex', alignItems: 'center', gap: SP.xs,
        padding: `${SP.xs}px ${SP.sm}px`, borderBottom: `1px solid ${C.border}`,
      }}>
        <IconButton isMobile size="md" ariaLabel="Назад к списку навыков" title="Назад" onClick={onBack}>
          <ChevronLeft size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
        </IconButton>
        <span style={{
          flex: 1, minWidth: 0, fontFamily: FONT.mono, fontSize: FS.md, fontWeight: 600, color: C.textHeading,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>
          /{target.skill.name}
        </span>
        <span style={{ flexShrink: 0, fontSize: FS.xs, color: C.textMuted }}>
          {SKILL_SOURCE_LABEL[target.source]}
        </span>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: SP.sm, display: 'flex', flexDirection: 'column', gap: SP.sm }}>
        {target.skill.description && (
          <p style={{ margin: 0, fontSize: FS.md, color: C.textSecondary, fontFamily: FONT.sans, lineHeight: 1.5 }}>
            {target.skill.description}
          </p>
        )}
        {target.skill.argumentHint && (
          <div style={{ fontSize: FS.sm, color: C.textSecondary, fontFamily: FONT.sans }}>
            Параметры:{' '}
            <code style={{
              fontFamily: FONT.mono, fontSize: FS.sm, color: C.textPrimary,
              background: C.bgInset, borderRadius: R.sm, padding: '1px 6px',
            }}>
              /{target.skill.name} {target.skill.argumentHint}
            </code>
          </div>
        )}
        <div style={{
          fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted, overflowWrap: 'anywhere',
        }}>
          {target.skill.filePath}
        </div>
        {/* Разрешённая настройка: скрыть навык в этом проекте. Стор по имени
            (skillsMute): одноимённые навыки разных источников делят пометку —
            прежнее поведение SkillsMobileList. Запись персистентна */}
        <div style={{
          display: 'flex', alignItems: 'center', gap: SP.sm, minHeight: 56,
          padding: `${SP.xs}px ${SP.sm}px`, borderRadius: R.lg, border: `1px solid ${C.borderLight}`,
        }}>
          <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
            <span style={{ fontSize: FS.md, fontWeight: 600, color: C.textHeading, fontFamily: FONT.sans }}>
              Скрывать в проекте
            </span>
            <span style={{ fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.sans, lineHeight: 1.4 }}>
              Навык не подсказывается в «/»-командах чатов проекта
            </span>
          </span>
          {/* В DETAIL-режиме тумблер — сам элемент управления (в списке строка
              переключает навык целиком, здесь переключателя кликают напрямую) */}
          <span style={{ flexShrink: 0, display: 'inline-flex' }}>
            <Toggle
              checked={!muted}
              onChange={() => setSkillMuted(projectId, target.skill.name, !muted)}
              ariaLabel={`${target.skill.name} в проекте`}
              isMobile
            />
          </span>
        </div>
      </div>
      {/* Вызов из «Команд» (B2): хост вставляет /имя в композер */}
      <div style={{ flexShrink: 0, padding: SP.sm, borderTop: `1px solid ${C.border}` }}>
        <Button
          variant="primary"
          size="md"
          fullWidth
          isMobile
          dataTestId="skill-call"
          leftIcon={<Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
          onClick={onCall}
        >
          Вызвать
        </Button>
      </div>
    </div>
  );
}


// ── Тело «Терминал»: клавиши, вставка, явная остановка ─────────────────────────

export interface ToolsTerminalBodyProps {
  projectId: string;
  terminals: TerminalInfo[];
  activeTerminalId: string | null;
  gate: ToolsLaunchGate;
  onSelect: (id: string | null) => void;
  onCreate: () => void;
  // Явная остановка терминала (образец «явной остановки» — ToolsSidebar.tsx:269):
  // единственное место, откуда уход неспешен
  onStop: (id: string) => void | Promise<unknown>;
  // Закрытие экрана: шторка уходит, процесс терминала ПРОДОЛЖАЕТ РАБОТАТЬ
  // (termExit: назад, закрытие и смена проекта — 0 остановок)
  onClose: () => void;
}

// Клавиши, которых нет у мобильной клавиатуры (proposal: «клавиши и вставка над
// клавиатурой»). Последовательности — те же ESC-коды, что печатает xterm.
const TERMINAL_KEYS: readonly { label: string; data: string; aria: string }[] = [
  { label: 'Esc', data: '\x1b', aria: 'Escape' },
  { label: 'Tab', data: '\t', aria: 'Tab' },
  { label: '↑', data: '\x1b[A', aria: 'Стрелка вверх' },
  { label: '↓', data: '\x1b[B', aria: 'Стрелка вниз' },
  { label: '←', data: '\x1b[D', aria: 'Стрелка влево' },
  { label: '→', data: '\x1b[C', aria: 'Стрелка вправо' },
  { label: '/', data: '/', aria: 'Слэш' },
  { label: '|', data: '|', aria: 'Вертикальная черта' },
];

const keyBtnStyle: CSSProperties = {
  flexShrink: 0,
  minHeight: 40,
  minWidth: 40,
  padding: `0 ${SP.sm}px`,
  border: `1px solid ${C.borderLight}`,
  borderRadius: R.md,
  background: C.bgInset,
  color: C.textSecondary,
  fontFamily: FONT.mono,
  fontSize: FS.sm,
  fontWeight: 600,
  cursor: 'pointer',
};

// Тело «Терминал»: чипы терминалов, экран xterm, клавиши и вставка над
// клавиатурой. При запрете или офлайне НЕ МОНТИРУЕТСЯ: 0 остановок, 0 запусков.
export function ToolsTerminalBody(props: ToolsTerminalBodyProps) {
  if (!toolsLaunchAllowed(props.gate)) {
    return <CapabilityUnavailable feature="terminal" title="Терминал недоступен" reason={toolsGateReason(props.gate)} />;
  }
  return <ToolsTerminalBodyInner {...props} />;
}

function ToolsTerminalBodyInner({
  projectId, terminals, activeTerminalId, onSelect, onCreate, onStop, onClose,
}: ToolsTerminalBodyProps) {
  // Загон живёт ровно тело: ленивая инициализация через state (ref во время
  // рендера не читаем — react-hooks/refs)
  const [race] = useState(() => createToolsRace());

  // Выбранный терминал: активный, если он в списке, иначе первый (тот же rule,
  // что у TerminalPanelContent — panels.tsx:71)
  const sel = terminals.find(t => t.id === activeTerminalId) ?? terminals[0] ?? null;

  // Область (проект, терминал): смена терминала или проекта поднимает поколение —
  // запоздалое завершение/отказ остановки прежней области не меняют новую
  useEffect(() => { race.enter(projectId, sel?.id ?? null); }, [projectId, sel?.id, race]);

  // Клавиша → ровно ОДИН ввод выбранному терминалу. sendTerminalInput гасит
  // ошибки сервера сама (терминал мог закрыться), catch — от необработанного
  // отклонения
  const sendKey = (data: string) => {
    const id = sel?.id;
    if (!id) return;
    void Promise.resolve(sendTerminalInput(id, data)).catch(() => { /* терминал закрыт — ввод игнорируем */ });
  };

  // Вставка из буфера: id ЗАФИКСИРОВАН на тапе — поздний ответ буфера не уходит
  // другому терминалу; отказ — тост с причиной, ввод и выбор не теряются
  const paste = () => {
    const id = sel?.id;
    if (!id) return;
    void (async () => {
      try {
        const text = await navigator.clipboard.readText();
        if (!text) return;
        await sendTerminalInput(id, text);
      } catch {
        showToast('Терминал', 'Не удалось вставить: буфер обмена недоступен');
      }
    })();
  };

  // Явная остановка: замок (проект, id, действие) — двойной тап не шлёт два
  // stop; отказ — тост с причиной, замок снят (повтор возможен, автоповтора нет).
  // Тост — только если операцию ПОТРЕБИЛ текущий контекст: запоздалый отказ
  // ушедшего терминала/проекта не показывается
  const stopTerminal = () => {
    const s = sel;
    if (!s) return;
    const gen = race.begin(projectId, s.id, 'stop');
    if (gen === null) return;
    Promise.resolve(onStop(s.id))
      .then(() => { race.apply(gen, projectId, s.id, 'stop'); })
      .catch(e => {
        if (race.apply(gen, projectId, s.id, 'stop')) {
          showToast('Терминал', e instanceof Error && e.message ? e.message : 'Не удалось остановить терминал');
        }
      });
  };

  return (
    <div
      data-testid="tools-terminal"
      style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
    >
      {/* Верх: чипы терминалов, создание, явная остановка и ЗАКРЫТИЕ (процесс
          продолжает работать — termExit) */}
      <div style={{
        flexShrink: 0, display: 'flex', alignItems: 'center', gap: 4,
        padding: `${SP.xxs}px ${SP.sm}px`, borderBottom: `1px solid ${C.border}`,
        overflowX: 'auto',
      }}>
        {terminals.map(t => (
          <button
            key={t.id}
            type="button"
            data-testid={`term-chip-${t.id}`}
            aria-pressed={sel?.id === t.id}
            onClick={() => onSelect(t.id)}
            style={{
              flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 6,
              minHeight: 40, padding: `4px 10px`, borderRadius: R.md,
              border: `1px solid ${sel?.id === t.id ? C.accent : C.border}`,
              background: sel?.id === t.id ? C.accentMuted : 'transparent',
              color: sel?.id === t.id ? C.accent : C.textSecondary,
              fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: 600, cursor: 'pointer',
            }}
          >
            <span style={{
              width: 8, height: 8, borderRadius: '50%', flexShrink: 0,
              background: t.status === 'running' ? C.success : C.textMuted,
            }} />
            {t.name}
          </button>
        ))}
        <IconButton isMobile size="md" ariaLabel="Новый терминал" title="Новый терминал" onClick={onCreate}>
          <Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
        </IconButton>
        {sel && (
          <IconButton
            isMobile
            size="md"
            tone="danger"
            ariaLabel={`Остановить терминал: ${sel.name}`}
            title="Остановить терминал"
            onClick={stopTerminal}
          >
            <Square size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          </IconButton>
        )}
        <div style={{ flex: 1 }} />
        <IconButton isMobile size="md" ariaLabel="Закрыть терминал" title="Закрыть — терминал продолжит работать" onClick={onClose}>
          <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
        </IconButton>
      </div>

      {sel ? (
        <>
          {/* Экран терминала: xterm живёт в TerminalView (он пересоздаётся при
              смене terminalId); уход с экрана процесс не останавливает */}
          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <TerminalView terminalId={sel.id} visible />
          </div>
          {/* Клавиши и вставка над клавиатурой: тацели ≥40 (proposal, п. «тач-цели») */}
          <div style={{
            flexShrink: 0, display: 'flex', alignItems: 'center', gap: 6,
            padding: `${SP.xs}px ${SP.sm}px`, borderTop: `1px solid ${C.border}`,
            overflowX: 'auto',
          }}>
            {TERMINAL_KEYS.map(k => (
              <button
                key={k.label}
                type="button"
                aria-label={k.aria}
                data-testid={`term-key-${k.label}`}
                onClick={() => sendKey(k.data)}
                style={keyBtnStyle}
              >
                {k.label}
              </button>
            ))}
            <button
              type="button"
              aria-label="Вставить из буфера обмена"
              data-testid="term-paste"
              onClick={paste}
              style={{ ...keyBtnStyle, display: 'inline-flex', alignItems: 'center', gap: 6, fontFamily: FONT.sans }}
            >
              <Clipboard size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              Вставка
            </button>
          </div>
        </>
      ) : (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <EmptyState
            compact
            icon={<TerminalIcon size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
            title="Терминалов нет"
            subtitle="Создайте терминал — он живёт в проекте; закрытие этого экрана процесс не останавливает."
            action={
              <Button variant="dashed" size="sm" onClick={onCreate} leftIcon={<Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}>
                Новый терминал
              </Button>
            }
          />
        </div>
      )}
    </div>
  );
}

// ── Тело «Сервис»: состояние, журнал, явная остановка ──────────────────────────

export interface ToolsServiceBodyProps {
  projectId: string;
  // Сервис, выбранный в списке (null — не выбран)
  service: ProjectService | null;
  loading: boolean;
  error: string | null;
  gate: ToolsLaunchGate;
  onStart: (svc: ProjectService) => void | Promise<unknown>;
  onStop: (id: string) => void | Promise<unknown>;
  onRefresh: () => void;
  // Закрытие экрана сервиса: сервис ПРОДОЛЖАЕТ РАБОТАТЬ (serviceExit: назад,
  // закрытие и смена проекта — 0 остановок)
  onClose: () => void;
}

// Семантика статуса — та же таблица, что у ServicesMobileList
// (components/preview/PreviewView.tsx:312-322) и statusColor (PreviewView.tsx:243).
// Дублирование сознательное: импорт PreviewViewтянул бы PreviewLogView → xterm
// в мобильное тело, которое живёт без него.
function serviceStatusLabel(svc: ProjectService): string {
  switch (svc.status) {
    case 'started': return 'работает';
    case 'starting': return 'запускается';
    case 'partial': return 'часть запущена';
    case 'error': return 'ошибка';
    case 'external': return 'снаружи';
    default: return 'остановлен';
  }
}

function serviceStatusColor(status: string): string {
  switch (status) {
    case 'started': return C.success;
    case 'starting':
    case 'partial': return C.warning;
    case 'error': return C.danger;
    case 'external': return C.info;
    default: return C.textMuted;
  }
}

// ANSI-escape-последовательности: мобильный журнал читается как текст, коды
// цветов xterm-смысла не несут (срез — как в PreviewLogView, только без xterm)
// eslint-disable-next-line no-control-regex
const ANSI_RE = /[\u001b\u009b][[\]#;?()]*(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><]/g;

function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '');
}

// Журнал ОДНОГО сервиса: накопленный буфер (ответ joinPreviewLog) первым, живые
// строки preview_log — по мере прихода; строки раньше буфера копятся в очередь
// (тот же приём, что у PreviewLogView.tsx:66-87), иначе хвост лога оказался бы
// выше его начала. Поколение (serviceJournal): смена сервиса A→B и уход
// поднимают generation — запоздалый буфер, ошибка и завершение A не доходят
// до вида B. Подписки снимаются при уходе (leavePreviewLog с catch: соединение
// могло уже закрыться).
export function ServiceJournal({ projectId, serviceId }: { projectId: string; serviceId: string }) {
  const [text, setText] = useState('');
  const genRef = useRef(0);
  const boxRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    const gen = ++genRef.current;
    // Журнал нового сервиса — свой буфер: хвост прежнего сервиса здесь не живёт
    // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс журнала при смене сервиса
    setText('');
    const pending: string[] = [];
    let ready = false;
    // Единственный страж порядка: поколение. Уход и смена сервиса поднимают
    // generation — поздние ответы прежнего поколения отбрасываются ДО применения
    const alive = () => genRef.current === gen;

    const unsub = onPreviewMessage(projectId, msg => {
      if (!alive()) return;
      if (msg.type !== 'preview_log') return;
      // Журнал соответствует id сервиса: чужие строки (другой сервис) не рисуются
      if (msg.serviceId !== serviceId) return;
      const data = typeof msg.data === 'string' ? msg.data : '';
      if (!data) return;
      // Живые строки очищаются так же, как буфер: бэкенд шлёт один и тот же
      // сырой вывод и в joinPreviewLog, и в рассылку, а <pre> коды не интерпретирует
      if (ready) setText(prev => prev + stripAnsi(data));
      else pending.push(data);
    });

    joinPreviewLog(projectId, serviceId)
      .then(buffered => {
        if (!alive()) return;
        ready = true;
        setText(stripAnsi((buffered ?? '') + pending.join('')));
      })
      .catch(() => {
        if (!alive()) return;
        // Отказ подписки показывается, живой вывод после этого продолжается
        ready = true;
        setText(prev => prev + '[Не удалось подписаться на вывод сервиса]\n');
      });

    return () => {
      // Уход: поколение растёт — запоздалые ответы A отбрасываются; подписки
      // снимаются (контракт соседей: снять подписки при уходе)
      genRef.current += 1;
      unsub();
      void leavePreviewLog(projectId, serviceId).catch(() => { /* соединение уже закрыто */ });
    };
  }, [projectId, serviceId]);

  // Журнал читают живьём: новые строки — к низу
  useEffect(() => {
    const el = boxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text]);

  return (
    <pre
      ref={boxRef}
      data-testid="service-journal"
      style={{
        margin: 0, padding: SP.sm, minHeight: '100%', boxSizing: 'border-box',
        fontFamily: FONT.mono, fontSize: FS.xs, lineHeight: 1.5,
        color: C.textPrimary, background: C.bgInset,
        whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', overflowY: 'auto',
      }}
    >
      {text}
    </pre>
  );
}

// Тело «Сервис»: состояние, журнал, явная остановка/запуск, закрытие БЕЗ
// остановки (serviceExit). При запрете или офлайне НЕ МОНТИРУЕТСЯ: 0 остановок,
// 0 запусков.
export function ToolsServiceBody(props: ToolsServiceBodyProps) {
  if (!toolsLaunchAllowed(props.gate)) {
    return <CapabilityUnavailable feature="preview" title="Сервисы недоступны" reason={toolsGateReason(props.gate)} />;
  }
  return <ToolsServiceBodyInner {...props} />;
}

function ToolsServiceBodyInner({
  projectId, service, loading, error, onStart, onStop, onRefresh, onClose,
}: ToolsServiceBodyProps) {
  // Загон живёт ровно тело: ленивая инициализация через state (ref во время
  // рендера не читаем — react-hooks/refs)
  const [race] = useState(() => createToolsRace());

  // Область (проект, сервис): смена сервиса или проекта поднимает поколение —
  // старый запуск/остановка A не меняют B
  useEffect(() => { race.enter(projectId, service?.id ?? null); }, [projectId, service?.id, race]);

  if (loading) return <SkeletonRows count={3} height={56} />;
  if (error) return <ScreenErrorTile message={error} onRetry={onRefresh} />;
  if (!service) {
    return (
      <EmptyState
        compact
        icon={<Server size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
        title="Сервис не выбран"
        subtitle="Выберите сервис в списке «Сервисы» — здесь его состояние, журнал и остановка."
      />
    );
  }

  const running = service.status === 'started' || service.status === 'starting' || service.status === 'partial';
  const external = service.status === 'external';
  // Логи живут вместе с процессом: у упавшего инстанса журнала нет, причина —
  // в service.error (та же логика, что у PreviewView.tsx:48-51)
  const hasLogs = running;
  const port = service.runningPort ?? service.suggestedPort;
  const cmd = service.command ? `${service.command} ${service.args.join(' ')}`.trim() : service.name;

  // Запуск/остановка — под замком (проект, id, действие): двойной тап не шлёт
  // двух вызовов; отказ — тост с причиной, замок снят, автоповтора нет. Тост —
  // только если операцию потребил текущий контекст (не запоздалый A после A→B)
  const start = (svc: ProjectService) => {
    const gen = race.begin(projectId, svc.id, 'start');
    if (gen === null) return;
    Promise.resolve(onStart(svc))
      .then(() => { race.apply(gen, projectId, svc.id, 'start'); })
      .catch(e => {
        if (race.apply(gen, projectId, svc.id, 'start')) {
          showToast('Сервисы', e instanceof Error && e.message ? e.message : 'Не удалось запустить сервис');
        }
      });
  };
  const stop = (id: string) => {
    const gen = race.begin(projectId, id, 'stop');
    if (gen === null) return;
    Promise.resolve(onStop(id))
      .then(() => { race.apply(gen, projectId, id, 'stop'); })
      .catch(e => {
        if (race.apply(gen, projectId, id, 'stop')) {
          showToast('Сервисы', e instanceof Error && e.message ? e.message : 'Не удалось остановить сервис');
        }
      });
  };

  return (
    <div
      data-testid="tools-service"
      style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
    >
      {/* Состояние: точка, имя, статус словами, порт; ЗАКРЫТИЕ — не остановка */}
      <div style={{
        flexShrink: 0, display: 'flex', alignItems: 'center', gap: SP.xs,
        padding: `${SP.xs}px ${SP.sm}px`, borderBottom: `1px solid ${C.border}`,
      }}>
        <span style={{
          width: 8, height: 8, borderRadius: '50%', flexShrink: 0,
          background: serviceStatusColor(service.status),
        }} />
        <span style={{
          flex: 1, minWidth: 0, fontSize: FS.md, fontWeight: 600, color: C.textHeading, fontFamily: FONT.sans,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>
          {service.name}
        </span>
        <span style={{
          flexShrink: 0, fontSize: FS.xs, fontWeight: 600, fontFamily: FONT.sans,
          color: service.status === 'error' ? C.danger
            : service.status === 'started' ? C.success
            : external ? C.info : C.warning,
        }}>
          {serviceStatusLabel(service)}
        </span>
        {port != null && (
          <span style={{ flexShrink: 0, fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted }}>
            :{port}
          </span>
        )}
        <IconButton isMobile size="md" ariaLabel="Закрыть сервис" title="Закрыть — сервис продолжит работать" onClick={onClose}>
          <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
        </IconButton>
      </div>

      {/* Команда (или подпись внешнего процесса) */}
      <div style={{
        flexShrink: 0, padding: `${SP.xs}px ${SP.sm}px`,
        fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>
        {cmd}{external ? ' — запущен снаружи' : ''}
      </div>

      {/* Ошибка запуска: причина падения важнее всего остального
          (образец — PreviewView.tsx:210-224) */}
      {service.error && (
        <pre style={{
          flexShrink: 0, margin: `0 ${SP.sm}px ${SP.xs}px`, padding: SP.sm,
          fontFamily: FONT.mono, fontSize: FS.xs, lineHeight: 1.5, color: C.dangerText,
          background: C.dangerBg, border: `1px solid ${C.dangerBorder}`, borderRadius: R.md,
          whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 120, overflowY: 'auto',
        }}>
          {stripAnsi(service.error)}
        </pre>
      )}

      {/* Журнал: только у живого сервиса (буфер живёт с процессом) */}
      {hasLogs && (
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
          <ServiceJournal projectId={projectId} serviceId={service.id} />
        </div>
      )}
      {!hasLogs && !service.error && (
        <div style={{
          flex: 1, minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
          flexDirection: 'column', gap: SP.xs, color: C.textMuted, fontSize: FS.sm, fontFamily: FONT.sans,
        }}>
          <Server size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
          <span>{external ? 'Журнал у процесса, поднятого снаружи' : 'Журнал появится после запуска'}</span>
        </div>
      )}

      {/* Низ: явная остановка/запуск (у внешнего процесса своих объектов нет —
          кнопок нет, образцом служит ToolsSidebar.tsx:269 stopExternal) */}
      {!external && (
        <div style={{ flexShrink: 0, display: 'flex', gap: SP.xs, padding: SP.sm, borderTop: `1px solid ${C.border}` }}>
          {running ? (
            <Button
              variant="ghost"
              size="md"
              fullWidth
              isMobile
              dataTestId="service-stop"
              leftIcon={<Square size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
              onClick={() => stop(service.id)}
            >
              Остановить
            </Button>
          ) : (
            <Button
              variant="primary"
              size="md"
              fullWidth
              isMobile
              dataTestId="service-start"
              leftIcon={<Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
              onClick={() => start(service)}
            >
              Запустить
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
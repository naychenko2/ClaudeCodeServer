// Вкладка «Права» студии персоны: эффективные права персоны (профиль доступа,
// инструменты, запреты — read-only сводка) и таблица прав ТЕКУЩЕГО зрителя per-action.
//
// Единого флага «читатель/админ» здесь нет по построению: каждая строка таблицы —
// отдельное действие из карты buildStudioRights (personaRights.canPersona), и каждая
// точка входа смежного редактора гейтится своим действием, а не одним признаком.
// Смежные редакторы (права-наследование, MCP-реестр, навыки, плагины) НЕ заменяются —
// вкладка даёт только входы и подписи.

import { CircleCheck, CircleMinus, Pencil, Server, Sparkles, Wrench } from 'lucide-react';
import { ICON_SIZE, ICON_STROKE } from '../../../components/ui/icons';
import type { Persona } from '../../../types';
import { C, FONT, FS, R, SP } from '../../../lib/design';
import { ACCESS_TOOL_LABELS } from '../../../features/personas/PersonaAccessGroup';
import {
  STUDIO_ACTION_LABELS, STUDIO_ACTIONS, type StudioRights,
} from './studioTabsModel';

export function PersonaRightsTab({ persona, isMobile, rights, onOpenEditRights, onOpenMcp, onOpenSkills }: {
  persona: Persona;
  isMobile?: boolean;
  rights: StudioRights;
  // Точки входа в действующие редакторы (не заменяются здесь)
  onOpenEditRights?: () => void;
  onOpenMcp?: () => void;
  onOpenSkills?: () => void;
}) {
  // Эффективные значения (сервер подставляет шаблон специальности при inheritsAccess)
  const access = persona.access ?? 'full';
  const accessText = access === 'readOnly' ? 'Только чтение'
    : access === 'custom' ? 'Свой список' : 'Полный';
  const toolKeys = persona.tools ?? ACCESS_TOOL_LABELS.map(t => t.key);
  const toolsText = toolKeys.length === 0
    ? 'Только чат'
    : ACCESS_TOOL_LABELS.filter(t => toolKeys.includes(t.key)).map(t => t.label).join(' · ')
      || 'Только чат';

  return (
    <div data-testid="rights-tab" style={{ display: 'flex', flexDirection: 'column', gap: SP.lg }}>
      {/* Эффективные права персоны — read-only сводка */}
      <div data-testid="rights-effective" style={{
        border: `1px solid ${C.border}`, background: C.bgWhite, borderRadius: R.xl,
        padding: `${SP.md}px ${SP.lg}px`, display: 'flex', flexDirection: 'column', gap: SP.xs,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap' }}>
          <span style={{ fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: 700, color: C.textSecondary }}>
            Права персоны
          </span>
          {persona.inheritsAccess && (
            <span style={{
              fontSize: FS.xs, color: C.textSecondary, background: C.bgSelected,
              borderRadius: 9, padding: `${SP.xxs}px ${SP.sm}px`, fontFamily: FONT.sans,
            }}>
              от специальности
            </span>
          )}
          <span style={{ flex: 1 }} />
          {rights.editCard && onOpenEditRights && (
            <button type="button" onClick={onOpenEditRights} data-testid="rights-open-editor" style={entryBtn(isMobile)}>
              <Pencil size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              Изменить
            </button>
          )}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: SP.sm, marginTop: SP.xs }}>
          <Fact label="Доступ" value={accessText} />
          <Fact label="Инструменты" value={toolsText} />
          {access === 'custom' && persona.disallowedTools?.length ? (
            <Fact label="Запрещено" value={persona.disallowedTools.join(', ')} />
          ) : null}
        </div>
      </div>

      {/* Таблица per-action: что можно именно вам с этой персоной. Строка = действие;
          единого флага нет, каждое действие решаетсяcanPersona'ом отдельно */}
      <div data-testid="rights-actions" style={{ display: 'flex', flexDirection: 'column' }}>
        <div style={{
          fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: 700, color: C.textSecondary,
          textTransform: 'uppercase', letterSpacing: 0.4, marginBottom: SP.sm,
        }}>
          Что можно вам
        </div>
        {STUDIO_ACTIONS.map(a => (
          <div key={a} data-testid={`rights-action-${a}`} style={{
            display: 'flex', alignItems: 'center', gap: SP.sm,
            padding: `${SP.sm}px 0`, borderTop: `1px solid ${C.borderLight}`,
            fontFamily: FONT.sans, fontSize: FS.base, color: C.textPrimary,
          }}>
            <span style={{ color: rights[a] ? C.success : C.textMuted, display: 'inline-flex', flexShrink: 0 }}>
              {rights[a]
                ? <CircleCheck size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                : <CircleMinus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
            </span>
            <span style={{ flex: 1, minWidth: 0 }}>{STUDIO_ACTION_LABELS[a]}</span>
            <span data-testid={`rights-action-${a}-value`} style={{
              fontSize: FS.sm, fontWeight: 600, color: rights[a] ? C.success : C.textMuted,
            }}>
              {rights[a] ? 'можно' : 'нет'}
            </span>
          </div>
        ))}
      </div>

      {/* Точки входа в смежные подсистемы — по своему действию каждая, не общим флагом */}
      <div style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap' }}>
        {onOpenMcp && (
          <button type="button" onClick={onOpenMcp} data-testid="rights-open-mcp" style={entryBtn(isMobile)}>
            <Server size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            MCP-серверы
          </button>
        )}
        {rights.skills && onOpenSkills && (
          <button type="button" onClick={onOpenSkills} data-testid="rights-open-skills" style={entryBtn(isMobile)}>
            <Sparkles size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            Навыки
          </button>
        )}
        {rights.bindingMcpPlugin && (
          <span style={{
            display: 'inline-flex', alignItems: 'center', gap: 6, fontFamily: FONT.sans,
            fontSize: FS.sm, color: C.textMuted,
          }}>
            <Wrench size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            MCP и навыки плагинов выдаёт владелец проекта
          </span>
        )}
      </div>
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
      <span style={{
        fontSize: FS.xs, fontWeight: 600, letterSpacing: '0.04em', textTransform: 'uppercase',
        color: C.textMuted, fontFamily: FONT.sans,
      }}>
        {label}
      </span>
      <span style={{ fontSize: FS.base, fontWeight: 600, color: C.textHeading, fontFamily: FONT.sans, overflowWrap: 'anywhere' }}>
        {value}
      </span>
    </div>
  );
}

const entryBtn = (isMobile?: boolean): React.CSSProperties => ({
  display: 'inline-flex', alignItems: 'center', gap: 6,
  border: `1px solid ${C.border}`, background: 'transparent', color: C.textHeading,
  borderRadius: R.lg, padding: isMobile ? '9px 12px' : '5px 11px',
  fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: 600, cursor: 'pointer',
  minHeight: isMobile ? 40 : undefined,
});
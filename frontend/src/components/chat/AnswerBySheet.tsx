// Ч4 (фича b1bbcf43, screens-composer.md «Шторка «Чем отвечает»»): шторка «Чем отвечает»
// с тремя вкладками: Модель · Собеседник · Медиа (порядок закреплён постановкой задачи).
// Открывается чипом «Чем» нижнего ряда композера (Ч3-слот, MobileContextChips).
//
// Конкурентность (постановка, раздел «Конкурентность»):
// - две быстрые смены модели — уходит последняя: каждая запись уходит со своей строкой,
//   показ держит последний запрошенный выбор (pendingModel);
// - 409 context_changed — перечитать стор и показать актуальный выбор, без повторной
//   записи вслепую: стор применяет свежий DTO из тела (acceptConflict), шторка перечитывает
//   стор с сервера (refreshChatContext) и снимает pending — показывается текущий выбор;
// - ошибка записи — шторка показывает прежнее значение, тост-ошибка.
import { useState } from 'react';
import { Check } from 'lucide-react';
import type { AgentInfo, Persona } from '../../types';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { showToast } from '../../lib/toast';
import type { UsageKey } from '../../lib/models';
// Проекция каталога локального проекта (F1) — type-only импорт: тесты шторки мокают
// lib/models фиксированным набором, рантайм-связь не нужна
import type { ModelCatalog } from '../../lib/modelCatalog';
import { conflictContext } from '../../lib/chatContext/api';
import { acceptConflict, failureText, refreshChatContext, useChatContext } from '../../lib/chatContext/store';
import { getKindApi } from '../../lib/chatContext/registry';
import { rowPriceShort } from '../generation/ExecutorList';
import { MobileSheet } from '../ui/MobileSheet';
// Badge — прямо из файла, не из барреля '../ui' (в барреле IconButton лезет в document
// на уровне модуля; см. комментарий в ComposerModelPicker.tsx)
import { Badge } from '../ui/Badge';
import { ModelPickerList } from '../ComposerModelPicker';
import { ComposerEffortPanel } from '../ComposerEffortPanel';
import { CompanionList, type CompanionSelection } from '../CompanionSelector';

export type AnswerByTab = 'model' | 'companion' | 'media';

// Порядок вкладок закреплён постановкой задачи: Модель · Собеседник · Медиа
export const ANSWER_BY_TABS: readonly { id: AnswerByTab; label: string }[] = [
  { id: 'model', label: 'Модель' },
  { id: 'companion', label: 'Собеседник' },
  { id: 'media', label: 'Медиа' },
];

export interface AnswerBySheetProps {
  sessionId: string;
  projectId: string | null;
  // Стартовая вкладка: чип «Чем» открывает на «Модели», переход из «Контекст и расход» — на модели
  initialTab?: AnswerByTab;
  model: string | null;
  // Запись может бросить: 409 и прочие ошибки обрабатывает сама шторка (commit)
  onModelChange: (model: string) => Promise<void> | void;
  effort?: string | null;
  onEffortChange?: (effort: string) => void;
  personas: Persona[];
  agents: AgentInfo[];
  selectedPersona: Persona | null;
  selectedAgentName: string | null;
  onCompanionChange: (sel: CompanionSelection) => void;
  // Замок по праву (участник общего проекта): список только для чтения
  companionLocked?: boolean;
  // Общий проект (участник): глобальные персоны недоступны ни у кого (п.17 карты) —
  // CompanionList убирает группу «Глобальные» и ставит пояснение, как в дропдауне
  sharedProject?: boolean;
  // Чат уже начат — пометки переноса у групп моделей
  started?: boolean;
  // Участник общего проекта: модель выбирает владелец, строки выключены
  participant?: boolean;
  usage?: UsageKey;
  // Проекция каталога ЛОКАЛЬНОГО проекта (F1): вкладка «Модель» — только из неё,
  // глобальные варианты не подставляются. null — чат вне проекции (глобальный каталог)
  catalog?: ModelCatalog | null;
  onClose: () => void;
}

// Вкладка «Медиа»: поставщики картинок, звука и видео — разделы chatExecutors вида
// основного объекта (те же строки, что у меню «Чем выполнить» на десктопе). Без объекта
// или без разделов — «Нечем выполнить» (состояние «Пусто» спеки).
function MediaTab({ sessionId, projectId }: { sessionId: string; projectId: string | null }) {
  const ctx = useChatContext(sessionId);
  const primary = ctx.primary;
  const sections = primary
    ? getKindApi(primary.kind)?.chatExecutors?.({ projectId, sessionId, isMobile: true }) ?? []
    : [];
  if (!primary) {
    return (
      <div data-media-empty="" style={{ padding: `${SP.sm}px 10px`, fontSize: FS.sm, color: C.textMuted, fontFamily: FONT.sans }}>
        Нет основного объекта — нечем выполнить
      </div>
    );
  }
  if (sections.length === 0) {
    return (
      <div data-media-empty="" style={{ padding: `${SP.sm}px 10px`, fontSize: FS.sm, color: C.textMuted, fontFamily: FONT.sans }}>
        Нечем выполнить
      </div>
    );
  }
  return (
    <div data-media-tab="" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      {sections.map(s => (
        <div key={s.head}>
          <div style={{
            padding: `${SP.sm}px 10px 3px`, fontSize: FS.xs, fontWeight: 700, color: C.textMuted,
            textTransform: 'uppercase', letterSpacing: '0.06em', fontFamily: FONT.sans,
          }}>{s.head}</div>
          {s.rows.map(r => {
            const active = r.id === s.value;
            return (
              <button
                key={r.id}
                type="button"
                disabled={r.disabled}
                data-media-row={r.id}
                aria-pressed={active}
                onClick={() => s.onChange(r.id)}
                style={{
                  display: 'flex', alignItems: 'center', gap: SP.sm, width: '100%', minHeight: 48,
                  padding: '8px 10px', border: 'none', borderRadius: R.lg, boxSizing: 'border-box',
                  background: active ? C.bgSelected : 'transparent',
                  cursor: r.disabled ? 'default' : 'pointer', opacity: r.disabled ? 0.5 : 1,
                  textAlign: 'left',
                }}
              >
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{
                    display: 'block', fontSize: FS.md, fontWeight: 600, color: C.textHeading, fontFamily: FONT.sans,
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}>{r.name}</span>
                  {(r.reason ?? r.sub) && (
                    <span style={{ display: 'block', fontSize: FS.xs, color: C.textMuted, marginTop: 1, fontFamily: FONT.sans }}>
                      {r.reason ?? r.sub}
                    </span>
                  )}
                </span>
                <Badge size="xs" tone={r.free ? 'success' : 'neutral'}>{rowPriceShort(r)}</Badge>
                {active && <Check size={15} strokeWidth={2.5} stroke={C.accent} style={{ flexShrink: 0 }} />}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}

export function AnswerBySheet(props: AnswerBySheetProps) {
  const { sessionId, onClose, model, onModelChange } = props;
  const [tab, setTab] = useState<AnswerByTab>(props.initialTab ?? 'model');
  const [notice, setNotice] = useState<string | null>(null);
  // Ожидаемый выбор модели: пока запись в полёте, строка показывает запрошенное значение.
  // Отпускается, когда запись завершилась и это был ПОСЛЕДНИЙ запрос — более новый запрос
  // владеет показом (две быстрые смены: уходит последняя)
  const [pendingModel, setPendingModel] = useState<string | null>(null);

  // Запись выбора: 409 context_changed — стор устарел. Свежий DTO приходит в теле ответа
  // (стор применяет его), плюс перечитываем стор с сервера; показ — текущий выбор,
  // повторной записи вслепую нет. Прочая ошибка — тост, шторка держит прежнее значение
  const commit = async (write: () => Promise<void> | void) => {
    try {
      await write();
    } catch (e) {
      if (conflictContext(e)) {
        acceptConflict(sessionId, e, true);
        void refreshChatContext(sessionId);
        setNotice('Контекст только что поменяли в другом месте — показываем свежее состояние');
      } else {
        showToast('Не удалось сохранить', failureText(e), 'error');
      }
    }
  };

  const pickModel = (v: string) => {
    setPendingModel(v);
    void commit(() => onModelChange(v)).then(() => {
      setPendingModel(p => (p === v ? null : p));
    });
  };

  return (
    <MobileSheet onClose={onClose} defaultHeight="full" title="Чем отвечает" ariaLabel="Шторка «Чем отвечает»">
      {/* Вкладки 40: Модель · Собеседник · Медиа — порядок закреплён постановкой */}
      <div data-answer-tabs="" role="tablist" aria-label="Чем отвечает" style={{
        display: 'flex', gap: SP.xs, padding: `0 ${SP.md}px ${SP.sm}px`,
      }}>
        {ANSWER_BY_TABS.map(t => {
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-answer-tab={t.id}
              onClick={() => setTab(t.id)}
              style={{
                height: 40, padding: `0 ${SP.md}px`, borderRadius: R.pill,
                border: `1px solid ${active ? C.accent : C.border}`,
                background: active ? C.accentLight : 'transparent',
                color: active ? C.accent : C.textSecondary,
                fontSize: FS.sm, fontWeight: 600, fontFamily: FONT.sans,
                cursor: 'pointer', whiteSpace: 'nowrap',
              }}
            >
              {t.label}
            </button>
          );
        })}
      </div>
      {notice && (
        <div data-answer-notice="" role="status" style={{
          margin: `0 ${SP.md}px ${SP.sm}px`, padding: `${SP.sm}px ${SP.md}px`,
          borderRadius: R.md, background: C.infoBg, border: `1px solid ${C.info}`,
          fontSize: FS.sm, color: C.textPrimary, fontFamily: FONT.sans, lineHeight: 1.35,
        }}>{notice}</div>
      )}
      <div style={{ padding: `0 ${SP.md}px ${SP.lg}px` }}>
        {tab === 'model' && (
          <>
            <ModelPickerList
              value={pendingModel ?? model}
              onChange={pickModel}
              started={props.started}
              participant={props.participant}
              usage={props.usage}
              catalog={props.catalog}
            />
            {props.onEffortChange && (
              <div style={{ marginTop: SP.md }}>
                <ComposerEffortPanel value={props.effort} onChange={props.onEffortChange} />
              </div>
            )}
          </>
        )}
        {tab === 'companion' && (
          <CompanionList
            personas={props.personas}
            agents={props.agents}
            selectedPersona={props.selectedPersona}
            selectedAgentName={props.selectedAgentName}
            onSelect={sel => { void commit(() => props.onCompanionChange(sel)); }}
            sharedProject={props.sharedProject}
            locked={props.companionLocked}
          />
        )}
        {tab === 'media' && <MediaTab sessionId={sessionId} projectId={props.projectId} />}
      </div>
    </MobileSheet>
  );
}


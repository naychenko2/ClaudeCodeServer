// Редактор колонок Kanban-доски проекта: добавить/переименовать/цвет/категория/порядок/удалить.
// Каждая колонка привязана к категории (To-Do/In-Progress/Done) — за ней вся семантика.
// Валидация: имена не пустые и присутствует хотя бы одна колонка каждой категории.
// M2-W2T: редактор стал доступен и на мобиле (кнопка «Настройка колонок» в ленте чипов
// мобильной доски) — строка колонки складывается в две, цели тапа ≥40×40 на 360.

import { useState } from 'react';
import type { CSSProperties } from 'react';
import type { BoardColumn, Project, TaskStatus } from '../../../types';
import { C, FONT, R, SHADOW, Z, MODAL_W, GROUP_COLORS } from '../../../lib/design';
import { STATUS_LABEL, STATUS_ORDER, columnColor } from '../../../lib/tasks';
import { api } from '../../../lib/api';
import { NO_AUTOFILL } from '../../../lib/noAutofill';
import { useIsMobile } from '../../../lib/breakpoints';

const CATEGORIES: TaskStatus[] = ['todo', 'inProgress', 'done'];
const PALETTE = [...GROUP_COLORS, C.accent];

function newId(): string {
  try { return crypto.randomUUID(); } catch { return `col-${Date.now()}-${Math.round(Math.random() * 1e6)}`; }
}

export function BoardColumnsDialog({ projectId, columns, taskCounts, onSaved, onClose }: {
  projectId: string;
  columns: BoardColumn[];
  taskCounts?: Record<string, number>;   // число задач по id колонки — для предупреждения при удалении
  onSaved: (project: Project) => void;
  onClose: () => void;
}) {
  const [rows, setRows] = useState<BoardColumn[]>(() => columns.map(c => ({ ...c })));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmIdx, setConfirmIdx] = useState<number | null>(null);   // индекс колонки, ждущей подтверждения удаления
  // M2-W2T: на мобиле — двухрядная раскладка строк с целями ≥40×40
  const isMobile = useIsMobile();

  const update = (i: number, patch: Partial<BoardColumn>) =>
    setRows(rs => rs.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
  const remove = (i: number) => { setConfirmIdx(null); setRows(rs => rs.filter((_, idx) => idx !== i)); };
  // Удаление: если в колонке есть задачи — сперва подтверждение (они переедут в дефолтную колонку категории)
  const requestRemove = (i: number) => {
    if ((taskCounts?.[rows[i].id] ?? 0) > 0) setConfirmIdx(i);
    else remove(i);
  };
  const move = (i: number, dir: -1 | 1) => setRows(rs => {
    const j = i + dir;
    if (j < 0 || j >= rs.length) return rs;
    const next = [...rs];
    [next[i], next[j]] = [next[j], next[i]];
    return next;
  });
  const add = () => setRows(rs => [...rs, { id: newId(), name: 'Новая колонка', category: 'todo', color: undefined }]);

  const save = async () => {
    if (rows.some(r => !r.name.trim())) { setError('У каждой колонки должно быть название'); return; }
    for (const cat of CATEGORIES) {
      if (!rows.some(r => r.category === cat)) {
        setError(`Нужна хотя бы одна колонка категории «${STATUS_LABEL[cat]}»`);
        return;
      }
    }
    setSaving(true);
    try {
      const project = await api.projects.updateBoardColumns(projectId, rows.map(r => ({ ...r, name: r.name.trim() })));
      onSaved(project);
    } catch {
      setError('Не удалось сохранить колонки');
      setSaving(false);
    }
  };

  const resetDefault = async () => {
    setSaving(true);
    try {
      const project = await api.projects.updateBoardColumns(projectId, []);
      onSaved(project);
    } catch { setError('Не удалось сбросить'); setSaving(false); }
  };

  return (
    <div
      onClick={onClose}
      style={{ position: 'fixed', inset: 0, zIndex: Z.modal, background: C.overlay, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
    >
      <div
        onClick={e => e.stopPropagation()}
        style={{
          width: MODAL_W.form, maxWidth: '100%', maxHeight: '90vh', display: 'flex', flexDirection: 'column',
          background: C.bgWhite, borderRadius: R.modal, boxShadow: SHADOW.modal, overflow: 'hidden',
        }}
      >
        <div style={{ padding: '18px 20px 12px', flexShrink: 0 }}>
          <h2 style={{ margin: 0, fontFamily: FONT.serif, fontSize: 20, fontWeight: 500, color: C.textHeading }}>Колонки доски</h2>
          <p style={{ margin: '6px 0 0', fontFamily: FONT.sans, fontSize: 12.5, color: C.textMuted, lineHeight: 1.4 }}>
            Каждая колонка привязана к категории — от неё зависит логика готовности, календарь и AI.
          </p>
        </div>

        <div style={{ flex: 1, overflowY: 'auto', padding: '4px 20px', display: 'flex', flexDirection: 'column', gap: 8 }}>
          {rows.map((r, i) => {
            const count = taskCounts?.[r.id] ?? 0;
            const target = rows.find((x, idx) => idx !== i && x.category === r.category) ?? rows.find((_, idx) => idx !== i);
            // M2-W2T: контролы вынесены в переменные — строка собирается по-разному
            // для десктопа (в одну строку, как была) и мобилы (две: название+категория
            // / реордер+цвет+удаление)
            const arrows = (
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                <button onClick={() => move(i, -1)} disabled={i === 0} title="Выше" style={arrowStyle(i === 0, isMobile)}>▲</button>
                <button onClick={() => move(i, 1)} disabled={i === rows.length - 1} title="Ниже" style={arrowStyle(i === rows.length - 1, isMobile)}>▼</button>
              </div>
            );
            const nameInput = (
              <input
                {...NO_AUTOFILL}
                value={r.name}
                onChange={e => update(i, { name: e.target.value })}
                placeholder="Название"
                style={{ flex: 1, minWidth: 0, padding: isMobile ? '10px 12px' : '7px 9px', minHeight: isMobile ? 44 : undefined, boxSizing: 'border-box', border: `1px solid ${C.border}`, borderRadius: R.lg, background: C.bgWhite, color: C.textPrimary, fontFamily: FONT.sans, fontSize: isMobile ? 14 : 13 }}
              />
            );
            const categorySelect = (
              <select
                value={r.category}
                onChange={e => update(i, { category: e.target.value as TaskStatus })}
                style={{ padding: isMobile ? '10px 8px' : '7px 6px', minHeight: isMobile ? 44 : undefined, border: `1px solid ${C.border}`, borderRadius: R.lg, background: C.bgWhite, color: C.textSecondary, fontFamily: FONT.sans, fontSize: isMobile ? 13 : 12, cursor: 'pointer' }}
              >
                {STATUS_ORDER.map(s => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
              </select>
            );
            // Кол-во задач в колонке
            const countLabel = count > 0
              ? <span style={{ fontFamily: FONT.sans, fontSize: 11, color: C.textMuted, whiteSpace: 'nowrap' }}>{count} зд.</span>
              : null;
            const deleteBtn = (
              <button onClick={() => requestRemove(i)} disabled={rows.length <= 1} title="Удалить" aria-label={`Удалить колонку «${r.name}»`}
                style={{
                  ...arrowStyle(rows.length <= 1, isMobile),
                  fontSize: isMobile ? 18 : 16,
                  // Десктоп — как были 28×28; мобил — цель 40×40
                  width: isMobile ? 40 : 28, height: isMobile ? 40 : 28,
                }}>×</button>
            );
            return (
            <div key={r.id} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{
                display: 'flex', flexDirection: isMobile ? 'column' : 'row',
                alignItems: isMobile ? 'stretch' : 'center',
                gap: 8, padding: 8,
                border: `1px solid ${confirmIdx === i ? C.danger : C.borderLight}`,
                borderRadius: R.xl, background: C.bgMain,
              }}>
                {isMobile ? (
                  <>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      {nameInput}
                      {categorySelect}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      {/* Реордер */}
                      {arrows}
                      {/* Цвет */}
                      <ColorPicker value={columnColor(r)} onPick={color => update(i, { color })} mobile />
                      <span style={{ flex: 1 }} />
                      {countLabel}
                      {/* Удалить */}
                      {deleteBtn}
                    </div>
                  </>
                ) : (
                  <>
                    {/* Реордер */}
                    {arrows}
                    {/* Цвет */}
                    <ColorPicker value={columnColor(r)} onPick={color => update(i, { color })} />
                    {/* Название */}
                    {nameInput}
                    {/* Категория */}
                    {categorySelect}
                    {countLabel}
                    {/* Удалить */}
                    {deleteBtn}
                  </>
                )}
              </div>

              {/* Подтверждение удаления непустой колонки */}
              {confirmIdx === i && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px', background: C.dangerBg, border: `1px solid ${C.dangerBorder}`, borderRadius: R.lg }}>
                  <span style={{ flex: 1, fontFamily: FONT.sans, fontSize: 12, color: C.dangerText, lineHeight: 1.4 }}>
                    {count} {count === 1 ? 'задача переедет' : 'задач переедут'} в колонку «{target?.name ?? 'первую'}»
                  </span>
                  <button onClick={() => setConfirmIdx(null)} style={{ padding: isMobile ? '10px 14px' : '5px 10px', minHeight: isMobile ? 44 : undefined, cursor: 'pointer', border: `1px solid ${C.border}`, borderRadius: R.sm, background: C.bgWhite, color: C.textPrimary, fontFamily: FONT.sans, fontSize: 12, fontWeight: 600 }}>Отмена</button>
                  <button onClick={() => remove(i)} style={{ padding: isMobile ? '10px 14px' : '5px 10px', minHeight: isMobile ? 44 : undefined, cursor: 'pointer', border: 'none', borderRadius: R.sm, background: C.danger, color: C.onAccent, fontFamily: FONT.sans, fontSize: 12, fontWeight: 700 }}>Удалить</button>
                </div>
              )}
            </div>
            );
          })}

          <button
            onClick={add}
            style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, padding: '9px', minHeight: isMobile ? 44 : undefined, cursor: 'pointer', border: `1px dashed ${C.dashed}`, borderRadius: R.xl, background: 'transparent', color: C.accent, fontFamily: FONT.sans, fontSize: 13, fontWeight: 600 }}
          >
            + Добавить колонку
          </button>
        </div>

        {error && <div style={{ padding: '8px 20px 0', color: C.danger, fontFamily: FONT.sans, fontSize: 12.5 }}>{error}</div>}

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '14px 20px 18px', flexShrink: 0 }}>
          <button onClick={resetDefault} disabled={saving} style={{ padding: '8px 12px', minHeight: isMobile ? 44 : undefined, cursor: 'pointer', border: 'none', background: 'transparent', color: C.textMuted, fontFamily: FONT.sans, fontSize: 12.5, fontWeight: 600 }}>
            Сбросить к дефолтным
          </button>
          <span style={{ flex: 1 }} />
          <button onClick={onClose} disabled={saving} style={{ padding: '9px 16px', minHeight: isMobile ? 44 : undefined, cursor: 'pointer', border: `1px solid ${C.border}`, borderRadius: R.lg, background: C.bgWhite, color: C.textPrimary, fontFamily: FONT.sans, fontSize: 13, fontWeight: 600 }}>
            Отмена
          </button>
          <button onClick={save} disabled={saving} style={{ padding: '9px 18px', minHeight: isMobile ? 44 : undefined, cursor: 'pointer', border: 'none', borderRadius: R.lg, background: C.accent, color: C.onAccent, fontFamily: FONT.sans, fontSize: 13, fontWeight: 700, boxShadow: SHADOW.button }}>
            {saving ? 'Сохранение…' : 'Сохранить'}
          </button>
        </div>
      </div>
    </div>
  );
}

// Стрелки реордера и крестик удаления: на мобиле цель 40×40 (визуал — тот же глиф),
// на десктопе — компактные 20×16 / 28×28, как были
function arrowStyle(disabled: boolean, mobile?: boolean): CSSProperties {
  return {
    width: mobile ? 40 : 20, height: mobile ? 40 : 16,
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    border: 'none', background: 'transparent', cursor: disabled ? 'default' : 'pointer',
    color: disabled ? C.borderLight : C.textMuted, fontSize: mobile ? 12 : 9, lineHeight: 1, padding: 0,
  };
}

function ColorPicker({ value, onPick, mobile }: { value: string; onPick: (c: string) => void; mobile?: boolean }) {
  const [open, setOpen] = useState(false);
  // Мобильная цель 40×40 — прозрачная кнопка с кружком-образцом внутри (визуал 22)
  const swatch = (
    <span style={{ width: 22, height: 22, borderRadius: '50%', border: `2px solid ${C.bgWhite}`, boxShadow: `0 0 0 1px ${C.border}`, background: value, flexShrink: 0, display: 'block' }} />
  );
  return (
    <div style={{ position: 'relative' }}>
      {mobile ? (
        <button onClick={() => setOpen(o => !o)} title="Цвет" aria-label="Цвет колонки"
          style={{ width: 40, height: 40, display: 'flex', alignItems: 'center', justifyContent: 'center', border: 'none', borderRadius: R.lg, background: 'transparent', cursor: 'pointer', flexShrink: 0 }}>
          {swatch}
        </button>
      ) : (
        <button onClick={() => setOpen(o => !o)} title="Цвет" aria-label="Цвет колонки"
          style={{ width: 22, height: 22, borderRadius: '50%', border: `2px solid ${C.bgWhite}`, boxShadow: `0 0 0 1px ${C.border}`, background: value, cursor: 'pointer', flexShrink: 0 }} />
      )}
      {open && (
        <>
          <div onClick={() => setOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 1 }} />
          <div style={{ position: 'absolute', top: mobile ? 44 : 28, left: 0, zIndex: 2, display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: mobile ? 8 : 6, padding: 8, background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.lg, boxShadow: SHADOW.dropdown }}>
            {PALETTE.map(c => (
              <button key={c} aria-label={`Цвет ${c}`} onClick={() => { onPick(c); setOpen(false); }}
                style={{ width: mobile ? 40 : 20, height: mobile ? 40 : 20, borderRadius: '50%', border: value === c ? `2px solid ${C.textPrimary}` : `1px solid ${C.border}`, background: c, cursor: 'pointer' }} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

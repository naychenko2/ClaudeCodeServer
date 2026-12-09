import { useEffect, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import type { Project } from '../../types';
import { C, FONT, FS, SP } from '../../lib/design';
import { ConfirmDialog, IconButton, Menu, MenuItem } from '../../components/ui';
import { MobileSheet } from '../../components/ui/MobileSheet';
import { MoreVertical, Folder, FolderInput, FolderOutput, FolderOpen, Layers, Archive, SquarePen, Trash2, Pin, PinOff, Settings, UserMinus } from 'lucide-react';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { isPinned, togglePin } from '../../lib/pinnedProjects';
import { useUserScrollGate } from '../../lib/userScrollGate';
import { FLAGS, useFeature } from '../../lib/featureFlags';
import { useMe } from '../../lib/defaultPersona';
import { useIsMobile } from '../../lib/breakpoints';
import { api } from '../../lib/api';
import { invalidateProjectsCache } from './useAllProjects';
import { archiveRuleApi } from '../../api/chats';
import { showToast } from '../../lib/toast';
import { pluralChats } from './projectUtil';

interface Props {
  project: Project;
  color?: string;                 // цвет иконки-триггера
  // Мобильная шторка: пункт «Открыть» (карточка и так умеет открывать проект —
  // обработчик проброшен из вызывающего, новых ручек нет)
  onOpen?: (p: Project) => void;
  onMove: (p: Project) => void;
  onEdit: (p: Project, e: MouseEvent) => void;
  onDelete: (p: Project) => void;
  // Флаг spheres: «Убрать из сферы» (показывается у проекта в сфере)
  onRemoveFromSphere?: (p: Project) => void;
  // «Покинуть проект» для участника (карта п.7). Вызывающий не задал — пункта нет:
  // обновить список после ухода решает вызывающий (row/card), подтверждение ухода —
  // отдельный шаг (карта п.42, S5).
  onLeave?: (p: Project) => void;
  // Мобильное удаление: проект удалён — вызывающий убирает строку из списка
  onDeleted?: (p: Project) => void;
}

// Взгляд участника (карта п.7): myRole авторитетна, когда бэк её отдал; в списке
// проектов он её ещё не отдаёт — пока «чужой проект» по ownerId против меня.
// То же решение, что в SharedBadge.kindOf (S1-F4): пока продублировано здесь,
// сводить в один хелпер — когда бэк начнёт отдавать myRole в список.
function isMemberView(p: Project, meId: string | null): boolean {
  if (p.myRole) return p.myRole !== 'owner';
  return !!meId && !!p.ownerId && p.ownerId !== meId;
}

// Строка шторки действий (каркас Г, строка 48): иконка 24 + подпись, цель ≥48.
// Опасное действие — последним и красным (C.dangerText), как в макете .danger-row.
function SheetRow({ icon, label, danger, onClick }: {
  icon: ReactNode; label: string; danger?: boolean; onClick: (e: MouseEvent) => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      style={{
        display: 'flex', alignItems: 'center', gap: SP.md, width: '100%', minHeight: 48,
        padding: `0 ${SP.lg}px`, border: 'none', background: 'transparent', cursor: 'pointer',
        textAlign: 'left', fontFamily: FONT.sans, fontSize: FS.md, fontWeight: 500,
        color: danger ? C.dangerText : C.textHeading,
      }}
    >
      <span style={{
        width: 24, display: 'inline-flex', justifyContent: 'center', flexShrink: 0,
        color: danger ? C.dangerText : C.textSecondary,
      }}>
        {icon}
      </span>
      {label}
    </button>
  );
}

// Меню действий карточки проекта. Десктоп: «⋯» → выпадающее меню. Мобильная ветка
// каркаса Г (screens-hub.md, строки projects/pmenu): «⋮» (цель 40) открывает шторку
// в половину с заголовком-именем; опасное «Удалить проект» — последним, красным,
// через диалог подтверждения поверх шторки. Действия зовут существующие обработчики.
export function ProjectActionsMenu({ project: p, color = C.textMuted, onOpen, onMove, onEdit, onDelete, onRemoveFromSphere, onLeave, onDeleted }: Props) {
  const spheres = useFeature(FLAGS.spheres);
  const member = isMemberView(p, useMe().userId);
  const mobile = useIsMobile();
  // rect кнопки, а не булев флаг: absolute-меню всегда росло ВНИЗ от триггера, и у
  // карточек нижнего ряда уезжало за край экрана — на узких мобиле/планшете туда
  // попадает почти любая карточка. Anchor-режим рисует меню порталом по rect и сам
  // разворачивает его вверх, когда снизу места нет (как в карточке чата).
  const [menu, setMenu] = useState<DOMRect | null>(null);
  // Мобильная шторка и диалог удаления поверх неё
  const [sheetOpen, setSheetOpen] = useState(false);
  const [delOpen, setDelOpen] = useState(false);
  // Блокировка двойного тапа «Удалить»: запрос один, пока первый в полёте
  const delBusy = useRef(false);
  const isUserScroll = useUserScrollGate();
  // Меню нарисовано fixed по rect кнопки и при скролле списка осталось бы висеть
  // на месте, оторвавшись от своей карточки: закрываем его вместе с прокруткой
  // (и по Esc) — контракт anchor-режима Menu отдаёт это вызывающей стороне. Гейт
  // «только пользовательский скролл»: программный прижим ленты чата (активность Claude)
  // тоже порождает scroll, но меню, с которым работает человек, схлопывать не должен.
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(null); };
    const onScroll = () => { if (isUserScroll()) close(); };
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu, isUserScroll]);
  const pinned = isPinned(p.id);

  // «В архив»: автоправило архивации чатов проекта прямо сейчас (существующая ручка
  // POST /api/projects/{id}/archive-run). Шторка закрывается сразу, до запроса:
  // итог — успех или ошибка — показывается тостом; повторное «В архив» — через
  // повторное открытие «⋮».
  const archiveProject = async () => {
    setSheetOpen(false);
    try {
      const r = await archiveRuleApi.runNowForProject(p.id);
      showToast('Архив', r.archived > 0
        ? `${r.archived} ${pluralChats(r.archived)} убрано в архив`
        : 'Нечего архивировать: чаты все свежие', 'success');
    } catch (e) {
      showToast('Не удалось заархивировать', e instanceof Error && e.message ? e.message : 'Повторите позже', 'error');
    }
  };

  // Удаление: guard-ref — двойной тап даёт один запрос (кнопку дополнительно запер
  // busy-состоянием ConfirmDialog). Ошибка — тост, диалог остаётся открытым.
  const confirmDelete = async () => {
    if (delBusy.current) return;
    delBusy.current = true;
    try {
      await api.projects.delete(p.id);
      invalidateProjectsCache(); // кэш списка проектов не должен отставать от удаления
      setDelOpen(false);
      setSheetOpen(false);
      onDeleted?.(p);
    } catch (e) {
      showToast('Не удалось удалить проект', e instanceof Error && e.message ? e.message : 'Повторите позже', 'error');
    } finally {
      delBusy.current = false;
    }
  };

  // ===== Мобильная ветка: шторка действий вместо выпадашки =====
  if (mobile) {
    return (
      <div style={{ position: 'relative', flexShrink: 0 }} onClick={e => e.stopPropagation()}>
        <IconButton
          onClick={() => setSheetOpen(true)}
          title="Действия" size="sm" color={color} active={sheetOpen} expanded={sheetOpen}
        >
          <MoreVertical size={ICON_SIZE.sm} fill="currentColor" />
        </IconButton>
        {sheetOpen && (
          <MobileSheet
            onClose={() => setSheetOpen(false)}
            defaultHeight="half"
            title={p.name}
            ariaLabel={`Действия: ${p.name}`}
          >
            <div style={{ paddingBottom: 'calc(8px + env(safe-area-inset-bottom))' }}>
              {member ? (
                <>
                  {/* Участнику чужого проекта (карта п.7) — «Открыть», «Настройки»
                      (вид только чтения) и «Покинуть проект» вместо удаления */}
                  <SheetRow icon={<FolderOpen size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />} label="Открыть"
                    onClick={() => { setSheetOpen(false); onOpen?.(p); }} />
                  <SheetRow icon={<Settings size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />} label="Настройки"
                    onClick={e => { setSheetOpen(false); onEdit(p, e); }} />
                  {onLeave && (
                    <SheetRow icon={<UserMinus size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />} label="Покинуть проект" danger
                      onClick={() => { setSheetOpen(false); onLeave(p); }} />
                  )}
                </>
              ) : (
                <>
                  <SheetRow icon={<FolderOpen size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />} label="Открыть"
                    onClick={() => { setSheetOpen(false); onOpen?.(p); }} />
                  <SheetRow icon={<Settings size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />} label="Настройки"
                    onClick={e => { setSheetOpen(false); onEdit(p, e); }} />
                  {/* Сферы включены — группы и есть сферы: перенос и смена — один
                      обработчик onMove (MoveToGroupDialog); без сфер — «Переместить
                      в группу». Отдельная строка — только «Убрать из сферы» */}
                  {spheres
                    ? <SheetRow icon={<Layers size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />} label="Сменить сферу"
                        onClick={() => { setSheetOpen(false); onMove(p); }} />
                    : <SheetRow icon={<FolderInput size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />} label="Переместить в группу"
                        onClick={() => { setSheetOpen(false); onMove(p); }} />}
                  {spheres && p.groupId && onRemoveFromSphere && (
                    <SheetRow icon={<FolderOutput size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />} label="Убрать из сферы"
                      onClick={() => { setSheetOpen(false); onRemoveFromSphere(p); }} />
                  )}
                  <SheetRow icon={<Archive size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />} label="В архив"
                    onClick={() => { void archiveProject(); }} />
                  {/* Опасное действие — последним и красным; диалог поверх шторки,
                      Esc снимает сперва диалог, потом шторку (стек layerStack) */}
                  <SheetRow icon={<Trash2 size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />} label="Удалить проект" danger
                    onClick={() => setDelOpen(true)} />
                </>
              )}
            </div>
          </MobileSheet>
        )}
        {delOpen && (
          <ConfirmDialog
            title="Удалить проект?"
            subtitle={<>Проект «<strong style={{ color: C.textPrimary, fontWeight: 600 }}>{p.name}</strong>» будет удалён без возможности восстановления. Чаты, задачи и заметки проекта пропадут, файлы на диске останутся.</>}
            confirmLabel="Удалить проект"
            confirmVariant="danger"
            onConfirm={confirmDelete}
            onCancel={() => setDelOpen(false)}
          />
        )}
      </div>
    );
  }

  // ===== Десктоп: выпадающее меню (прежний вид) =====
  // Высота меню — по числу пунктов данного взгляда (4 у владельца без сферы, 5 с
  // «Убрать из сферы», 2–3 у участника); по ней Menu решает, раскрываться вниз или вверх
  const menuH = (member ? (onLeave ? 3 : 2) : 4 + (spheres && p.groupId && onRemoveFromSphere ? 1 : 0)) * 34 + 10;
  return (
    <div style={{ position: 'relative', flexShrink: 0 }} onClick={e => e.stopPropagation()}>
      <IconButton
        onClick={e => {
          const r = e.currentTarget.getBoundingClientRect();
          setMenu(prev => (prev ? null : r));
        }}
        title="Действия" size="sm" color={color} active={!!menu}
      >
        <MoreVertical size={ICON_SIZE.sm} fill="currentColor" />
      </IconButton>
      {menu && (
        <Menu anchor={menu} onClose={() => setMenu(null)} maxHeight={menuH} gap={4}>
          <MenuItem label={pinned ? 'Открепить' : 'Закрепить'} onClick={() => { setMenu(null); togglePin(p.id); }}
            icon={pinned ? <PinOff size={15} strokeWidth={ICON_STROKE} /> : <Pin size={15} strokeWidth={ICON_STROKE} />} />
          {member ? (
            <>
              {/* Карта п.7: участнику — «Открыть настройки» (тот же диалог, вид только
                  чтения — его решает EditDialog) и «Покинуть проект» вместо удаления:
                  выйти участник может сам, удалить проект — нет. */}
              <MenuItem label="Открыть настройки" onClick={(e) => { setMenu(null); onEdit(p, e); }}
                icon={<Settings size={15} strokeWidth={ICON_STROKE} />} />
              {onLeave && (
                <MenuItem label="Покинуть проект" danger onClick={() => { setMenu(null); onLeave(p); }}
                  icon={<UserMinus size={15} strokeWidth={ICON_STROKE} />} />
              )}
            </>
          ) : (
            <>
              <MenuItem label={spheres ? 'Перенести в сферу…' : 'Переместить в группу'} onClick={() => { setMenu(null); onMove(p); }}
                icon={spheres ? <FolderInput size={15} strokeWidth={ICON_STROKE} /> : <Folder size={15} strokeWidth={ICON_STROKE} />} />
              {spheres && p.groupId && onRemoveFromSphere && (
                <MenuItem label="Убрать из сферы" onClick={() => { setMenu(null); onRemoveFromSphere(p); }}
                  icon={<FolderOutput size={15} strokeWidth={ICON_STROKE} />} />
              )}
              <MenuItem label="Редактировать" onClick={(e) => { setMenu(null); onEdit(p, e); }}
                icon={<SquarePen size={15} strokeWidth={ICON_STROKE} />} />
              <MenuItem label="Удалить" danger onClick={() => { setMenu(null); onDelete(p); }}
                icon={<Trash2 size={15} strokeWidth={ICON_STROKE} />} />
            </>
          )}
        </Menu>
      )}
    </div>
  );
}

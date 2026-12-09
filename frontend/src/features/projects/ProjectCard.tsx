import { useState } from 'react';
import type { MouseEvent } from 'react';
import type { Project } from '../../types';
import { api } from '../../lib/api';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { pluralChats } from './projectUtil';
import { ProjectIcon } from './ProjectIcon';
import { ProjectActionsMenu } from './ProjectActionsMenu';
import { SharedBadge } from '../../components/SharedBadge';
import { ConfirmDialog } from '../../components/ui';
import { useMe } from '../../lib/defaultPersona';
import { memberActionErrorText } from './members/membersLogic';
import { Pin } from 'lucide-react';
import { usePinnedIds } from '../../lib/pinnedProjects';

interface Props {
  project: Project;
  index: number;
  online: boolean;
  hasActiveSession?: boolean;
  // Последняя активность (свежее из проекта и его чатов); нет — берём updatedAt проекта
  activityAt?: string;
  onOpen: (p: Project) => void;
  onMove: (p: Project) => void;
  onEdit: (p: Project, e: MouseEvent) => void;
  onDelete: (p: Project) => void;
  onRemoveFromSphere?: (p: Project) => void;
  // Участник покинул проект (карта п.7): вызывающий убирает карточку из списка
  onLeft?: (p: Project) => void;
  // Проект удалён через шторку действий (мобильная ветка): вызывающий убирает строку
  onDeleted?: (p: Project) => void;
}

// Мобильная строка проекта (каркас Г, строка 72 — screens-hub.md «projects»):
// значок 44, имя с меткой, подпись «N чатов · дата», «⋮» как отдельная цель 40.
// Фон и разделители рисует контейнер-список в ProjectListPage — строка прозрачна.
export function ProjectCard({ project: p, online, hasActiveSession, activityAt, onOpen, onMove, onEdit, onDelete, onRemoveFromSphere, onLeft, onDeleted }: Props) {
  const me = useMe();
  const [leaving, setLeaving] = useState(false);
  const [leaveError, setLeaveError] = useState('');
  const pinned = usePinnedIds().includes(p.id);

  const count = p.sessionCount ?? 0;
  const date = new Date(activityAt ?? p.updatedAt).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
  const openLabel = `${count} ${pluralChats(count)} · ${date}`;

  // Имя владельца — из данных проекта, как в секции «Участники» (MembersSection:130);
  // нет имени — датив «владельца»
  const ownerName = p.ownerDisplayName?.trim() || p.ownerUsername?.trim() || 'владельца';
  const confirmLeave = async () => {
    setLeaveError('');
    try {
      await api.projects.members.leave(p.id);
      setLeaving(false);
      onLeft?.(p);
    } catch (e) {
      // Отказ: карточка остаётся в списке, причина — в подтверждении (текст общий с «Участниками»)
      setLeaveError(memberActionErrorText(e));
    }
  };

  return (
    <>
    <div
      onClick={() => onOpen(p)}
      style={{
        display: 'flex', alignItems: 'center', gap: SP.md, minHeight: 72,
        padding: `0 ${SP.md}px`, cursor: 'pointer',
      }}
    >
      <div style={{ position: 'relative', flexShrink: 0 }}>
        {hasActiveSession && (
          <>
            <style>{`@keyframes pc-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:0.5;transform:scale(1.15)}} .pc-pulse{animation:pc-pulse 1.5s ease-in-out infinite}`}</style>
            <span className="pc-pulse" style={{ position: 'absolute', top: 1, right: 1, width: 9, height: 9, borderRadius: '50%', background: C.accent, border: `2px solid ${C.bgMain}`, zIndex: 1 }} />
          </>
        )}
        <ProjectIcon project={p} size={44} radius={R.xl} />
      </div>

      <div style={{ flex: 1, minWidth: 0 }}>
        {/* Имя + метка (карта п.6). Имя и метка в одном flex-обёрнутом span: не
            влезает — имя сокращается (minWidth: 0), метка остаётся (Badge несёт
            flexShrink:0). Паттерн — ProjectsWidget/ProjectPalette */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ minWidth: 0, fontSize: FS.lg, fontWeight: 600, color: C.textHeading, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {p.name}
            </span>
            <SharedBadge project={p} currentUserId={me.userId} />
          </span>
          {pinned && <Pin size={13} strokeWidth={2} color={C.accent} style={{ flexShrink: 0 }} aria-label="Закреплён" />}
        </div>
        {/* Подпись: чаты · дата */}
        <div style={{ fontSize: FS.base, color: C.textSecondary, fontFamily: FONT.sans, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {openLabel}
        </div>
      </div>

      {/* «⋮» — отдельная цель 40 справа (мобильная ветка открывает шторку действий) */}
      {online && (
        <ProjectActionsMenu project={p} onOpen={onOpen} onMove={onMove} onEdit={onEdit} onDelete={onDelete}
          onRemoveFromSphere={onRemoveFromSphere} onDeleted={onDeleted}
          onLeave={() => setLeaving(true)} />
      )}
    </div>
    {/* Подтверждение выхода (карта п.42): диалог — СИБЛИНГ карточки, не её потомок:
        клик модалки всплывает по React-дереву до onClick карточки и открыл бы проект */}
    {leaving && (
      <ConfirmDialog
        title="Покинуть проект?"
        confirmLabel="Покинуть проект" confirmVariant="danger"
        subtitle={<>
          <div>Проект {ownerName} пропадёт из вашего списка. Вернуться можно, только если владелец пригласит вас снова.</div>
          {leaveError && <div role="alert" style={{ color: C.dangerText, marginTop: 6 }}>{leaveError}</div>}
        </>}
        onConfirm={confirmLeave}
        onCancel={() => { setLeaving(false); setLeaveError(''); }}
      />
    )}
    </>
  );
}

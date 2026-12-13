// «Связанные экраны» — единственное место студии, где перечислены соседние
// подсистемы. Ни один их редактор здесь не заменён: строки только ведут в
// действующий раздел и объясняют, где он живёт.
import { BookOpen, Boxes, Brain, Coins, Gauge, Plug, Server, StickyNote, Workflow } from 'lucide-react';
import type { ReactNode } from 'react';
import { C, FONT, FS, SP } from '../../../lib/design';
import { Modal } from '../../../components/ui/Modal';
import { ICON_STROKE } from '../../../components/ui/icons';
import { LinkRow } from './parts';
import type { RelatedScreen, RelatedScreenId } from './relatedScreens';

const ICONS: Record<RelatedScreenId, ReactNode> = {
  specialties: <BookOpen size={16} strokeWidth={ICON_STROKE} />,
  processes: <Workflow size={16} strokeWidth={ICON_STROKE} />,
  spheres: <Boxes size={16} strokeWidth={ICON_STROKE} />,
  models: <Gauge size={16} strokeWidth={ICON_STROKE} />,
  spend: <Coins size={16} strokeWidth={ICON_STROKE} />,
  mcp: <Server size={16} strokeWidth={ICON_STROKE} />,
  plugins: <Plug size={16} strokeWidth={ICON_STROKE} />,
  notes: <StickyNote size={16} strokeWidth={ICON_STROKE} />,
  memory: <Brain size={16} strokeWidth={ICON_STROKE} />,
};

export function RelatedScreensDialog({ screens, onClose }: {
  screens: RelatedScreen[];
  onClose: () => void;
}) {
  return (
    <Modal
      width={520}
      title="Связанные экраны"
      subtitle="Студия только ведёт туда, где эти настройки живут: их редакторы не меняются."
      onClose={onClose}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        {screens.map(s => (
          <LinkRow
            key={s.id}
            icon={ICONS[s.id]}
            title={s.title}
            hint={s.hint}
            onOpen={s.run ? () => { s.run?.(); onClose(); } : undefined}
          />
        ))}
      </div>
      <p style={{
        margin: `${SP.md}px 0 0`, fontFamily: FONT.sans, fontSize: FS.xs,
        color: C.textMuted, lineHeight: 1.5,
      }}>
        Подписи без стрелки — подсказка «где находится»: отсюда туда не ведёт переход.
      </p>
    </Modal>
  );
}

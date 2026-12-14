// Панель «Файлы» личного чата (ADR-040 Ф2-9): папка «Личного» тем же файловым UI, что у проекта.
// Компоненты не копируются: псевдо-проект с id `personal-files:{чат}` переключает api-слой на личный
// маршрут (api.ts), а набор действий ограничен маршрутом 'personal' (personalFiles.ts). Просмотр
// файла открывается лайтбоксом поверх страницы — центра, как в проекте, у раздела «Чаты» нет.
//
// Мобильный режим (isMobile, M2-W1L): тело шторки — обёртка display:flex обязательна
// (дефект fd450de2 в реестре тел): без неё flex:1 у корня FileExplorer игнорируется,
// внутренний скролл-див не сжимается и список обрезается обёрткой; заголовок панели
// не рисуется (hidePanelTitle) — шапку даёт общая шапка шторки, иначе две шапки.
// Смена чата закрывает вьюер прежнего чата: путь файла принадлежит «Личному»
// ПРЕДЫДУЩЕГО чата (personalRace, поколение). Десктопная ветка (isMobile=false)
// не изменилась.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { FileExplorer } from '../../components/FileExplorer';
import { FileViewer } from '../../components/FileViewer';
import { WallOverlay } from '../wall/WallOverlay';
import { Z } from '../../lib/design';
import { personalFilesProject } from './personalFiles';

export function PersonalFilesPanel({ sessionId, isMobile = false }: { sessionId: string; isMobile?: boolean }) {
  const project = useMemo(() => personalFilesProject(sessionId), [sessionId]);
  const [openPath, setOpenPath] = useState<string | null>(null);
  // Смена чата (A→B): вьюер и активный файл прежнего чата закрываются — запоздалый
  // путь «Личного» чата A не применяется к чату B
  useEffect(() => { setOpenPath(null); }, [sessionId]);
  const close = useCallback(() => setOpenPath(null), []);

  const viewer = openPath !== null ? createPortal(
    <div data-personal-file-viewer="" style={{ position: 'fixed', inset: 0, zIndex: Z.overlay }}>
      <WallOverlay onClose={close}>
        <FileViewer project={project} filePath={openPath} onClose={close} fullscreen />
      </WallOverlay>
    </div>,
    document.body,
  ) : null;

  if (isMobile) {
    return (
      <div data-personal-files="" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <FileExplorer key={project.id} project={project} activeFilePath={openPath} onOpenFile={setOpenPath}
          isMobile hidePanelTitle />
        {viewer}
      </div>
    );
  }
  return (
    <>
      <FileExplorer key={project.id} project={project} activeFilePath={openPath} onOpenFile={setOpenPath} />
      {viewer}
    </>
  );
}

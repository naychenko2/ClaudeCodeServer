import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, Folder, X } from 'lucide-react';
import type { Project, ProjectGroup, DesktopDevice } from '../../../types';
import { api } from '../../../lib/api';
import { showToast } from '../../../lib/toast';
import { C, FONT, FS, MODAL_W, R, SP, TB, Z } from '../../../lib/design';
import { Button, IconButton, Modal, ModalActions, TextField, Field, SegmentedControl, Select } from '../../../components/ui';
import { useIsMobileModal } from '../../../components/ui/useIsMobileModal';
import { ICON_SIZE, ICON_STROKE } from '../../../components/ui/icons';
import { NEW_PROJECT_HASH } from '../../../lib/tabStack';
import { beginSelfNav } from '../../../lib/selfNav';
import { FolderPickSheet, normPath } from './FolderPickSheet';
import { GroupSelect } from '../GroupSelect';
import { SyncToggleRow } from '../components/SyncToggleRow';
import { GIT_MODES, GitModeCard, GitPushRow, type GitMode } from '../components/GitModeCards';
import { ProjectIconSection, type DraftGlyph } from '../ProjectIconSection';
import { invalidateProjectsCache } from '../useAllProjects';
import { basename } from '../../../lib/paths';
import { deviceLabel, isLocalProjectDevice, NO_DEVICES_HINT } from '../../desktop/deviceOptions';

interface Props {
  groups: ProjectGroup[];
  defaultGroupId?: string;
  onSuccess: (project: Project) => void;
  onClose: () => void;
}

// В3 (фича b1bbcf43, screens-onboarding.md «Новый проект»): мобильный новый проект —
// экран без таббара (маршрут #/new-project в HIDE_TABBAR), а не модалка: на телефоне
// поля и клавиатура не помещаются в диалог. Порядок: название (44), папка (строка 56
// → шторка папок), модель («Авто» без выбора — решение Андрея 07.12), «Создать» 48
// прибит к низу. Двойной тап «Создать» — один запрос (single-flight по submittingRef);
// 400 от create (папку заняли между выбором и созданием, EnsureRootFree) — текстом
// у поля папки; при ошибке экран открыт, поля целы.
function MobileAddProjectScreen({ defaultGroupId, onSuccess, onClose }: {
  defaultGroupId?: string;
  onSuccess: (project: Project) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState('');
  // Выбранная существующая папка; '' — режим «новая папка»: сервер создаст её по названию
  const [path, setPath] = useState('');
  // 400 от create — текст у поля папки (роль поля «ошибка» у Field)
  const [folderError, setFolderError] = useState('');
  // Прочие ошибки — плашкой сверху (экран открыт, поля целы)
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  // Блокировка двойного тапа: второй клик до ответа сервера отбрасывается
  const submittingRef = useRef(false);
  // Маркер собственного history.back() при размонтировании: hashchange от него
  // не должен закрывать экран (двойной монтаж StrictMode)
  const selfNavRef = useRef(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  // rootPath проектов владельца — занятые папки в шторке неактивны заранее
  const [occupied, setOccupied] = useState<Set<string>>(new Set());

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Маршрут: пока экран открыт, hash — #/new-project (таббар гасит shouldHideTabbar
  // в App по hashchange). Закрытие — history.back() на прежний адрес; внешняя смена
  // hash (кнопка «назад» браузера) закрывает экран.
  useEffect(() => {
    if (window.location.hash !== NEW_PROJECT_HASH) window.location.hash = NEW_PROJECT_HASH;
    const onHash = () => {
      if (selfNavRef.current) { selfNavRef.current = false; return; }
      if (window.location.hash !== NEW_PROJECT_HASH) onCloseRef.current();
    };
    window.addEventListener('hashchange', onHash);
    return () => {
      window.removeEventListener('hashchange', onHash);
      if (window.location.hash === NEW_PROJECT_HASH) {
        selfNavRef.current = true;
        beginSelfNav(window.location.hash); // M2-E2д-3: собственный обход — popstate не отменяет незавершённый вход
        window.history.back();
      }
    };
  }, []);

  // Esc закрывает экран; когда сверху открыта шторка, её capture-обработчик
  // (layerStack в MobileSheet) гасит событие первым — экран вместе с ней не закрывается
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onCloseRef.current(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const create = async () => {
    if (submittingRef.current) return;
    const trimmed = name.trim();
    if (!trimmed) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError('');
    setFolderError('');
    try {
      const p = await api.projects.create(trimmed, path.trim() || null, false, defaultGroupId ?? null);
      invalidateProjectsCache(); // полка/палитра проектов видят новый проект сразу
      onSuccess(p);
    } catch (e: unknown) {
      const err = e as Error & { status?: number };
      // 400 — папка занята проектом (EnsureRootFree): текст у поля папки,
      // экран остаётся открытым, поля целы
      if (err.status === 400) {
        setFolderError(err.message || 'Эта папка уже занята проектом. Одна папка — один проект.');
      } else {
        setError(err.message || 'Не удалось добавить проект');
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  // Занятые папки — rootPath проектов владельца: подтягиваем при открытии шторки,
  // а не при монтировании экрана (лишний запрос на каждом открытии не нужен)
  const openSheet = async () => {
    setSheetOpen(true);
    try {
      const list = await api.projects.list();
      setOccupied(new Set(list.map(p => normPath(p.rootPath))));
    } catch {
      setOccupied(new Set());
    }
  };

  return createPortal(
    <div style={{
      position: 'fixed', inset: 0, zIndex: Z.modal, background: C.bgMain,
      display: 'flex', flexDirection: 'column',
    }}>
      {/* Шапка 56: заголовок + крестик 40 */}
      <div style={{
        minHeight: TB.heightMobile, display: 'flex', alignItems: 'center', gap: SP.sm,
        padding: '0 8px 0 16px', flexShrink: 0, borderBottom: `1px solid ${C.borderLight}`,
      }}>
        <h1 style={{
          flex: 1, minWidth: 0, margin: 0, fontFamily: FONT.serif, fontWeight: 700,
          fontSize: FS.xl, color: C.textHeading, lineHeight: 1.2,
        }}>
          Новый проект
        </h1>
        <IconButton isMobile size="md" tone="muted" ariaLabel="Закрыть" onClick={onClose}>
          <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
        </IconButton>
      </div>

      {/* Тело: название → папка → модель */}
      <div style={{
        flex: 1, minHeight: 0, overflowY: 'auto', boxSizing: 'border-box',
        width: '100%', maxWidth: 640, margin: '0 auto',
        padding: `${SP.lg}px ${SP.lg}px calc(${SP.lg}px + env(safe-area-inset-bottom))`,
        display: 'flex', flexDirection: 'column', gap: SP.lg,
      }}>
        {error && (
          <div role="alert" style={{
            color: C.dangerText, fontSize: FS.base, background: C.dangerBg,
            border: `1px solid ${C.dangerBorder}`, borderRadius: R.lg,
            padding: `${SP.sm}px ${SP.md}px`,
          }}>
            {error}
          </div>
        )}

        <Field label="Название">
          <TextField value={name} onChange={setName} placeholder="Мой сайт" isMobile disabled={submitting} />
        </Field>

        <Field
          label="Папка"
          hint={path ? 'Папка уже лежит на сервере — проект будет привязан к ней.' : 'Создадим папку по названию проекта.'}
          error={folderError || undefined}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm }}>
            <button
              type="button"
              onClick={openSheet}
              aria-label="Выбрать папку"
              disabled={submitting}
              style={{
                flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: SP.md,
                minHeight: 56, padding: `0 ${SP.md}px`, boxSizing: 'border-box',
                background: folderError ? C.dangerBg : C.bgWhite,
                border: `1px solid ${folderError ? C.dangerBorder : C.border}`,
                borderRadius: R.xl, cursor: 'pointer', textAlign: 'left', fontFamily: 'inherit',
              }}
            >
              <Folder size={ICON_SIZE.md} strokeWidth={ICON_STROKE} style={{ color: C.accent, flexShrink: 0 }} />
              <span style={{
                flex: 1, minWidth: 0, fontSize: FS.base,
                fontFamily: path ? FONT.mono : 'inherit',
                color: path ? C.textHeading : C.textMuted,
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
              }}>
                {path || 'Выберите папку на сервере'}
              </span>
              <ChevronRight size={ICON_SIZE.sm} strokeWidth={2} style={{ color: C.textMuted, flexShrink: 0 }} />
            </button>
            {/* Сброс в режим «новая папка»: без него выбранный путь уже не отменить */}
            {path && (
              <IconButton isMobile size="md" tone="muted" ariaLabel="Сбросить папку" disabled={submitting}
                onClick={() => { setPath(''); setFolderError(''); }}>
                <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              </IconButton>
            )}
          </div>
        </Field>

        {/* Модель — «Авто» без выбора (решение Андрея 07.12): поле стоит со значением,
            выбирать не нужно; сменить можно в любом чате — чип «Чем» */}
        <Field label="Модель по умолчанию" hint="Сменить можно в любом чате — чип «Чем».">
          <div style={{
            minHeight: 56, display: 'flex', alignItems: 'center', gap: SP.md,
            padding: `0 ${SP.md}px`, boxSizing: 'border-box',
            background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.xl,
          }}>
            <span style={{ flex: 1, minWidth: 0, fontSize: FS.base, fontWeight: 600, color: C.textHeading }}>Авто</span>
            <span style={{ flexShrink: 0, fontSize: FS.xs, color: C.textMuted }}>подберётся под задачу</span>
          </div>
        </Field>
      </div>

      {/* «Создать» 48 прибит к низу */}
      <div style={{
        flexShrink: 0, padding: `${SP.md}px ${SP.lg}px`,
        paddingBottom: `calc(${SP.md}px + env(safe-area-inset-bottom))`,
        borderTop: `1px solid ${C.borderLight}`, background: C.bgMain,
      }}>
        <Button
          variant="primary" size="lg" fullWidth isMobile
          disabled={!name.trim() || submitting} loading={submitting}
          onClick={create}
        >
          {submitting ? 'Создаю проект…' : 'Создать'}
        </Button>
      </div>

      {sheetOpen && (
        <FolderPickSheet
          onClose={() => setSheetOpen(false)}
          onPick={p => { setPath(p); setFolderError(''); setSheetOpen(false); }}
          listDir={api.projects.browseFolders}
          occupiedRoots={occupied}
        />
      )}
    </div>,
    document.body,
  );
}

type Mode = 'new' | 'existing';
// Тип размещения проекта (ADR-016 §3.4): 'server' — обычный проект на хосте сервера,
// 'device' — локальный, привязан к устройству из реестра ADR-008. Сегмент показывается
// всегда; по умолчанию выбран 'server' — старые пути создания не меняются.
type Placement = 'server' | 'device';
// «Как начать» (Ф3): 'quick' — «Под ключ» (руководитель создаётся сразу через
// quickIntro, баннер знакомства не загорается), 'interview' — как раньше
// (проект с pending, открывается знакомство)
type StartMode = 'quick' | 'interview';
// Каркас «Папки и правила»: ключи — PresetCatalog на бэке; 'none' — «Не нужны»
type PresetChoice = 'none' | 'docs' | 'dev' | 'personal';

// Единый диалог добавления проекта: сегмент «Новый / Существующий».
//  • Новый — создаём новую папку под путём по умолчанию (path = null).
//  • Существующий — привязываем существующую папку по пути.
// Добавляется второй сегмент «Серверный / Локальный»:
// локальный проект создаётся с привязкой к устройству (ADR-016 §4).
export function AddProjectDialog({ groups, defaultGroupId, onSuccess, onClose }: Props) {
  // В3: на мобиле — экран без таббара (MobileAddProjectScreen), не модалка. Хуки
  // ниже выполняются в обеих ветках (порядок хутов не зависит от ширины)
  const isMobile = useIsMobileModal();
  const [mode, setMode] = useState<Mode>('new');
  const [placement, setPlacement] = useState<Placement>('server');
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [groupId, setGroupId] = useState(defaultGroupId ?? '');
  const [sync, setSync] = useState(false);
  const [gitMode, setGitMode] = useState<GitMode>('none');
  const [gitPush, setGitPush] = useState(false);
  const [color, setColor] = useState<string | null>(null);
  // Подобранный значок держим до create(); после create() досылаем selectIcon.
  // null — не подбирали: у проекта будут инициалы (как до фичи, ADR-009 §7).
  const [draftGlyph, setDraftGlyph] = useState<DraftGlyph | null>(null);
  const [error, setError] = useState('');
  // Состояние секции устройства (ADR-016 §3.4): id выбранного устройства + путь
  // НА НЁМ. Список устройств подгружается только когда сегмент переключили на
  // «Локальный» — без этого лишний запрос на каждом открытии диалога
  const [devices, setDevices] = useState<DesktopDevice[] | null>(null);
  const [deviceId, setDeviceId] = useState('');
  const [devicePath, setDevicePath] = useState('');
  const [devicesLoading, setDevicesLoading] = useState(false);
  // Имя, набранное руками: пока его нет, для существующей папки название
  // подставляется из последнего сегмента пути (очистка поля снова включает автоподстановку).
  const [nameTouched, setNameTouched] = useState(false);
  // Ф3: «Как начать» — по умолчанию «Под ключ»; каркас — по умолчанию «Не нужны»
  const [start, setStart] = useState<StartMode>('quick');
  const [presetKey, setPresetKey] = useState<PresetChoice>('none');
  // Щит двойного клика и признак загрузки: кнопка подтверждения блокируется,
  // пока идёт create → quickIntro → get
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  // Диалог могут закрыть, пока quick в полёте (Escape и крестик в Modal работают
  // и в loading): setState после размонтирования запрещён, а onSuccess зовётся —
  // открытие проекта не теряется
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);

  const handleNameChange = (v: string) => {
    setName(v);
    setNameTouched(v.trim() !== '');
  };

  const handlePathChange = (v: string) => {
    setPath(v);
    if (!nameTouched) setName(basename(v.trim()));
  };

  const handleModeChange = (m: Mode) => {
    setMode(m);
    if (m === 'existing' && !nameTouched) setName(basename(path.trim()));
  };

  const handlePlacementChange = (p: Placement) => {
    setPlacement(p);
    if (p === 'device' && !devices) void loadDevices();
  };

  // Список устройств — только годные для локального проекта (см. isLocalProjectDevice)
  const loadDevices = async () => {
    setDevicesLoading(true);
    try {
      const list = await api.devices.list();
      setDevices(list.filter(isLocalProjectDevice));
    } catch {
      setDevices([]);
    } finally {
      setDevicesLoading(false);
    }
  };

  const localPlacement = placement === 'device';

  // Финальный шаг «Под ключ» (Ф3): quickIntro → свежий DTO проекта (introState=done,
  // introCompletedVia='quick' — баннер не загорается, строка-итог покажется) → onSuccess.
  // При сбое quick проект всё равно открывается (со старым DTO — баннер загорится),
  // показываем тост ошибки: создание проекта не откатывается.
  const finishQuick = async (created: Project) => {
    try {
      await api.projects.quickIntro(created.id, { presetKey });
      let fresh = created;
      // Свежий DTO с бэка: в ответе quickIntro только leadPersonaId/preset,
      // а баннер и строка-итог смотрят introState/introCompletedVia/presetKey
      try { fresh = await api.projects.get(created.id); } catch { /* остаётся created */ }
      onSuccess(fresh);
    } catch {
      showToast(
        'Не получилось создать руководителя',
        'Проект создан, но быстрый проход не прошёл — баннер знакомства подскажет, как закончить.',
        'error',
      );
      onSuccess(created);
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleConfirm = async () => {
    // Валидация — до щита busy: ранний возврат не должен оставить кнопку заблокированной
    if (localPlacement) {
      if (!deviceId) {
        setError('Выберите устройство');
        return;
      }
      if (!devicePath.trim()) {
        setError('Укажите абсолютный путь к папке на устройстве');
        return;
      }
    }
    // Щит двойного клика: оба клика приходят до перерендера с disabled —
    // busyRef ловит их обоих (тот же приём, что в QuickIntroModal)
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    try {
      if (localPlacement) {
        const p = await api.projects.create(name.trim(), null, false, groupId || null, undefined, color, {
          deviceId,
          rootPath: devicePath.trim(),
        });
        if (p.folderNotice) showToast('Папка проекта', p.folderNotice);
        let created = p;
        if (draftGlyph && draftGlyph.name) {
          try {
            created = await api.projects.selectIcon(p.id, { name: draftGlyph.name });
          } catch { /* проект создан, иконку можно доставить в настройках */ }
        }
        invalidateProjectsCache();
        // «Под ключ» работает и для локального проекта: сервер сам поставит ему none
        if (start === 'quick') await finishQuick(created);
        else onSuccess(created);
        return;
      }
      const rootPath = mode === 'existing' ? (path.trim() || null) : null;
      const p = await api.projects.create(name.trim(), rootPath, false, groupId || null, {
        enableGit: gitMode !== 'none',
        gitAutoCommit: gitMode === 'auto',
        gitAutoPush: gitMode === 'auto' && gitPush,
      }, color);
      let created = p;
      if (draftGlyph && draftGlyph.name) {
        try {
          created = await api.projects.selectIcon(p.id, { name: draftGlyph.name });
        } catch { /* проект создан, иконку можно доставить в настройках проекта */ }
      }
      if (sync) api.sync.add(p.id, '', true).catch(() => {});
      invalidateProjectsCache(); // полка/палитра проектов видят новый проект сразу
      if (start === 'quick') await finishQuick(created);
      else onSuccess(created);
    } catch (e: unknown) {
      busyRef.current = false;
      if (mountedRef.current) {
        setError(e instanceof Error ? e.message : 'Не удалось добавить проект');
        setBusy(false);
      }
    }
  };

  // Сегмент размещения. ВАЖНО — это
  // НЕ сегмент «локальный/серверный» вообще, а переключатель «что именно создаём»:
  // «Серверный» = старый сценарий, «Локальный» = новый
  const placementOptions: { value: Placement; label: string }[] = [
    { value: 'server', label: 'Серверный' },
    { value: 'device', label: 'Локальный' },
  ];

  // Локальные проекты не ведут git со стороны сервера — агент устройства сам
  // управляет файлами. Скрываем секцию git, чтобы не обещать лишнего
  const showGitSection = !localPlacement;
  // У локального путь НА устройстве обязателен и задаётся отдельным полем — старого
  // поля «путь к папке» для режима существующего нет: папка либо создаётся устройством,
  // либо должна существовать на нём (агент проверит при первом ходе)
  const showServerPath = !localPlacement && mode === 'existing';

  // В3: мобильная ветка — экран «Новый проект» без таббара (своё состояние живёт
  // в MobileAddProjectScreen; состояние диалога ниже на мобиле не используется)
  if (isMobile) {
    return <MobileAddProjectScreen defaultGroupId={defaultGroupId} onSuccess={onSuccess} onClose={onClose} />;
  }

  return (
    <Modal
      title="Добавить проект"
      width={MODAL_W.form}
      onClose={onClose}
      footer={
        <ModalActions
          confirmLabel={localPlacement ? 'Создать' : (mode === 'existing' ? 'Добавить' : 'Создать')}
          confirmDisabled={
            !name.trim() ||
            (localPlacement ? (!deviceId || !devicePath.trim()) : (mode === 'existing' && !path.trim()))
          }
          // Пока идёт create → quickIntro → get: кнопка под loading, «Отмена» неактивна
          // (шторка не рвётся посередине). Крестик/Escape в Modal работают намеренно
          loading={busy}
          cancelDisabled={busy}
          // Мобильная шторка: главная кнопка сверху (proposal.md:212-214)
          stacked={isMobile}
          onConfirm={handleConfirm}
          onCancel={onClose}
        />
      }
    >
      {error && <div style={{ color: C.danger, fontSize: FS.base }}>{error}</div>}

      {/* Размещение — первым: от него зависит, что вообще спрашивать дальше */}
      {placementOptions.length > 0 && (
        <Field label="Где живут файлы">
          <SegmentedControl<Placement>
            value={placement}
            onChange={handlePlacementChange}
            options={placementOptions}
          />
        </Field>
      )}

      {/* «Новый / Существующий» у локального ни на что не влияет — папку задаёт путь на устройстве */}
      {!localPlacement && (
        <SegmentedControl<Mode>
          value={mode}
          onChange={handleModeChange}
          options={[{ value: 'new', label: 'Новый' }, { value: 'existing', label: 'Существующий' }]}
        />
      )}

      {/* Иконка + название проекта (тот же блок, что в «Редактировать проект»). В режиме
          создания значок держим в draftGlyph (name lucide) и крепится через selectIcon
          после create(). Черновой Project несёт актуальные name/color для превью. */}
      <ProjectIconSection
        creating
        project={{
          id: '', name, rootPath: '', createdAt: '', updatedAt: '',
          icon: {
            kind: 'glyph',
            color: color ?? undefined,
            glyph: draftGlyph ? { name: draftGlyph.name ?? null } : null,
          },
        }}
        name={name}
        onNameChange={handleNameChange}
        color={color}
        onColorChange={setColor}
        onIconUpdated={() => {}}
        onDraftGlyphChange={setDraftGlyph}
      />

      {localPlacement ? (
        <>
          <Field label="Устройство" hint="Машина из реестра устройств, на которой лежит папка проекта">
            {devicesLoading ? (
              <div style={{ fontSize: FS.base, color: C.textMuted, padding: `${SP.sm}px 0` }}>Загружаем устройства…</div>
            ) : devices && devices.length > 0 ? (
              <Select
                value={deviceId}
                onChange={setDeviceId}
                placeholder="Выберите устройство"
                options={devices.map(d => ({ value: d.id, label: deviceLabel(d) }))}
              />
            ) : (
              <div style={{ fontSize: FS.base, color: C.textSecondary, padding: `${SP.sm}px 0` }}>
                {NO_DEVICES_HINT}
              </div>
            )}
          </Field>
          <Field label="Путь на устройстве" hint="Абсолютный путь к папке проекта на машине — например C:\Sources\my-project или /home/user/my-project">
            <TextField
              value={devicePath}
              onChange={setDevicePath}
              placeholder="C:\Sources\my-project"
              mono
            />
          </Field>
        </>
      ) : showServerPath ? (
        <Field label="Путь к папке" hint="Абсолютный путь к существующей папке проекта">
          <TextField value={path} onChange={handlePathChange} placeholder="C:\Sources\my-project" mono />
        </Field>
      ) : null}

      {groups.length > 0 && (
        <Field label="Группа">
          <GroupSelect groups={groups} value={groupId} onChange={setGroupId} />
        </Field>
      )}

      {/* «Как начать» (Ф3): «Под ключ» — по умолчанию, руководитель создаётся сразу
          через quickIntro; «С интервью» — как раньше. Тексты дословно —
          docs/mockups/onboarding-quick-pass-proposal.md:112-118 */}
      <Field
        label="Как начать"
        hint={start === 'quick'
          ? 'Сразу создам руководителя проекта — он будет вести чаты. Настроить подробнее можно потом.'
          : 'После создания откроется короткий разговор о проекте: по нему соберу руководителя, команду и папки.'}
      >
        <SegmentedControl<StartMode>
          value={start}
          onChange={setStart}
          options={[{ value: 'quick', label: 'Под ключ' }, { value: 'interview', label: 'С интервью' }]}
          touch
        />
      </Field>

      {/* Каркас «Папки и правила» — только при «Под ключ». Показываем и для локального
          проекта: сервер сам поставит ему none (поле не прячем ради одного кейса) */}
      {start === 'quick' && (
        <Field
          label="Папки и правила"
          hint="Документы, Разработка или Личное дело — разложу папки, правила и колонки доски. Существующие файлы не трогаю."
        >
          <Select<PresetChoice>
            value={presetKey}
            onChange={v => setPresetKey((v || 'none') as PresetChoice)}
            options={[
              { value: 'none', label: 'Не нужны' },
              { value: 'docs', label: 'Документный проект' },
              { value: 'dev', label: 'Разработка' },
              { value: 'personal', label: 'Личное дело' },
            ]}
          />
        </Field>
      )}

      {/* Ведение истории файлов (git): без истории / ручной (код) / авто (документы).
          Карточки однострочные (подсказка в title) — тот же компактный паттерн, что и
          в «Редактировать проект» (GitModeCards), иначе секция разносит диалог по высоте.
          У ЛОКАЛЬНОГО проекта секция скрыта: историю ведёт агент устройства, серверный
          git к нему не относится (см. ADR-016 §4) */}
      {showGitSection && (
        <Field label="История файлов (Git)">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            {GIT_MODES.map(m => (
              <GitModeCard
                key={m.value}
                active={gitMode === m.value}
                label={m.label}
                hint={m.hint}
                onClick={() => setGitMode(m.value)}
              />
            ))}
            {gitMode === 'auto' && <GitPushRow checked={gitPush} onChange={setGitPush} />}
          </div>
        </Field>
      )}

      {/* Синк офлайн — серверная штука, локальному проекту не нужен (агент работает
          с файлами сам). У ЛОКАЛЬНОГО тоже скрываем, чтобы не обещать лишнего */}
      {!localPlacement && <SyncToggleRow enabled={sync} onChange={setSync} />}
    </Modal>
  );
}

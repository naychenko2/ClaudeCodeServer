// Админский редактор аватара специальности (coverage.md §2, строка «Камера»):
// загрузка файла с кропом, перекроп исходника, генерация четырёх кандидатов,
// выбор и сброс к штатной картинке. Семантика — по макету docs/mockups/
// personas-canvas/index.html (окно «Картинка специальности»), форма вызовов —
// по прецеденту аватара персоны (features/personas/api.ts).
//
// Свежесть картинки: каждое успешное действие возвращает новое состояние
// (file — имя нового файла), onChanged поднимает его наверх, и лицо в карточке
// перерисовывается по ?v=<file> (контракт шага 2, 21c6e9f50). После сброса
// onChanged(key, null) — штатный комплект assets/specialties.
//
// Кроп — штатный AvatarCropDialog персоны (импорт, НЕ правка: чужой файл):
// drag-панорама, зум, на выходе квадрат 512×512 JPEG + параметры кропа.
// На время кадрирования редактор подменяется диалогом кропа: два Modal
// одновременно не открывают, а состояние галереи в этом компоненте переживает
// подмену (компонент не размонтируется — меняются лишь возвращаемые ветки).
import { useRef, useState } from 'react';
import { RotateCcw, Scissors, Sparkles, Upload } from 'lucide-react';
import { C, FONT, FS, SP } from '../../lib/design';
import { Button, Modal, TextField } from '../../components/ui';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { AvatarCropDialog, type AvatarCropResult } from '../../features/personas/AvatarCropDialog';
import type { SpecialtyCatalogEntry } from '../../types';
import { SpecialtyAvatarFace } from './SpecialtyAvatarFace';
import {
  generateSpecialtyAvatarCandidates, recropSpecialtyAvatar, resetSpecialtyAvatar,
  selectSpecialtyAvatar, specialtyAvatarCandidateUrl, specialtyAvatarOriginalUrl,
  uploadSpecialtyAvatar, type SpecialtyAvatarStateDto,
} from './specialtyAvatarApi';

// Потолок и дефолт генерации — 4 кандидата (бэкенд GenerateSpecialtyAvatarRequest).
const CANDIDATE_COUNT = 4;

type CropTarget =
  | { kind: 'upload'; file: File; url: string }
  | { kind: 'recrop' };

type BusyOp = 'upload' | 'recrop' | 'generate' | 'select' | 'reset';

export function SpecialtyAvatarStudio({ catalog, roleKey, label, avatar, onChanged, onClose }: {
  // Запись каталога — для фолбэка лица (значок/инициалы), когда переопределения нет.
  catalog?: SpecialtyCatalogEntry | null;
  roleKey: string;
  label: string;
  // Текущее состояние переопределения: null — штатная картинка.
  avatar: SpecialtyAvatarStateDto | null;
  // Все успешные операции сообщают наружу новое состояние (или null после сброса):
  // страница обновляет запись каталога, карточка и список показывают свежий ?v=<file>.
  onChanged: (key: string, avatar: SpecialtyAvatarStateDto | null) => void;
  onClose: () => void;
}) {
  const [cropFor, setCropFor] = useState<CropTarget | null>(null);
  const [busy, setBusy] = useState<BusyOp | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<string[] | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [promptText, setPromptText] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const errText = (e: unknown): string =>
    e instanceof Error && e.message ? e.message : 'Не удалось выполнить действие';

  // Выбор файла → окно кадрирования. objectURL в тестовом окружении может
  // отсутствовать: диалог кропа в тестах подменён, пустой src его не смущает.
  const onPickFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    let url = '';
    try { url = URL.createObjectURL(file); } catch { /* нет URL-завода — только в тестах */ }
    setCropFor({ kind: 'upload', file, url });
  };

  // Выход из кропа в загрузку/перекроп. Ошибку ловим здесь, а не в диалоге:
  // окно кадрирования закроется в обоих случаях, текст ошибки покажет редактор.
  const applyCrop = async (result: AvatarCropResult) => {
    if (!cropFor || busy) return;
    setError(null);
    const op: BusyOp = cropFor.kind === 'upload' ? 'upload' : 'recrop';
    setBusy(op);
    try {
      const state = cropFor.kind === 'upload'
        ? await uploadSpecialtyAvatar(roleKey, cropFor.file, result.blob, result.crop)
        : await recropSpecialtyAvatar(roleKey, result.blob, result.crop);
      onChanged(roleKey, state);
      setCandidates(null);
      setChosen(null);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const runGenerate = async () => {
    if (busy) return;
    setBusy('generate');
    setError(null);
    try {
      const { candidates: files } = await generateSpecialtyAvatarCandidates(roleKey, {
        prompt: promptText, count: CANDIDATE_COUNT,
      });
      setCandidates(files);
      setChosen(null);
    } catch (e) {
      // Сюда приходит и 503 «вертикаль генерации выключена» — текст с сервера.
      setError(errText(e));
      setCandidates(null);
    } finally {
      setBusy(null);
    }
  };

  const runSelect = async () => {
    if (!chosen || busy) return;
    setBusy('select');
    setError(null);
    try {
      const state = await selectSpecialtyAvatar(roleKey, chosen);
      onChanged(roleKey, state);
      setCandidates(null);
      setChosen(null);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const runReset = async () => {
    if (busy) return;
    setBusy('reset');
    setError(null);
    try {
      await resetSpecialtyAvatar(roleKey);
      onChanged(roleKey, null);
      setCandidates(null);
      setChosen(null);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };

  // Ветку кадрирования возвращаем ВНЕ своего Modal: AvatarCropDialog сам
  // модальный, два окна одновременно не открывают.
  if (cropFor) {
    return (
      <AvatarCropDialog
        src={cropFor.kind === 'upload' ? cropFor.url : specialtyAvatarOriginalUrl(roleKey)}
        title={cropFor.kind === 'upload' ? 'Кадрирование новой картинки' : 'Перекроп исходника'}
        onApply={applyCrop}
        onClose={() => setCropFor(null)}
      />
    );
  }

  return (
    <Modal
      title="Картинка специальности"
      subtitle={label}
      width={460}
      onClose={onClose}
      footer={
        <div style={{ display: 'flex', gap: SP.sm, justifyContent: 'flex-end' }}>
          <Button variant="secondary" size="md" dataTestId="avatar-close" onClick={onClose}>
            Закрыть
          </Button>
          <Button
            variant="primary" size="md" dataTestId="avatar-apply"
            disabled={!chosen} loading={busy === 'select'}
            ariaDisabled={!chosen || !!busy}
            onClick={runSelect}
          >
            Применить
          </Button>
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: SP.lg }}>
        {/* Текущий вариант: переопределение по ?v=<file> либо штатная картинка */}
        <div style={{ display: 'flex', alignItems: 'center', gap: SP.md }}>
          <SpecialtyAvatarFace catalog={catalog} roleKey={roleKey} avatar={avatar} size={64} />
          <div style={{ minWidth: 0 }}>
            <b style={{ fontFamily: FONT.sans, fontSize: FS.md, color: C.textPrimary }}>
              Текущий вариант
            </b>
            <div style={{ fontSize: FS.sm, color: C.textSecondary, fontFamily: FONT.sans }}>
              {avatar
                ? 'Своя картинка: админское переопределение штатного комплекта'
                : 'Штатная картинка комплекта (assets/specialties)'}
            </div>
          </div>
        </div>

        {/* Файл: выбор → кадрирование → загрузка (original + cropped + crop) */}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          hidden
          data-testid="avatar-file-input"
          onChange={onPickFile}
        />
        <div style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap' }}>
          <Button
            variant="ghost" size="md" dataTestId="avatar-upload"
            leftIcon={<Upload size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
            disabled={!!busy}
            onClick={() => fileInputRef.current?.click()}
          >
            Загрузить и обрезать
          </Button>
          {/* Перекроп — только когда у переопределения есть исходник */}
          {avatar?.hasOriginal && (
            <Button
              variant="ghost" size="md" dataTestId="avatar-recrop"
              leftIcon={<Scissors size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
              disabled={!!busy}
              onClick={() => { setError(null); setCropFor({ kind: 'recrop' }); }}
            >
              Перекропнуть
            </Button>
          )}
          {/* Сброс к штатной картинке — только когда переопределение задано */}
          {avatar && (
            <Button
              variant="ghost" size="md" dataTestId="avatar-reset"
              leftIcon={<RotateCcw size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
              disabled={!!busy} loading={busy === 'reset'}
              onClick={runReset}
            >
              Вернуть стандартную
            </Button>
          )}
        </div>

        {/* Генерация кандидатов: описание необязательно (дефолт — стиль комплекта) */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
          <TextField
            value={promptText}
            onChange={setPromptText}
            placeholder="Описание картинки (например, кисти в стакане)"
            ariaLabel="Описание картинки"
            disabled={!!busy}
          />
          <Button
            variant="ghost" size="md" dataTestId="avatar-generate"
            leftIcon={<Sparkles size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
            disabled={!!busy} loading={busy === 'generate'}
            onClick={runGenerate}
          >
            Сгенерировать варианты
          </Button>
          <span style={{ fontSize: FS.sm, color: C.textMuted, fontFamily: FONT.sans }}>
            Кандидаты — черновики: специальность получит картинку только после «Применить».
          </span>
        </div>

        {/* Галерея кандидатов: видны все четыре, выбор — нажатие на плитку */}
        {candidates && (
          <div
            data-testid="candidate-gallery"
            style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: SP.sm }}
          >
            {candidates.map(file => {
              const picked = chosen === file;
              return (
                <button
                  key={file}
                  type="button"
                  data-testid="candidate-tile"
                  data-file={file}
                  aria-pressed={picked}
                  aria-label={`Кандидат ${file}`}
                  disabled={!!busy && busy !== 'select'}
                  onClick={() => setChosen(file)}
                  style={{
                    padding: SP.xxs, cursor: 'pointer',
                    borderRadius: 12,
                    border: picked ? `2px solid ${C.accent}` : `1px solid ${C.border}`,
                    background: picked ? C.accentLight : 'transparent',
                  }}
                >
                  <img
                    src={specialtyAvatarCandidateUrl(roleKey, file)}
                    alt=""
                    style={{ width: '100%', aspectRatio: '1 / 1', objectFit: 'cover', display: 'block', borderRadius: 8 }}
                  />
                </button>
              );
            })}
          </div>
        )}

        {error && (
          <span
            role="alert"
            data-testid="avatar-error"
            style={{ fontSize: FS.sm, color: C.dangerText, fontFamily: FONT.sans }}
          >
            {error}
          </span>
        )}
      </div>
    </Modal>
  );
}
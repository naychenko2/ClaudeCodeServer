// Тело версии звука в карточке ленты: плеер с серверной волной и A/B, мини-микшер стемов со
// сведением без ИИ и список остальных файлов версии (.abc, .txt/.srt/.lrc, .mid, .pth/.index)
// со скачиванием. Выделение куска — у каждой карточки своё: волна показывает его, только если
// выделяли на этой версии; кусок обрезается и правится в редакторе звука.
// Версия «в MIDI» (без основного звука) под флагом midi-editor показывает ноты просмотрщиком кита.

import { Suspense, useEffect, useState } from 'react';
import { Download, FileText } from 'lucide-react';
import {
  Button, IconButton, MidiEditor, Modal, C, FONT, FS, R, SP, ICON_SIZE, ICON_STROKE, useIsMobile, MIDI_HASH_PREFIX,
} from 'aihome_shell/kit';
import { audioApi, type AudioThread, type AudioThreadVersion } from '../api';
import { beginSelfNav } from '../../../lib/selfNav';
import { AudioPlayer, StemMixer, type AudioSource, type Stem } from '../player';
import { normalizeJoint } from '../player/peaks';
import { downloadFile, mixStems } from './actions';
import { abSides, extraFiles, hasMain, type ExtraFile, midiFileOf, stemsFolder, versionLabel, versionStems } from './model';
import { useServerPeaks } from './serverPeaks';
import { getSelection, openEditor, setSelection, useAudioStoreVersion } from './threadStore';

// Точек волны: крупный плеер и строка стема (волна потом ресемплится под ширину)
const PEAK_POINTS = 240;
const STEM_POINTS = 100;

interface Props {
  scope: string;
  sessionId: string;
  thread: AudioThread;
  version: AudioThreadVersion;
}

// Строки «остальных файлов»: когда ноты показывает просмотрщик (со своим «Скачать»), строку .mid
// не дублируем; у версии с главным звуком .mid остаётся в списке
export function shownExtraFiles(v: AudioThreadVersion): ExtraFile[] {
  const files = extraFiles(v);
  return midiFileOf(v) ? files.filter(f => f.role !== 'midi') : files;
}

export function VersionBody(p: Props) {
  const stems = versionStems(p.version);
  return (
    <>
      {hasMain(p.version) && <PlayerBlock {...p} />}
      {midiFileOf(p.version) && <MidiBlock {...p} />}
      {stems.length > 0 && <StemsBlock {...p} />}
      <ExtraFiles {...p} files={shownExtraFiles(p.version)} />
    </>
  );
}

const midiLoading = (
  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', gap: SP.sm, padding: SP.sm, color: C.textMuted, fontSize: FS.base }}>
    <div style={{ width: 20, height: 20, borderRadius: '50%', border: `2.5px solid ${C.border}`, borderTopColor: C.accent, animation: 'spin 0.7s linear infinite' }} />
    Загрузка нот…
  </div>
);

function MidiBlock({ scope, sessionId, thread, version }: Props) {
  const [full, setFull] = useState(false);
  // Ч6: полноэкранный MIDI-редактор — экран без таббара (screens-chat.md «MIDI-редактор»):
  // hash #/midi/{имя} гасит таббар (shouldHideTabbar, App слушает hashchange), закрытие —
  // history.back() на прежний адрес (тот же приём, что у #/image/ Ч6 и #/new-project В3).
  const mobile = useIsMobile();
  const file = midiFileOf(version);
  const name = file ? (file.path.split('/').pop() ?? file.path) : '';
  // Ч6д: внешняя смена hash (системный back) закрывает экран — тот же рецепт, что у
  // ReaderMobileScreen: сверяем с адресом своего экрана. Собственная смена (openFull)
  // ставит ровно этот адрес, поэтому слушатель её игнорирует.
  useEffect(() => {
    if (!full || !mobile) return;
    const target = MIDI_HASH_PREFIX + encodeURIComponent(name);
    const onHash = () => {
      if (window.location.hash !== target) setFull(false);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [full, mobile, name]);
  if (!file) return null;
  const load = () => fetch(audioApi.versionFileUrl(scope, sessionId, thread.id, version.id, 'midi')).then(r => {
    if (!r.ok) throw new Error('Не удалось загрузить MIDI');
    return r.arrayBuffer();
  });
  const download = () => downloadFile(scope, sessionId, thread, version.id, 'midi');
  const openFull = () => {
    setFull(true);
    if (mobile) window.location.hash = MIDI_HASH_PREFIX + encodeURIComponent(name);
  };
  const closeFull = () => {
    setFull(false);
    if (mobile && window.location.hash.startsWith(MIDI_HASH_PREFIX)) {
      beginSelfNav(window.location.hash); // M2-E2д-5: собственный обход — popstate не отменяет незавершённый вход
      window.history.back();
    }
  };
  return (
    <div data-audio-midi="">
      {/* Пока открыта модалка, встроенную ленту не держим: иначе позиция перерисовывает обе */}
      {!full && (
        <Suspense fallback={midiLoading}>
          <MidiEditor load={load} fileName={name} variant="inline" onExpand={openFull} onDownload={download} />
        </Suspense>
      )}
      {full && (
        <Modal size="fullscreen" title={name} subtitle={versionLabel(version)} onClose={closeFull}>
          <div style={{ height: '100%', padding: SP.sm }}>
            <Suspense fallback={midiLoading}>
              <MidiEditor load={load} fileName={name} variant="full" onDownload={download} />
            </Suspense>
          </div>
        </Modal>
      )}
    </div>
  );
}

function PlayerBlock({ scope, sessionId, thread, version }: Props) {
  useAudioStoreVersion();
  const sides = abSides(thread, version);
  const peaks = useServerPeaks(sides.map(s => (
    { scope, sessionId, threadId: thread.id, versionId: s.versionId, role: null, points: PEAK_POINTS }
  )));
  const waves = normalizeJoint(peaks.map(x => x?.peaks));
  // Звучит смотримая версия (B); A — основа для сравнения на слух
  const [active, setActive] = useState(version.id);
  const sources: AudioSource[] = sides.map((s, i) => {
    const v = thread.versions.find(x => x.id === s.versionId);
    return {
      key: s.versionId,
      label: s.label,
      url: audioApi.versionFileUrl(scope, sessionId, thread.id, s.versionId),
      // Пусто, пока сервер считает: так плеер не декодирует файл в главном потоке
      peaks: waves[i] ?? [],
      duration: peaks[i]?.seconds,
      title: v ? versionLabel(v) : undefined,
    };
  });

  // Выделение одно на нить; карточка показывает его, только если выделяли на её версии
  const stored = getSelection(sessionId, thread.id);
  const sel = stored?.versionId === version.id ? stored : null;
  return (
    <AudioPlayer
      sources={sources}
      activeKey={active}
      onActiveChange={setActive}
      selection={sel}
      onSelectionChange={s => setSelection(sessionId, thread.id, s ? { ...s, versionId: version.id } : null)}
      selectionActions={
        <Button size="xs" variant="ghost" onClick={() => openEditor(sessionId, thread.id, version.id)}>Открыть в редакторе</Button>
      }
    />
  );
}

function StemsBlock({ scope, sessionId, thread, version }: Props) {
  const stems = versionStems(version);
  const peaks = useServerPeaks(stems.map(s => (
    { scope, sessionId, threadId: thread.id, versionId: version.id, role: s.id, points: STEM_POINTS }
  )));
  const waves = normalizeJoint(peaks.map(x => x?.peaks));
  const [mixing, setMixing] = useState(false);
  const list: Stem[] = stems.map((s, i) => ({
    id: s.id,
    name: s.name,
    url: audioApi.versionFileUrl(scope, sessionId, thread.id, version.id, s.id),
    peaks: waves[i] ?? [],
  }));
  const duration = peaks.reduce((m, x) => Math.max(m, x?.seconds ?? 0), 0);
  return (
    <div data-audio-stems={stems.length}>
      <StemMixer
        key={version.id}
        stems={list}
        duration={duration}
        mixing={mixing}
        folderName={stemsFolder(thread)}
        onDownload={role => downloadFile(scope, sessionId, thread, version.id, role)}
        onMix={plan => {
          setMixing(true);
          void mixStems(scope, sessionId, thread, version.id, plan).finally(() => setMixing(false));
        }}
      />
    </div>
  );
}

function ExtraFiles({ scope, sessionId, thread, version, files }: Props & { files: ExtraFile[] }) {
  const mobile = useIsMobile();
  if (!files.length) return null;
  return (
    <div data-audio-files={files.length} style={{ border: `1px solid ${C.borderLight}`, borderRadius: R.lg, overflow: 'hidden' }}>
      {files.map((f, i) => (
        <div key={f.role} data-audio-file={f.role} style={{
          display: 'flex', alignItems: 'center', gap: SP.sm, padding: `${SP.xs}px ${SP.sm}px`, minWidth: 0,
          borderTop: i ? `1px solid ${C.borderLight}` : 'none', fontSize: FS.sm,
        }}>
          <FileText size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ color: C.textMuted, flexShrink: 0 }} />
          <span style={{ color: C.textPrimary, whiteSpace: 'nowrap' }}>{f.label}</span>
          <span title={f.name} style={{
            fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted, minWidth: 0, flex: 1,
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
          }}>{f.ext ? `.${f.ext}` : f.name}</span>
          <IconButton size={mobile ? 'md' : 'xs'} title={`Скачать: ${f.name}`} ariaLabel={`Скачать ${f.label}`}
            onClick={() => downloadFile(scope, sessionId, thread, version.id, f.role)}>
            <Download size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          </IconButton>
        </div>
      ))}
    </div>
  );
}

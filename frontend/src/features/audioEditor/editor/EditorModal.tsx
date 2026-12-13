// Редактор звука на весь экран (ADR-023, шаг 2з-2): волна версии с выделением куска, поля обрезки и
// громкости с фейдами из панели «Звук», запуск — правка без ИИ (каждая правка — новая версия).
// На телефоне (M2-W2A) — тот же экран с чипами версий, выделением временем (поля «Кусок») и
// маркерами (кнопки на позиции воспроизведения), склейкой без ИИ (от двух частей, порядок — по
// выбору), стемами версии без основной дорожки (сведение — новая версия), выбор голоса библиотеки
// (только выбор, обработка не запускается), переходом к нотам выбранной версии и сохранением в
// личную и проектную области без перезаписи исходника.
// Выделение — то же, что у карточки в ленте и поля «Кусок» (стор нитей), поэтому выделенный здесь кусок
// делает живым чип «Перегенерировать кусок». Закрытие (✕, «Готово», Esc) ничего не отменяет.
//
// Гонка (audioRace): операции замкнуты по нити и действию — второй тап не повторяет запуск; любое
// действие на нити поднимает поколение, и запоздалый ответ (поколение ушло вперёд, область сменилась
// или редактор закрыт) не трогает выделение и ввод B; отказ сохраняет интервал и ввод, автоповторов нет.

import { Suspense, useEffect, useMemo, useState } from 'react';
import { Check, Link2, Music, Save, Scissors } from 'lucide-react';
import {
  Button, Modal, C, FONT, FS, SP, ICON_SIZE, ICON_STROKE, MidiEditor,
  getChatContextState, setPrimary, useIsMobile, showToast,
} from 'aihome_shell/kit';
import { audioApi, type AudioThread, type AudioThreadVersion } from '../api';
import { TrimFields, trimReady } from '../panel/OpFields';
import { DEFAULT_CONCAT, DEFAULT_TRIM, type TrimInputs } from '../panel/inputs';
import { runTrimSteps, trimWithPiece } from '../panel/run';
import { AudioPlayer, StemMixer, type AudioSource, type MixPlan, type Stem } from '../player';
import { audioScope, isPersonalScope } from '../scope';
import {
  hasMain, orderedVersions, saveLabel, stemsFolder, threadName, versionLabel, versionStems, versionTag,
} from '../thread/model';
import { downloadFile, mixStems } from '../thread/actions';
import { SaveAsDialog } from '../thread/SaveAsDialog';
import { useServerPeaks } from '../thread/serverPeaks';
import { closeEditor, getSelection, getThreadsState, mutate, setSelection, useAudioThreads } from '../thread/threadStore';
import { voicesApi, type VoicesList } from '../voices/api';

const PEAK_POINTS = 240;
// Точек волны стема: строка миксера (волна ресемплится под ширину)
const STEM_POINTS = 100;

// ── Гонки аудиозаписи (audioRace) ──
// Замок по нити и действию: повторный тап той же операции, пока идёт, — не второй запуск.
// Поколение на нить: старт любого действия его поднимает, и запоздалый ответ (поколение ушло
// вперёд) не применяется. Область: scope+sessionId входят в ключ, и ответ живёт, пока открыт
// этот же редактор (уехал в другую область или закрыт — запоздалый результат отбрасывается).

export interface AudioOpHandle { key: string; op: string; gen: number; scope: string; sessionId: string }

const _slots = new Map<string, { gen: number; running: Set<string> }>();
let _activeKey: string | null = null;

export const audioThreadKey = (scope: string, sessionId: string, threadId: string) => `${scope}\n${sessionId}\n${threadId}`;

// Текущий контекст открытого редактора: сюда смотрит isCurrentAudioOp
export function setActiveAudioContext(key: string | null): void { _activeKey = key; }

// Замок по нити и действию: null — действие уже идёт, второй запуск не делается
export function beginAudioOp(scope: string, sessionId: string, threadId: string, op: string): AudioOpHandle | null {
  const key = audioThreadKey(scope, sessionId, threadId);
  const slot = _slots.get(key) ?? { gen: 0, running: new Set<string>() };
  if (slot.running.has(op)) return null;
  slot.gen += 1;
  slot.running.add(op);
  _slots.set(key, slot);
  return { key, op, gen: slot.gen, scope, sessionId };
}

export function endAudioOp(h: AudioOpHandle): void { _slots.get(h.key)?.running.delete(h.op); }

// Поколение и область: ответ применяется, только если на нити не было более свежего действия
// и тот же редактор (ключ области) всё ещё открыт
export function isCurrentAudioOp(h: AudioOpHandle): boolean {
  const slot = _slots.get(h.key);
  return !!slot && slot.gen === h.gen && _activeKey === h.key;
}

// Сброс — только для тестов
export function __resetAudioOps(): void { _slots.clear(); _activeKey = null; }

// Основной объект контекста закреплён за версией: правка дала новую, и «Перегенерировать кусок» должен
// идти от неё, а не от прежней — иначе выделение на новой волне не совпало бы с версией объекта
function followPrimary(sessionId: string, threadId: string) {
  const { primary } = getChatContextState(sessionId);
  const current = getThreadsState(sessionId).threads.find(t => t.id === threadId)?.currentVersionId;
  if (primary?.kind === 'audio' && primary.ref.threadId === threadId && current && primary.ref.versionId !== current) {
    void setPrimary(sessionId, { kind: 'audio', ref: { threadId, versionId: current } });
  }
}

const ellipsis = { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } as const;
const sectionHead = { fontSize: FS.sm, fontWeight: 600, color: C.textHeading } as const;
const sectionMuted = { fontWeight: 400, color: C.textMuted } as const;
const hintStyle = { fontSize: FS.xs, color: C.textMuted, lineHeight: 1.45 } as const;

// «Голоса»: выбор голоса библиотеки для нити — только выбор (входы нити), без котировок и запусков.
// Запрет области (available: false — нет папки «Личного» и т.п.) показывает причину, вызовов обработки нет
function VoiceSection({ scope, sessionId, thread }: { scope: string; sessionId: string; thread: AudioThread }) {
  const [list, setList] = useState<VoicesList | null>(null);
  const [picking, setPicking] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    voicesApi.list(scope, sessionId).then(
      l => { if (alive) setList(l); },
      () => { if (alive) setList({ available: false, reason: 'Библиотека «Голоса» недоступна', voices: [] }); },
    );
    return () => { alive = false; };
  }, [scope, sessionId]);

  const curVoice = thread.settings?.inputs?.voice ?? null;

  const pick = async (slug: string) => {
    if (picking) return;
    const h = beginAudioOp(scope, sessionId, thread.id, 'voice');
    if (!h) return;
    setPicking(slug);
    try {
      // PUT заменяет входы целиком: склеиваем со свежими входами нити, чужие не стираем
      const ok = await mutate(scope, sessionId, rev => {
        const t = getThreadsState(sessionId).threads.find(x => x.id === thread.id);
        const settings = {
          ...(t?.settings ?? { mode: thread.settings?.mode ?? 'voice', operation: null, provider: null, model: null, fields: null }),
          inputs: { ...(t?.settings?.inputs ?? {}), voice: `voice:${slug}` },
        };
        return audioApi.settings(scope, sessionId, thread.id, settings, rev);
      });
      // Входы нити при запуске не читаются (бэкенд берёт их из стора контекста) — тост не обещает запуска
      if (ok && isCurrentAudioOp(h)) showToast('Голос выбран', 'Записан в настройки нити', 'info');
    } finally {
      endAudioOp(h);
      setPicking(null);
    }
  };

  return (
    <div data-editor-voices="" style={{ display: 'flex', flexDirection: 'column', gap: SP.xs }}>
      <div style={sectionHead}>
        Голоса <span style={sectionMuted}>· выбор для звука, без обработки</span>
      </div>
      {!list ? (
        <div data-editor-voices-loading="" style={hintStyle}>Загружаем…</div>
      ) : !list.available || !list.voices.length ? (
        <div data-editor-voices-empty="" style={hintStyle}>{list.reason || 'Голосов пока нет'}</div>
      ) : (
        list.voices.map(v => {
          const val = `voice:${v.slug}`;
          const active = curVoice === val;
          return (
            <div key={v.slug} data-editor-voice={v.slug} style={{ display: 'flex', alignItems: 'center', gap: SP.sm, minWidth: 0 }}>
              <span style={{ flex: 1, minWidth: 0, fontSize: FS.sm, color: C.textPrimary, ...ellipsis }} title={v.name}>{v.name}</span>
              <Button size="sm" variant={active ? 'primary' : 'secondary'} disabled={picking !== null}
                dataTestId={`editor-voice-${v.slug}`}
                title={active ? 'Голос уже выбран для этой нити' : `Выбрать голос «${v.name}»`}
                onClick={() => { void pick(v.slug); }}>
                {active ? 'Выбран' : 'Выбрать'}
              </Button>
            </div>
          );
        })
      )}
    </div>
  );
}

function Editor({ projectId, sessionId, threadId, versionId }: {
  projectId: string | null; sessionId: string; threadId: string; versionId: string | null;
}) {
  const mobile = useIsMobile();
  const scope = audioScope(projectId);
  const state = useAudioThreads(scope, sessionId);
  const thread = state.threads.find(t => t.id === threadId) ?? null;
  const [trim, setTrim] = useState<TrimInputs>(DEFAULT_TRIM);
  const [busy, setBusy] = useState(false);
  // Открытая не текущая версия остаётся показанной, пока не применили правку: правка идёт от версии в работе
  const [shownId, setShownId] = useState(versionId);
  // Мобильная раскладка (M2-W2A): части склейки, просмотр нот, сохранение, сведение стемов
  const [parts, setParts] = useState<{ versionId: string; label: string }[]>([]);
  const [joining, setJoining] = useState(false);
  const [mixing, setMixing] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);

  const version: AudioThreadVersion | null = thread
    ? thread.versions.find(v => v.id === (shownId ?? thread.currentVersionId)) ?? null
    : null;
  // Пики — только у версии с главным файлом: у стемов без общей дорожки и у версии, которой ещё нет, главного звука нет (404)
  const peaks = useServerPeaks(thread && version && hasMain(version)
    ? [{ scope, sessionId, threadId: thread.id, versionId: version.id, role: null, points: PEAK_POINTS }]
    : []);
  // Стемы текущей версии: на телефоне редактор открывает их сам (сведение — новая версия);
  // на десктопе путь к стемам прежний — чип «Свести» в ленте, пики здесь не запрашиваем
  const stems = version && !hasMain(version) && mobile ? versionStems(version) : [];
  const stemPeaks = useServerPeaks(thread && version && stems.length
    ? stems.map(s => ({ scope, sessionId, threadId: thread.id, versionId: version.id, role: s.id, points: STEM_POINTS }))
    : []);

  // Гонка: контекст открытого редактора — запоздалые ответы уехавшего или закрытого редактора отбрасываются
  const ctxKey = thread ? audioThreadKey(scope, sessionId, thread.id) : null;
  useEffect(() => {
    if (!ctxKey) return;
    setActiveAudioContext(ctxKey);
    return () => setActiveAudioContext(null);
  }, [ctxKey]);

  const stored = getSelection(sessionId, threadId);
  const sel = stored && version && stored.versionId === version.id ? stored : null;
  const source: AudioSource | null = thread && version && hasMain(version) ? {
    key: version.id,
    label: versionLabel(version),
    url: audioApi.versionFileUrl(scope, sessionId, thread.id, version.id),
    peaks: peaks[0]?.peaks ?? [],
    duration: peaks[0]?.seconds,
    title: versionLabel(version),
  } : null;
  const ready = trimReady(trim, sel);
  const piece = useMemo(() => (thread && version ? { sessionId, threadId: thread.id, versionId: version.id } : null),
    [sessionId, thread, version]);
  // Ноты выбранной версии: файл роли midi (просмотрщик кита), если он есть
  const midiFile = version ? version.files.find(f => f.role === 'midi') ?? null : null;

  if (!thread) return null;
  const running = thread.launches.some(l => l.status === 'running');
  const stemsOnly = !!version && !hasMain(version) && version.files.some(f => f.role.startsWith('stem:'));

  const stemList: Stem[] = version ? stems.map((s, i) => ({
    id: s.id,
    name: s.name,
    url: audioApi.versionFileUrl(scope, sessionId, thread.id, version.id, s.id),
    peaks: stemPeaks[i]?.peaks ?? [],
  })) : [];
  const stemDuration = stemPeaks.reduce((m, x) => Math.max(m, x?.seconds ?? 0), 0);

  const apply = async () => {
    if (!version || busy) return;
    // Замок по нити и действию: два тапа — один запуск
    const h = beginAudioOp(scope, sessionId, thread.id, 'edit');
    if (!h) return;
    setBusy(true);
    try {
      if (version.id !== thread.currentVersionId
        && !(await mutate(scope, sessionId, rev => audioApi.current(scope, sessionId, thread.id, version.id, rev)))) return;
      const ok = await runTrimSteps(scope, sessionId, thread.id, trimWithPiece(trim, sel));
      // запоздалый ответ (поколение ушло вперёд, область сменилась) — выделение и ввод B не трогаем
      if (!ok || !isCurrentAudioOp(h)) return;
      // Новая версия: кусок и поля относились к прежней
      setSelection(sessionId, thread.id, null);
      setTrim(DEFAULT_TRIM);
      followPrimary(sessionId, thread.id);
      setShownId(null);
      showToast('Готово: правка легла новой версией', 'Её карточка — в ленте', 'info');
    } finally {
      endAudioOp(h);
      setBusy(false);
    }
  };

  // Склейка без ИИ: части в порядке выбора, от двух; отказ сохраняет части — повторляет человек
  const doJoin = async () => {
    if (parts.length < 2 || joining) return;
    const h = beginAudioOp(scope, sessionId, thread.id, 'concat');
    if (!h) return;
    setJoining(true);
    try {
      const r = await audioApi.concat(scope, sessionId, {
        pieces: parts.map(p => ({ threadId: thread.id, versionId: p.versionId })),
        joint: DEFAULT_CONCAT.joint,
      });
      // Поздний A не переносим в B: тост и очистку частей делает только свежая операция
      if (!isCurrentAudioOp(h)) return;
      showToast(`Склеено: «${r.name}»`, 'Карточка склейки — в ленте', 'info');
      setParts([]);
    } catch (e) {
      if (isCurrentAudioOp(h)) showToast((e as Error).message || 'Не удалось склеить', '', 'error');
    } finally {
      endAudioOp(h);
      setJoining(false);
    }
  };

  // Сведение стемов версии без ИИ: та же ручка mix, итог — новая версия
  const doMix = async (plan: MixPlan) => {
    if (!version) return;
    const h = beginAudioOp(scope, sessionId, thread.id, 'mix');
    if (!h) return;
    setMixing(true);
    try {
      await mixStems(scope, sessionId, thread, version.id, plan);
    } finally {
      endAudioOp(h);
      setMixing(false);
    }
  };

  const togglePart = (v: AudioThreadVersion) => {
    setParts(prev => (prev.some(p => p.versionId === v.id)
      ? prev.filter(p => p.versionId !== v.id)
      : [...prev, { versionId: v.id, label: versionTag(thread, v) }]));
  };

  const waveBody = (
    <div data-audio-editor-wave style={{
      flex: mobile ? 'none' : 1, minWidth: 0, padding: mobile ? SP.md : SP.lg, background: C.bgInset,
      display: 'flex', flexDirection: 'column', justifyContent: 'center',
    }}>
      {source ? (
        <AudioPlayer sources={[source]} selection={sel} large markers={mobile}
          onSelectionChange={s => setSelection(sessionId, thread.id, s ? { ...s, versionId: version!.id } : null)} />
      ) : stemsOnly && version && mobile ? (
        <div data-editor-stems={stems.length} style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, minWidth: 0, width: '100%' }}>
          <div style={sectionHead}>
            Стемы этой версии <span style={sectionMuted}>· сведите — волна появится в новой версии</span>
          </div>
          <StemMixer
            key={version.id}
            stems={stemList}
            duration={stemDuration}
            mixing={mixing}
            folderName={stemsFolder(thread)}
            onDownload={role => downloadFile(scope, sessionId, thread, version.id, role)}
            onMix={plan => { void doMix(plan); }}
          />
        </div>
      ) : (
        <div style={{ color: C.textMuted, fontSize: FS.sm, textAlign: 'center' }}>
          {running
            ? 'Звук готовится — волна появится, когда запуск закончится.'
            : stemsOnly
              ? 'У этой версии только стемы, общей дорожки нет. Сведите их чипом «Свести» — волна появится в новой версии.'
              : 'Звука ещё нет. Озвучьте или сочините его в композере — волна появится здесь.'}
        </div>
      )}
    </div>
  );

  const sideBody = (
    <div data-audio-editor-side style={{
      display: 'flex', flexDirection: 'column', gap: SP.md, padding: mobile ? SP.md : SP.lg,
      width: mobile ? '100%' : 340, flexShrink: 0, boxSizing: 'border-box',
      overflowY: mobile ? undefined : 'auto', borderLeft: mobile ? undefined : `1px solid ${C.borderLight}`,
    }}>
      {mobile && thread.versions.length > 1 && (
        <div data-editor-versions="" style={{ display: 'flex', gap: SP.xs, flexWrap: 'wrap' }}>
          {orderedVersions(thread).map(v => (
            <Button key={v.id} size="xs" variant={version?.id === v.id ? 'primary' : 'secondary'}
              dataTestId={`editor-version-${v.id}`}
              title={`Показать ${versionTag(thread, v)}`}
              onClick={() => { setShownId(v.id); setNotesOpen(false); }}>
              {versionTag(thread, v)}
            </Button>
          ))}
        </div>
      )}
      <div style={sectionHead}>
        Без ИИ <span style={sectionMuted}>· бесплатно, шагом новой версии</span>
      </div>
      {source ? (
        <>
          <TrimFields t={trim} piece={piece} inEditor set={patch => setTrim(prev => ({ ...prev, ...patch }))} />
          <span data-editor-apply="" style={{ display: 'contents' }}>
            <Button size="sm" variant="primary" leftIcon={<Scissors size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
              disabled={!ready} loading={busy}
              title={ready ? 'Применить правки новой версией' : 'Выделите кусок или задайте громкость, нарастание, затухание'}
              onClick={() => { void apply(); }}>
              Применить
            </Button>
          </span>
        </>
      ) : (
        mobile && (
          <div data-editor-process-hint="" style={hintStyle}>
            {running
              ? 'Звук готовится — правка появится, когда запуск закончится.'
              : stemsOnly
                ? 'У этой версии нет главной дорожки: обработка к ней не применяется — сведите стемы выше.'
                : 'Обрабатывать пока нечего.'}
          </div>
        )
      )}
      {mobile && thread.versions.length > 1 && (
        <div data-editor-join="" style={{ display: 'flex', flexDirection: 'column', gap: SP.xs, borderTop: `1px solid ${C.borderLight}`, paddingTop: SP.md }}>
          <div style={sectionHead}>
            Склейка <span style={sectionMuted}>· без ИИ, от двух частей</span>
          </div>
          {orderedVersions(thread).map(v => {
            const i = parts.findIndex(p => p.versionId === v.id);
            return (
              <div key={v.id} data-editor-part={v.id} style={{ display: 'flex', alignItems: 'center', gap: SP.sm, minWidth: 0 }}>
                <span style={{ flex: 1, minWidth: 0, fontSize: FS.sm, color: C.textPrimary, ...ellipsis }}>{versionTag(thread, v)}</span>
                <Button size="xs" variant={i >= 0 ? 'primary' : 'ghost'} dataTestId={`editor-part-${v.id}`}
                  title={i >= 0 ? 'Убрать из частей склейки' : 'Добавить частью склейки'}
                  onClick={() => togglePart(v)}>
                  {i >= 0 ? `${i + 1} · убрать` : 'Частью'}
                </Button>
              </div>
            );
          })}
          <div data-editor-parts="" style={hintStyle}>
            {parts.length
              ? parts.map((p, i) => `${i + 1}. ${p.label}`).join(' → ')
              : 'Отметьте две и более версии — порядок выбора и есть очерёдность склейки.'}
          </div>
          <Button size="sm" variant="primary" leftIcon={<Link2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
            dataTestId="editor-join" disabled={parts.length < 2} loading={joining}
            title={parts.length >= 2 ? 'Склеить части в новый звук без ИИ' : 'Нужно хотя бы две части'}
            onClick={() => { void doJoin(); }}>
            Склеить
          </Button>
        </div>
      )}
      {mobile && (
        <div style={{ borderTop: `1px solid ${C.borderLight}`, paddingTop: SP.md }}>
          <VoiceSection scope={scope} sessionId={sessionId} thread={thread} />
        </div>
      )}
      {mobile && midiFile && version && !notesOpen && (
        <Button size="sm" variant="secondary" leftIcon={<Music size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
          dataTestId="editor-notes" title={`Открыть ноты версии: ${midiFile.path}`}
          onClick={() => setNotesOpen(true)}>
          Ноты
        </Button>
      )}
    </div>
  );

  // Переход к нотам выбранной версии: просмотрщик вместо волны и полей, возврат — «К редактору»
  const notesBody = notesOpen && midiFile && version ? (
    <div data-editor-notes="" style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, gap: SP.sm, padding: SP.sm }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, minWidth: 0 }}>
        <Button size="sm" variant="secondary" dataTestId="editor-notes-back" onClick={() => setNotesOpen(false)}>
          К редактору
        </Button>
        <span style={{ fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted, ...ellipsis }}>
          {midiFile.path.split('/').pop() ?? midiFile.path}
        </span>
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>
        <Suspense fallback={<div style={{ color: C.textMuted, fontSize: FS.sm }}>Загрузка нот…</div>}>
          <MidiEditor
            load={() => fetch(audioApi.versionFileUrl(scope, sessionId, thread.id, version.id, 'midi')).then(r => {
              if (!r.ok) throw new Error('Не удалось загрузить MIDI');
              return r.arrayBuffer();
            })}
            fileName={midiFile.path.split('/').pop() ?? midiFile.path}
            variant="full"
          />
        </Suspense>
      </div>
    </div>
  ) : null;

  return (
    <Modal size="fullscreen" title={`Редактор · ${threadName(thread)}`} subtitle={version ? versionLabel(version) : undefined}
      onClose={closeEditor} closeOnBackdrop={false}
      footer={(
        <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, width: '100%', justifyContent: 'flex-end' }}>
          {!mobile && (
            <span style={{ marginRight: 'auto', fontSize: FS.xs, color: C.textMuted }}>
              Выделенный кусок доступен чипу «Перегенерировать кусок» после закрытия редактора
            </span>
          )}
          {mobile && version && version.id !== 'origin' && (
            <Button size="sm" variant="secondary" leftIcon={<Save size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
              style={{ marginRight: 'auto' }} dataTestId="editor-save"
              title={isPersonalScope(scope) ? 'Сохранить выбранную версию в «Личное»' : 'Сохранить выбранную версию в проект'}
              onClick={() => setSaveOpen(true)}>
              {saveLabel(isPersonalScope(scope))}
            </Button>
          )}
          <Button size="sm" variant="primary" leftIcon={<Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />} onClick={closeEditor}>Готово</Button>
        </div>
      )}>
      {notesBody ?? (
        <div style={{ display: 'flex', flexDirection: mobile ? 'column' : 'row', flex: mobile ? 'none' : 1, minHeight: 0 }}>
          {waveBody}
          {sideBody}
        </div>
      )}
      {saveOpen && version && (
        <SaveAsDialog scope={scope} sessionId={sessionId} thread={thread} version={version} onClose={() => setSaveOpen(false)} />
      )}
    </Modal>
  );
}

export function AudioEditorModal(p: { projectId: string | null; sessionId: string; threadId: string; versionId: string | null }) {
  return <Editor key={`${p.threadId}`} {...p} />;
}
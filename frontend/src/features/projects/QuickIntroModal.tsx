// Шторка «Быстро пройти знакомство» (Ф2, Б3): план из двух пунктов и одна кнопка —
// руководитель проекта и каркас одним запросом, без вызова модели. Тексты дословно —
// docs/mockups/onboarding-quick-pass-proposal.md:142-160, вёрстка — по макету
// onboarding-quick-pass-v1.html (.plan/.foot/.err).
//
// Пункт 1: при назначенном руководителе — «Уже назначен: {имя}» без селекта; иначе
// Select «Создать нового» + персоны команды проекта (scope=project).
// Пункт 2: Select «Не нужны · Документный проект · Разработка · Личное дело», по
// умолчанию «Не нужны»; при presetKey=null (проект до фичи) пункта нет. Предвыбора
// по типу проекта нет — инвариант «тип не угадываем».
//
// «Готово, создать» → POST /intro/quick {presetKey, leadPersonaId?}. Загрузка:
// «Создаю…», «Отмена» неактивна, двойной клик гасится (busyRef — синхронная защита,
// state к моменту второго клика ещё не обновлён). Ошибка → плашка над сноской,
// кнопка меняет подпись на «Повторить»; 502 preset_failed — свой текст (руководитель
// уже готов); 409 — идемпотентность: знакомство уже завершено, считаем успехом.
// Успех (и 409) → GET проекта → onProjectUpdated(fresh) → закрытие: баннер гаснет
// сам (introState='done'), строку-итог монтирует WorkspacePage.

import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, Info } from 'lucide-react';
import { C, FS, R, SP, MODAL_W } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { Modal, ModalActions, Select } from '../../components/ui';
import { useIsMobileModal } from '../../components/ui/useIsMobileModal';
import { api } from '../../lib/api';
import { PRESETS } from '../onboarding/ProjectPresetOffer';
import type { Persona } from '../../types';
import type { Project } from './types';

interface Props {
  projectId: string;
  projectName: string;
  // Назначенный руководитель (project.defaultPersonaId); null/undefined — руководителя нет
  leadPersonaId?: string | null;
  // Состояние каркаса из DTO; null — проект до фичи, пункта «Папки и правила» нет
  presetKey?: string | null;
  onClose: () => void;
  // Успех (включая 409): свежий DTO проекта наверх — баннер гаснет без перезагрузки
  onProjectUpdated?: (fresh: Project) => void;
}

export function QuickIntroModal({
  projectId, projectName, leadPersonaId, presetKey, onClose, onProjectUpdated,
}: Props) {
  const isMobile = useIsMobileModal();
  // Персоны команды проекта — для селекта пункта 1 и имени уже назначенного
  const [team, setTeam] = useState<Persona[]>([]);
  const [leadName, setLeadName] = useState<string | null>(null);
  // '' — «Создать нового» (по умолчанию); иначе id персоны команды
  const [leadChoice, setLeadChoice] = useState('');
  // По умолчанию «Не нужны»: согласие на каркас подтверждается действием человека
  const [presetChoice, setPresetChoice] = useState('none');
  const [busy, setBusy] = useState(false);
  // 'lead' — сбой создания руководителя; 'preset' — руководитель готов, каркас упал
  const [error, setError] = useState<'lead' | 'preset' | null>(null);
  // Синхронный щит от двойного клика: state ко второму клику ещё не обновлён
  const busyRef = useRef(false);
  // Шторка закрыта до ответа — setState после размонтирования запрещён.
  // StrictMode в dev прогоняет mount → cleanup → mount: флаг обязан
  // восстанавливаться в теле эффекта, иначе успешный путь заперт (R-Ф2)
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  // Команда проекта: список + имя назначенного руководителя (его может не быть
  // в списке — тогда добираем точечным запросом)
  useEffect(() => {
    let cancelled = false;
    api.personas.list({ scope: 'project', projectId })
      .then(list => {
        if (cancelled) return;
        setTeam(list);
        if (!leadPersonaId) return;
        const lead = list.find(p => p.id === leadPersonaId);
        if (lead) { setLeadName(lead.name); return; }
        api.personas.get(leadPersonaId)
          .then(p => { if (!cancelled) setLeadName(p.name); })
          .catch(() => { /* имя не критично — покажем «Уже назначен» без имени */ });
      })
      .catch(() => { /* команда недоступна — в селекте останется «Создать нового» */ });
    return () => { cancelled = true; };
  }, [projectId, leadPersonaId]);

  // Успех (включая 409): свежий DTO наверх и закрытие. Ошибку GET глотаем —
  // знакомство на сервере завершено, баннер освежится при следующем заходе.
  const finish = async () => {
    try {
      const fresh = await api.projects.get(projectId);
      if (aliveRef.current && fresh.id === projectId) onProjectUpdated?.(fresh);
    } catch { /* офлайн — баннер освежится при следующем заходе */ }
    if (aliveRef.current) onClose();
  };

  const submit = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    let done = false;
    try {
      await api.projects.quickIntro(projectId, {
        presetKey: presetChoice,
        // leadPersonaId не передаём, когда руководителя нужно создать нового
        ...(leadChoice ? { leadPersonaId: leadChoice } : {}),
      });
      done = true;
    } catch (err) {
      const e = err as { status?: number; body?: { code?: string } };
      // 409 — знакомство уже завершено или отклонено: повтор идемпотентен,
      // считаем готовым и перечитываем проект
      if (e?.status === 409) done = true;
      else if (aliveRef.current) {
        setError(e?.status === 502 && e?.body?.code === 'preset_failed' ? 'preset' : 'lead');
      }
    }
    if (done) {
      // busy не сбрасываем до конца finish: кнопка не должна ожить на GET-освежении
      await finish();
      return;
    }
    busyRef.current = false;
    if (aliveRef.current) setBusy(false);
  };

  const hasLead = !!leadPersonaId;
  const showPreset = presetKey != null;

  return (
    <Modal
      width={MODAL_W.consent}
      title="Быстро пройти знакомство"
      subtitle={`Без интервью. Вот что появится в проекте «${projectName}»:`}
      // Во время операции шторка не рывается: оверлей и Escape гасятся
      onClose={() => { if (!busyRef.current) onClose(); }}
      closeOnBackdrop={!busy}
      footer={
        // aria-busy — на обёртке действий: пока идёт запрос, содержимое «занято»
        <div aria-busy={busy || undefined}>
          <ModalActions
            stacked={isMobile}
            confirmLabel={busy ? 'Создаю…' : error ? 'Повторить' : 'Готово, создать'}
            onConfirm={() => { void submit(); }}
            loading={busy}
            confirmDisabled={busy}
            cancelLabel="Отмена"
            cancelDisabled={busy}
            onCancel={() => { if (!busyRef.current) onClose(); }}
          />
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: SP.md }}>
        {/* План — карточка с пунктами (макет .plan): номер, заголовок, пояснение, контрол */}
        <div style={planCard}>
          <div style={planItem}>
            <span style={hasLead ? numOk : numCircle}>{hasLead
              ? <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              : '1'}</span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={planTitle}>Руководитель проекта</div>
              {/* На мобиле пояснение укорочено (proposal.md:214) */}
              <div style={planHint}>
                {isMobile
                  ? 'Персона по умолчанию для чатов проекта.'
                  : 'Персона по умолчанию для чатов проекта: ведёт задачи, собирает команду. Имя и характер поменяете в «Команде».'}
              </div>
              {hasLead ? (
                <div style={{ ...planHint, color: C.successText, marginTop: 8 }}>
                  {leadName ? `Уже назначен: ${leadName}` : 'Уже назначен'}
                </div>
              ) : (
                <div style={planControl}>
                  <Select
                    value={leadChoice}
                    onChange={setLeadChoice}
                    options={[
                      { value: '', label: 'Создать нового' },
                      ...team.map(p => ({ value: p.id, label: p.name })),
                    ]}
                  />
                </div>
              )}
            </div>
          </div>
          {showPreset && (
            <div style={{ ...planItem, borderTop: `1px solid ${C.borderLight}` }}>
              <span style={numCircle}>2</span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={planTitle}>Папки и правила</div>
                <div style={planHint}>Необязательно. Существующие файлы не трогаю.</div>
                <div style={planControl}>
                  <Select
                    value={presetChoice}
                    onChange={setPresetChoice}
                    options={[
                      { value: 'none', label: 'Не нужны' },
                      ...PRESETS.map(p => ({ value: p.key, label: p.title })),
                    ]}
                  />
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Ошибка — плашка над сноской (proposal.md:157-160, макет .err) */}
        {error && (
          <div role="alert" style={errorPlate}>
            <AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ color: C.dangerText, flexShrink: 0, marginTop: 1 }} />
            <div>
              {error === 'lead' && <div style={{ fontWeight: 600, color: C.dangerText }}>Не получилось создать руководителя.</div>}
              <div style={{ color: C.textPrimary }}>
                {error === 'lead'
                  ? 'Ничего не сломалось — повторите, уже созданное я не задвою.'
                  : 'Руководитель готов, а папки разложить не вышло. Повторите — существующее я не трону.'}
              </div>
            </div>
          </div>
        )}

        {/* Сноска: разделитель accentMuted + иконка Info (proposal.md:193) */}
        <div style={footnoteRow}>
          <Info size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ color: C.textMuted, flexShrink: 0, marginTop: 1 }} />
          <span>Знакомство на этом закончится. Подробный разговор о проекте можно начать в любой момент из «Команды».</span>
        </div>
      </div>
    </Modal>
  );
}

// План — карточка с рамкой (макет .plan): bgWhite, радиус 12, пункты через borderLight
const planCard: React.CSSProperties = {
  border: `1px solid ${C.border}`, borderRadius: R.lg, background: C.bgWhite,
  display: 'flex', flexDirection: 'column',
};
const planItem: React.CSSProperties = {
  display: 'flex', gap: 10, padding: '10px 12px', alignItems: 'flex-start',
};
const numCircle: React.CSSProperties = {
  width: 22, height: 22, borderRadius: '50%', flexShrink: 0,
  background: C.accentLight, color: C.accent, fontSize: 12, fontWeight: 700,
  display: 'flex', alignItems: 'center', justifyContent: 'center',
};
// Выполненный пункт (руководитель уже назначен) — successBg/successText (proposal.md:193)
const numOk: React.CSSProperties = {
  ...numCircle, background: C.successBg, color: C.successText,
};
const planTitle: React.CSSProperties = {
  fontWeight: 600, color: C.textHeading, fontSize: FS.md,
};
const planHint: React.CSSProperties = {
  fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.5, marginTop: 2,
};
const planControl: React.CSSProperties = { marginTop: 8 };
// Плашка ошибки: dangerBg/dangerBorder, радиус 10 (макет .err)
const errorPlate: React.CSSProperties = {
  display: 'flex', gap: 8, padding: '10px 12px', borderRadius: 10,
  background: C.dangerBg, border: `1px solid ${C.dangerBorder}`,
  fontSize: FS.sm, lineHeight: 1.5,
};
// Сноска: разделитель accentMuted сверху (макет .foot)
const footnoteRow: React.CSSProperties = {
  display: 'flex', gap: 8, alignItems: 'flex-start',
  fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.5,
  paddingTop: 10, borderTop: `1px solid ${C.accentMuted}`,
};
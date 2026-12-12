// Состояние черновика мастера: подъём из хранилища, автосохранение на каждую правку,
// флаг «есть несохранённое» и сброс. Компонент мастера держит только производные
// (busy, ошибки, аватар) — все введённые поля живут здесь и потому переживают
// размонтирование при смене вкладки студии.

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  clearDraft,
  loadDraft,
  resolveDraftStorage,
  saveDraft,
  type WizardDraftFields,
  type WizardDraftRecord,
  type WizardDraftStorage,
} from './draft';

export interface UseWizardDraftResult {
  draft: WizardDraftRecord;
  fields: WizardDraftFields;
  /** true — черновик поднят из хранилища, а не создан заново в этом монтировании. */
  restored: boolean;
  storage: WizardDraftStorage;
  /** Правка полей: сразу помечает черновик несохранённым. */
  patchFields: (patch: Partial<WizardDraftFields>) => void;
  /** Правка служебных полей (способ, описание ИИ, шаблон) — тоже несохранённое. */
  patch: (patch: Partial<Omit<WizardDraftRecord, 'v' | 'fields'>>) => void;
  /** Смена шага: сохраняется в черновик, но не делает его «грязным». */
  setStep: (step: number) => void;
  /** Успешное сохранение шага: несохранённого больше нет, id записи запоминается. */
  markSaved: (personaId: string | null, createdHere?: boolean) => void;
  /** Заменить черновик целиком (восстановление записи после перезагрузки). */
  replace: (next: WizardDraftRecord) => void;
  /** Убрать черновик из хранилища (выход, завершение). */
  clear: () => void;
}

interface DraftState {
  record: WizardDraftRecord;
  restored: boolean;
}

export function useWizardDraft(args: {
  storageKey: string;
  initial: WizardDraftRecord;
  storage?: WizardDraftStorage;
}): UseWizardDraftResult {
  const storage = useMemo(() => args.storage ?? resolveDraftStorage(), [args.storage]);
  // Подъём из хранилища — один раз на монтирование. Повреждённый черновик или чужая
  // версия не поднимаются: loadDraft вернёт null, и мастер начнётся заново.
  const [state, setState] = useState<DraftState>(() => {
    const loaded = loadDraft(storage, args.storageKey);
    return { record: loaded ?? args.initial, restored: loaded !== null };
  });
  const { record: draft, restored } = state;

  useEffect(() => {
    saveDraft(storage, args.storageKey, draft);
  }, [draft, storage, args.storageKey]);

  const setRecord = useCallback((updater: (d: WizardDraftRecord) => WizardDraftRecord) => {
    setState(s => ({ ...s, record: updater(s.record) }));
  }, []);

  const patchFields = useCallback((patch: Partial<WizardDraftFields>) => {
    setRecord(d => ({ ...d, dirty: true, fields: { ...d.fields, ...patch } }));
  }, [setRecord]);

  const patch = useCallback((patch: Partial<Omit<WizardDraftRecord, 'v' | 'fields'>>) => {
    setRecord(d => ({ ...d, dirty: true, ...patch }));
  }, [setRecord]);

  const setStep = useCallback((step: number) => {
    setRecord(d => ({ ...d, step }));
  }, [setRecord]);

  const markSaved = useCallback((personaId: string | null, createdHere?: boolean) => {
    setRecord(d => ({
      ...d,
      dirty: false,
      personaId: personaId ?? d.personaId,
      createdHere: createdHere ?? d.createdHere,
    }));
  }, [setRecord]);

  const replace = useCallback((next: WizardDraftRecord) => {
    setRecord(() => next);
  }, [setRecord]);

  const clear = useCallback(() => {
    clearDraft(storage, args.storageKey);
  }, [storage, args.storageKey]);

  return { draft, fields: draft.fields, restored, storage, patchFields, patch, setStep, markSaved, replace, clear };
}

// Публичный вход модуля мастера персоны. Хост студии импортирует только отсюда:
// состав шагов и шаги-файлы — внутреннее устройство.

export { PersonaWizard, WIZARD_STEPS, type PersonaWizardProps } from './PersonaWizard';
export {
  WIZARD_DRAFT_VERSION,
  draftKey,
  loadDraft,
  clearDraft,
  resolveDraftStorage,
  type WizardDraftRecord,
  type WizardDraftStorage,
  type WizardMethod,
} from './draft';

// Каталог поставщиков проекта: один запрос на вкладку, общий для карточек, полосы и режима.

import { useEffect, useState } from 'react';
import { AUTO_MODEL, imageEditorApi, type ImageEditCatalog } from '../api';

// Ответ сервера не всегда полный (старый сервер, частичный ответ, мок): вертикаль обязана это
// переживать и деградировать чипом, а не ронять экран. Недостающие поля контракта — умолчания
// «никого не рисуем»: без умолчания администратора, без поставщиков и лимитов.
const normalize = (c: ImageEditCatalog): ImageEditCatalog => ({
  ...c,
  providers: c.providers ?? [],
  default: c.default ?? { provider: null, model: AUTO_MODEL },
  limits: c.limits ?? { maxFileMb: 20, maxReferences: 6, maxCount: 4 },
  reason: c.reason ?? null,
});

const catalogs = new Map<string, Promise<ImageEditCatalog | null>>();
// Уже пришедшие каталоги — для строк вне React-рендера (меню переключателя полос)
const resolved = new Map<string, ImageEditCatalog>();

export const getCatalog = (projectId: string) => resolved.get(projectId) ?? null;

export function loadCatalog(projectId: string): Promise<ImageEditCatalog | null> {
  let p = catalogs.get(projectId);
  if (!p) {
    p = imageEditorApi().catalog(projectId)
      .then(c => { const full = normalize(c); resolved.set(projectId, full); return full; })
      .catch(() => { catalogs.delete(projectId); return null; });
    catalogs.set(projectId, p);
  }
  return p;
}

export function useCatalog(projectId: string | null): ImageEditCatalog | null {
  // Уже пришедший каталог — сразу, без кадра «Загружаем…»
  const [catalog, setCatalog] = useState<ImageEditCatalog | null>(() => (projectId ? getCatalog(projectId) : null));
  useEffect(() => {
    if (!projectId) return;
    let alive = true;
    void loadCatalog(projectId).then(c => { if (alive) setCatalog(c); });
    return () => { alive = false; };
  }, [projectId]);
  return catalog;
}

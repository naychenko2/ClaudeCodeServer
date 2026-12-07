// Дев-сервисы проекта (панель «Сервисы»): список + запуск/остановка + live-статусы.
// Вынесено из WorkspacePage; воркспейсная навигация (переключение вкладки
// инструментов при старте) осталась у вызывающего — колбэк opts.onStarted.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectService } from '../types';
import { api } from '../lib/api';
import { DeviceAgentError } from '../lib/deviceAgent';
import { onPreviewMessage } from '../lib/signalr';

export function useProjectServices(projectId: string, opts?: { onStarted?: (svc: ProjectService) => void }) {
  const [services, setServices] = useState<ProjectService[]>([]);
  const [activePreviewId, setActivePreviewId] = useState<string | null>(null);
  // Первичная загрузка и ошибка списка — состояния мобильного экрана «Сервисы» (П7):
  // без них пустой список неотличим от «ещё грузится», а отказ — от «сервисов нет»
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const onStarted = opts?.onStarted;
  // Свежий список для activate: колбэк не должен пересоздаваться на каждый статус
  const servicesRef = useRef<ProjectService[]>([]);
  servicesRef.current = services;

  const refresh = useCallback(async () => {
    try {
      const r = await api.projects.services(projectId);
      setServices(r.services);
      setError(null);
      // Активный сервис с сервера окно НЕ открывает. Он там живёт для прокси (на чей порт
      // смотреть) и переживает перезагрузку, а раньше подставлялся сюда — и переключение
      // проектов само распахивало центральную панель с чужим сервисом, которого никто не
      // просил. Окно открывается только явным действием: запуском или «Показать страницу».
    } catch (e) {
      // Офлайн — оставляем список как есть, но экран «Сервисы» обязан сказать, что
      // список не загрузился, а не показывать пустоту вместо него
      setError(e instanceof Error && e.message ? e.message : 'Сервисы не ответили.');
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  // Смена проекта закрывает открытое окно: сервис в нём принадлежал прошлому проекту,
  // и оставлять его на экране — врать про то, что показано
  useEffect(() => {
    setActivePreviewId(null);
  }, [projectId]);

  const start = useCallback(async (svc: ProjectService) => {
    setServices(prev => prev.map(s => s.id === svc.id ? { ...s, status: 'starting', error: null } : s));
    setActivePreviewId(svc.id);
    onStarted?.(svc);
    try {
      const r = await api.projects.previewStart(projectId, {
        serviceId: svc.id, name: svc.name, command: svc.command, args: svc.args,
        cwd: svc.cwd ?? undefined, port: svc.suggestedPort ?? undefined, autoPort: svc.autoPort,
      });
      setServices(prev => prev.map(s => s.id === svc.id
        ? { ...s, status: r.status, runningPort: r.port ?? null, error: r.error ?? null }
        : s));
    } catch (e) {
      // Отказ агента (в том числе «не ответил за N с») показываем текстом ошибки сервиса
      const error = e instanceof DeviceAgentError ? e.message : null;
      setServices(prev => prev.map(s => s.id === svc.id ? { ...s, status: 'error', error } : s));
    }
  }, [projectId, onStarted]);

  // Открыть сервис в превью. Назначение активного идёт НА БЭКЕНД и обязательно ДО показа
  // окна: прокси /preview/* берёт порт у DevServerService, а не у фронта, и смонтированный
  // раньше iframe получил бы 503 «Dev-сервер не запущен» — сам он уже не перезагрузится.
  const activate = useCallback(async (serviceId: string | null) => {
    if (!serviceId) { setActivePreviewId(null); return; }
    // Сервис, поднятый вне продукта, реестр процессов не знает — у него свой эндпоинт,
    // где порт берётся из конфигурации сервиса
    const external = servicesRef.current.find(s => s.id === serviceId)?.status === 'external';
    try {
      await (external
        ? api.projects.previewActiveExternal(projectId, serviceId)
        : api.projects.previewActive(projectId, serviceId));
    } catch {
      // Назначение не прошло — окно всё равно открываем: в нём видно статус и ошибку
    }
    setActivePreviewId(serviceId);
  }, [projectId]);

  const stop = useCallback(async (serviceId: string) => {
    try { await api.projects.previewStop(projectId, serviceId); } catch { /* ignore */ }
    setServices(prev => prev.map(s => s.id === serviceId ? { ...s, status: 'stopped', runningPort: null } : s));
  }, [projectId]);

  // Живой статус сервисов из broadcast preview_status (группа user_*; у локального проекта — хаб агента)
  useEffect(() => {
    return onPreviewMessage(projectId, msg => {
      if (msg.type !== 'preview_status' || !msg.serviceId) return;
      const sid = msg.serviceId;
      setServices(prev => prev.map(s => s.id === sid
        ? { ...s, status: msg.status, runningPort: msg.port ?? s.runningPort, error: msg.error ?? null }
        : s));
    });
  }, [projectId]);

  return { services, activePreviewId, setActivePreviewId, activate, refresh, start, stop, loading, error };
}

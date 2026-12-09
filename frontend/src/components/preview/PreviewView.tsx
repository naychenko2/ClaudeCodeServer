import { useEffect, useRef, useState } from 'react'
import { RotateCcw, Square, Monitor, ExternalLink, ScrollText, X, Globe, Play, Server } from 'lucide-react'
import { C, FONT, FS, SP, R } from '../../lib/design'
import { IconButton, Button, PillSwitch, EmptyState } from '../ui'
import { PreviewLogView, type LogSource } from './PreviewLogView'
import type { ProjectService } from '../../types'
import { readStoredToken } from '../../lib/offline'
import { getExternalUrl } from '../../lib/externalPreviewUrls'
import { agentPreviewUrl, projectRouteOf } from '../../lib/deviceAgent'
import { ICON_SIZE, ICON_STROKE } from '../ui/icons'
import { showToast } from '../../lib/toast'
// Мобильный экран «Сервисы» (П7): строки 56 и отдельная цель 40 «Запустить/Остановить»
import { SkeletonRows, ScreenErrorTile } from '../../pages/workspace/sheetScreenKit'

interface Props {
  service: ProjectService
  projectId: string
  onStop: (serviceId: string) => void
  // Закрыть окно сервиса (сам сервис при этом продолжает работать)
  onClose?: () => void
  // Все сервисы проекта — из них берутся живые для режима «Все логи»
  services?: ProjectService[]
}

// Preview-прокси /preview/* аутентифицируется по cookie cc_preview (iframe и его сабресурсы
// не могут слать Authorization). Ставим её из токена сессии перед загрузкой iframe.
function ensurePreviewCookie() {
  const token = readStoredToken()
  if (!token) return
  const secure = location.protocol === 'https:' ? '; Secure' : ''
  document.cookie = `cc_preview=${token}; path=/preview; SameSite=Strict${secure}`
}

type Tab = 'preview' | 'logs'

export function PreviewView({ service, projectId, onStop, onClose, services }: Props) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  // Наведение на шапку: по нему точка статуса уступает место крестику. На тач-экранах
  // наведения не бывает вовсе, поэтому там крестик показывается всегда — иначе окно
  // нечем было бы закрыть
  const [headerHover, setHeaderHover] = useState(false)
  const noHover = typeof window !== 'undefined' && window.matchMedia?.('(hover: none)').matches
  const started = service.status === 'started'
  const starting = service.status === 'starting'
  // Процесс поднят снаружи (Rider, терминал): проксировать порт можем, а останавливать
  // его и читать его вывод — нет, поэтому ни «Стоп», ни вкладки логов у него нет
  const external = service.status === 'external'
  // Логи живут вместе с процессом, поэтому вкладка есть только у живого сервиса.
  // У упавшего инстанса нет: он удалён из реестра вместе с буфером, а причина
  // осталась в service.error — её и показываем ниже отдельным блоком.
  const hasLogs = started || starting || service.status === 'partial'
  // Пока сервис поднимается, смотреть в пустой iframe незачем — интересен вывод
  const [tab, setTab] = useState<Tab>(starting ? 'logs' : 'preview')
  // Смена сервиса — заново: у нового своя вкладка по умолчанию
  // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс вкладки на preview при смене сервиса
  useEffect(() => { setTab('preview') }, [service.id])
  const activeTab: Tab = hasLogs ? tab : 'preview'

  // Логи всех живых сервисов сразу: типовой случай — бэк и фронт, и переключаться
  // между их окнами, чтобы поймать ошибку, невозможно
  const [allLogs, setAllLogs] = useState(false)
  const all = services ?? []
  const live = all.filter(s => s.status === 'started' || s.status === 'starting')
  // У группы своего вывода нет — её лог складывается из логов участников
  const own: LogSource[] = service.members?.length
    ? all.filter(s => service.members!.includes(s.id)).map(s => ({ id: s.id, name: s.name }))
    : [{ id: service.id, name: service.name }]
  const canShowAll = live.length > own.length
  const logSources: LogSource[] = allLogs && canShowAll
    ? live.map(s => ({ id: s.id, name: s.name }))
    : own

  // Открыт доступ снаружи — показываем ИМЕННО его: там сайт живёт в корне, и всё, что
  // ссылается на «/» (ассеты, чанки Module Federation), наконец грузится. Через префикс
  // /preview/{id}/ такие сайты разъезжаются, и панель для них бесполезна.
  // Локальный проект: дев-сервер на машине проекта, превью отдаёт агент устройства со своего
  // порта по билету превью (дальше — его кука). Внешнего доступа у такого проекта нет
  const viaAgent = projectRouteOf(projectId) === 'agent'
  const showPage = started || external
  const [agentUrl, setAgentUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!viaAgent || !showPage) return
    let alive = true
    agentPreviewUrl(projectId)
      .then(url => { if (alive) setAgentUrl(url) })
      .catch(() => { if (alive) setAgentUrl(null) })
    return () => { alive = false }
  }, [viaAgent, showPage, projectId])
  const externalUrl = viaAgent ? null : getExternalUrl(projectId, service.id)
  // Кука cc_preview нужна только своему прокси; у поддомена своя, её ставит /__preview-auth
  if (!viaAgent && !externalUrl && showPage) ensurePreviewCookie()
  const previewUrl = viaAgent
    ? (showPage ? agentUrl : null)
    : externalUrl ?? (showPage ? `/preview/${projectId}/` : null)
  const port = service.runningPort ?? service.suggestedPort

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      {/* Тулбар */}
      <div
        onMouseEnter={() => setHeaderHover(true)}
        onMouseLeave={() => setHeaderHover(false)}
        style={{
          flexShrink: 0, display: 'flex', alignItems: 'center', gap: 8,
          padding: '8px 12px', borderBottom: `1px solid ${C.border}`,
          background: C.bgPanel,
        }}
      >
        {/* Закрыть — на месте точки статуса, а не отдельной кнопкой справа: пока окно
            не трогают, шапка занята делом (статус, имя, адрес), а действие всплывает
            ровно тогда, когда к нему тянутся */}
        {/* Место фиксированной ширины — под размер кнопки xs: иначе подмена точки (8px)
            кнопкой (24px) сдвигала бы всю шапку под курсором */}
        <span style={{
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          width: 24, height: 24, flexShrink: 0,
        }}>
          {onClose && (headerHover || noHover) ? (
            <IconButton size="xs" variant="soft" onClick={onClose} title="Закрыть окно сервиса">
              <X size={13} />
            </IconButton>
          ) : (
            <StatusDot status={service.status} />
          )}
        </span>
        <span style={{ fontSize: 12, fontWeight: 600, color: C.textPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {service.name}
        </span>
        {port && (
          <span style={{ fontSize: 12, color: C.textMuted }}>
            localhost:{port}
          </span>
        )}
        {external && (
          <span style={{ fontSize: 12, color: C.info }}>запущен снаружи</span>
        )}
        {/* Панель показывает не свой прокси, а поддомен — об этом надо сказать прямо:
            иначе непонятно, почему «localhost:порт» выше и открытый наружу сайт ниже */}
        {externalUrl && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, color: C.warning }}
                title="Страница открыта через внешний доступ (поддомен)">
            <Globe size={12} />
            доступ снаружи
          </span>
        )}
        <div style={{ flex: 1 }} />
        {hasLogs && (
          <PillSwitch<Tab>
            value={activeTab}
            onChange={setTab}
            compact
            options={[
              { value: 'preview', label: 'Страница', icon: <Monitor size={12} /> },
              { value: 'logs', label: 'Логи', icon: <ScrollText size={12} /> },
            ]}
          />
        )}
        {/* Без compact: он прячет подпись неактивного сегмента в пользу иконки,
            а у этих вариантов иконок нет — «Все» просто исчезала */}
        {activeTab === 'logs' && canShowAll && (
          <PillSwitch<'one' | 'all'>
            value={allLogs ? 'all' : 'one'}
            onChange={v => setAllLogs(v === 'all')}
            options={[
              { value: 'one', label: 'Этот', title: 'Логи только этого сервиса' },
              { value: 'all', label: 'Все', title: `Логи всех запущенных сервисов (${live.length})` },
            ]}
          />
        )}
        {previewUrl && activeTab === 'preview' && (
          <>
            <IconButton size="xs" variant="soft" onClick={() => {
              const frame = iframeRef.current
              if (!frame) return
              // У поддомена другой origin: contentWindow.location браузер трогать запретит,
              // поэтому перезагружаем присваиванием src самому себе — это и есть приём
              // перезагрузки кадра, а не опечатка
              // eslint-disable-next-line no-self-assign
              if (externalUrl) frame.src = frame.src
              else frame.contentWindow?.location.reload()
            }} title="Обновить">
              <RotateCcw size={13} />
            </IconButton>
            <IconButton size="xs" variant="soft" onClick={() => window.open(previewUrl, '_blank', 'noopener')} title="Открыть в новой вкладке">
              <ExternalLink size={13} />
            </IconButton>
          </>
        )}
        {!external && (
          <Button size="sm" variant="ghost" onClick={() => onStop(service.id)}>
            <Square size={12} strokeWidth={2.5} style={{ marginRight: 4 }} />
            Стоп
          </Button>
        )}
      </div>

      {/* Контент */}
      {activeTab === 'logs' ? (
        <PreviewLogView projectId={projectId} sources={logSources} />
      ) : previewUrl ? (
        <iframe ref={iframeRef} src={previewUrl}
          style={{
            flex: 1, border: 'none',
            // Подложка чужой страницы в iframe: она рендерится как в браузере
            // и нашей темой не управляется
            // eslint-disable-next-line design/no-raw-color
            background: '#fff',
          }}
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups" title="Страница сервиса" />
      ) : service.status === 'error' ? (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 10, padding: 20, overflow: 'auto' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: C.danger, fontWeight: 600, fontSize: 14 }}>
            <Monitor size={18} strokeWidth={1.8} />
            Не удалось запустить сервис
          </div>
          <pre style={{
            margin: 0, flex: '0 1 auto', overflow: 'auto',
            fontFamily: FONT.mono, fontSize: 12, lineHeight: 1.5, color: C.textPrimary,
            background: C.bgInset, border: `1px solid ${C.border}`, borderRadius: 8, padding: 12,
            whiteSpace: 'pre-wrap', wordBreak: 'break-word',
          }}>
            {service.error || 'Ошибка запуска'}
          </pre>
        </div>
      ) : (
        <div style={{
          flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center',
          flexDirection: 'column', gap: 12, color: C.textMuted, fontSize: 14,
        }}>
          <Monitor size={32} strokeWidth={1.5} />
          <span>{starting ? 'Запуск…' : 'Сервис не запущен'}</span>
        </div>
      )}
    </div>
  )
}

function StatusDot({ status }: { status: string }) {
  return <span style={{ width: 8, height: 8, borderRadius: '50%', background: statusColor(status), flexShrink: 0 }} />
}

// Цвет статуса сервиса — общий для окна превью и строки в списке
export function statusColor(status: string): string {
  switch (status) {
    case 'started': return C.success
    case 'starting': return C.warning
    // Составная конфигурация, у которой поднята только часть участников
    case 'partial': return C.warning
    case 'error': return C.danger
    case 'external': return C.info
    default: return C.textMuted
  }
}

// === Мобильный экран «Сервисы» (П7, screens-project.md `services`) ===
// Дев-серверы строками 56: имя, команда и порт, метка «работает / остановлен» и
// отдельная цель 40 «Запустить / Остановить» справа. Двойной тап по «Запустить» или
// «Остановить» — один вызов (замок по id сервиса, хвост R-П7); метка состояния берётся
// из списка (последний ответ стора), при отказе запуска он не повторяется и ошибка
// показывается тостом.
export function ServicesMobileList({ services, loading, error, onStart, onStop, onRefresh, onOpen }: {
  services: ProjectService[]
  loading: boolean
  error: string | null
  onStart: (svc: ProjectService) => void | Promise<unknown>
  onStop: (id: string) => void | Promise<unknown>
  onRefresh: () => void
  onOpen: (id: string) => void
}) {
  // Замок идущих запусков и остановок: повторный тап по тому же сервису, пока запрос
  // жив, — no-op
  const inflight = useRef<Set<string>>(new Set())

  const start = (svc: ProjectService) => {
    if (inflight.current.has(svc.id)) return
    inflight.current.add(svc.id)
    Promise.resolve(onStart(svc))
      .catch(e => showToast('Сервисы', e instanceof Error && e.message ? e.message : 'Не удалось запустить сервис'))
      .finally(() => inflight.current.delete(svc.id))
  }

  // Остановка под тем же замком (хвост R-П7): двойной тап «Остановить» не шлёт два
  // stop-вызова. Отказ остановки не тостится — хук useProjectServices отражает его
  // статусом сервиса; catch здесь лишь бы отклонённый промис не стал unhandled.
  const stop = (id: string) => {
    if (inflight.current.has(id)) return
    inflight.current.add(id)
    Promise.resolve(onStop(id))
      .catch(() => {})
      .finally(() => inflight.current.delete(id))
  }

  if (loading) return <SkeletonRows count={3} height={56} />
  if (error) return <ScreenErrorTile message={error} onRetry={onRefresh} />
  if (services.length === 0) {
    return (
      <EmptyState compact
        icon={<Server size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
        title="Сервисов нет"
        subtitle="Дев-серверы берутся из package.json и .csproj проекта — здесь их не нашлось."
      />
    )
  }

  return (
    <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: `${SP.xs}px ${SP.sm}px ${SP.md}px` }}>
      {services.map(svc => {
        const running = svc.status === 'started' || svc.status === 'starting' || svc.status === 'partial'
        const external = svc.status === 'external'
        const port = svc.runningPort ?? svc.suggestedPort
        const cmd = svc.command ? `${svc.command} ${svc.args.join(' ')}`.trim() : svc.name
        const label = svc.status === 'started' ? 'работает'
          : svc.status === 'starting' ? 'запускается'
          : svc.status === 'error' ? 'ошибка'
          : external ? 'снаружи'
          : svc.status === 'partial' ? 'часть запущена'
          : 'остановлен'
        const labelColor = svc.status === 'error' ? C.danger
          : svc.status === 'started' ? C.success
          : external ? C.info
          : svc.status === 'stopped' ? C.textMuted
          : C.warning
        return (
          <div key={svc.id} style={{ display: 'flex', alignItems: 'center', gap: SP.xs }}>
            <div
              role={running || external ? 'button' : undefined}
              onClick={running || external ? () => onOpen(svc.id) : undefined}
              style={{
                flex: 1, minWidth: 0, minHeight: 56, display: 'flex', alignItems: 'center', gap: SP.sm,
                padding: `${SP.xs}px ${SP.sm}px`, borderRadius: R.lg,
                cursor: running || external ? 'pointer' : 'default',
                background: 'transparent', textAlign: 'left', fontFamily: FONT.sans,
              }}
            >
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: statusColor(svc.status), flexShrink: 0 }} />
              <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: SP.xs, minWidth: 0 }}>
                  <span style={{
                    fontSize: FS.md, fontWeight: 600, color: C.textHeading,
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}>
                    {svc.name}
                  </span>
                  <span style={{ flexShrink: 0, fontSize: FS.xs, fontWeight: 600, color: labelColor }}>{label}</span>
                </span>
                <span style={{
                  fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted,
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }}>
                  {cmd}{port != null ? ` :${port}` : ''}
                </span>
              </span>
            </div>
            <IconButton
              isMobile
              size="md"
              tone="muted"
              ariaLabel={`${running && !external ? 'Остановить' : 'Запустить'}: ${svc.name}`}
              title={running && !external ? 'Остановить' : 'Запустить'}
              onClick={() => { if (running && !external) stop(svc.id); else start(svc) }}
            >
              {running && !external
                ? <Square size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                : <Play size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
            </IconButton>
          </div>
        )
      })}
    </div>
  )
}

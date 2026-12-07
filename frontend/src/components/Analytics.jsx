import { useState, useEffect } from 'react'
import { apiFetch } from '../api'

function Analytics({ token }) {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [unblocking, setUnblocking] = useState(null)

  useEffect(() => {
    fetchAnalytics()
  }, [token])

  const fetchAnalytics = async () => {
    try {
      const result = await apiFetch('/analytics', { token })
      setData(result)
    } catch (err) {
      setError(err.message || 'Доступ запрещён')
    } finally {
      setLoading(false)
    }
  }

  const handleUnblock = async (id) => {
    if (!confirm('Снять адрес из стоп-листа? Он снова сможет получать письма.')) return
    setUnblocking(id)
    try {
      await apiFetch(`/unsubscribes/${id}`, { method: 'DELETE', token })
      await fetchAnalytics()
    } catch (err) {
      setError(err.message || 'Не удалось снять адрес из стоп-листа')
    } finally {
      setUnblocking(null)
    }
  }

  if (loading) return <div className="text-center py-10">Загрузка...</div>
  if (error) return <div className="bg-warn-100 text-warn-600 p-4 rounded">{error}</div>

  const logs = data?.logs || []
  const unsubscribes = data?.unsubscribes || []

  const readCell = (log) => {
    if (log.opened_at) {
      return (
        <span className="inline-flex flex-col">
          <span className="text-ok-600 bg-ok-100 px-2 py-0.5 rounded text-xs font-medium w-fit">Прочитано</span>
          <span className="text-[11px] text-ink-500 mt-0.5">
            {new Date(log.opened_at).toLocaleString('ru-RU')}
            {log.open_count > 1 ? ` · открытий: ${log.open_count}` : ''}
          </span>
        </span>
      )
    }
    if (log.tracked) {
      return <span className="text-ink-500 text-xs">Не прочитано</span>
    }
    return <span className="text-ink-500 text-xs" title="Tracking включается после настройки публичного адреса приложения">—</span>
  }

  return (
    <div>
      <h2 className="text-2xl font-bold mb-6">Аналитика отправок</h2>

      <div className="grid grid-cols-3 gap-4 mb-6">
        <div className="bg-canvas-0 p-5 rounded-lg shadow">
          <p className="text-sm text-ink-500">Всего отправлено</p>
          <p className="text-3xl font-bold text-signal-600">{data?.total_sent || 0}</p>
        </div>
        <div className="bg-canvas-0 p-5 rounded-lg shadow">
          <p className="text-sm text-ink-500">Прочитано</p>
          <p className="text-3xl font-bold text-ok-600">{data?.opened_count || 0}</p>
        </div>
        <div className="bg-canvas-0 p-5 rounded-lg shadow">
          <p className="text-sm text-ink-500">Отписались</p>
          <p className="text-3xl font-bold text-warn-600">{data?.unsubscribed_count || 0}</p>
        </div>
      </div>

      <div className="bg-canvas-0 rounded-lg shadow overflow-hidden mb-6">
        <div className="px-4 py-3 border-b bg-line-200 flex flex-wrap justify-between items-center gap-2">
          <h3 className="font-medium">История отправок</h3>
          <span className="text-xs text-ink-500">
            Прочтение фиксируется пикселем; если почтовый клиент блокирует картинки, письмо может остаться «не прочитано».
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="bg-line-200">
              <tr>
                <th className="text-left px-4 py-3 text-sm font-medium text-ink-500">Дата</th>
                <th className="text-left px-4 py-3 text-sm font-medium text-ink-500">Получатель</th>
                <th className="text-left px-4 py-3 text-sm font-medium text-ink-500">Тема</th>
                <th className="text-left px-4 py-3 text-sm font-medium text-ink-500">Шаблон</th>
                <th className="text-left px-4 py-3 text-sm font-medium text-ink-500">Статус</th>
                <th className="text-left px-4 py-3 text-sm font-medium text-ink-500">Прочитано</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {logs.map(log => (
                <tr key={log.id} className="hover:bg-canvas-50">
                  <td className="px-4 py-3 text-ink-500 whitespace-nowrap">{new Date(log.sent_at).toLocaleString('ru-RU')}</td>
                  <td className="px-4 py-3">{log.recipient_email}</td>
                  <td className="px-4 py-3 text-ink-500">{log.subject || '—'}</td>
                  <td className="px-4 py-3 text-ink-500">{log.template_title || '(шаблон удалён)'}</td>
                  <td className="px-4 py-3">
                    {log.status === 'sent' ? (
                      <span className="text-ok-600 bg-ok-100 px-2 py-0.5 rounded text-xs font-medium">Отправлено</span>
                    ) : (
                      <span className="text-warn-600 bg-warn-100 px-2 py-0.5 rounded text-xs font-medium">Не отправлено</span>
                    )}
                  </td>
                  <td className="px-4 py-3">{readCell(log)}</td>
                </tr>
              ))}
              {logs.length === 0 && (
                <tr><td colSpan={6} className="px-4 py-8 text-center text-ink-500">Пока нет отправок</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="bg-canvas-0 rounded-lg shadow overflow-hidden">
        <div className="px-4 py-3 border-b bg-line-200">
          <h3 className="font-medium">Отписавшиеся от писем ({unsubscribes.length})</h3>
          <p className="text-xs text-ink-500 mt-1">На эти адреса отправка заблокирована, включая одиночные письма.</p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="bg-line-200">
              <tr>
                <th className="text-left px-4 py-3 text-sm font-medium text-ink-500">Адрес</th>
                <th className="text-left px-4 py-3 text-sm font-medium text-ink-500">Причина</th>
                <th className="text-left px-4 py-3 text-sm font-medium text-ink-500">Источник</th>
                <th className="text-left px-4 py-3 text-sm font-medium text-ink-500">Дата</th>
                <th className="text-left px-4 py-3 text-sm font-medium text-ink-500">Действие</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {unsubscribes.map(item => (
                <tr key={item.id} className="hover:bg-canvas-50">
                  <td className="px-4 py-3">{item.email_raw || item.normalized_email}</td>
                  <td className="px-4 py-3 text-ink-500">{item.reason || '—'}</td>
                  <td className="px-4 py-3 text-ink-500">
                    {item.source === 'manual' ? 'вручную' : item.source === 'bounce' ? 'недоставляемое' : item.source === 'mailto' ? 'письмом' : item.source}
                  </td>
                  <td className="px-4 py-3 text-ink-500 whitespace-nowrap">{new Date(item.created_at).toLocaleString('ru-RU')}</td>
                  <td className="px-4 py-3">
                    <button onClick={() => handleUnblock(item.id)} disabled={unblocking === item.id}
                      className="text-signal-600 hover:opacity-70 text-sm font-medium disabled:opacity-50">
                      {unblocking === item.id ? 'Снимаю...' : 'Разблокировать'}
                    </button>
                  </td>
                </tr>
              ))}
              {unsubscribes.length === 0 && (
                <tr><td colSpan={5} className="px-4 py-8 text-center text-ink-500">Отписавшихся пока нет</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}

export default Analytics

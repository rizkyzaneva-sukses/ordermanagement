'use client'

import { useEffect, useMemo, useState } from 'react'
import api from '@/lib/api'
import {
  KeyRound,
  Webhook,
  BookOpen,
  Plus,
  Edit2,
  Trash2,
  Copy,
  Check,
  Loader2,
  Send,
  RefreshCw,
  RotateCcw,
  History,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Shield,
  Store,
  X,
  ExternalLink,
} from 'lucide-react'

interface StoreOption {
  id: string
  name: string
  platform: string
  shopId: string
  isActive: boolean
}

interface ScopeOption {
  id: string
  group: string
  label: string
  description: string
}

interface EventOption {
  id: string
  group: string
  label: string
  description: string
}

interface ApiKeyItem {
  id: string
  name: string
  keyPrefix: string
  scopes: string[]
  storeIds: string[]
  isActive: boolean
  expiresAt: string | null
  isExpired: boolean
  lastUsedAt: string | null
  lastUsedIp: string | null
  requestCount: number
  createdBy: { id: string; name: string; email: string } | null
  createdAt: string
}

interface WebhookItem {
  id: string
  name: string
  url: string
  secretHint: string
  events: string[]
  storeIds: string[]
  isActive: boolean
  lastDeliveryAt: string | null
  lastStatus: number | null
  lastError: string | null
  consecutiveFailures: number
  deliveryCount?: number
  createdAt: string
}

interface DeliveryItem {
  id: string
  event: string
  eventId: string
  storeId: string | null
  orderId: string | null
  status: string
  httpStatus: number | null
  responseBody: string | null
  error: string | null
  attempts: number
  deliveredAt: string | null
  createdAt: string
}

type ActiveTab = 'keys' | 'webhooks' | 'docs'

const DEFAULT_ORDER_EVENTS = ['order.created', 'order.updated', 'order.shipped', 'order.cancelled']

function formatDateTime(iso: string | null): string {
  if (!iso) return '—'
  try {
    return new Date(iso).toLocaleString('id-ID', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return iso
  }
}

export default function IntegrationsPage() {
  const [tab, setTab] = useState<ActiveTab>('keys')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null)

  const [stores, setStores] = useState<StoreOption[]>([])
  const [scopes, setScopes] = useState<ScopeOption[]>([])
  const [events, setEvents] = useState<EventOption[]>([])
  const [apiKeys, setApiKeys] = useState<ApiKeyItem[]>([])
  const [webhooks, setWebhooks] = useState<WebhookItem[]>([])

  // One-time secret reveal banner
  const [revealedSecret, setRevealedSecret] = useState<{
    kind: 'apiKey' | 'webhook'
    title: string
    value: string
  } | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  // API Key modal state
  const [keyModalOpen, setKeyModalOpen] = useState(false)
  const [editingKey, setEditingKey] = useState<ApiKeyItem | null>(null)
  const [keyName, setKeyName] = useState('')
  const [keyScopes, setKeyScopes] = useState<string[]>(['stores:read', 'orders:read'])
  const [keyAllStores, setKeyAllStores] = useState(false)
  const [keyStoreIds, setKeyStoreIds] = useState<string[]>([])
  const [keyExpiresAt, setKeyExpiresAt] = useState('')
  const [savingKey, setSavingKey] = useState(false)

  // Webhook modal state
  const [whModalOpen, setWhModalOpen] = useState(false)
  const [editingWh, setEditingWh] = useState<WebhookItem | null>(null)
  const [whName, setWhName] = useState('')
  const [whUrl, setWhUrl] = useState('')
  const [whEvents, setWhEvents] = useState<string[]>(DEFAULT_ORDER_EVENTS)
  const [whAllStores, setWhAllStores] = useState(false)
  const [whStoreIds, setWhStoreIds] = useState<string[]>([])
  const [savingWh, setSavingWh] = useState(false)

  // Webhook test & delivery log state
  const [testingWhId, setTestingWhId] = useState<string | null>(null)
  const [rotatingWhId, setRotatingWhId] = useState<string | null>(null)
  const [logModalWh, setLogModalWh] = useState<WebhookItem | null>(null)
  const [deliveries, setDeliveries] = useState<DeliveryItem[]>([])
  const [loadingLogs, setLoadingLogs] = useState(false)
  const [retryingId, setRetryingId] = useState<string | null>(null)

  const storeMap = useMemo(() => {
    const m = new Map<string, StoreOption>()
    stores.forEach((s) => m.set(s.id, s))
    return m
  }, [stores])

  const apiBaseUrl = useMemo(() => {
    if (typeof window !== 'undefined') {
      return `${window.location.origin}/api/v1`
    }
    return 'https://mporder.maulanacorp.my.id/api/v1'
  }, [])

  const showToast = (type: 'ok' | 'err', text: string) => {
    setToast({ type, text })
    setTimeout(() => setToast((prev) => (prev?.text === text ? null : prev)), 5000)
  }

  const copyText = async (id: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(id)
      setTimeout(() => setCopiedKey((prev) => (prev === id ? null : prev)), 2000)
    } catch {
      showToast('err', 'Gagal menyalin ke clipboard')
    }
  }

  const loadAll = async () => {
    setError('')
    try {
      const [metaRes, keysRes, whRes] = await Promise.all([
        api.get<any>('/integrations/meta'),
        api.get<any>('/integrations/api-keys'),
        api.get<any>('/integrations/webhooks'),
      ])
      setStores(metaRes.data?.stores || [])
      setScopes(metaRes.data?.scopes || [])
      setEvents(metaRes.data?.events || [])
      setApiKeys(keysRes.data?.apiKeys || [])
      setWebhooks(whRes.data?.webhooks || [])
    } catch (err: any) {
      setError(err?.response?.data?.error || err?.message || 'Gagal memuat data API & Webhook')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadAll()
  }, [])

  // ── API Key handlers ───────────────────────────────────────────────────────

  const openCreateKey = () => {
    setEditingKey(null)
    setKeyName('')
    setKeyScopes(['stores:read', 'orders:read', 'products:read', 'sync:write'])
    setKeyAllStores(false)
    setKeyStoreIds([])
    setKeyExpiresAt('')
    setKeyModalOpen(true)
  }

  const openEditKey = (item: ApiKeyItem) => {
    setEditingKey(item)
    setKeyName(item.name)
    setKeyScopes(item.scopes)
    setKeyAllStores(item.storeIds.length === 0)
    setKeyStoreIds(item.storeIds)
    setKeyExpiresAt(item.expiresAt ? item.expiresAt.slice(0, 10) : '')
    setKeyModalOpen(true)
  }

  const toggleItem = (list: string[], id: string, setter: (v: string[]) => void) => {
    setter(list.includes(id) ? list.filter((x) => x !== id) : [...list, id])
  }

  const saveKey = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!keyName.trim()) return showToast('err', 'Nama API Key wajib diisi')
    if (keyScopes.length === 0) return showToast('err', 'Pilih minimal satu hak akses (scope)')
    if (!keyAllStores && keyStoreIds.length === 0) {
      return showToast('err', 'Pilih minimal satu toko atau pilih "Semua Toko"')
    }

    setSavingKey(true)
    try {
      const payload = {
        name: keyName.trim(),
        scopes: keyScopes,
        storeIds: keyAllStores ? [] : keyStoreIds,
        expiresAt: keyExpiresAt ? `${keyExpiresAt}T23:59:59.000Z` : null,
      }

      if (editingKey) {
        await api.patch(`/integrations/api-keys/${editingKey.id}`, payload)
        showToast('ok', `API Key "${payload.name}" berhasil diperbarui`)
      } else {
        const res = await api.post<any>('/integrations/api-keys', payload)
        if (res.data?.rawKey) {
          setRevealedSecret({
            kind: 'apiKey',
            title: `API Key baru: ${payload.name}`,
            value: res.data.rawKey,
          })
        }
        showToast('ok', `API Key "${payload.name}" berhasil dibuat`)
      }

      setKeyModalOpen(false)
      await loadAll()
    } catch (err: any) {
      showToast('err', err?.response?.data?.error || 'Gagal menyimpan API Key')
    } finally {
      setSavingKey(false)
    }
  }

  const toggleKeyActive = async (item: ApiKeyItem) => {
    try {
      await api.patch(`/integrations/api-keys/${item.id}`, { isActive: !item.isActive })
      showToast('ok', `API Key "${item.name}" ${item.isActive ? 'dinonaktifkan' : 'diaktifkan'}`)
      await loadAll()
    } catch (err: any) {
      showToast('err', err?.response?.data?.error || 'Gagal mengubah status API Key')
    }
  }

  const deleteKey = async (item: ApiKeyItem) => {
    if (!window.confirm(`Hapus permanen API Key "${item.name}"? Aplikasi yang memakai key ini akan langsung kehilangan akses.`)) {
      return
    }
    try {
      await api.delete(`/integrations/api-keys/${item.id}`)
      showToast('ok', `API Key "${item.name}" dihapus`)
      await loadAll()
    } catch (err: any) {
      showToast('err', err?.response?.data?.error || 'Gagal menghapus API Key')
    }
  }

  // ── Webhook handlers ───────────────────────────────────────────────────────

  const openCreateWh = () => {
    setEditingWh(null)
    setWhName('')
    setWhUrl('')
    setWhEvents(DEFAULT_ORDER_EVENTS)
    setWhAllStores(false)
    setWhStoreIds([])
    setWhModalOpen(true)
  }

  const openEditWh = (item: WebhookItem) => {
    setEditingWh(item)
    setWhName(item.name)
    setWhUrl(item.url)
    setWhEvents(item.events)
    setWhAllStores(item.storeIds.length === 0)
    setWhStoreIds(item.storeIds)
    setWhModalOpen(true)
  }

  const saveWh = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!whName.trim()) return showToast('err', 'Nama Webhook wajib diisi')
    if (!whUrl.trim()) return showToast('err', 'URL tujuan Webhook wajib diisi')
    if (whEvents.length === 0) return showToast('err', 'Pilih minimal satu event')
    if (!whAllStores && whStoreIds.length === 0) {
      return showToast('err', 'Pilih minimal satu toko atau pilih "Semua Toko"')
    }

    setSavingWh(true)
    try {
      const payload = {
        name: whName.trim(),
        url: whUrl.trim(),
        events: whEvents,
        storeIds: whAllStores ? [] : whStoreIds,
      }

      if (editingWh) {
        await api.patch(`/integrations/webhooks/${editingWh.id}`, payload)
        showToast('ok', `Webhook "${payload.name}" berhasil diperbarui`)
      } else {
        const res = await api.post<any>('/integrations/webhooks', payload)
        if (res.data?.secret) {
          setRevealedSecret({
            kind: 'webhook',
            title: `Webhook Secret baru: ${payload.name}`,
            value: res.data.secret,
          })
        }
        showToast('ok', `Webhook "${payload.name}" berhasil ditambahkan`)
      }

      setWhModalOpen(false)
      await loadAll()
    } catch (err: any) {
      showToast('err', err?.response?.data?.error || 'Gagal menyimpan Webhook')
    } finally {
      setSavingWh(false)
    }
  }

  const toggleWhActive = async (item: WebhookItem) => {
    try {
      await api.patch(`/integrations/webhooks/${item.id}`, { isActive: !item.isActive })
      showToast('ok', `Webhook "${item.name}" ${item.isActive ? 'dinonaktifkan' : 'diaktifkan'}`)
      await loadAll()
    } catch (err: any) {
      showToast('err', err?.response?.data?.error || 'Gagal mengubah status Webhook')
    }
  }

  const deleteWh = async (item: WebhookItem) => {
    if (!window.confirm(`Hapus permanen Webhook "${item.name}" beserta riwayat pengirimannya?`)) {
      return
    }
    try {
      await api.delete(`/integrations/webhooks/${item.id}`)
      showToast('ok', `Webhook "${item.name}" dihapus`)
      await loadAll()
    } catch (err: any) {
      showToast('err', err?.response?.data?.error || 'Gagal menghapus Webhook')
    }
  }

  const testWh = async (item: WebhookItem) => {
    setTestingWhId(item.id)
    try {
      const res = await api.post<any>(`/integrations/webhooks/${item.id}/test`)
      const d = res.data
      if (d?.ok) {
        showToast('ok', `Tes "${item.name}" sukses: HTTP ${d.httpStatus} (${d.durationMs}ms)`)
      } else {
        showToast('err', `Tes "${item.name}" gagal: ${d?.error || `HTTP ${d?.httpStatus || 'ERR'}`}`)
      }
      await loadAll()
    } catch (err: any) {
      showToast('err', err?.response?.data?.error || 'Gagal mengirim tes Webhook')
    } finally {
      setTestingWhId(null)
    }
  }

  const rotateWhSecret = async (item: WebhookItem) => {
    if (!window.confirm(`Putar Webhook Secret untuk "${item.name}"? Secret lama akan langsung berhenti berlaku.`)) {
      return
    }
    setRotatingWhId(item.id)
    try {
      const res = await api.post<any>(`/integrations/webhooks/${item.id}/rotate-secret`)
      if (res.data?.secret) {
        setRevealedSecret({
          kind: 'webhook',
          title: `Secret baru (diputar): ${item.name}`,
          value: res.data.secret,
        })
      }
      showToast('ok', `Secret "${item.name}" berhasil diputar`)
      await loadAll()
    } catch (err: any) {
      showToast('err', err?.response?.data?.error || 'Gagal memutar secret Webhook')
    } finally {
      setRotatingWhId(null)
    }
  }

  const openDeliveryLogs = async (item: WebhookItem) => {
    setLogModalWh(item)
    setLoadingLogs(true)
    setDeliveries([])
    try {
      const res = await api.get<any>(`/integrations/webhooks/${item.id}/deliveries`)
      setDeliveries(res.data?.deliveries || [])
    } catch (err: any) {
      showToast('err', err?.response?.data?.error || 'Gagal memuat riwayat pengiriman')
    } finally {
      setLoadingLogs(false)
    }
  }

  const retryDelivery = async (deliveryId: string) => {
    if (!logModalWh) return
    setRetryingId(deliveryId)
    try {
      const res = await api.post<any>(`/integrations/webhooks/deliveries/${deliveryId}/retry`)
      const d = res.data
      if (d?.ok) {
        showToast('ok', `Pengiriman ulang sukses: HTTP ${d.httpStatus}`)
      } else {
        showToast('err', `Pengiriman ulang gagal: ${d?.error || 'Unknown error'}`)
      }
      await openDeliveryLogs(logModalWh)
      await loadAll()
    } catch (err: any) {
      showToast('err', err?.response?.data?.error || 'Gagal mengirim ulang')
    } finally {
      setRetryingId(null)
    }
  }

  const renderStoreChips = (storeIds: string[]) => {
    if (!storeIds || storeIds.length === 0) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-indigo-100 text-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300">
          <Store className="w-3 h-3" />
          Semua Toko
        </span>
      )
    }
    return (
      <div className="flex flex-wrap gap-1">
        {storeIds.map((sid) => {
          const s = storeMap.get(sid)
          return (
            <span
              key={sid}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-800 dark:bg-slate-700 dark:text-slate-200"
            >
              <span className={`w-1.5 h-1.5 rounded-full ${s?.platform === 'TIKTOK' ? 'bg-slate-900 dark:bg-white' : 'bg-orange-500'}`} />
              {s ? s.name : sid.slice(0, 8)}
            </span>
          )
        })}
      </div>
    )
  }

  const curlMetaSnippet = `curl -H "X-API-Key: op_live_YOUR_KEY" \\\n  "${apiBaseUrl}/meta"`
  const curlOrdersSnippet = `curl -H "X-API-Key: op_live_YOUR_KEY" \\\n  "${apiBaseUrl}/orders?updatedSince=2026-12-01T00:00:00Z&sort=updated_asc&limit=100"`
  const curlAnalyticsSnippet = `# 1. Daftar toko & status cakupan Analytics\ncurl -H "X-API-Key: op_live_YOUR_KEY" \\\n  "${apiBaseUrl}/stores"\n\n# 2. Performa toko harian (WIB, IDR string decimal)\ncurl -H "X-API-Key: op_live_YOUR_KEY" \\\n  "${apiBaseUrl}/analytics/shop-daily?from=2026-12-01&to=2026-12-09"\n\n# 3. Performa per Video & per LIVE (cursor pagination)\ncurl -H "X-API-Key: op_live_YOUR_KEY" \\\n  "${apiBaseUrl}/analytics/videos?store_id=STORE_ID&from=2026-12-01&to=2026-12-09"\ncurl -H "X-API-Key: op_live_YOUR_KEY" \\\n  "${apiBaseUrl}/analytics/lives?store_id=STORE_ID&from=2026-12-01&to=2026-12-09"`
  const verifySnippet = `import crypto from 'crypto'

export function verifyOrderProWebhook(rawBody: string, headers: Headers, secret: string) {
  const ts = headers.get('x-orderpro-timestamp') || ''
  const sig = headers.get('x-orderpro-signature') || ''
  if (!ts || !sig) return false
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(ts)) > 300) return false
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(\`\${ts}.\${rawBody}\`).digest('hex')
  const a = Buffer.from(sig), b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}`

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-slate-100 flex items-center gap-2.5">
            <Webhook className="w-6 h-6 text-primary-600 dark:text-primary-400" />
            API & Webhook Integrasi
          </h1>
          <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
            Kelola API Key dan Webhook keluar untuk menghubungkan OrderPro ke aplikasi lain (seperti JYF Operational App) per toko secara aman.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => loadAll()}
            className="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium rounded-lg border border-gray-300 dark:border-slate-600 text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700 transition-colors"
          >
            <RefreshCw className="w-4 h-4" />
            Muat Ulang
          </button>
          {tab === 'keys' && (
            <button
              onClick={openCreateKey}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg bg-primary-600 hover:bg-primary-700 text-white transition-colors"
            >
              <Plus className="w-4 h-4" />
              Buat API Key
            </button>
          )}
          {tab === 'webhooks' && (
            <button
              onClick={openCreateWh}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg bg-primary-600 hover:bg-primary-700 text-white transition-colors"
            >
              <Plus className="w-4 h-4" />
              Tambah Webhook
            </button>
          )}
        </div>
      </div>

      {/* Toast */}
      {toast && (
        <div
          className={`flex items-center justify-between gap-3 px-4 py-3 rounded-lg border text-sm font-medium ${
            toast.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/50 dark:border-emerald-800 dark:text-emerald-200'
              : 'bg-red-50 border-red-200 text-red-800 dark:bg-red-950/50 dark:border-red-800 dark:text-red-200'
          }`}
        >
          <div className="flex items-center gap-2">
            {toast.type === 'ok' ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <XCircle className="w-4 h-4 shrink-0" />}
            <span>{toast.text}</span>
          </div>
          <button onClick={() => setToast(null)} className="opacity-70 hover:opacity-100">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* One-time revealed secret banner */}
      {revealedSecret && (
        <div className="rounded-xl border-2 border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 p-4 space-y-2.5">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2 text-amber-900 dark:text-amber-200 font-semibold text-sm">
              <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0" />
              <span>{revealedSecret.title} — Salin sekarang!</span>
            </div>
            <button
              onClick={() => setRevealedSecret(null)}
              className="text-amber-700 dark:text-amber-300 hover:opacity-80"
              title="Tutup"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <p className="text-xs text-amber-800 dark:text-amber-300">
            Demi keamanan, nilai lengkap ini hanya ditampilkan <strong>satu kali</strong> dan tidak bisa dilihat ulang setelah kotak ini ditutup.
          </p>
          <div className="flex items-center gap-2">
            <code className="flex-1 px-3 py-2 rounded-lg bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-800 text-xs font-mono text-gray-900 dark:text-slate-100 break-all">
              {revealedSecret.value}
            </code>
            <button
              onClick={() => copyText('revealed', revealedSecret.value)}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold shrink-0"
            >
              {copiedKey === 'revealed' ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
              {copiedKey === 'revealed' ? 'Tersalin' : 'Salin'}
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="p-4 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-sm text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {/* Tabs */}
      <div className="border-b border-gray-200 dark:border-slate-700 flex gap-2 overflow-x-auto">
        {[
          { id: 'keys' as ActiveTab, label: `API Keys (${apiKeys.length})`, icon: KeyRound },
          { id: 'webhooks' as ActiveTab, label: `Webhook Keluar (${webhooks.length})`, icon: Webhook },
          { id: 'docs' as ActiveTab, label: 'Panduan & Endpoint API', icon: BookOpen },
        ].map((item) => {
          const Icon = item.icon
          const active = tab === item.id
          return (
            <button
              key={item.id}
              onClick={() => setTab(item.id)}
              className={`inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                active
                  ? 'border-primary-600 text-primary-600 dark:border-primary-400 dark:text-primary-400'
                  : 'border-transparent text-gray-500 dark:text-slate-400 hover:text-gray-800 dark:hover:text-slate-200'
              }`}
            >
              <Icon className="w-4 h-4" />
              {item.label}
            </button>
          )
        })}
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-16 text-gray-500 dark:text-slate-400 gap-2">
          <Loader2 className="w-5 h-5 animate-spin" />
          Memuat konfigurasi integrasi...
        </div>
      ) : (
        <>
          {/* TAB 1: API KEYS */}
          {tab === 'keys' && (
            <div className="bg-white dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 overflow-hidden">
              {apiKeys.length === 0 ? (
                <div className="p-12 text-center space-y-3">
                  <KeyRound className="w-10 h-10 text-gray-300 dark:text-slate-600 mx-auto" />
                  <p className="text-sm font-medium text-gray-700 dark:text-slate-200">
                    Belum ada API Key
                  </p>
                  <p className="text-xs text-gray-500 dark:text-slate-400 max-w-md mx-auto">
                    Buat API Key baru untuk mengizinkan aplikasi seperti JYF Operational App membaca pesanan, resi, stok, atau mengirim perintah ke OrderPro secara aman per toko.
                  </p>
                  <button
                    onClick={openCreateKey}
                    className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg bg-primary-600 hover:bg-primary-700 text-white"
                  >
                    <Plus className="w-4 h-4" />
                    Buat API Key Pertama
                  </button>
                </div>
              ) : (
                <div className="divide-y divide-gray-200 dark:divide-slate-700">
                  {apiKeys.map((item) => (
                    <div key={item.id} className="p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                      <div className="space-y-2 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-gray-900 dark:text-slate-100">{item.name}</span>
                          <code className="text-xs px-2 py-0.5 rounded bg-gray-100 dark:bg-slate-700 text-gray-700 dark:text-slate-200 font-mono">
                            {item.keyPrefix}••••••••
                          </code>
                          {!item.isActive ? (
                            <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-gray-200 text-gray-700 dark:bg-slate-700 dark:text-slate-300">
                              Nonaktif
                            </span>
                          ) : item.isExpired ? (
                            <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300">
                              Kedaluwarsa
                            </span>
                          ) : (
                            <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                              Aktif
                            </span>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className="text-gray-500 dark:text-slate-400">Toko:</span>
                          {renderStoreChips(item.storeIds)}
                        </div>

                        <div className="flex flex-wrap gap-1.5">
                          {item.scopes.map((sc) => (
                            <span
                              key={sc}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-mono bg-blue-50 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300 border border-blue-100 dark:border-blue-900"
                            >
                              <Shield className="w-3 h-3" />
                              {sc}
                            </span>
                          ))}
                        </div>

                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500 dark:text-slate-400">
                          <span>Total request: <strong className="text-gray-700 dark:text-slate-200">{item.requestCount.toLocaleString('id-ID')}</strong></span>
                          <span>Terakhir dipakai: <strong className="text-gray-700 dark:text-slate-200">{formatDateTime(item.lastUsedAt)}</strong></span>
                          {item.expiresAt && (
                            <span>Berlaku s/d: <strong className="text-gray-700 dark:text-slate-200">{formatDateTime(item.expiresAt)}</strong></span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          onClick={() => toggleKeyActive(item)}
                          className="px-3 py-1.5 text-xs font-medium rounded-lg border border-gray-300 dark:border-slate-600 text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700"
                        >
                          {item.isActive ? 'Nonaktifkan' : 'Aktifkan'}
                        </button>
                        <button
                          onClick={() => openEditKey(item)}
                          className="p-2 rounded-lg border border-gray-300 dark:border-slate-600 text-gray-600 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-700"
                          title="Edit API Key"
                        >
                          <Edit2 className="w-4 h-4" />
                        </button>
                        <button
                          onClick={() => deleteKey(item)}
                          className="p-2 rounded-lg border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/50"
                          title="Hapus API Key"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* TAB 2: WEBHOOKS */}
          {tab === 'webhooks' && (
            <div className="bg-white dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 overflow-hidden">
              {webhooks.length === 0 ? (
                <div className="p-12 text-center space-y-3">
                  <Webhook className="w-10 h-10 text-gray-300 dark:text-slate-600 mx-auto" />
                  <p className="text-sm font-medium text-gray-700 dark:text-slate-200">
                    Belum ada Webhook Keluar
                  </p>
                  <p className="text-xs text-gray-500 dark:text-slate-400 max-w-md mx-auto">
                    Daftarkan URL endpoint tujuan (misal endpoint penerima di JYF Operational App) agar setiap pesanan baru, resi keluar, atau pembatalan langsung terkirim otomatis dengan signature HMAC-SHA256.
                  </p>
                  <button
                    onClick={openCreateWh}
                    className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg bg-primary-600 hover:bg-primary-700 text-white"
                  >
                    <Plus className="w-4 h-4" />
                    Tambah Webhook Pertama
                  </button>
                </div>
              ) : (
                <div className="divide-y divide-gray-200 dark:divide-slate-700">
                  {webhooks.map((wh) => (
                    <div key={wh.id} className="p-4 sm:p-5 space-y-3">
                      <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3">
                        <div className="space-y-1.5 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-gray-900 dark:text-slate-100">{wh.name}</span>
                            {wh.isActive ? (
                              <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                                Aktif
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-gray-200 text-gray-700 dark:bg-slate-700 dark:text-slate-300">
                                Nonaktif
                              </span>
                            )}
                            {wh.lastStatus !== null && (
                              <span
                                className={`px-2 py-0.5 rounded-full text-xs font-mono font-medium ${
                                  wh.lastStatus >= 200 && wh.lastStatus < 300
                                    ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300'
                                    : 'bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300'
                                }`}
                              >
                                HTTP {wh.lastStatus}
                              </span>
                            )}
                            {wh.consecutiveFailures > 0 && (
                              <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                                {wh.consecutiveFailures}× gagal berturut
                              </span>
                            )}
                          </div>
                          <p className="text-xs font-mono text-gray-600 dark:text-slate-300 break-all">
                            {wh.url}
                          </p>
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <span className="text-gray-500 dark:text-slate-400">Toko:</span>
                            {renderStoreChips(wh.storeIds)}
                          </div>
                          <div className="flex flex-wrap gap-1.5 pt-0.5">
                            {wh.events.map((ev) => (
                              <span
                                key={ev}
                                className="px-2 py-0.5 rounded text-[11px] font-mono bg-purple-50 text-purple-700 dark:bg-purple-950/50 dark:text-purple-300 border border-purple-100 dark:border-purple-900"
                              >
                                {ev}
                              </span>
                            ))}
                          </div>
                          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500 dark:text-slate-400 pt-0.5">
                            <span>Secret: <code className="font-mono">{wh.secretHint}</code></span>
                            <span>Kiriman terakhir: <strong className="text-gray-700 dark:text-slate-200">{formatDateTime(wh.lastDeliveryAt)}</strong></span>
                            {wh.lastError && (
                              <span className="text-red-600 dark:text-red-400 truncate max-w-md" title={wh.lastError}>
                                Error: {wh.lastError}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          <button
                            onClick={() => testWh(wh)}
                            disabled={testingWhId === wh.id}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-primary-50 dark:bg-primary-950/50 text-primary-700 dark:text-primary-300 border border-primary-200 dark:border-primary-800 hover:bg-primary-100 dark:hover:bg-primary-950 disabled:opacity-50"
                          >
                            {testingWhId === wh.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                            Tes Kirim
                          </button>
                          <button
                            onClick={() => openDeliveryLogs(wh)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-gray-300 dark:border-slate-600 text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700"
                          >
                            <History className="w-3.5 h-3.5" />
                            Log ({wh.deliveryCount ?? 0})
                          </button>
                          <button
                            onClick={() => rotateWhSecret(wh)}
                            disabled={rotatingWhId === wh.id}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-gray-300 dark:border-slate-600 text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700 disabled:opacity-50"
                            title="Putar Secret"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            Putar Secret
                          </button>
                          <button
                            onClick={() => toggleWhActive(wh)}
                            className="px-3 py-1.5 text-xs font-medium rounded-lg border border-gray-300 dark:border-slate-600 text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700"
                          >
                            {wh.isActive ? 'Nonaktifkan' : 'Aktifkan'}
                          </button>
                          <button
                            onClick={() => openEditWh(wh)}
                            className="p-1.5 rounded-lg border border-gray-300 dark:border-slate-600 text-gray-600 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-700"
                            title="Edit Webhook"
                          >
                            <Edit2 className="w-4 h-4" />
                          </button>
                          <button
                            onClick={() => deleteWh(wh)}
                            className="p-1.5 rounded-lg border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/50"
                            title="Hapus Webhook"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* TAB 3: DOCS */}
          {tab === 'docs' && (
            <div className="space-y-5">
              {/* Base URL card */}
              <div className="bg-white dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 p-5 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div>
                    <h2 className="text-base font-semibold text-gray-900 dark:text-slate-100">Base URL & Autentikasi</h2>
                    <p className="text-xs text-gray-500 dark:text-slate-400">
                      Kirim API Key di header <code className="font-mono">X-API-Key: op_live_...</code> atau <code className="font-mono">Authorization: Bearer op_live_...</code>.
                    </p>
                  </div>
                  <a
                    href={`${apiBaseUrl}/openapi.json`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-primary-600 dark:text-primary-400 hover:underline"
                  >
                    OpenAPI JSON
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                </div>
                <div className="flex items-center gap-2">
                  <code className="flex-1 px-3 py-2 rounded-lg bg-gray-50 dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-xs font-mono text-gray-800 dark:text-slate-200">
                    {apiBaseUrl}
                  </code>
                  <button
                    onClick={() => copyText('baseUrl', apiBaseUrl)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-gray-300 dark:border-slate-600 text-xs font-medium text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700"
                  >
                    {copiedKey === 'baseUrl' ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                    Salin
                  </button>
                </div>
              </div>

              {/* Endpoint table */}
              <div className="bg-white dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 overflow-hidden">
                <div className="px-5 py-3.5 border-b border-gray-200 dark:border-slate-700">
                  <h2 className="text-base font-semibold text-gray-900 dark:text-slate-100">Daftar Endpoint `/api/v1`</h2>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-gray-50 dark:bg-slate-900/50 text-gray-500 dark:text-slate-400 uppercase">
                      <tr>
                        <th className="px-4 py-2.5">Method</th>
                        <th className="px-4 py-2.5">Path</th>
                        <th className="px-4 py-2.5">Scope</th>
                        <th className="px-4 py-2.5">Kegunaan</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-200 dark:divide-slate-700 text-gray-700 dark:text-slate-200">
                      {[
                        ['GET', '/meta', '(any valid key)', 'Tes koneksi API Key, cek scope & daftar toko yang diizinkan'],
                        ['GET', '/stores', 'stores:read atau analytics:read', 'Daftar toko aktif, shop_id, akun TikTok terhubung (username), & status cakupan Analytics'],
                        ['GET', '/analytics/shop-daily', 'analytics:read', 'Performa toko harian (WIB): gmv, orders, units, buyers, gmv_video, gmv_live, gmv_product_card, refund_amount. Otomatis fallback ke tabel orders (source="orders") jika cakupan Analytics belum diberikan'],
                        ['GET', '/analytics/videos', 'analytics:read', 'GMV, orders, units, buyers, views, CTR per video TikTok (dukung granularity=range|daily & cursor pagination; balas 409 analytics_scope_missing jika izin belum aktif)'],
                        ['GET', '/analytics/lives', 'analytics:read', 'GMV, 24h GMV, orders, units, buyers, viewers, views, ACU, PCU per sesi LIVE TikTok (cursor pagination; balas 409 analytics_scope_missing jika izin belum aktif)'],
                        ['GET', '/orders', 'orders:read', 'Tarik pesanan (dukung updatedSince, dateFrom, dateTo, status, platform, storeId, page, limit)'],
                        ['GET', '/orders/:id', 'orders:read', 'Detail satu pesanan (bisa pakai ID internal atau No. Pesanan marketplace)'],
                        ['POST', '/orders/:id/sync', 'orders:write', 'Sinkron ulang satu pesanan langsung ke Shopee/TikTok'],
                        ['POST', '/orders/:id/ship', 'orders:write', 'Atur pengiriman (ship) pesanan dari aplikasi eksternal'],
                        ['POST', '/orders/:id/refresh-tracking', 'orders:write', 'Ambil nomor resi terbaru langsung dari marketplace'],
                        ['POST', '/sync', 'sync:write', 'Picu sinkronisasi pesanan toko (opsional storeId & wait: true)'],
                        ['GET', '/products', 'products:read', 'Daftar Master SKU, stok master, & listing marketplace terkait'],
                        ['PATCH', '/products/:sku/stock', 'stock:write', 'Ubah stok master (mode set/adjust) & push otomatis ke marketplace'],
                      ].map(([method, path, scope, desc]) => (
                        <tr key={`${method}-${path}`}>
                          <td className="px-4 py-2.5 font-mono font-semibold">
                            <span className={`px-1.5 py-0.5 rounded text-[11px] ${
                              method === 'GET'
                                ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                                : method === 'POST'
                                ? 'bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300'
                                : 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                            }`}>
                              {method}
                            </span>
                          </td>
                          <td className="px-4 py-2.5 font-mono">{path}</td>
                          <td className="px-4 py-2.5 font-mono text-gray-500 dark:text-slate-400">{scope}</td>
                          <td className="px-4 py-2.5">{desc}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Analytics metric definitions & TikTok API 202509 transparency */}
              <div className="bg-white dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 p-5 space-y-4">
                <div>
                  <h2 className="text-base font-semibold text-gray-900 dark:text-slate-100">
                    Definisi Metrik Analitik &amp; Keterbatasan TikTok Shop API (202509)
                  </h2>
                  <p className="text-xs text-gray-500 dark:text-slate-400 mt-0.5">
                    Semua nilai uang berformat string 2 desimal (contoh <code className="font-mono">&quot;1250000.00&quot;</code>) dalam mata uang <strong>IDR</strong> (disimpan sebagai <code className="font-mono">DECIMAL(18,2)</code>). Tanggal harian memakai kalender <strong>WIB (UTC+7)</strong>; seluruh timestamp dalam <strong>UTC ISO-8601</strong>. Tidak ada data pribadi pembeli (nama/alamat/telepon) di endpoint analitik.
                  </p>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border border-gray-200 dark:border-slate-700 rounded-lg">
                    <thead className="bg-gray-50 dark:bg-slate-900/50 text-gray-500 dark:text-slate-400 uppercase">
                      <tr>
                        <th className="px-3 py-2">Metrik / Field</th>
                        <th className="px-3 py-2">Definisi &amp; Sumber Resmi</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-200 dark:divide-slate-700 text-gray-700 dark:text-slate-200">
                      <tr>
                        <td className="px-3 py-2 font-mono font-semibold whitespace-nowrap">gmv (source: &quot;analytics&quot;)</td>
                        <td className="px-3 py-2">
                          Dari <code className="font-mono">GET /analytics/202509/shop/performance</code> (<code className="font-mono">sales.gmv.overall.amount</code>): total nilai bayar pesanan pada tanggal WIB tersebut — <strong>SUDAH TERMASUK pesanan yang dibatalkan &amp; direfund</strong> (sesuai definisi resmi TikTok Seller Center). Nilai refund tersedia terpisah di <code className="font-mono">refund_amount</code>.
                        </td>
                      </tr>
                      <tr>
                        <td className="px-3 py-2 font-mono font-semibold whitespace-nowrap">gmv (source: &quot;orders&quot;)</td>
                        <td className="px-3 py-2">
                          Fallback otomatis dari tabel <code className="font-mono">orders</code> OrderPro saat toko TikTok belum memberikan cakupan <code className="font-mono">data.shop_analytics.public.read</code> (atau untuk toko Shopee): <code className="font-mono">sum(price * quantity)</code> dari order terbayar yang <strong>TIDAK</strong> berstatus <code className="font-mono">CANCELLED</code> atau <code className="font-mono">UNPAID</code> (order yang sedang diajukan batal, <code className="font-mono">IN_CANCEL</code>, masih ikut dihitung). <code className="font-mono">price</code> = harga item setelah diskon penjual; ongkir dan voucher platform tidak termasuk. Tanggal mengikuti waktu order dibuat (WIB). Atribusi sumber (<code className="font-mono">gmv_video</code>, <code className="font-mono">gmv_live</code>, <code className="font-mono">gmv_product_card</code>) dan <code className="font-mono">refund_amount</code> bernilai <code className="font-mono">null</code>.
                        </td>
                      </tr>
                      <tr>
                        <td className="px-3 py-2 font-mono font-semibold whitespace-nowrap">gmv_video / gmv_live / gmv_product_card</td>
                        <td className="px-3 py-2">
                          Rincian GMV harian dari <code className="font-mono">sales.gmv.breakdowns[]</code> (<code className="font-mono">VIDEO</code>, <code className="font-mono">LIVE</code>, <code className="font-mono">PRODUCT_CARD</code>) — sama-sama mengikuti definisi GMV TikTok (termasuk order batal/refund).
                        </td>
                      </tr>
                      <tr>
                        <td className="px-3 py-2 font-mono font-semibold whitespace-nowrap">orders / units / buyers</td>
                        <td className="px-3 py-2">
                          Pada <code className="font-mono">shop-daily</code>: <code className="font-mono">orders_count</code> (order terbayar), <code className="font-mono">items_sold</code> (total unit), <code className="font-mono">avg_customers_count</code> (pembeli unik harian pada interval 1D). Pada <code className="font-mono">videos</code> &amp; <code className="font-mono">lives</code>: <code className="font-mono">sku_orders</code> (paid SKU orders), <code className="font-mono">items_sold</code>, <code className="font-mono">avg_customers</code> / <code className="font-mono">customers</code>. Pada <code className="font-mono">videos</code> mode <code className="font-mono">granularity=range</code>, <code className="font-mono">buyers</code> adalah <strong>jumlah pembeli harian yang dijumlahkan</strong> — pembeli yang sama di dua hari berbeda terhitung dua kali.
                        </td>
                      </tr>
                      <tr>
                        <td className="px-3 py-2 font-mono font-semibold whitespace-nowrap">click_through_rate / conversion_rate</td>
                        <td className="px-3 py-2">
                          Rasio desimal mentah sesuai TikTok API (contoh <code className="font-mono">&quot;0.052800&quot;</code> = 5,28%).
                        </td>
                      </tr>
                      <tr>
                        <td className="px-3 py-2 font-mono font-semibold whitespace-nowrap">Jeda &amp; Batas Histori</td>
                        <td className="px-3 py-2">
                          TikTok mengembalikan <code className="font-mono">latest_available_date</code> (tanggal terakhir yang datanya sudah siap); data setelah tanggal itu belum ada. Lama jedanya tidak tertulis di spesifikasi API, jadi sync harian otomatis mengulang 4 hari terakhir untuk menangkap angka yang masih berubah. Backfill awal: 60 hari untuk toko harian &amp; LIVE (batas maksimum satu request), 30 hari untuk video (bisa diubah lewat <code className="font-mono">TIKTOK_ANALYTICS_VIDEO_BACKFILL_DAYS</code>, maks 60).
                        </td>
                      </tr>
                      <tr>
                        <td className="px-3 py-2 font-mono font-semibold whitespace-nowrap">Tidak Tersedia di API TikTok</td>
                        <td className="px-3 py-2">
                          (1) <code className="font-mono">tiktok_account_id</code> (ID user kreator) tidak dikembalikan oleh <code className="font-mono">GetAuthorizedShops</code>, <code className="font-mono">GetShopCreators</code>, maupun endpoint Analytics (yang tersedia: <code className="font-mono">tiktok_username</code>). (2) Endpoint list <code className="font-mono">shop_videos/performance</code> tidak menyertakan <code className="font-mono">product_clicks</code> maupun <code className="font-mono">conversion_rate</code>. (3) Pada <code className="font-mono">shop_lives/performance</code>, metrik interaksi (<code className="font-mono">viewers</code>, <code className="font-mono">views</code>, <code className="font-mono">acu</code>, <code className="font-mono">pcu</code>, <code className="font-mono">likes</code>, <code className="font-mono">comments</code>, <code className="font-mono">shares</code>) hanya dikembalikan TikTok untuk akun <code className="font-mono">OFFICIAL_ACCOUNTS</code> &amp; <code className="font-mono">MARKETING_ACCOUNTS</code> (null untuk affiliate).
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Code snippets */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="bg-white dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-gray-900 dark:text-slate-100">Contoh Request Analitik (Social Command)</h3>
                    <button
                      onClick={() => copyText('curlAnalytics', curlAnalyticsSnippet)}
                      className="inline-flex items-center gap-1 text-xs text-primary-600 dark:text-primary-400 hover:underline"
                    >
                      {copiedKey === 'curlAnalytics' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      Salin
                    </button>
                  </div>
                  <pre className="p-3 rounded-lg bg-slate-900 text-slate-100 text-xs font-mono overflow-x-auto">{curlAnalyticsSnippet}</pre>
                </div>

                <div className="bg-white dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-gray-900 dark:text-slate-100">Contoh Request Pesanan &amp; Meta</h3>
                    <button
                      onClick={() => copyText('curlOrders', curlOrdersSnippet)}
                      className="inline-flex items-center gap-1 text-xs text-primary-600 dark:text-primary-400 hover:underline"
                    >
                      {copiedKey === 'curlOrders' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      Salin
                    </button>
                  </div>
                  <pre className="p-3 rounded-lg bg-slate-900 text-slate-100 text-xs font-mono overflow-x-auto">{curlMetaSnippet}{'\n\n'}{curlOrdersSnippet}</pre>
                </div>

                <div className="bg-white dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 p-4 space-y-3 lg:col-span-2">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-gray-900 dark:text-slate-100">Verifikasi Signature Webhook (HMAC-SHA256)</h3>
                    <button
                      onClick={() => copyText('verifySnippet', verifySnippet)}
                      className="inline-flex items-center gap-1 text-xs text-primary-600 dark:text-primary-400 hover:underline"
                    >
                      {copiedKey === 'verifySnippet' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      Salin
                    </button>
                  </div>
                  <pre className="p-3 rounded-lg bg-slate-900 text-slate-100 text-xs font-mono overflow-x-auto">{verifySnippet}</pre>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* MODAL: CREATE / EDIT API KEY */}
      {keyModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 w-full max-w-xl max-h-[90vh] overflow-y-auto shadow-xl">
            <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200 dark:border-slate-700">
              <h2 className="text-base font-semibold text-gray-900 dark:text-slate-100">
                {editingKey ? `Edit API Key — ${editingKey.name}` : 'Buat API Key Baru'}
              </h2>
              <button onClick={() => setKeyModalOpen(false)} className="text-gray-400 hover:text-gray-600 dark:hover:text-slate-200">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={saveKey} className="p-5 space-y-5">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-slate-200 mb-1">
                  Nama API Key
                </label>
                <input
                  type="text"
                  value={keyName}
                  onChange={(e) => setKeyName(e.target.value)}
                  placeholder="Contoh: JYF Operational App"
                  className="w-full px-3 py-2 text-sm rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-gray-900 dark:text-slate-100"
                  required
                />
              </div>

              {/* Store scoping */}
              <div className="space-y-2">
                <label className="block text-sm font-medium text-gray-700 dark:text-slate-200">
                  Cakupan Toko
                </label>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setKeyAllStores(false)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-lg border ${
                      !keyAllStores
                        ? 'bg-primary-50 border-primary-500 text-primary-700 dark:bg-primary-950/60 dark:text-primary-300'
                        : 'border-gray-300 dark:border-slate-600 text-gray-600 dark:text-slate-300'
                    }`}
                  >
                    Pilih Toko Tertentu (Disarankan)
                  </button>
                  <button
                    type="button"
                    onClick={() => { setKeyAllStores(true); setKeyStoreIds([]) }}
                    className={`px-3 py-1.5 text-xs font-medium rounded-lg border ${
                      keyAllStores
                        ? 'bg-primary-50 border-primary-500 text-primary-700 dark:bg-primary-950/60 dark:text-primary-300'
                        : 'border-gray-300 dark:border-slate-600 text-gray-600 dark:text-slate-300'
                    }`}
                  >
                    Semua Toko
                  </button>
                </div>
                {!keyAllStores && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-40 overflow-y-auto p-2.5 rounded-lg border border-gray-200 dark:border-slate-700 bg-gray-50 dark:bg-slate-900/40">
                    {stores.map((s) => (
                      <label key={s.id} className="flex items-center gap-2 text-xs text-gray-700 dark:text-slate-200 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={keyStoreIds.includes(s.id)}
                          onChange={() => toggleItem(keyStoreIds, s.id, setKeyStoreIds)}
                          className="rounded border-gray-300"
                        />
                        <span className="truncate">{s.name}</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-200 dark:bg-slate-700 text-gray-600 dark:text-slate-300">
                          {s.platform}
                        </span>
                      </label>
                    ))}
                  </div>
                )}
              </div>

              {/* Scopes */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-sm font-medium text-gray-700 dark:text-slate-200">
                    Hak Akses (Scopes)
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => setKeyScopes(['stores:read', 'analytics:read'])}
                      className="text-[11px] px-2 py-0.5 rounded border border-emerald-300 dark:border-emerald-700 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40"
                    >
                      Analitik (Social Command)
                    </button>
                    <button
                      type="button"
                      onClick={() => setKeyScopes(['stores:read', 'orders:read', 'products:read'])}
                      className="text-[11px] px-2 py-0.5 rounded border border-gray-300 dark:border-slate-600 text-gray-600 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-700"
                    >
                      Read-Only
                    </button>
                    <button
                      type="button"
                      onClick={() => setKeyScopes(scopes.map((s) => s.id))}
                      className="text-[11px] px-2 py-0.5 rounded border border-gray-300 dark:border-slate-600 text-gray-600 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-700"
                    >
                      Pilih Semua
                    </button>
                  </div>
                </div>
                <div className="space-y-1.5">
                  {scopes.map((sc) => (
                    <label
                      key={sc.id}
                      className="flex items-start gap-2.5 p-2.5 rounded-lg border border-gray-200 dark:border-slate-700 hover:bg-gray-50 dark:hover:bg-slate-700/40 cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={keyScopes.includes(sc.id)}
                        onChange={() => toggleItem(keyScopes, sc.id, setKeyScopes)}
                        className="mt-0.5 rounded border-gray-300"
                      />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-gray-900 dark:text-slate-100">{sc.label}</span>
                          <code className="text-[11px] font-mono text-gray-500 dark:text-slate-400">{sc.id}</code>
                        </div>
                        <p className="text-xs text-gray-500 dark:text-slate-400">{sc.description}</p>
                      </div>
                    </label>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-slate-200 mb-1">
                  Kedaluwarsa (opsional — kosongkan jika tanpa batas waktu)
                </label>
                <input
                  type="date"
                  value={keyExpiresAt}
                  onChange={(e) => setKeyExpiresAt(e.target.value)}
                  className="px-3 py-2 text-sm rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-gray-900 dark:text-slate-100"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-gray-200 dark:border-slate-700">
                <button
                  type="button"
                  onClick={() => setKeyModalOpen(false)}
                  className="px-4 py-2 text-sm font-medium rounded-lg border border-gray-300 dark:border-slate-600 text-gray-700 dark:text-slate-200"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={savingKey}
                  className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg bg-primary-600 hover:bg-primary-700 text-white disabled:opacity-50"
                >
                  {savingKey && <Loader2 className="w-4 h-4 animate-spin" />}
                  {editingKey ? 'Simpan Perubahan' : 'Buat API Key'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: CREATE / EDIT WEBHOOK */}
      {whModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 w-full max-w-xl max-h-[90vh] overflow-y-auto shadow-xl">
            <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200 dark:border-slate-700">
              <h2 className="text-base font-semibold text-gray-900 dark:text-slate-100">
                {editingWh ? `Edit Webhook — ${editingWh.name}` : 'Tambah Webhook Keluar'}
              </h2>
              <button onClick={() => setWhModalOpen(false)} className="text-gray-400 hover:text-gray-600 dark:hover:text-slate-200">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={saveWh} className="p-5 space-y-5">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-slate-200 mb-1">
                  Nama Webhook
                </label>
                <input
                  type="text"
                  value={whName}
                  onChange={(e) => setWhName(e.target.value)}
                  placeholder="Contoh: JYF Order Receiver"
                  className="w-full px-3 py-2 text-sm rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-gray-900 dark:text-slate-100"
                  required
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-slate-200 mb-1">
                  URL Tujuan (POST)
                </label>
                <input
                  type="url"
                  value={whUrl}
                  onChange={(e) => setWhUrl(e.target.value)}
                  placeholder="https://jyf.domain.com/api/integrations/orderpro/webhook"
                  className="w-full px-3 py-2 text-sm font-mono rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-gray-900 dark:text-slate-100"
                  required
                />
              </div>

              {/* Store scoping */}
              <div className="space-y-2">
                <label className="block text-sm font-medium text-gray-700 dark:text-slate-200">
                  Kirim Event dari Toko
                </label>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setWhAllStores(false)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-lg border ${
                      !whAllStores
                        ? 'bg-primary-50 border-primary-500 text-primary-700 dark:bg-primary-950/60 dark:text-primary-300'
                        : 'border-gray-300 dark:border-slate-600 text-gray-600 dark:text-slate-300'
                    }`}
                  >
                    Pilih Toko Tertentu (Disarankan)
                  </button>
                  <button
                    type="button"
                    onClick={() => { setWhAllStores(true); setWhStoreIds([]) }}
                    className={`px-3 py-1.5 text-xs font-medium rounded-lg border ${
                      whAllStores
                        ? 'bg-primary-50 border-primary-500 text-primary-700 dark:bg-primary-950/60 dark:text-primary-300'
                        : 'border-gray-300 dark:border-slate-600 text-gray-600 dark:text-slate-300'
                    }`}
                  >
                    Semua Toko
                  </button>
                </div>
                {!whAllStores && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-40 overflow-y-auto p-2.5 rounded-lg border border-gray-200 dark:border-slate-700 bg-gray-50 dark:bg-slate-900/40">
                    {stores.map((s) => (
                      <label key={s.id} className="flex items-center gap-2 text-xs text-gray-700 dark:text-slate-200 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={whStoreIds.includes(s.id)}
                          onChange={() => toggleItem(whStoreIds, s.id, setWhStoreIds)}
                          className="rounded border-gray-300"
                        />
                        <span className="truncate">{s.name}</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-200 dark:bg-slate-700 text-gray-600 dark:text-slate-300">
                          {s.platform}
                        </span>
                      </label>
                    ))}
                  </div>
                )}
              </div>

              {/* Events */}
              <div className="space-y-2">
                <label className="block text-sm font-medium text-gray-700 dark:text-slate-200">
                  Event yang Dikirim
                </label>
                <div className="space-y-1.5">
                  {events.map((ev) => (
                    <label
                      key={ev.id}
                      className="flex items-start gap-2.5 p-2.5 rounded-lg border border-gray-200 dark:border-slate-700 hover:bg-gray-50 dark:hover:bg-slate-700/40 cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={whEvents.includes(ev.id)}
                        onChange={() => toggleItem(whEvents, ev.id, setWhEvents)}
                        className="mt-0.5 rounded border-gray-300"
                      />
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-gray-900 dark:text-slate-100">{ev.label}</span>
                          <code className="text-[11px] font-mono text-gray-500 dark:text-slate-400">{ev.id}</code>
                        </div>
                        <p className="text-xs text-gray-500 dark:text-slate-400">{ev.description}</p>
                      </div>
                    </label>
                  ))}
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-gray-200 dark:border-slate-700">
                <button
                  type="button"
                  onClick={() => setWhModalOpen(false)}
                  className="px-4 py-2 text-sm font-medium rounded-lg border border-gray-300 dark:border-slate-600 text-gray-700 dark:text-slate-200"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={savingWh}
                  className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg bg-primary-600 hover:bg-primary-700 text-white disabled:opacity-50"
                >
                  {savingWh && <Loader2 className="w-4 h-4 animate-spin" />}
                  {editingWh ? 'Simpan Perubahan' : 'Simpan & Generate Secret'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: DELIVERY LOGS */}
      {logModalWh && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 w-full max-w-3xl max-h-[85vh] flex flex-col shadow-xl">
            <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200 dark:border-slate-700">
              <div>
                <h2 className="text-base font-semibold text-gray-900 dark:text-slate-100">
                  Riwayat Pengiriman — {logModalWh.name}
                </h2>
                <p className="text-xs font-mono text-gray-500 dark:text-slate-400">{logModalWh.url}</p>
              </div>
              <button onClick={() => setLogModalWh(null)} className="text-gray-400 hover:text-gray-600 dark:hover:text-slate-200">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-4 overflow-y-auto flex-1">
              {loadingLogs ? (
                <div className="py-12 flex items-center justify-center gap-2 text-sm text-gray-500">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Memuat riwayat...
                </div>
              ) : deliveries.length === 0 ? (
                <p className="py-12 text-center text-sm text-gray-500 dark:text-slate-400">
                  Belum ada riwayat pengiriman untuk webhook ini.
                </p>
              ) : (
                <div className="divide-y divide-gray-200 dark:divide-slate-700">
                  {deliveries.map((d) => (
                    <div key={d.id} className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className={`px-2 py-0.5 rounded-full font-semibold ${
                            d.status === 'SUCCESS'
                              ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                              : d.status === 'FAILED'
                              ? 'bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300'
                              : 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                          }`}>
                            {d.status}{d.httpStatus ? ` (${d.httpStatus})` : ''}
                          </span>
                          <code className="font-mono text-purple-700 dark:text-purple-300">{d.event}</code>
                          {d.orderId && <span className="font-mono text-gray-600 dark:text-slate-300">#{d.orderId}</span>}
                          <span className="text-gray-400">· {d.attempts}× percobaan · {formatDateTime(d.createdAt)}</span>
                        </div>
                        {d.error && (
                          <p className="text-red-600 dark:text-red-400 break-all">{d.error}</p>
                        )}
                        {!d.error && d.responseBody && (
                          <p className="text-gray-500 dark:text-slate-400 font-mono truncate max-w-xl">{d.responseBody}</p>
                        )}
                      </div>
                      <button
                        onClick={() => retryDelivery(d.id)}
                        disabled={retryingId === d.id}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-gray-300 dark:border-slate-600 text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700 shrink-0 disabled:opacity-50"
                      >
                        {retryingId === d.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                        Kirim Ulang
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

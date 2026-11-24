'use client'

import { useCallback, useEffect, useState } from 'react'
import api from '@/lib/api'
import { downloadFile, readFileError } from '@/lib/download'
import Pagination from '@/components/Pagination'
import HelpTip, { HelpTipFor, Labelled } from '@/components/HelpTip'
import FilterField from '@/components/FilterField'
import CopyProductModal, { type CopyResult } from '@/components/products/CopyProductModal'
import DraftsTab from '@/components/products/DraftsTab'
import ImportMasterModal from '@/components/products/ImportMasterModal'
import {
  Package,
  RefreshCw,
  Loader2,
  Search,
  AlertTriangle,
  Link2Off,
  Link2,
  Wand2,
  X,
  Copy,
  FileSpreadsheet,
  Download,
} from 'lucide-react'

interface Listing {
  id: string
  platform: string
  itemId: string
  modelId: string
  sku: string | null
  name: string
  itemName?: string | null
  status: string
  price: number | null
  stock: number | null
  weightGram?: number | null
  imageUrl: string | null
  lastSyncedAt: string | null
  store: { id: string; name: string; platform: string }
  product: { id: string; masterSku: string; name: string; stock: number } | null
}

interface LastPull {
  at: string
  stores: number
  listings: number
  failed: number
  errors: string[]
}

interface StockSync {
  at: string
  stores: number
  checked: number
  updated: number
  failed: number
  errors: string[]
}

interface Summary {
  listings: number
  unmapped: number
  mapped: number
  masters: number
  lastSyncedAt: string | null
  lastPull: LastPull | null
  lastStockSync: StockSync | null
}

interface Master {
  id: string
  masterSku: string
  name: string
  stock: number
  isActive: boolean
  _count?: { listings: number }
}

interface StoreOption {
  id: string
  name: string
}

/** One variation row on the "Jadikan Master" form. */
interface DraftVariant {
  listingId: string
  variantName: string | null
  sku: string | null
  masterSku: string
  stock: number | null
  mappedTo: string | null
  existingMaster: string | null
}

/** One Shopee item on the form — becomes one parent Master Produk. */
interface DraftItem {
  storeId: string
  storeName: string
  itemId: string
  name: string
  imageUrl: string | null
  variants: DraftVariant[]
  /** Variations on one SKU share one master — set by the operator, never by default. */
  shareSku?: boolean
}

interface ItemResult {
  name: string
  ok: boolean
  errors?: string[]
  created?: number
  bound?: number
  skipped?: number
  shared?: number
  unreadStock?: number
}

const skuKey = (sku: string | null) => (sku ?? '').trim().toLowerCase()

/**
 * Variations of one item that sit on the same Master SKU, among those that still
 * need a master. Only groups of two or more — the ones the server would refuse
 * unless the operator says the stock is shared.
 */
const skuGroups = (item: DraftItem): DraftVariant[][] => {
  const groups = new Map<string, DraftVariant[]>()
  for (const v of item.variants) {
    const key = skuKey(v.masterSku)
    if (v.mappedTo || !key) continue
    groups.set(key, [...(groups.get(key) ?? []), v])
  }
  return [...groups.values()].filter((g) => g.length > 1)
}

/**
 * What the new masters start with, by the same rule as the server: a variation's
 * own stock, or — for variations sharing a SKU — the smallest of them.
 */
const startingStock = (item: DraftItem): number => {
  const open = item.variants.filter((v) => !v.mappedTo)
  if (!item.shareSku) return open.reduce((n, v) => n + (v.stock ?? 0), 0)
  const bySku = new Map<string, number[]>()
  for (const v of open) {
    const key = skuKey(v.masterSku) || v.listingId
    bySku.set(key, [...(bySku.get(key) ?? []), ...(v.stock === null ? [] : [v.stock])])
  }
  let total = 0
  bySku.forEach((stocks) => { total += stocks.length > 0 ? Math.min(...stocks) : 0 })
  return total
}

const sameSku = (a: string | null, b: string | null) =>
  (a ?? '').trim().toLowerCase() !== '' && (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase()

const statusLabels: Record<string, string> = {
  NORMAL: 'Aktif',
  UNLIST: 'Diarsipkan',
  BANNED: 'Diblokir',
  DELETED: 'Dihapus',
}

const statusClass: Record<string, string> = {
  NORMAL: 'bg-green-100 text-green-700 dark:bg-green-950/60 dark:text-green-300',
  UNLIST: 'bg-gray-100 text-gray-600 dark:bg-slate-700 dark:text-slate-300',
  BANNED: 'bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300',
  DELETED: 'bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300',
}

const rupiah = (n: number | null) =>
  n === null ? '—' : `Rp ${n.toLocaleString('id-ID')}`

const formatWeight = (gram: number | null | undefined) =>
  gram === null || gram === undefined ? '—' : `${gram.toLocaleString('id-ID')} gr`

function relativeTime(iso: string): string {
  const seconds = Math.floor((Date.now() - new Date(iso).getTime()) / 1000)
  if (seconds < 60) return 'baru saja'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} menit lalu`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} jam lalu`
  return `${Math.floor(hours / 24)} hari lalu`
}

export default function ProductsPage() {
  const [listings, setListings] = useState<Listing[]>([])
  const [summary, setSummary] = useState<Summary | null>(null)
  const [stores, setStores] = useState<StoreOption[]>([])
  const [loading, setLoading] = useState(true)
  const [syncing, setSyncing] = useState(false)
  const [syncingStock, setSyncingStock] = useState(false)

  // Selection lives per page on purpose. Carrying it across pagination means an
  // operator can act on rows that scrolled out of sight minutes ago, which is
  // exactly how a bulk mapping goes wrong without anyone noticing.
  const [selected, setSelected] = useState<string[]>([])
  const [modal, setModal] = useState<null | 'create' | 'map'>(null)
  const [busy, setBusy] = useState(false)

  const [draft, setDraft] = useState<DraftItem[]>([])
  // Keyed by storeId:itemId, so a failed item keeps its reason beside it while
  // the ones that saved drop off the form.
  const [draftErrors, setDraftErrors] = useState<Record<string, string[]>>({})

  const [masterQuery, setMasterQuery] = useState('')
  const [masterResults, setMasterResults] = useState<Master[]>([])
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  const [page, setPage] = useState(1)
  const [limit, setLimit] = useState(20)
  const [totalPages, setTotalPages] = useState(1)
  const [total, setTotal] = useState(0)
  const [search, setSearch] = useState('')
  const [searchInput, setSearchInput] = useState('')
  const [storeId, setStoreId] = useState('')
  const [status, setStatus] = useState('')
  const [mapped, setMapped] = useState('')

  const [summaryError, setSummaryError] = useState<string | null>(null)

  // Aktif | Draf, as Komplace's Produk Saya. Kept in the URL so Edit Produk can
  // send the operator back to the tab they came from.
  const [tab, setTab] = useState<'active' | 'drafts'>('active')
  const [draftCount, setDraftCount] = useState<number | null>(null)
  const [copyOpen, setCopyOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [exporting, setExporting] = useState(false)

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('tab') === 'drafts') setTab('drafts')
  }, [])

  const switchTab = (next: 'active' | 'drafts') => {
    setTab(next)
    const url = new URL(window.location.href)
    if (next === 'drafts') url.searchParams.set('tab', 'drafts')
    else url.searchParams.delete('tab')
    window.history.replaceState(null, '', url.toString())
  }

  const fetchDraftCount = useCallback(async () => {
    try {
      const res = await api.get<any>('/products/drafts/summary', { params: storeId ? { storeId } : {} })
      setDraftCount(res.data?.open ?? 0)
    } catch {
      setDraftCount(null)
    }
  }, [storeId])

  useEffect(() => { fetchDraftCount() }, [fetchDraftCount])

  const fetchSummary = useCallback(async () => {
    try {
      const res = await api.get<any>('/products/summary')
      // The axios interceptor in lib/api already unwraps { success, data } — reading
      // .data.data again lands on undefined, which showed a full catalogue as 0.
      setSummary(res.data ?? null)
      setSummaryError(null)
    } catch (err: any) {
      // Swallowing this is what made an empty page unreadable: with no summary
      // the stat cards and the "catalogue is empty" note both vanish, leaving a
      // blank table that looks like a successful pull of nothing.
      setSummary(null)
      setSummaryError(err?.response?.data?.error || err?.message || 'Ringkasan produk tidak bisa dimuat')
    }
  }, [])

  const fetchListings = useCallback(async () => {
    setLoading(true)
    try {
      const params: Record<string, string | number> = { page, limit }
      if (search) params.search = search
      if (storeId) params.storeId = storeId
      if (status) params.status = status
      if (mapped) params.mapped = mapped

      const res = await api.get<any>('/products/listings', { params })
      const data = res.data
      setListings(data?.listings ?? [])
      setTotalPages(data?.totalPages ?? 1)
      setTotal(data?.total ?? 0)
    } catch (err) {
      console.error('Failed to fetch listings', err)
      setListings([])
    } finally {
      setLoading(false)
    }
  }, [page, limit, search, storeId, status, mapped])

  useEffect(() => {
    api.get<any>('/stores')
      .then((res) => {
        const raw = Array.isArray(res.data) ? res.data : (res.data?.data ?? [])
        setStores(raw.map((s: any) => ({ id: s.id, name: s.name })))
      })
      .catch(() => setStores([]))
    fetchSummary()
  }, [fetchSummary])

  useEffect(() => { fetchListings() }, [fetchListings])

  // Any filter change invalidates the current page number — page 7 of an
  // unfiltered catalogue is usually past the end of a filtered one, which shows
  // an empty table that reads as "no results".
  useEffect(() => { setPage(1) }, [limit, search, storeId, status, mapped])

  // Whatever was ticked belonged to the rows that were on screen; those rows are
  // gone now.
  useEffect(() => { setSelected([]) }, [page, limit, search, storeId, status, mapped])

  const handleSync = async () => {
    setSyncing(true)
    setMessage(null)
    try {
      await api.post('/products/sync', storeId ? { storeId } : {})
      setMessage({
        type: 'success',
        text: 'Penarikan katalog dimulai. Ini bisa makan beberapa menit untuk toko besar — angka di atas akan bertambah sendiri.',
      })

      // The pull answers before it finishes, so the only honest progress signal
      // is the count climbing. Poll for a while, then leave it be.
      const until = Date.now() + 180_000
      while (Date.now() < until) {
        await new Promise((r) => setTimeout(r, 5_000))
        await fetchSummary()
        await fetchListings()
      }
    } catch (err: any) {
      setMessage({
        type: 'error',
        text: err?.response?.data?.error || 'Gagal memulai penarikan katalog',
      })
    } finally {
      setSyncing(false)
    }
  }

  // Deliberately not merged with handleSync. They differ in what they cost and
  // in what they can fix: this one re-reads listings we already hold, so it can
  // correct a stale number but can never find a product that was added since the
  // last catalogue pull.
  const handleSyncStock = async () => {
    setSyncingStock(true)
    setMessage(null)
    try {
      await api.post('/products/sync-stock', storeId ? { storeId } : {})
      setMessage({
        type: 'success',
        text: 'Penyegaran stok dimulai. Angka di kolom Stok akan berubah sendiri begitu Shopee menjawab.',
      })

      // Same polling shape as the catalogue pull, and shorter: this reads fewer
      // endpoints, so it has no business holding the button for three minutes.
      const until = Date.now() + 90_000
      while (Date.now() < until) {
        await new Promise((r) => setTimeout(r, 5_000))
        await fetchSummary()
        await fetchListings()
      }
    } catch (err: any) {
      setMessage({
        type: 'error',
        text: err?.response?.data?.error || 'Gagal memulai penyegaran stok',
      })
    } finally {
      setSyncingStock(false)
    }
  }

  const selectedListings = listings.filter((l) => selected.includes(l.id))
  const selectedItems = new Set(selectedListings.map((l) => `${l.store?.id}:${l.itemId}`))
  const copyTarget = selectedItems.size === 1 && selectedListings.length === selected.length
    ? selectedListings[0]
    : null

  const handleCopied = async (result: CopyResult) => {
    setCopyOpen(false)
    setSelected([])
    const names = result.drafts.map((d) => d.targetStoreName).filter(Boolean).join(', ')
    const dup = result.duplicates.length > 0
      ? ` Catatan: produk ini sudah punya draf yang belum terbit di ${[...new Set(result.duplicates.map((d) => d.targetStoreName))].join(', ')}.`
      : ''
    setMessage({ type: 'success', text: `${result.drafts.length} draf dibuat di ${names}. Buka tab Draf untuk mengedit dan Publish.${dup}` })
    await fetchDraftCount()
  }

  const toggleRow = (id: string) =>
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))

  const allOnPageSelected = listings.length > 0 && listings.every((l) => selected.includes(l.id))

  const toggleAllOnPage = () =>
    setSelected((prev) =>
      allOnPageSelected
        ? prev.filter((id) => !listings.some((l) => l.id === id))
        : [...new Set([...prev, ...listings.map((l) => l.id)])]
    )

  const afterMappingChange = async (text: string) => {
    setMessage({ type: 'success', text })
    setSelected([])
    setModal(null)
    await Promise.all([fetchSummary(), fetchListings()])
  }

  /**
   * Open "Jadikan Master" for every item the selection touches.
   *
   * Works per item, like Komplace: ticking one colour of Belva Vest brings all
   * five onto the form, each with its own Master SKU pre-filled from the seller
   * SKU and its starting stock taken from the listing.
   */
  const openCreateMaster = async () => {
    setBusy(true)
    setMessage(null)
    try {
      const res = await api.post<any>('/products/masters/draft', { listingIds: selected })
      setDraft(res.data?.items ?? [])
      setDraftErrors({})
      setModal('create')
    } catch (err: any) {
      setMessage({ type: 'error', text: err?.response?.data?.error || 'Gagal menyiapkan form master produk' })
    } finally {
      setBusy(false)
    }
  }

  const draftKey = (item: DraftItem) => `${item.storeId}:${item.itemId}`

  const updateDraftName = (key: string, name: string) =>
    setDraft((prev) => prev.map((it) => (draftKey(it) === key ? { ...it, name } : it)))

  /** Drop one product from the form — the "×" on its card. Its listings stay as they are. */
  const removeDraftItem = (key: string) => {
    const left = draft.filter((it) => draftKey(it) !== key)
    setDraft(left)
    if (left.length === 0) setModal(null)
    setDraftErrors((prev) => {
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  /** Flip "stok dipakai bersama" for one product. Any earlier refusal was about the old setting. */
  const setShareSku = (key: string, shareSku: boolean) => {
    setDraft((prev) => prev.map((it) => (draftKey(it) === key ? { ...it, shareSku } : it)))
    setDraftErrors((prev) => {
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  const updateDraftSku = (key: string, listingId: string, masterSku: string) =>
    setDraft((prev) => prev.map((it) => draftKey(it) !== key ? it : {
      ...it,
      variants: it.variants.map((v) => (v.listingId === listingId ? { ...v, masterSku } : v)),
    }))

  const handleCreateMaster = async () => {
    setBusy(true)
    try {
      const sent = draft
      const res = await api.post<any>('/products/masters/from-items', {
        items: sent.map((it) => ({
          name: it.name,
          shareSku: it.shareSku === true,
          // A listing already bound elsewhere is shown for context but not sent
          // to be re-pointed; the server would skip it anyway.
          variants: it.variants.filter((v) => !v.mappedTo).map((v) => ({
            listingId: v.listingId,
            masterSku: v.masterSku,
          })),
        })),
      })

      const results: ItemResult[] = res.data?.results ?? []
      const succeeded = res.data?.succeeded ?? 0
      const failed = res.data?.failed ?? 0
      const unread = results.reduce((n, r) => n + (r.unreadStock ?? 0), 0)
      const sharedCount = results.reduce((n, r) => n + (r.shared ?? 0), 0)

      const summaryText =
        `Berhasil: ${succeeded} produk, Gagal: ${failed} produk` +
        (sharedCount > 0 ? ` — ${sharedCount} varian berbagi stok dengan varian lain` : '') +
        (unread > 0 ? ` — ${unread} varian stoknya tidak terbaca dari Shopee dan diisi 0, cek di Daftar Stok` : '')

      if (failed === 0) {
        await afterMappingChange(summaryText)
        return
      }

      // Results come back in the order items were sent.
      const errors: Record<string, string[]> = {}
      sent.forEach((it, i) => {
        if (results[i] && !results[i].ok) errors[draftKey(it)] = results[i].errors ?? []
      })
      setDraft(sent.filter((it) => errors[draftKey(it)]))
      setDraftErrors(errors)
      setMessage({ type: 'error', text: summaryText })
      if (succeeded > 0) await Promise.all([fetchSummary(), fetchListings()])
    } catch (err: any) {
      setMessage({ type: 'error', text: err?.response?.data?.error || 'Gagal membuat master produk' })
    } finally {
      setBusy(false)
    }
  }

  const searchMasters = useCallback(async (q: string) => {
    try {
      const res = await api.get<any>('/products/masters', { params: { search: q, limit: 20 } })
      setMasterResults(res.data?.masters ?? [])
    } catch {
      setMasterResults([])
    }
  }, [])

  const openMapExisting = () => {
    setMasterQuery('')
    setModal('map')
    searchMasters('')
  }

  const handleMapExisting = async (master: Master) => {
    setBusy(true)
    try {
      const res = await api.post<any>('/products/listings/map', {
        listingIds: selected,
        productId: master.id,
      })
      await afterMappingChange(`${res.data?.mapped ?? 0} listing dipetakan ke "${master.masterSku}"`)
    } catch (err: any) {
      setMessage({ type: 'error', text: err?.response?.data?.error || 'Gagal memetakan listing' })
    } finally {
      setBusy(false)
    }
  }

  const handleUnmap = async () => {
    setBusy(true)
    try {
      const res = await api.post<any>('/products/listings/unmap', { listingIds: selected })
      await afterMappingChange(`${res.data?.unmapped ?? 0} listing dilepas dari masternya`)
    } catch (err: any) {
      setMessage({ type: 'error', text: err?.response?.data?.error || 'Gagal melepas pemetaan' })
    } finally {
      setBusy(false)
    }
  }

  /**
   * Bind every unmapped listing whose SKU already equals a master's SKU.
   *
   * Counts first and asks, because this is the one action here that touches rows
   * the operator never selected and cannot see.
   */
  const handleAutomap = async () => {
    setBusy(true)
    setMessage(null)
    try {
      const dry = await api.post<any>('/products/masters/automap', { dryRun: true })
      const matched = dry.data?.matched ?? 0
      if (matched === 0) {
        setMessage({
          type: 'success',
          text: 'Tidak ada listing yang SKU-nya sama persis dengan master mana pun. Buat masternya dulu lewat "Jadikan Master".',
        })
        return
      }
      if (!window.confirm(`${matched.toLocaleString('id-ID')} listing punya SKU yang sama persis dengan master yang sudah ada. Petakan semuanya sekarang?`)) {
        return
      }

      const res = await api.post<any>('/products/masters/automap', {})
      await afterMappingChange(
        `${(res.data?.mapped ?? 0).toLocaleString('id-ID')} listing dipetakan otomatis ke ${res.data?.masters ?? 0} master`
      )
    } catch (err: any) {
      setMessage({ type: 'error', text: err?.response?.data?.error || 'Gagal memetakan otomatis' })
    } finally {
      setBusy(false)
    }
  }

  const handleExportListings = async () => {
    setExporting(true)
    setMessage(null)
    try {
      const params: Record<string, string> = {}
      if (storeId) params.storeId = storeId
      if (status) params.status = status
      if (mapped) params.mapped = mapped
      if (search) params.search = search
      await downloadFile('/products/listings/export', params, 'produk-listing.xlsx')
    } catch (err) {
      setMessage({ type: 'error', text: await readFileError(err, 'Gagal mengunduh file produk') })
    } finally {
      setExporting(false)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-slate-100 flex items-center gap-2">
            Produk
            <HelpTip term="product.concepts" />
          </h1>
          <p className="text-sm text-gray-500 dark:text-slate-400">
            Katalog dari semua toko yang tersambung
          </p>
          {summary?.lastSyncedAt && (
            <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
              Katalog terakhir ditarik {relativeTime(summary.lastSyncedAt)}
            </p>
          )}
          {/* How many rows actually moved, not just that something ran — a
              refresh that changed nothing and a refresh that never reached
              Shopee look identical without it. */}
          {summary?.lastStockSync && summary.lastStockSync.errors.length === 0 && (
            <p className="text-xs text-gray-500 dark:text-slate-400">
              Stok disegarkan {relativeTime(summary.lastStockSync.at)} —{' '}
              {summary.lastStockSync.updated.toLocaleString('id-ID')} dari{' '}
              {summary.lastStockSync.checked.toLocaleString('id-ID')} listing berubah
            </p>
          )}
        </div>
        {/* Stock first, and primary, because it is the one an operator presses
            daily. Pulling the catalogue is for when the shop gains a product —
            rare, and many times the work. */}
        <div className="flex flex-wrap gap-2 self-start">
          <div className="flex items-center gap-1.5">
            <button
              onClick={handleSyncStock}
              disabled={syncing || syncingStock}
              className="btn-primary flex items-center gap-2"
            >
              {syncingStock ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
              <span>{storeId ? 'Sinkron Stok Toko Ini' : 'Sinkron Stok'}</span>
            </button>
            <HelpTip term="btn.syncStock" />
          </div>
          <div className="flex items-center gap-1.5">
            <button
              onClick={handleSync}
              disabled={syncing || syncingStock}
              className="btn-secondary flex items-center gap-2"
            >
              {syncing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Package className="w-4 h-4" />}
              <span>{storeId ? 'Tarik Katalog Toko Ini' : 'Tarik Katalog'}</span>
            </button>
            <HelpTip term="btn.pullCatalog" />
          </div>
        </div>
      </div>

      {message && (
        <div className={`rounded-lg border px-4 py-3 text-sm ${
          message.type === 'success'
            ? 'border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-900/20 text-blue-800 dark:text-blue-200'
            : 'border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 text-red-800 dark:text-red-200'
        }`}>
          {message.text}
        </div>
      )}

      {summaryError && (
        <div className="rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-900/20 px-4 py-3 text-sm text-red-800 dark:text-red-200 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          <p><span className="font-semibold">Ringkasan produk gagal dimuat.</span> {summaryError}</p>
        </div>
      )}

      {/* Why the last pull ended the way it did. An empty catalogue has two very
          different causes — Shopee refused us, or the shop really is empty —
          and only this tells them apart. */}
      {summary?.lastPull && summary.lastPull.errors.length > 0 && (
        <div className="rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-900/20 px-4 py-3 text-sm text-red-800 dark:text-red-200">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
            <div className="space-y-1">
              <p className="font-semibold">
                Penarikan katalog terakhir gagal
                {summary.lastPull.failed > 0 && ` untuk ${summary.lastPull.failed} toko`}.
              </p>
              {summary.lastPull.errors.map((e, i) => (
                <p key={i} className="text-xs break-words [overflow-wrap:anywhere]">{e}</p>
              ))}
              <p className="text-xs opacity-80">
                Kalau pesannya menyebut izin atau <span className="font-mono">no permission</span>,
                artinya aplikasi ini belum punya izin Product di Shopee Partner Console — itu
                pengajuan terpisah, bukan masalah kode.
              </p>
            </div>
          </div>
        </div>
      )}

{summary?.lastStockSync && summary.lastStockSync.errors.length > 0 && (
        <div className="rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 px-4 py-3 text-sm text-amber-900 dark:text-amber-200">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
            <div className="space-y-1">
              <p className="font-semibold">
                Penyegaran stok terakhir tidak lengkap
                {summary.lastStockSync.failed > 0 && ` untuk ${summary.lastStockSync.failed} toko`}.
              </p>
              {summary.lastStockSync.errors.map((e, i) => (
                <p key={i} className="text-xs break-words [overflow-wrap:anywhere]">{e}</p>
              ))}
              <p className="text-xs opacity-80">
                Angka stok yang tidak terbaca dibiarkan seperti apa adanya — tidak ditulis nol.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Empty catalogue is the expected first state, not an error — say so
          rather than showing a bare table with nothing in it. */}
      {!loading && summary?.listings === 0 && (
        <div className="card p-6 text-center space-y-2">
          <Package className="w-8 h-8 mx-auto text-gray-400 dark:text-slate-500" />
          <p className="font-medium text-gray-900 dark:text-slate-100">Katalog masih kosong</p>
          <p className="text-sm text-gray-500 dark:text-slate-400">
            Tekan &ldquo;Tarik Katalog&rdquo; untuk mengambil produk dari Shopee. Ini hanya membaca —
            tidak ada perubahan yang dikirim ke marketplace.
          </p>
        </div>
      )}

      {summary && summary.listings > 0 && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="card p-4">
            <div className="text-xs text-gray-500 dark:text-slate-400">
              <Labelled term="product.total">Total Listing</Labelled>
            </div>
            <p className="text-2xl font-bold text-gray-900 dark:text-slate-100">{summary.listings.toLocaleString('id-ID')}</p>
          </div>
          <div className="card p-4">
            <div className="text-xs text-gray-500 dark:text-slate-400">
              <Labelled term="product.mapped">Sudah Punya Master</Labelled>
            </div>
            <p className="text-2xl font-bold text-gray-900 dark:text-slate-100">{summary.mapped.toLocaleString('id-ID')}</p>
          </div>
          <div className="card p-4">
            <div className="text-xs text-gray-500 dark:text-slate-400">
              <Labelled term="product.unmapped">Belum Dipetakan</Labelled>
            </div>
            <p className="text-2xl font-bold text-amber-600 dark:text-amber-400">{summary.unmapped.toLocaleString('id-ID')}</p>
          </div>
          <div className="card p-4">
            <div className="text-xs text-gray-500 dark:text-slate-400">
              <Labelled term="product.masters">Master Produk</Labelled>
            </div>
            <p className="text-2xl font-bold text-gray-900 dark:text-slate-100">{summary.masters.toLocaleString('id-ID')}</p>
          </div>
        </div>
      )}

      <div className="card p-4 space-y-3">
        <div className="flex gap-2">
          <div className="relative flex-1">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') setSearch(searchInput) }}
              placeholder="Cari nama produk atau SKU..."
              className="input pl-9 pr-9 w-full"
            />
            <span className="absolute right-2.5 top-1/2 -translate-y-1/2 flex">
              <HelpTip term="filter.productSearch" />
            </span>
          </div>
          <button onClick={() => setSearch(searchInput)} className="btn-secondary flex items-center gap-2 px-3 sm:px-4" aria-label="Cari">
            <Search className="w-4 h-4" />
            <span className="hidden sm:inline">Cari</span>
          </button>
        </div>

        <div className="grid grid-cols-2 sm:flex sm:flex-wrap gap-2">
          <FilterField label="Toko" term="filter.store" className="col-span-2 sm:col-span-1">
            <select value={storeId} onChange={(e) => setStoreId(e.target.value)} className="input w-full">
              <option value="">Semua Toko</option>
              {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </FilterField>
          {tab === 'active' && <>
          <FilterField label="Status listing" term="filter.listingStatus">
            <select value={status} onChange={(e) => setStatus(e.target.value)} className="input w-full">
              <option value="">Semua Status</option>
              <option value="NORMAL">Aktif</option>
              <option value="UNLIST">Diarsipkan</option>
            </select>
          </FilterField>
          <FilterField label="Pemetaan" term="filter.mapped">
            <select value={mapped} onChange={(e) => setMapped(e.target.value)} className="input w-full">
              <option value="">Semua Pemetaan</option>
              <option value="no">Belum punya master</option>
              <option value="yes">Sudah punya master</option>
            </select>
          </FilterField>
          </>}
        </div>
      </div>

      <div className="flex gap-1 border-b border-gray-200 dark:border-slate-700">
        {([['active', 'Aktif', 'tab.productsActive'], ['drafts', `Draf${draftCount !== null ? ` (${draftCount})` : ''}`, 'tab.productsDrafts']] as const).map(([key, label, term]) => (
          <div key={key} className="flex items-center -mb-px">
            <button
              onClick={() => switchTab(key)}
              className={`pl-4 pr-1.5 py-2 text-sm font-medium border-b-2 ${
                tab === key
                  ? 'border-primary-600 text-primary-700 dark:text-primary-300'
                  : 'border-transparent text-gray-500 dark:text-slate-400 hover:text-gray-700 dark:hover:text-slate-200'
              }`}
            >
              {label}
            </button>
            <HelpTip term={term} className="mr-2" />
          </div>
        ))}
      </div>

      {tab === 'drafts' && (
        <DraftsTab storeId={storeId} search={search} onChanged={fetchDraftCount} />
      )}

      {tab === 'active' && selected.length > 0 && (
        <div className="card p-3 flex flex-wrap items-center gap-2 border-blue-300 dark:border-blue-800 bg-blue-50 dark:bg-blue-900/20">
          <span className="text-sm font-medium text-blue-900 dark:text-blue-200 mr-1">
            {selected.length} listing dipilih
          </span>
          <div className="flex items-center gap-1">
            <button onClick={openCreateMaster} disabled={busy} className="btn-primary flex items-center gap-2">
              <Package className="w-4 h-4" />
              <span>Jadikan Master</span>
            </button>
            <HelpTip term="btn.makeMaster" />
          </div>
          <div className="flex items-center gap-1">
            <button onClick={openMapExisting} disabled={busy} className="btn-secondary flex items-center gap-2">
              <Link2 className="w-4 h-4" />
              <span>Petakan ke Master</span>
            </button>
            <HelpTip term="btn.mapExisting" />
          </div>
          <div className="flex items-center gap-1">
            <button onClick={handleUnmap} disabled={busy} className="btn-secondary flex items-center gap-2">
              <Link2Off className="w-4 h-4" />
              <span>Lepas Pemetaan</span>
            </button>
            <HelpTip term="btn.unmap" />
          </div>
          <div className="flex items-center gap-1">
            <button
              onClick={() => setCopyOpen(true)}
              disabled={busy || !copyTarget}
              title={copyTarget ? undefined : 'Salin Produk hanya untuk varian dari satu produk'}
              className="btn-secondary flex items-center gap-2"
            >
              <Copy className="w-4 h-4" />
              <span>Salin Produk</span>
            </button>
            <HelpTip term="btn.copyProduct" />
          </div>
          <button onClick={() => setSelected([])} className="text-sm text-blue-800 dark:text-blue-300 underline ml-auto">
            Batal pilih
          </button>
        </div>
      )}

      {tab === 'active' && <div className="card overflow-hidden">
        <Pagination
          page={page}
          totalPages={totalPages}
          total={total}
          limit={limit}
          loading={loading}
          unit="listing"
          onPageChange={setPage}
          onLimitChange={(n) => { setLimit(n); setPage(1) }}
        >
          <div className="flex items-center gap-1.5">
            <button onClick={handleAutomap} disabled={busy} className="btn-secondary flex items-center gap-2 text-sm">
              <Wand2 className="w-4 h-4" />
              <span>Petakan Otomatis dari SKU</span>
            </button>
            <HelpTip term="btn.automap" />
          </div>
          <div className="flex items-center gap-1.5">
            <button onClick={() => setImportOpen(true)} disabled={busy} className="btn-secondary flex items-center gap-2 text-sm">
              <FileSpreadsheet className="w-4 h-4" />
              <span>Import Master</span>
            </button>
            <HelpTip term="btn.importMaster" />
          </div>
          <div className="flex items-center gap-1.5">
            <button
              onClick={handleExportListings}
              disabled={busy || exporting}
              className="btn-secondary flex items-center gap-2 text-sm"
            >
              {exporting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
              <span>{storeId ? 'Export Produk Toko Ini' : 'Export Produk'}</span>
            </button>
            <HelpTip term="btn.exportListings" />
          </div>
        </Pagination>
        {/* Below `md`, one card per listing; the eight-column table only ever
            showed half its columns on a phone. */}
        <div className="md:hidden">
          {!loading && listings.length > 0 && (
            <label className="flex items-center gap-2 px-3 py-2 border-b border-gray-200 dark:border-slate-700 text-xs text-gray-600 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={allOnPageSelected}
                onChange={toggleAllOnPage}
                className="w-4 h-4 rounded border-gray-300 dark:border-slate-600"
              />
              Pilih semua di halaman ini
            </label>
          )}
          {loading ? (
            <p className="px-4 py-8 text-center text-sm text-gray-500 dark:text-slate-400">Memuat…</p>
          ) : listings.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-gray-500 dark:text-slate-400">Tidak ada listing yang cocok dengan filter.</p>
          ) : (
            <ul className="divide-y divide-gray-200 dark:divide-slate-700">
              {listings.map((l) => (
                <li
                  key={l.id}
                  className={`flex gap-3 px-3 py-3 ${selected.includes(l.id) ? 'bg-blue-50/60 dark:bg-blue-900/10' : ''}`}
                >
                  <label className="-my-3 -ml-3 pl-3 py-3 flex items-start cursor-pointer">
                    <input
                      type="checkbox"
                      checked={selected.includes(l.id)}
                      onChange={() => toggleRow(l.id)}
                      aria-label={`Pilih ${l.name}`}
                      className="mt-0.5 w-5 h-5 rounded border-gray-300 dark:border-slate-600"
                    />
                  </label>
                  {l.imageUrl
                    // eslint-disable-next-line @next/next/no-img-element
                    ? <img src={l.imageUrl} alt="" className="w-14 h-14 rounded-lg object-cover shrink-0" />
                    : <div className="w-14 h-14 rounded-lg bg-gray-100 dark:bg-slate-700 shrink-0" />}
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="text-sm leading-snug text-gray-900 dark:text-slate-100 line-clamp-2">
                      {l.itemName && l.itemName !== l.name ? (
                        <>{l.itemName} <span className="text-gray-500 dark:text-slate-400">· {l.name}</span></>
                      ) : l.name}
                    </p>
                    <p className="text-xs text-gray-500 dark:text-slate-400 truncate">
                      {l.store?.name}
                      {l.sku && <> · <span className="font-mono">{l.sku}</span></>}
                    </p>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                      <span className="inline-flex items-center gap-1">
                        <span className={`px-1.5 py-0.5 rounded font-medium ${statusClass[l.status] || statusClass.UNLIST}`}>
                          {statusLabels[l.status] || l.status}
                        </span>
                        <HelpTipFor prefix="listingStatus" value={l.status} />
                      </span>
                      {l.product ? (
                        <span className="font-mono text-gray-600 dark:text-slate-300 truncate">→ {l.product.masterSku}</span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400">
                          <Link2Off className="w-3 h-3" /> belum ada master
                        </span>
                      )}
                      <span className="ml-auto whitespace-nowrap text-gray-700 dark:text-slate-200">
                        {l.weightGram != null && (
                          <>
                            <span className="text-gray-500 dark:text-slate-400">{formatWeight(l.weightGram)}</span>
                            <span className="text-gray-400 dark:text-slate-500"> · </span>
                          </>
                        )}
                        {rupiah(l.price)}
                        <span className="text-gray-400 dark:text-slate-500"> · stok </span>
                        {l.stock === null
                          ? <span className="text-gray-400 dark:text-slate-500" title="Stok tidak terbaca dari Shopee">?</span>
                          : <span className="font-semibold text-gray-900 dark:text-slate-100">{l.stock}</span>}
                      </span>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 dark:bg-slate-800/60 text-left text-xs uppercase text-gray-500 dark:text-slate-400">
              <tr>
                <th className="px-4 py-3 w-10">
                  <input
                    type="checkbox"
                    checked={allOnPageSelected}
                    onChange={toggleAllOnPage}
                    aria-label="Pilih semua di halaman ini"
                    className="rounded border-gray-300 dark:border-slate-600"
                  />
                </th>
                <th className="px-4 py-3"><Labelled term="col.listing.product">Produk</Labelled></th>
                <th className="px-4 py-3"><Labelled term="filter.store">Toko</Labelled></th>
                <th className="px-4 py-3"><Labelled term="col.listing.sku">SKU</Labelled></th>
                <th className="px-4 py-3"><Labelled term="col.listing.master">Master</Labelled></th>
                <th className="px-4 py-3"><Labelled term="col.listing.status">Status</Labelled></th>
                <th className="px-4 py-3 text-right"><Labelled term="col.listing.weight">Berat</Labelled></th>
                <th className="px-4 py-3 text-right"><Labelled term="col.listing.price">Harga</Labelled></th>
                <th className="px-4 py-3 text-right"><Labelled term="col.listing.stock">Stok</Labelled></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200 dark:divide-slate-700">
              {loading ? (
                <tr><td colSpan={9} className="px-4 py-8 text-center text-gray-500 dark:text-slate-400">Memuat…</td></tr>
              ) : listings.length === 0 ? (
                <tr><td colSpan={9} className="px-4 py-8 text-center text-gray-500 dark:text-slate-400">Tidak ada listing yang cocok dengan filter.</td></tr>
              ) : listings.map((l) => (
                <tr
                  key={l.id}
                  className={`hover:bg-gray-50 dark:hover:bg-slate-800/40 ${
                    selected.includes(l.id) ? 'bg-blue-50/60 dark:bg-blue-900/10' : ''
                  }`}
                >
                  <td className="px-4 py-3">
                    <input
                      type="checkbox"
                      checked={selected.includes(l.id)}
                      onChange={() => toggleRow(l.id)}
                      aria-label={`Pilih ${l.name}`}
                      className="rounded border-gray-300 dark:border-slate-600"
                    />
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-3">
                      {l.imageUrl
                        // eslint-disable-next-line @next/next/no-img-element
                        ? <img src={l.imageUrl} alt="" className="w-10 h-10 rounded object-cover shrink-0" />
                        : <div className="w-10 h-10 rounded bg-gray-100 dark:bg-slate-700 shrink-0" />}
                      <span className="text-gray-900 dark:text-slate-100">{l.name}</span>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-gray-600 dark:text-slate-300">{l.store?.name}</td>
                  <td className="px-4 py-3 font-mono text-xs text-gray-600 dark:text-slate-300">{l.sku || '—'}</td>
                  <td className="px-4 py-3">
                    {l.product ? (
                      <span className="font-mono text-xs text-gray-700 dark:text-slate-200">{l.product.masterSku}</span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-xs text-amber-600 dark:text-amber-400">
                        <Link2Off className="w-3 h-3" /> belum
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-1">
                      <span className={`px-2 py-1 rounded text-xs font-medium ${statusClass[l.status] || statusClass.UNLIST}`}>
                        {statusLabels[l.status] || l.status}
                      </span>
                      <HelpTipFor prefix="listingStatus" value={l.status} />
                    </div>
                  </td>
                  <td className="px-4 py-3 text-right text-gray-600 dark:text-slate-300 whitespace-nowrap">{formatWeight(l.weightGram)}</td>
                  <td className="px-4 py-3 text-right text-gray-700 dark:text-slate-200">{rupiah(l.price)}</td>
                  <td className="px-4 py-3 text-right">
                    {/* A blank stock is not zero. Shopee's response shape varies,
                        and showing 0 for "could not read it" reads as sold out. */}
                    {l.stock === null
                      ? <span className="inline-flex items-center gap-1 text-xs text-gray-400 dark:text-slate-500" title="Stok tidak terbaca dari Shopee">
                          <AlertTriangle className="w-3 h-3" /> ?
                        </span>
                      : <span className="text-gray-900 dark:text-slate-100">{l.stock}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* Repeated below the rows: at 100+ a page the bar above is a long
            scroll back up. */}
        {totalPages > 1 && (
          <div className="[&>div]:border-b-0 border-t border-gray-200 dark:border-slate-700">
            <Pagination
              page={page}
              totalPages={totalPages}
              total={total}
              limit={limit}
              loading={loading}
              unit="listing"
              onPageChange={(p) => { setPage(p); window.scrollTo({ top: 0 }) }}
              onLimitChange={(n) => { setLimit(n); setPage(1) }}
            />
          </div>
        )}
      </div>}

      {importOpen && (
        <ImportMasterModal
          stores={stores}
          defaultStoreId={storeId}
          onClose={() => setImportOpen(false)}
          onDone={(text) => { setImportOpen(false); afterMappingChange(text) }}
        />
      )}

      {copyOpen && copyTarget && (
        <CopyProductModal
          listingIds={selected}
          sourceStoreId={copyTarget.store.id}
          productName={copyTarget.itemName || copyTarget.name}
          onClose={() => setCopyOpen(false)}
          onCopied={handleCopied}
        />
      )}

      {modal === 'create' && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/40 p-4" onClick={() => setModal(null)}>
          <div className="card w-full max-w-3xl p-5 space-y-4 max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-lg font-semibold text-gray-900 dark:text-slate-100">Jadikan Master</h2>
                <p className="text-sm text-gray-500 dark:text-slate-400">
                  {draft.length} produk. Tiap varian jadi satu Master SKU, dengan stok awal dari listing.
                </p>
              </div>
              <button onClick={() => setModal(null)} className="text-gray-400 hover:text-gray-600">
                <X className="w-5 h-5" />
              </button>
            </div>

            {draft.map((item) => {
              const key = draftKey(item)
              const errors = draftErrors[key]
              const totalStock = startingStock(item)
              const dupGroups = skuGroups(item)
              // First row of each shared SKU: it names the master; the rest ride on it.
              const leaderOf = new Map(dupGroups.map((g) => [skuKey(g[0].masterSku), g[0]]))
              const sharedStockOf = (v: DraftVariant) => {
                const stocks = (dupGroups.find((g) => g.includes(v)) ?? []).flatMap((m) => (m.stock === null ? [] : [m.stock]))
                return stocks.length > 0 ? Math.min(...stocks) : 0
              }
              return (
                <div key={key} className={`rounded-lg border p-4 space-y-3 ${
                  errors ? 'border-red-300 dark:border-red-800' : 'border-gray-200 dark:border-slate-700'
                }`}>
                  <div className="flex items-start gap-3">
                    {item.imageUrl
                      // eslint-disable-next-line @next/next/no-img-element
                      ? <img src={item.imageUrl} alt="" className="w-12 h-12 rounded object-cover shrink-0" />
                      : <div className="w-12 h-12 rounded bg-gray-100 dark:bg-slate-700 shrink-0" />}
                    <div className="flex-1 min-w-0">
                      <div className="mb-1 flex items-center gap-1 text-xs font-medium text-gray-500 dark:text-slate-400">
                        Nama Master Produk
                        <HelpTip term="masterForm.name" />
                      </div>
                      <input
                        value={item.name}
                        onChange={(e) => updateDraftName(key, e.target.value)}
                        className="input w-full"
                      />
                      <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
                        {item.storeName} · {item.variants.length} varian · stok awal total {totalStock.toLocaleString('id-ID')}
                      </p>
                    </div>
                    <button
                      onClick={() => removeDraftItem(key)}
                      disabled={busy}
                      className="p-1 -mt-1 -mr-1 rounded text-gray-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-900/30 shrink-0"
                      aria-label={`Hapus ${item.name} dari daftar`}
                      title="Hapus dari daftar — produk ini tidak dijadikan master"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>

                  {errors && (
                    <div className="rounded border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 px-3 py-2 text-xs text-red-800 dark:text-red-200 space-y-0.5">
                      {errors.map((e, i) => <p key={i}>{e}</p>)}
                    </div>
                  )}

                  {dupGroups.length > 0 && (
                    <div className="rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 px-3 py-2.5 text-xs text-amber-900 dark:text-amber-200 space-y-2">
                      <p>
                        <span className="font-semibold">{dupGroups.length} SKU dipakai lebih dari satu varian</span>
                        {' '}— misalnya &ldquo;{dupGroups[0][0].masterSku}&rdquo; oleh{' '}
                        {dupGroups[0].map((v) => v.variantName || v.sku).join(' dan ')}.
                      </p>
                      <label className="flex items-start gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={item.shareSku === true}
                          onChange={(e) => setShareSku(key, e.target.checked)}
                          disabled={busy}
                          className="mt-0.5 rounded border-gray-300 dark:border-slate-600"
                        />
                        <span>
                          <span className="font-semibold">Stok dipakai bersama.</span>{' '}
                          Varian dengan SKU yang sama diikat ke satu master dan berbagi satu angka stok. Pakai ini kalau
                          memang barangnya sama, misalnya jaket dan paket jaket + jogger.
                        </span>
                      </label>
                      <div className="flex items-center gap-1 text-amber-800 dark:text-amber-300">
                        {item.shareSku
                          ? 'Stok awal tiap SKU diambil dari varian yang stoknya paling sedikit.'
                          : 'Kalau dibiarkan mati, ubah SKU salah satunya, atau produk ini tidak bisa dibuat.'}
                        <HelpTip term="masterForm.shared" />
                      </div>
                    </div>
                  )}

                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[520px] text-sm">
                      <thead className="text-left text-xs uppercase text-gray-500 dark:text-slate-400">
                        <tr>
                          <th className="py-2 pr-3">Varian</th>
                          <th className="py-2 pr-3"><Labelled term="masterForm.sku">SKU Produk</Labelled></th>
                          <th className="py-2 pr-3"><Labelled term="masterForm.sku">Master SKU</Labelled></th>
                          <th className="py-2 text-right"><Labelled term="masterForm.stock">Stok Awal</Labelled></th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100 dark:divide-slate-700/60">
                        {item.variants.map((v) => (
                          <tr key={v.listingId}>
                            <td className="py-2 pr-3 text-gray-900 dark:text-slate-100">{v.variantName || '—'}</td>
                            <td className="py-2 pr-3 font-mono text-xs text-gray-500 dark:text-slate-400">{v.sku || '—'}</td>
                            <td className="py-2 pr-3">
                              {v.mappedTo ? (
                                <span className="text-xs text-gray-500 dark:text-slate-400">
                                  sudah terikat ke <span className="font-mono">{v.mappedTo}</span>
                                </span>
                              ) : (
                                <>
                                  <input
                                    value={v.masterSku}
                                    onChange={(e) => updateDraftSku(key, v.listingId, e.target.value)}
                                    className="input w-full font-mono text-xs py-1"
                                  />
                                  {/* Said before saving, not after: the same variation
                                      in another shop joins its master rather than
                                      making a second one with a second stock figure. */}
                                  {sameSku(v.masterSku, v.existingMaster) && (
                                    <p className="text-xs text-blue-700 dark:text-blue-300 mt-0.5">
                                      Master SKU ini sudah ada — listing akan digabung ke sana, stoknya tidak diubah
                                    </p>
                                  )}
                                  {item.shareSku && leaderOf.has(skuKey(v.masterSku)) && (
                                    <p className="text-xs text-blue-700 dark:text-blue-300 mt-0.5">
                                      {leaderOf.get(skuKey(v.masterSku)) === v
                                        ? 'Dipakai bersama varian di bawahnya — satu stok'
                                        : `Ikut master “${leaderOf.get(skuKey(v.masterSku))?.variantName || leaderOf.get(skuKey(v.masterSku))?.sku}” — satu stok`}
                                    </p>
                                  )}
                                </>
                              )}
                            </td>
                            <td className="py-2 text-right">
                              {item.shareSku && !v.mappedTo && leaderOf.has(skuKey(v.masterSku))
                                ? leaderOf.get(skuKey(v.masterSku)) === v
                                  ? <span className="text-gray-900 dark:text-slate-100" title="Yang paling sedikit di antara varian yang berbagi SKU ini">
                                      {sharedStockOf(v)}
                                    </span>
                                  : <span className="text-xs text-gray-400 dark:text-slate-500" title="Memakai stok master di atasnya">ikut</span>
                                : v.stock === null
                                  ? <span className="inline-flex items-center gap-1 text-xs text-amber-600 dark:text-amber-400" title="Stok tidak terbaca dari Shopee — akan diisi 0">
                                      <AlertTriangle className="w-3 h-3" /> 0
                                    </span>
                                  : <span className="text-gray-900 dark:text-slate-100">{v.stock}</span>}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )
            })}

            <p className="text-xs text-gray-500 dark:text-slate-400">
              Setelah ini stok master dikelola dari Daftar Stok. Kalau Stok Otomatis menyala, angkanya berkurang sendiri saat pesanan dibayar.
            </p>

            <div className="flex justify-end gap-2 pt-1">
              <button onClick={() => setModal(null)} className="btn-secondary">Batal</button>
              <button onClick={handleCreateMaster} disabled={busy || draft.length === 0} className="btn-primary flex items-center gap-2">
                {busy && <Loader2 className="w-4 h-4 animate-spin" />}
                <span>Buat Master Produk</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {modal === 'map' && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/40 p-4" onClick={() => setModal(null)}>
          <div className="card w-full max-w-lg p-5 space-y-4 max-h-[85vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-lg font-semibold text-gray-900 dark:text-slate-100">Petakan ke Master</h2>
                <p className="text-sm text-gray-500 dark:text-slate-400">
                  Pilih master untuk {selected.length} listing terpilih.
                </p>
              </div>
              <button onClick={() => setModal(null)} className="text-gray-400 hover:text-gray-600">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="relative">
              <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                value={masterQuery}
                onChange={(e) => { setMasterQuery(e.target.value); searchMasters(e.target.value) }}
                placeholder="Cari SKU atau nama master…"
                className="input pl-9 w-full"
                autoFocus
              />
            </div>

            <div className="divide-y divide-gray-200 dark:divide-slate-700">
              {masterResults.length === 0 ? (
                <p className="py-6 text-center text-sm text-gray-500 dark:text-slate-400">
                  Belum ada master yang cocok. Pakai &ldquo;Jadikan Master&rdquo; untuk membuatnya.
                </p>
              ) : masterResults.map((m) => (
                <button
                  key={m.id}
                  onClick={() => handleMapExisting(m)}
                  disabled={busy}
                  className="w-full text-left py-3 px-1 hover:bg-gray-50 dark:hover:bg-slate-800/40 flex items-center justify-between gap-3"
                >
                  <span>
                    <span className="block font-mono text-sm text-gray-900 dark:text-slate-100">{m.masterSku}</span>
                    <span className="block text-xs text-gray-500 dark:text-slate-400">{m.name}</span>
                  </span>
                  <span className="text-xs text-gray-500 dark:text-slate-400 shrink-0">
                    stok {m.stock} · {m._count?.listings ?? 0} listing
                  </span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

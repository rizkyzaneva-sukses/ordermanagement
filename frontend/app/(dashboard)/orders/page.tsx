'use client'

import { useEffect, useState, useCallback, useRef } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import api from '@/lib/api'
import { downloadFile, readFileError } from '@/lib/download'
import OrderActions from '@/components/OrderActions'
import HelpTip, { HelpTipFor, Labelled } from '@/components/HelpTip'
import FilterField from '@/components/FilterField'
import {
  RefreshCw,
  Search,
  Printer,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Package,
  Filter,
  Truck,
  FileDown,
  Download,
  AlertTriangle,
  X,
  Clock,
  RotateCcw,
  Check,
  ChevronDown,
  Trash2,
} from 'lucide-react'

interface OrderItem {
  name: string
  quantity: number
  price?: number
  variant?: string | null
}

interface Order {
  id: string
  orderId: string
  packageNumber?: string
  storeId: string
  storeName: string
  platform: 'SHOPEE' | 'TIKTOK'
  buyerName: string
  courier: string
  trackingNumber?: string
  status: string
  logisticsStatus?: string | null
  awbFetchedAt?: string | null
  printed: boolean
  printedAt?: string | null
  /** Times printed again after the first — each one may leave an old label behind. */
  reprintCount?: number
  items: OrderItem[]
  /** Shopee's deadline for handing the parcel over. Null until a sync sees one. */
  shipByDate?: string | null
  createdAt: string
}

interface OrdersResponse {
  data: Order[]
  total: number
  page: number
  limit: number
  counts: {
    belumDicetak: number
    sudahDicetak: number
    semua: number
  }
}

interface Store {
  id: string
  name: string
  platform: string
}

/** How one store's last run compared with what Shopee reported. */
interface SyncCheck {
  at: string
  matched: boolean
  statuses: Array<{
    status: string
    /** null when Shopee's pass for this status failed — not zero. */
    shopee: number | null
    /** Orders whose stored status is consistent with Shopee's bucket. */
    agreed: number
    /** Orders whose stored status is behind Shopee's. The number that matters. */
    behind: number
    /** Which statuses those behind orders are sitting in. */
    behindStatuses: Record<string, number>
    /** Only present for an unanswered status: what we hold, unverified. */
    local?: number
    unanswered: boolean
  }>
  missingLocally: number
  staleCandidates: number
  unanswered: string[]
}

interface SyncStoreState {
  id: string
  name: string
  platform: string
  lastSyncAt: string | null
  lastSyncAttemptAt: string | null
  lastSyncStatus: 'OK' | 'PARTIAL' | 'ERROR' | null
  lastSyncError: string | null
  needsReconnect: boolean
  check?: SyncCheck | null
}

interface SyncStatus {
  stores: SyncStoreState[]
  failing: number
  /** Runs that finished but lost a status pass, so some rows went unrefreshed */
  partial: number
  needsReconnect: number
  /** Summary of the comparison against Shopee across all stores. */
  check?: { checked: number; matched: number; mismatched: number }
  redisReady: boolean
  workerRunning: boolean
  /** A sync job is queued or running right now — survives leaving this page. */
  syncInFlight?: boolean
  /** Whether the repeatable sync jobs are registered — a reachable Redis is
      not the same thing, and only this says anything is scheduled to run. */
  autoSyncRunning?: boolean
}

/**
 * One courier's worth of a bulk shipment (POST /orders/ship-mass/options).
 *
 * A pickup slot belongs to one courier's schedule, so a mixed selection comes
 * back split — one group per courier and shop, each with its own answers.
 */
interface MassShipGroup {
  key: string
  platform?: 'SHOPEE' | 'TIKTOK'
  pickupSlotOptional?: boolean
  storeId: string
  storeName: string
  courier: string
  logisticsChannelId: number | null
  orderRowIds: string[]
  availableModes: string[]
  suggestedMode?: string | null
  /** Per-mode list of fields Shopee still wants; an empty dropoff array means
      an empty object is all it needs (KB §5.1). */
  infoNeeded?: Record<string, string[] | undefined>
  dropoff?: { branch_list?: Array<{ branch_id: number; address?: string }> } | null
  pickup?: {
    address_list?: Array<{
      address_id: number
      address?: string
      city?: string
      state?: string
      time_slot_list?: Array<{
        pickup_time_id: string
        date?: number
        time_text?: string
      }>
    }>
  } | null
  /** Courier that does not collect — Pos and JNE. Advisory, not enforced. */
  dropoffOnly?: boolean
  /** Why this courier could not be asked, when Shopee refused every attempt. */
  error?: string
}

interface MassShipOptions {
  groups: MassShipGroup[]
}

/** One courier's pickup options when re-scheduling a failed collection. */
interface MassRetryGroup {
  key: string
  storeName: string
  courier: string
  orderRowIds: string[]
  dropoffOnly?: boolean
  pickup?: MassShipGroup['pickup']
  error?: string
}

/** What the operator picked for one courier when re-scheduling. */
interface MassRetryChoice {
  addressId: number | null
  pickupTimeId: string
}

/** What the operator picked for one courier group. */
interface MassShipChoice {
  mode: 'pickup' | 'dropoff'
  addressId: number | null
  pickupTimeId: string
}

type PrintFilter = 'belum' | 'sudah' | 'semua'

type OrderTab = 'all' | 'unpaid' | 'toShip' | 'shipped'
type SubTab = 'all' | 'toProcess' | 'processed'

/**
 * Sort orders the list can be read in.
 *
 * `deadline` is how the work is actually prioritised — an order due today
 * outranks one that arrived first but is due Friday — which is the ordering
 * Komplace shows and this list could not.
 */
const SORT_OPTIONS = [
  { key: 'newest', label: 'Terbaru' },
  { key: 'deadline', label: 'Batas kirim terdekat' },
] as const
type SortKey = (typeof SORT_OPTIONS)[number]['key']

/** Query keys that make up the list's view — everything a reload should keep. */
const VIEW_KEYS = [
  'tab', 'subTab', 'printFilter', 'search', 'platform', 'storeId',
  'status', 'courier', 'dateFrom', 'dateTo', 'sort', 'limit',
] as const
const VIEW_STORAGE_KEY = 'orders:view'

/**
 * Where the list's filters start from. The URL wins, so a reload or a link
 * (the chat's "lihat pesanan") lands exactly where it points; a bare /orders —
 * arriving from the sidebar — picks up the view the operator last left.
 */
function initialView(searchParams: URLSearchParams): URLSearchParams {
  if (VIEW_KEYS.some((k) => searchParams.has(k))) return searchParams
  try {
    return new URLSearchParams(localStorage.getItem(VIEW_STORAGE_KEY) || '')
  } catch {
    return new URLSearchParams()
  }
}

const DEADLINE_TONES = {
  overdue: 'text-red-700 dark:text-red-400 font-semibold',
  today:   'text-orange-700 dark:text-orange-400 font-semibold',
  soon:    'text-amber-700 dark:text-amber-400',
  later:   'text-gray-500 dark:text-slate-400',
} as const

/**
 * Time left to hand the parcel to the courier.
 *
 * Shown as a countdown rather than a date because that is the decision being
 * made with it: "hari ini" moves an order to the top of the pile, "28 Agu"
 * leaves the operator doing the arithmetic. Days are compared at midnight
 * boundaries, so an order due at 23:00 tonight reads "hari ini" and not
 * "besok" — which is how a deadline is actually spoken about.
 */
function shipDeadline(value?: string | null) {
  if (!value) return null
  const due = new Date(value)
  if (Number.isNaN(due.getTime())) return null

  const now = new Date()
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((midnight(due) - midnight(now)) / 86_400_000)
  const time = due.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })
  const full = due.toLocaleString('id-ID', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })

  if (due.getTime() < now.getTime()) {
    return { label: days === 0 ? `Lewat ${time}` : `Lewat ${Math.abs(days)} hari`, tone: 'overdue' as const, title: full }
  }
  if (days === 0) return { label: `Hari ini ${time}`, tone: 'today' as const, title: full }
  if (days === 1) return { label: `Besok ${time}`, tone: 'soon' as const, title: full }
  return { label: `${days} hari lagi`, tone: 'later' as const, title: full }
}

/**
 * Primary tabs, in marketplace statuses — the only counts that can be checked
 * against Seller Centre.
 *
 * Selesai / Pembatalan / Retur are missing on purpose: sync fetches four
 * statuses within 15 days, so those totals would not match Shopee. They stay
 * reachable through the status dropdown until a backfill makes honest tabs
 * possible.
 */
const ORDER_TABS: { key: OrderTab; label: string }[] = [
  { key: 'all',     label: 'Semua' },
  { key: 'unpaid',  label: 'Belum Bayar' },
  { key: 'toShip',  label: 'Perlu Dikirim' },
  { key: 'shipped', label: 'Dikirim' },
]

/** Inside "Perlu Dikirim", split by whether the shipment has been arranged. */
const ORDER_SUB_TABS: { key: SubTab; label: string }[] = [
  { key: 'all',       label: 'Semua' },
  { key: 'toProcess', label: 'Perlu Diproses' },
  { key: 'processed', label: 'Telah Diproses' },
]

/** Statuses each tab covers, so the dropdown cannot offer a contradiction. */
const TAB_STATUSES: Record<OrderTab, string[] | null> = {
  all:     null,
  unpaid:  ['UNPAID'],
  toShip:  ['READY_TO_SHIP', 'RETRY_SHIP', 'PROCESSED'],
  shipped: ['SHIPPED'],
}

const STATUS_LABELS: Record<string, string> = {
  UNPAID: 'Belum Bayar',
  READY_TO_SHIP: 'Siap Kirim',
  PROCESSED: 'Sudah Diatur',
  RETRY_SHIP: 'Pickup Gagal',
  SHIPPED: 'Dikirim',
  IN_CANCEL: 'Minta Batal',
  CANCELLED: 'Dibatalkan',
  COMPLETED: 'Selesai',
}

/**
 * "3 menit lalu" — the form that actually answers "is what I'm looking at
 * current?". An absolute timestamp alone forces the reader to do that
 * subtraction themselves.
 */
function relativeTime(iso: string): string {
  const seconds = Math.floor((Date.now() - new Date(iso).getTime()) / 1000)

  if (seconds < 60) return 'baru saja'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} menit lalu`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} jam lalu`
  const days = Math.floor(hours / 24)
  return `${days} hari lalu`
}

/**
 * Order.items is a JSON string column, but not every producer has written it
 * that way. Anything unparseable degrades to an empty list: a missing product
 * name is a cosmetic gap, whereas throwing here would take down the whole table.
 */
function parseItems(raw: unknown): OrderItem[] {
  if (Array.isArray(raw)) return raw as OrderItem[]
  if (typeof raw !== 'string' || raw.trim() === '') return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/**
 * How a printed row tells the warehouse it has been printed before.
 *
 * The count is the point: "Dicetak 2×" means an older label for this parcel
 * exists somewhere, and whether that one was Shopee's or the app-drawn fallback
 * decides whether the courier will even accept it.
 */
function PrintBadge({ order }: { order: Order }) {
  const times = 1 + (order.reprintCount || 0)
  const official = Boolean(order.awbFetchedAt)
  const reprinted = times > 1
  return (
    <span className="inline-flex items-center gap-1">
    <span
      title={[
        official ? 'Resi resmi Shopee' : 'Resi cadangan (buatan app)',
        order.printedAt ? `terakhir dicetak ${absoluteTime(order.printedAt)}` : null,
      ].filter(Boolean).join(' · ')}
      className={`inline-flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-semibold ${
        reprinted
          ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200'
          : 'bg-gray-100 text-gray-600 dark:bg-slate-700 dark:text-slate-300'
      }`}
    >
      <Printer className="w-3 h-3" />
      {reprinted ? `Dicetak ${times}×` : 'Dicetak'}
      {!official && <span className="font-normal">· cadangan</span>}
    </span>
    <HelpTip term="print.badge" />
    </span>
  )
}

/**
 * The orders inside one courier card of a bulk dialog, each with a bin that
 * takes it out of this run — Komplace's per-row delete. Nothing happens to the
 * order itself; it just stays where it was for another time.
 */
function MassOrderList({ ids, orderById, onRemove, disabled }: {
  ids: string[]
  orderById: Map<string, Order>
  onRemove: (ids: string[]) => void
  disabled: boolean
}) {
  return (
    <ul className="max-h-48 overflow-y-auto divide-y divide-gray-100 dark:divide-slate-700/60 rounded-md border border-gray-100 dark:border-slate-700/60">
      {ids.map((id) => {
        const o = orderById.get(id)
        const item = o?.items[0]
        return (
          <li key={id} className="flex items-center gap-2 px-2.5 py-1.5 text-xs">
            <span className="font-mono text-gray-900 dark:text-slate-100 shrink-0">{o?.orderId ?? id}</span>
            <span className="min-w-0 flex-1 truncate text-gray-500 dark:text-slate-400">
              {item ? `${item.name}${item.variant ? ` · ${item.variant}` : ''}` : ''}
              {o && o.items.length > 1 ? ` +${o.items.length - 1}` : ''}
            </span>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onRemove([id])}
              className="p-1 text-red-500 hover:text-red-700 disabled:opacity-40 shrink-0"
              aria-label={`Keluarkan ${o?.orderId ?? id} dari proses ini`}
              title="Keluarkan dari proses ini"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </li>
        )
      })}
    </ul>
  )
}

/** "3 pesanan dikeluarkan · Kembalikan", under a bulk dialog's courier cards. */
function ExcludedNote({ count, onRestore, disabled }: { count: number; onRestore: () => void; disabled: boolean }) {
  if (count === 0) return null
  return (
    <p className="text-xs text-gray-500 dark:text-slate-400 flex items-center gap-2">
      <Trash2 className="w-3.5 h-3.5 shrink-0" />
      <span>{count} pesanan dikeluarkan dari proses ini dan tidak akan diproses.</span>
      <button type="button" disabled={disabled} onClick={onRestore} className="text-primary-600 dark:text-primary-400 underline">
        Kembalikan
      </button>
    </p>
  )
}

/**
 * Orders per bulk ship/retry request. The backend refuses more than 50, and it
 * works through them one Shopee call at a time, so a request this size still
 * finishes well inside the 90-second client timeout.
 */
const BULK_CHUNK_SIZE = 25

/**
 * Cut courier batches into requests of at most `size` orders, keeping each
 * order with its own batch's settings. A selection of 66 becomes three requests
 * instead of one the backend turns away.
 */
function chunkBatches<T extends { ids: string[] }>(batches: T[], size: number): T[][] {
  const chunks: T[][] = []
  let current: T[] = []
  let room = size
  for (const batch of batches) {
    let rest = batch.ids
    while (rest.length > 0) {
      const take = rest.slice(0, room)
      current.push({ ...batch, ids: take })
      rest = rest.slice(take.length)
      room -= take.length
      if (room === 0) {
        chunks.push(current)
        current = []
        room = size
      }
    }
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

function absoluteTime(iso: string): string {
  return new Date(iso).toLocaleString('id-ID', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
}

/** YYYY-MM-DD in local time — `toISOString` would shift a WIB date back a day. */
const isoDate = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

const statusBadgeClass: Record<string, string> = {
  PENDING: 'badge-pending',
  PROCESSING: 'badge-processing',
  READY_TO_SHIP: 'badge-ready-to-ship',
  PROCESSED: 'badge-processing',
  RETRY_SHIP: 'badge-pending',
  IN_CANCEL: 'badge-pending',
  SHIPPED: 'badge-shipped',
  CANCELLED: 'badge-cancelled',
}

/**
 * Short Indonesian label for a Shopee fulfillment status (KB §3.2). Shown
 * alongside the order status because it — not the order status — is what
 * decides whether a label may still be printed.
 */
const logisticsLabel: Record<string, string> = {
  LOGISTICS_NOT_START: 'Belum siap',
  LOGISTICS_READY: 'Siap diatur',
  LOGISTICS_REQUEST_CREATED: 'Pengiriman diatur',
  LOGISTICS_PICKUP_DONE: 'Sudah dijemput',
  LOGISTICS_PICKUP_RETRY: 'Pickup gagal, perlu ulang',
  LOGISTICS_PICKUP_FAILED: 'Pickup gagal',
  LOGISTICS_DELIVERY_DONE: 'Terkirim',
  LOGISTICS_DELIVERY_FAILED: 'Gagal kirim',
  LOGISTICS_INVALID: 'Dibatalkan',
  LOGISTICS_REQUEST_CANCELED: 'Pengiriman dibatalkan',
  LOGISTICS_LOST: 'Paket hilang',
  LOGISTICS_PENDING_ARRANGE: 'Menunggu diatur',
  LOGISTICS_COD_REJECTED: 'COD ditolak',
}

/** Fulfillment states in which the AWB may still be printed (KB §7.3). */
const PRINTABLE_LOGISTICS = new Set(['LOGISTICS_REQUEST_CREATED', 'LOGISTICS_PICKUP_RETRY'])

const platformBadgeClass: Record<string, string> = {
  SHOPEE: 'badge-shopee',
  TIKTOK: 'badge-tiktok',
}

export default function OrdersPage() {
  const router = useRouter()
  const searchParams = useSearchParams()
  // Read once: afterwards the state below is the source of truth and the URL
  // only follows it.
  const [view] = useState(() => initialView(new URLSearchParams(searchParams.toString())))

  const [orders, setOrders] = useState<Order[]>([])
  const [total, setTotal] = useState(0)
  const [counts, setCounts] = useState({ belumDicetak: 0, sudahDicetak: 0, semua: 0 })
  /** Orders past their deadline, and due before midnight — what to work on first. */
  const [urgency, setUrgency] = useState({ overdue: 0, dueToday: 0 })
  const [sort, setSort] = useState<SortKey>(
    SORT_OPTIONS.some((o) => o.key === view.get('sort')) ? view.get('sort') as SortKey : 'newest'
  )
  const [checkOpen, setCheckOpen] = useState(false)
  /** The filter dropdowns on a phone; always shown from `sm` up. */
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [loading, setLoading] = useState(true)
  const [syncing, setSyncing] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [stores, setStores] = useState<Store[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [bulkBusy, setBulkBusy] = useState(false)
  /** Orders sent so far while a chunked bulk ship/retry is running. */
  const [bulkProgress, setBulkProgress] = useState<{ done: number; total: number } | null>(null)
  const [bulkMessage, setBulkMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null)
  const [massShipOpen, setMassShipOpen] = useState(false)
  const [massShipOptions, setMassShipOptions] = useState<MassShipOptions | null>(null)
  /** Keyed by group key — every courier keeps its own address and slot. */
  const [massChoices, setMassChoices] = useState<Record<string, MassShipChoice>>({})
  const [massRetryOpen, setMassRetryOpen] = useState(false)
  const [massRetryOptions, setMassRetryOptions] = useState<{ groups: MassRetryGroup[] } | null>(null)
  const [retryChoices, setRetryChoices] = useState<Record<string, MassRetryChoice>>({})
  /** Order row ids binned inside the open bulk dialog — left out of that run only. */
  const [massExcluded, setMassExcluded] = useState<Set<string>>(new Set())
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null)
  const [awaitingTracking, setAwaitingTracking] = useState(0)
  const [couriers, setCouriers] = useState<string[]>([])

  // Filters
  // Print status is a secondary filter now, not the page's primary navigation:
  // `printedAt` only ever knows about labels printed from this app, so it can
  // never be reconciled against Shopee. The tabs above it can.
  const [printFilter, setPrintFilter] = useState<PrintFilter>(
    (view.get('printFilter') as PrintFilter) || 'semua'
  )
  const [tab, setTab] = useState<OrderTab>(
    (view.get('tab') as OrderTab) || 'toShip'
  )
  const [subTab, setSubTab] = useState<SubTab>(
    (view.get('subTab') as SubTab) || 'all'
  )
  const [tabCounts, setTabCounts] = useState<Record<OrderTab, number>>(
    { all: 0, unpaid: 0, toShip: 0, shipped: 0 }
  )
  const [subTabCounts, setSubTabCounts] = useState<Record<SubTab, number>>(
    { all: 0, toProcess: 0, processed: 0 }
  )
  const [page, setPage] = useState(1)
  // Seeded from the URL so other screens (the chat's order panel) can link
  // straight to one order.
  const [search, setSearch] = useState(view.get('search') || '')
  const [platform, setPlatform] = useState(view.get('platform') || '')
  const [storeId, setStoreId] = useState(view.get('storeId') || '')
  const [status, setStatus] = useState(view.get('status') || '')
  const [courier, setCourier] = useState(view.get('courier') || '')
  // The page opens on today's orders: that is the day an operator is packing,
  // and an unbounded list makes every load pull months of history it has to
  // page through. Widening the range is one click on the date boxes.
  const today = isoDate(new Date())
  // Only a range the operator picked is kept: "today" is left out of the URL so
  // a tab reopened tomorrow moves on to tomorrow instead of sticking to a day
  // that is already packed.
  const [dateFrom, setDateFrom] = useState(view.get('dateFrom') ?? today)
  const [dateTo, setDateTo] = useState(view.get('dateTo') ?? today)

  const [limit, setLimit] = useState(() => Number(view.get('limit')) || 20)

  // The oldest successful sync across all stores, not the newest: with several
  // shops the page is only as fresh as whichever one lagged furthest behind, and
  // showing the newest would overstate how current the list is. Stores that have
  // never synced are skipped rather than treated as infinitely stale — they have
  // no data here to be stale about.
  const lastSyncedAt = (() => {
    const times = (syncStatus?.stores ?? [])
      .map((s) => s.lastSyncAt)
      .filter((t): t is string => Boolean(t))
    if (times.length === 0) return null
    return times.reduce((oldest, t) => (new Date(t) < new Date(oldest) ? t : oldest))
  })()

  /**
   * Minutes since the least-fresh shop last synced, or null if none ever has.
   *
   * The point of tracking this separately from `workerRunning` is that the two
   * failures look different: a worker can be registered on the queue and still
   * make no progress, in which case the only symptom is this number climbing.
   * Between 5 and 7 September 2026 that number reached two days before anyone
   * noticed, because nothing on this page ever looked at it.
   */
  const minutesSinceSync = lastSyncedAt
    ? Math.floor((Date.now() - new Date(lastSyncedAt).getTime()) / 60_000)
    : null

  /**
   * Automatic sync runs every 15 minutes, so half an hour is two missed rounds —
   * late enough to mean something is wrong, early enough to still be news.
   */
  const syncIsStale = minutesSinceSync !== null && minutesSinceSync >= 30

  /**
   * Whether to show the sync as running.
   *
   * `syncing` only knows about a click made on *this* mount of the page, and a
   * sync outlives that: navigating to another menu unmounts this component and
   * takes the flag with it, so coming back showed an idle button over work that
   * was still going. The server-side answer covers that gap.
   */
  const syncBusy = syncing || syncStatus?.syncInFlight === true

  /**
   * The filters that decide *which* orders are in scope.
   *
   * Shared by the table and by any bulk action that claims to act on
   * everything currently filtered — a button that re-derives the filters
   * itself eventually disagrees with the table it was launched from, and the
   * operator has no way to tell which of the two is right.
   */
  const currentFilters = useCallback(() => {
    const f: Record<string, string> = { tab, subTab }
    if (search) f.search = search
    if (platform) f.platform = platform
    if (storeId) f.storeId = storeId
    if (status) f.status = status
    if (courier) f.courier = courier
    if (dateFrom) f.dateFrom = dateFrom
    if (dateTo) f.dateTo = dateTo
    return f
  }, [tab, subTab, search, platform, storeId, status, courier, dateFrom, dateTo])

  /**
   * @param opts.background - Refresh without the full-table skeleton.
   *
   * While `loading` is true the tbody renders a placeholder row instead of the
   * orders, which unmounts every row — and with them any per-order dialog that
   * is open, along with its error or success message. A refresh triggered by an
   * action (a fulfillment call, a sync poll) must therefore leave the rows in
   * place; only a first load or a filter change blocks.
   */
  const fetchOrders = useCallback(async (opts?: { background?: boolean }) => {
    if (!opts?.background) setLoading(true)
    try {
      const params: any = { page, limit, printFilter, sort, ...currentFilters() }

      const res = await api.get<any>('/orders', { params })
      const data = res.data || {}
      const rawOrders = Array.isArray(data) ? data : (data.orders || data.data || [])
      const totalCount = data.pagination?.total ?? data.total ?? rawOrders.length ?? 0
      const rawCounts = data.counts || {}
      const normalizedCounts = {
        belumDicetak: rawCounts.unprinted ?? rawCounts.belumDicetak ?? 0,
        sudahDicetak: rawCounts.printed ?? rawCounts.sudahDicetak ?? 0,
        semua: rawCounts.all ?? rawCounts.semua ?? ((rawCounts.unprinted || 0) + (rawCounts.printed || 0)),
      }
      setAwaitingTracking(rawCounts.awaitingTracking ?? 0)
      setUrgency({ overdue: rawCounts.overdue ?? 0, dueToday: rawCounts.dueToday ?? 0 })
      if (data.tabCounts) setTabCounts(data.tabCounts)
      if (data.subTabCounts) setSubTabCounts(data.subTabCounts)

      const formattedOrders = rawOrders.map((o: any) => ({
        ...o,
        storeName: o.storeName || o.store?.name || 'Toko',
        platform: o.platform || o.store?.platform || 'SHOPEE',
        courier: o.courier || o.shippingCourier || '-',
        packageNumber: o.packageNumber || '',
        logisticsStatus: o.logisticsStatus ?? null,
        awbFetchedAt: o.awbFetchedAt ?? null,
        // Stored as a JSON string in Postgres, but older rows and the TikTok
        // path have been seen holding an array already — accept both rather
        // than letting one bad row blank the column for the whole page.
        items: parseItems(o.items),
        printed: o.printed !== undefined ? o.printed : Boolean(o.printedAt),
        printedAt: o.printedAt ?? null,
        reprintCount: o.reprintCount ?? 0,
      }))

      setOrders(formattedOrders)
      setTotal(totalCount)
      setCounts(normalizedCounts)
    } catch (err) {
      console.error('Failed to fetch orders', err)
      setOrders([])
    } finally {
      setLoading(false)
    }
  }, [page, limit, printFilter, sort, currentFilters])

  const fetchStores = async () => {
    try {
      const res = await api.get<any>('/stores')
      const storeData = Array.isArray(res.data) ? res.data : (res.data?.data || [])
      setStores(Array.isArray(storeData) ? storeData : [])
    } catch {
      setStores([])
    }
  }

  /**
   * The courier list follows the store and platform filters: showing couriers
   * that no visible order uses would offer the operator a selection that can
   * only ever come back empty.
   */
  const fetchCouriers = useCallback(async () => {
    try {
      const params: any = {}
      if (storeId) params.storeId = storeId
      if (platform) params.platform = platform
      const res = await api.get<any>('/orders/couriers', { params })
      const list = Array.isArray(res.data) ? res.data : (res.data?.data || [])
      setCouriers(Array.isArray(list) ? list : [])
    } catch {
      setCouriers([])
    }
  }, [storeId, platform])

  const fetchSyncStatus = useCallback(async () => {
    try {
      const res = await api.get<SyncStatus>('/orders/sync-status')
      setSyncStatus(res.data)
      return res.data
    } catch {
      return null
    }
  }, [])

  useEffect(() => {
    fetchStores()
    fetchSyncStatus()
  }, [fetchSyncStatus])

  useEffect(() => {
    fetchCouriers()
  }, [fetchCouriers])

  // Keep the freshness line honest on a page left open. Two things go stale:
  // the elapsed-time text (recomputed each render, so it needs a re-render) and
  // lastSyncAt itself (the 15-minute scheduled sync moves it server-side with
  // nothing here to notice). Re-fetching covers both, and a minute is frequent
  // enough for a label that reads in whole minutes.
  // While a sync is actually running the same poll doubles as the progress
  // indicator's clock, and a minute of lag there reads as a page that has hung.
  // Once it settles the interval drops back to the cheap freshness cadence.
  const syncPollMs = syncStatus?.syncInFlight ? 5_000 : 60_000

  useEffect(() => {
    const id = setInterval(() => { fetchSyncStatus() }, syncPollMs)
    return () => clearInterval(id)
  }, [fetchSyncStatus, syncPollMs])

  useEffect(() => {
    fetchOrders()
  }, [fetchOrders])

  // handleSync polls for up to 90 seconds, re-fetching as it goes. It captures
  // fetchOrders from the render it was invoked in, so a filter changed mid-sync
  // left that loop still querying with the old values — and its stale, unfiltered
  // results overwrote the list the user was looking at. Reading through a ref
  // keeps the loop pointed at the current filters.
  const fetchOrdersRef = useRef(fetchOrders)
  useEffect(() => {
    fetchOrdersRef.current = fetchOrders
  }, [fetchOrders])

  useEffect(() => {
    setSelected(new Set())
  }, [printFilter, tab, subTab, page])

  /**
   * Trigger a sync, then poll until every store reports back.
   *
   * The request returns before the work finishes, so without polling a failed
   * sync would look exactly like a successful one that found no orders.
   */
  const handleSync = async () => {
    setSyncing(true)
    setBulkMessage(null)
    try {
      const startedAt = Date.now()
      const res = await api.post<any>('/orders/sync')

      if (res.data?.workerMissing) {
        setBulkMessage({
          type: 'error',
          text: 'Worker sync tidak berjalan — sync ini dijalankan langsung di server sebagai cadangan, jadi pesanan tetap masuk. Worker akan menyalakan dirinya sendiri dalam beberapa menit; kalau sync terjadwal masih mati setelah itu, periksa service mporder-worker.',
        })
      }

      // Poll until each store has an attempt newer than this click, or we give up
      const MAX_WAIT_MS = 90_000
      const POLL_EVERY_MS = 3_000
      let status: SyncStatus | null = null

      while (Date.now() - startedAt < MAX_WAIT_MS) {
        await new Promise((r) => setTimeout(r, POLL_EVERY_MS))
        status = await fetchSyncStatus()
        await fetchOrdersRef.current({ background: true })

        const allReported = status?.stores?.every(
          (s) => s.lastSyncAttemptAt && new Date(s.lastSyncAttemptAt).getTime() >= startedAt - 5_000
        )
        if (allReported) break
      }

      const failing = status?.stores?.filter((s) => s.lastSyncStatus === 'ERROR') ?? []
      if (failing.length > 0) {
        const reconnect = failing.filter((s) => s.needsReconnect)
        setBulkMessage({
          type: 'error',
          text:
            reconnect.length > 0
              ? `${reconnect.length} toko perlu dihubungkan ulang (token kedaluwarsa): ${reconnect.map((s) => s.name).join(', ')}. Buka Kelola Toko lalu hubungkan ulang.`
              : `${failing.length} toko gagal sync: ${failing.map((s) => `${s.name} — ${s.lastSyncError}`).join(' | ')}`,
        })
      }
    } catch (err: any) {
      setBulkMessage({
        type: 'error',
        text: err?.response?.data?.error || err?.message || 'Sync gagal dijalankan',
      })
    } finally {
      setSyncing(false)
      // Same stale-closure hazard as the poll loop above: this runs after a sync
      // that may have lasted 90 seconds.
      await fetchOrdersRef.current()
      await fetchSyncStatus()
    }
  }

  /**
   * Keep the chosen view in the URL, so a reload or a shared link lands back on
   * it, and remember it for the next visit from the sidebar. Only what differs
   * from the defaults is written, which keeps the address readable.
   *
   * `history.replaceState` rather than the router: every keystroke in the
   * search box lands here, and a router navigation per keystroke — or a
   * history entry per filter — is not what anyone wants from the Back button.
   */
  useEffect(() => {
    const params = new URLSearchParams()
    const put = (key: string, value: string, fallback: string) => {
      if (value !== fallback) params.set(key, value)
    }
    put('tab', tab, 'toShip')
    put('subTab', subTab, 'all')
    put('printFilter', printFilter, 'semua')
    put('search', search, '')
    put('platform', platform, '')
    put('storeId', storeId, '')
    put('status', status, '')
    put('courier', courier, '')
    put('dateFrom', dateFrom, today)
    put('dateTo', dateTo, today)
    put('sort', sort, 'newest')
    put('limit', String(limit), '20')

    const query = params.toString()
    window.history.replaceState(window.history.state, '', query ? `/orders?${query}` : '/orders')
    try {
      localStorage.setItem(VIEW_STORAGE_KEY, query)
    } catch {
      // Private window or blocked storage: the URL still carries the view.
    }
  }, [tab, subTab, printFilter, search, platform, storeId, status, courier, dateFrom, dateTo, sort, limit, today])

  const handlePrintFilterChange = (filter: PrintFilter) => {
    setPrintFilter(filter)
    setPage(1)
  }

  const handleTabChange = (next: OrderTab) => {
    setTab(next)
    setPage(1)
    // A status carried over from another tab would silently empty the list, so
    // it is dropped unless the new tab actually covers it.
    const allowed = TAB_STATUSES[next]
    const keepStatus = !status || !allowed || allowed.includes(status)
    if (!keepStatus) setStatus('')
    // Sub-tabs only exist inside Perlu Dikirim; leaving one set would carry an
    // invisible filter into a tab that shows no sub-tabs at all.
    setSubTab('all')
  }

  const handleSubTabChange = (next: SubTab) => {
    setSubTab(next)
    setPage(1)
  }

  /**
   * Printable means: has a tracking number and the fulfillment status is still
   * inside the KB §7.3 window. Rows whose fulfillment status is unknown
   * (TikTok, or synced before the column existed) fall back to the tracking
   * number alone.
   */
  const isPrintable = (order: Order) => {
    // Already printed does not rule a row out: Shopee re-issues the same label
    // for as long as the package is inside the printing window, and a lost or
    // wrong label (an app-drawn one, say) has to be replaceable.
    if (!order.trackingNumber) return false
    if (order.logisticsStatus) return PRINTABLE_LOGISTICS.has(order.logisticsStatus)
    return true
  }

  /**
   * Shippable means Shopee still accepts a ship_order for this package.
   *
   * The order status alone is not enough. Shopee only takes a ship_order while
   * the package itself is LOGISTICS_READY ("Siap diatur") — one still allocating
   * or at LOGISTICS_NOT_START is refused, and every such refusal counts against
   * the ship_order success rate the platform holds this app to. Excluding them
   * here keeps the count on the button honest rather than promising a bulk run
   * that is half rejections.
   */
  /**
   * Awaiting a second attempt at collection: the shipment exists, the courier
   * simply never came.
   *
   * These need `update_shipping_order`, not `ship_order` — sending them through
   * a bulk ship only makes it notice the shipment is already arranged and
   * refresh the tracking number, which looks like success and changes nothing.
   */
  const isRetryable = (order: Order) =>
    order.platform === 'SHOPEE' &&
    (order.status === 'RETRY_SHIP' || order.logisticsStatus === 'LOGISTICS_PICKUP_RETRY')

  const isShippable = (order: Order) => {
    if (order.platform !== 'SHOPEE' && order.platform !== 'TIKTOK') return false
    if (!['READY_TO_SHIP', 'RETRY_SHIP'].includes(order.status)) return false
    // A retry belongs to the other button, not this one.
    if (isRetryable(order)) return false
    // Unknown fulfillment state: let the server make the call, it re-reads live
    if (!order.logisticsStatus) return true
    return order.logisticsStatus === 'LOGISTICS_READY'
  }

  const isCheckboxEnabled = (order: Order) => {
    // Keyed on the order, not on which view is open: printed and unprinted rows
    // now sit on the same page, so "which tab am I on" no longer answers this.
    // A printed row has nothing left to ship — only a reprint.
    if (order.printed) return isPrintable(order)
    return isPrintable(order) || isShippable(order) || isRetryable(order)
  }

  /**
   * Why a row's checkbox is greyed out, as hover text. A dead checkbox with no
   * explanation reads as a broken page — the operator cannot tell "Shopee is
   * not ready yet" from "the app is stuck", and only the second is ours to fix.
   */
  const checkboxDisabledReason = (order: Order): string => {
    const pkg = order.logisticsStatus
      ? `status paket "${logisticsLabel[order.logisticsStatus] || order.logisticsStatus}"`
      : null
    const statusName = STATUS_LABELS[order.status] || order.status
    if (order.printed) {
      return `Sudah dicetak dan resinya tidak bisa dicetak ulang lagi${pkg ? ` (${pkg})` : ''}.`
    }
    if (order.status === 'READY_TO_SHIP' && (order.platform === 'SHOPEE' || order.platform === 'TIKTOK')) {
      const platformName = order.platform === 'TIKTOK' ? 'TikTok Shop' : 'Shopee'
      return `${platformName} belum mengizinkan atur pengiriman — ${pkg || 'status paket belum diketahui'}. Coba "Sinkron pesanan" di menu Aksi baris ini.`
    }
    if (order.status === 'PROCESSED' && !order.trackingNumber) {
      return 'Pengiriman sudah diatur, tapi nomor resi belum terbit dari kurir. Tunggu sebentar lalu Sinkron.'
    }
    if (order.trackingNumber && pkg) {
      return `Resi tidak bisa dicetak pada ${pkg}.`
    }
    return `Status ${statusName} — tidak ada yang bisa diproses dari sini.`
  }

  const toggleSelect = (orderId: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(orderId)) next.delete(orderId)
      else next.add(orderId)
      return next
    })
  }

  // Two select-alls, one per print state. A single one would either sweep
  // yesterday's printed rows into today's batch — a silent reprint — or make
  // a deliberate reprint of many rows impossible without ticking each one.
  const selectableUnprinted = orders.filter((o) => !o.printed && isCheckboxEnabled(o))
  const selectablePrinted = orders.filter((o) => o.printed && isCheckboxEnabled(o))
  const allOf = (group: Order[]) => group.length > 0 && group.every((o) => selected.has(o.id))

  const toggleSelectGroup = (group: Order[]) => {
    if (group.length === 0) return
    const on = !allOf(group)
    setSelected((prev) => {
      const next = new Set(prev)
      for (const o of group) {
        if (on) next.add(o.id)
        else next.delete(o.id)
      }
      return next
    })
  }

  const selectedOrders = orders.filter((o) => selected.has(o.id))
  const selectedPlatforms = new Set(selectedOrders.map((o) => o.platform))
  // The app-drawn receipt refuses anything printed before, so those two
  // buttons only count fresh rows; reprints go through Shopee's own label.
  const shopeeCount = selectedOrders.filter((o) => o.platform === 'SHOPEE' && !o.printed && isPrintable(o)).length
  const tiktokCount = selectedOrders.filter((o) => o.platform === 'TIKTOK' && !o.printed && isPrintable(o)).length

  const shippableSelected = selectedOrders.filter(isShippable)
  const retrySelected = selectedOrders.filter(isRetryable)
  // Any Shopee or TikTok row can be re-read, whatever its status — a selection
  // is worth refreshing precisely when the operator suspects it is behind.
  const syncSelected = selectedOrders.filter((o) => o.platform === 'SHOPEE' || o.platform === 'TIKTOK')
  const awbSelected = selectedOrders.filter((o) => o.platform === 'SHOPEE' && isPrintable(o))
  const tiktokAwbSelected = selectedOrders.filter((o) => o.platform === 'TIKTOK' && isPrintable(o))
  // Shopee takes 50 packages from one shop per request; TikTok fetches per package.
  // The backend splits & merges into a single PDF up to this limit per click.
  const AWB_MAX_PER_DOWNLOAD = 300
  const awbTooMany = awbSelected.length > AWB_MAX_PER_DOWNLOAD
  const tiktokAwbTooMany = tiktokAwbSelected.length > AWB_MAX_PER_DOWNLOAD
  const [reprintConfirmPlatform, setReprintConfirmPlatform] = useState<'SHOPEE' | 'TIKTOK' | null>(null)
  const reprintTargetOrders = reprintConfirmPlatform === 'TIKTOK' ? tiktokAwbSelected : awbSelected
  const reprintTargetReprints = reprintTargetOrders.filter((o) => o.printed)

  const handlePrint = (platformFilter: string) => {
    const ids = selectedOrders
      .filter((o) => o.platform === platformFilter && !o.printed && isPrintable(o))
      .map((o) => o.id)
    router.push(`/print?ids=${ids.join(',')}`)
  }

  /** Pull a readable message out of an error whose body may be a Blob. */
  const readError = async (err: any): Promise<string> => {
    const body = err?.response?.data
    if (body instanceof Blob) {
      try {
        return JSON.parse(await body.text())?.error || 'Gagal memproses permintaan'
      } catch {
        return 'Gagal memproses permintaan'
      }
    }
    return body?.error || err?.message || 'Gagal memproses permintaan'
  }

  /**
   * The default choice for one courier.
   *
   * `suggestedMode` already accounts for couriers that do not collect, so this
   * mostly follows it. The fallback repeats the rule rather than defaulting to
   * pickup: a Pos or JNE batch defaulting to "dijemput" is a collection nobody
   * turns up for, and the operator has no reason to suspect the default.
   */
  const defaultChoice = (group: MassShipGroup): MassShipChoice => {
    const modes = group.availableModes || []
    const suggested = group.suggestedMode
    const fallback: 'pickup' | 'dropoff' = group.dropoffOnly
      ? (modes.includes('dropoff') ? 'dropoff' : 'pickup')
      : (modes.includes('pickup') ? 'pickup' : 'dropoff')
    const mode: 'pickup' | 'dropoff' =
      suggested === 'pickup' || suggested === 'dropoff' ? suggested : fallback

    const firstAddress = group.pickup?.address_list?.[0]
    return {
      mode,
      addressId: firstAddress?.address_id ?? null,
      pickupTimeId: firstAddress?.time_slot_list?.[0]?.pickup_time_id || '',
    }
  }

  /**
   * Open the bulk-ship dialog and load each courier's own pickup options.
   *
   * One answer per courier and shop, because a pickup slot belongs to one
   * courier's schedule: applying SiCepat's slot to an SPX package is what
   * Shopee rejects as "Pickup time is out of range".
   */
  const openMassShip = async () => {
    if (shippableSelected.length === 0) return
    setMassShipOpen(true)
    setMassShipOptions(null)
    setMassChoices({})
    setMassExcluded(new Set())
    setBulkMessage(null)
    setBulkBusy(true)
    try {
      const res = await api.post<MassShipOptions>('/orders/ship-mass/options', {
        ids: shippableSelected.map((o) => o.id),
      })
      const groups = res.data.groups || []
      setMassShipOptions({ groups })
      setMassChoices(Object.fromEntries(
        groups.filter((g) => g.availableModes.length > 0).map((g) => [g.key, defaultChoice(g)])
      ))
    } catch (err) {
      setBulkMessage({ type: 'error', text: await readError(err) })
      setMassShipOpen(false)
    } finally {
      setBulkBusy(false)
    }
  }

  const orderById = new Map(orders.map((o) => [o.id, o]))
  /** A group's orders minus the ones binned in the dialog. */
  const keptIds = (ids: string[]) => ids.filter((id) => !massExcluded.has(id))
  const excludeFromMass = (ids: string[]) => setMassExcluded((prev) => new Set([...prev, ...ids]))

  /** Groups that can actually be sent — one Shopee refused is skipped, not blocking,
      and one whose every order was binned is simply gone. */
  const shippableGroups = (massShipOptions?.groups || [])
    .filter((g) => g.availableModes.length > 0 && keptIds(g.orderRowIds).length > 0)
  const blockedGroups = (massShipOptions?.groups || []).filter((g) => g.availableModes.length === 0)

  // Only a pickup needs an address and a slot, and only when the platform
  // requires selecting one (TikTok SEA may use warehouse Seller Center defaults).
  const incompleteGroups = shippableGroups.filter((g) => {
    const choice = massChoices[g.key]
    if (choice?.mode !== 'pickup') return false
    if (g.pickupSlotOptional && !(g.pickup?.address_list?.length)) return false
    return !choice.addressId || !choice.pickupTimeId
  })

  const setChoice = (key: string, patch: Partial<MassShipChoice>) =>
    setMassChoices((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }))

  /** Orders actually covered by the batches, which excludes any blocked courier. */
  const groupedOrderCount = shippableGroups.reduce((n, g) => n + keptIds(g.orderRowIds).length, 0)

  const handleMassShip = async () => {
    if (shippableGroups.length === 0) return
    if (incompleteGroups.length > 0) {
      setBulkMessage({
        type: 'error',
        text: `Pilih alamat dan slot penjemputan untuk ${incompleteGroups.map((g) => g.courier).join(', ')}`,
      })
      return
    }
    const batches = shippableGroups.map((g) => {
      const choice = massChoices[g.key]
      const hasPickupSchedule = choice.mode === 'pickup' && choice.addressId && choice.pickupTimeId
      return {
        ids: keptIds(g.orderRowIds),
        mode: choice.mode,
        // Drop-off (and TikTok SEA auto-collection pickup) takes an empty object
        modeData: hasPickupSchedule
          ? { address_id: choice.addressId, pickup_time_id: choice.pickupTimeId }
          : {},
      }
    })
    const chunks = chunkBatches(batches, BULK_CHUNK_SIZE)
    const total = batches.reduce((n, b) => n + b.ids.length, 0)

    setBulkBusy(true)
    setBulkMessage(null)
    setBulkProgress({ done: 0, total })
    let shipped = 0
    const failed: any[] = []
    let sent = 0
    try {
      for (const groups of chunks) {
        const res = await api.post<any>('/orders/ship-mass', { groups })
        shipped += res.data?.shipped?.length ?? 0
        failed.push(...(res.data?.failed ?? []))
        sent += groups.reduce((n, g) => n + g.ids.length, 0)
        setBulkProgress({ done: sent, total })
      }
      setMassShipOpen(false)
      setBulkMessage({
        type: failed.length > 0 ? 'error' : 'success',
        text: failed.length > 0
          ? `${shipped} pesanan dikirim, ${failed.length} ditolak Shopee: ` +
            failed.map((f: any) => `${f.orderId} (${f.message || f.error})`).join(', ')
          : `${shipped} pesanan berhasil diatur pengirimannya.`,
      })
      setSelected(new Set())
      await fetchOrders()
    } catch (err) {
      const reason = await readError(err)
      if (sent === 0) {
        setBulkMessage({ type: 'error', text: reason })
      } else {
        // Earlier requests already went through: say how far it got and reload,
        // so the rows still waiting are the ones left to ship.
        setMassShipOpen(false)
        setBulkMessage({
          type: 'error',
          text: `Berhenti di tengah jalan: ${shipped} dari ${total} pesanan sudah dikirim` +
            (failed.length > 0 ? `, ${failed.length} ditolak Shopee` : '') +
            `, sisanya belum diproses (${reason}). Pilih ulang pesanan yang masih Siap Kirim lalu coba lagi.`,
        })
        setSelected(new Set())
        await fetchOrders()
      }
    } finally {
      setBulkBusy(false)
      setBulkProgress(null)
    }
  }

  /**
   * Re-read the ticked orders from Shopee before acting on them.
   *
   * The step Komplace puts in front of its bulk actions, and the reason is the
   * same: the ticks are made against what the table remembers, which can be up
   * to fifteen minutes behind. Without this the operator only learns which rows
   * Shopee had already moved on when the bulk action comes back with
   * rejections.
   */
  const handleSyncSelected = async () => {
    if (syncSelected.length === 0) return
    setBulkBusy(true)
    setBulkMessage(null)
    try {
      const res = await api.post<any>('/orders/sync-mass', {
        ids: syncSelected.map((o) => o.id),
      })
      const synced = res.data?.synced ?? 0
      const changed = res.data?.changed || []
      const missing = res.data?.missing || []
      const failed = res.data?.failed || []

      const label = (st: string) => STATUS_LABELS[st] || st

      setBulkMessage({
        type: failed.length > 0 ? 'error' : 'success',
        text: [
          `${synced} pesanan dibaca ulang`,
          // Named one by one while the list is short enough to read: "2 berubah"
          // would just send the operator hunting for which two.
          changed.length === 0
            ? 'semuanya sudah sesuai dengan Shopee'
            : changed.length <= 5
              ? changed.map((c: any) => `${c.orderId}: ${label(c.from)} → ${label(c.to)}`).join(', ')
              : `${changed.length} pesanan berubah status`,
          missing.length > 0 ? `${missing.length} tidak dikenali Shopee` : null,
          failed.length > 0 ? failed.map((f: any) => `${f.store}: ${f.message}`).join(', ') : null,
        ].filter(Boolean).join(' · '),
      })

      await fetchOrders({ background: true })
    } catch (err) {
      setBulkMessage({ type: 'error', text: await readError(err) })
    } finally {
      setBulkBusy(false)
    }
  }

  /** Open the bulk retry dialog and load each courier's pickup schedule. */
  const openMassRetry = async () => {
    if (retrySelected.length === 0) return
    setMassRetryOpen(true)
    setMassRetryOptions(null)
    setRetryChoices({})
    setMassExcluded(new Set())
    setBulkMessage(null)
    setBulkBusy(true)
    try {
      const res = await api.post<{ groups: MassRetryGroup[] }>('/orders/retry-ship-mass/options', {
        ids: retrySelected.map((o) => o.id),
      })
      const groups = res.data.groups || []
      setMassRetryOptions({ groups })
      setRetryChoices(Object.fromEntries(
        groups.filter((g) => g.pickup).map((g) => {
          const address = g.pickup?.address_list?.[0]
          return [g.key, {
            addressId: address?.address_id ?? null,
            pickupTimeId: address?.time_slot_list?.[0]?.pickup_time_id || '',
          }]
        })
      ))
    } catch (err) {
      setBulkMessage({ type: 'error', text: await readError(err) })
      setMassRetryOpen(false)
    } finally {
      setBulkBusy(false)
    }
  }

  /** Couriers that answered with a schedule; one that did not is skipped, not blocking. */
  const retryGroups = (massRetryOptions?.groups || []).filter((g) => g.pickup && keptIds(g.orderRowIds).length > 0)
  const blockedRetryGroups = (massRetryOptions?.groups || []).filter((g) => !g.pickup)
  const incompleteRetryGroups = retryGroups.filter((g) => {
    const choice = retryChoices[g.key]
    return !choice?.addressId || !choice?.pickupTimeId
  })

  const setRetryChoice = (key: string, patch: Partial<MassRetryChoice>) =>
    setRetryChoices((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }))

  const handleMassRetry = async () => {
    if (retryGroups.length === 0) return
    if (incompleteRetryGroups.length > 0) {
      setBulkMessage({
        type: 'error',
        text: `Pilih alamat dan slot penjemputan untuk ${incompleteRetryGroups.map((g) => g.courier).join(', ')}`,
      })
      return
    }
    const batches = retryGroups.map((g) => ({
      ids: keptIds(g.orderRowIds),
      addressId: retryChoices[g.key].addressId,
      pickupTimeId: retryChoices[g.key].pickupTimeId,
    }))
    const chunks = chunkBatches(batches, BULK_CHUNK_SIZE)
    const total = batches.reduce((n, b) => n + b.ids.length, 0)

    setBulkBusy(true)
    setBulkMessage(null)
    setBulkProgress({ done: 0, total })
    let done = 0
    const failed: any[] = []
    let sent = 0
    try {
      for (const groups of chunks) {
        const res = await api.post<any>('/orders/retry-ship-mass', { groups })
        done += res.data?.rescheduled?.length ?? 0
        failed.push(...(res.data?.failed ?? []))
        sent += groups.reduce((n, g) => n + g.ids.length, 0)
        setBulkProgress({ done: sent, total })
      }
      setMassRetryOpen(false)
      setBulkMessage({
        type: failed.length > 0 ? 'error' : 'success',
        text: failed.length > 0
          ? `${done} pesanan dijadwalkan ulang, ${failed.length} ditolak Shopee: ` +
            failed.map((f: any) => `${f.orderId} (${f.message})`).join(', ')
          : `${done} pesanan berhasil dijadwalkan ulang penjemputannya.`,
      })
      setSelected(new Set())
      await fetchOrders()
    } catch (err) {
      const reason = await readError(err)
      if (sent === 0) {
        setBulkMessage({ type: 'error', text: reason })
      } else {
        setMassRetryOpen(false)
        setBulkMessage({
          type: 'error',
          text: `Berhenti di tengah jalan: ${done} dari ${total} pesanan sudah dijadwalkan ulang` +
            (failed.length > 0 ? `, ${failed.length} ditolak Shopee` : '') +
            `, sisanya belum diproses (${reason}). Pilih ulang pesanan yang tersisa lalu coba lagi.`,
        })
        setSelected(new Set())
        await fetchOrders()
      }
    } finally {
      setBulkBusy(false)
      setBulkProgress(null)
    }
  }

  /**
   * Ask the courier for every waybill still missing across the whole filter.
   *
   * This used to be scoped to the rows on screen while the banner above it
   * counted the entire filter — so "Ambil semua nomor resi" on a backlog of two
   * hundred fetched fifty and left the same banner showing, with nothing to say
   * the button had only done part of the job. The server picks the rows now,
   * most urgent first, and reports how many are left.
   */
  const handleRefreshTrackingAll = async () => {
    if (awaitingTracking === 0) return

    setBulkBusy(true)
    setBulkMessage(null)
    try {
      const res = await api.post<any>('/orders/refresh-tracking-all', currentFilters())
      const found = res.data?.refreshed?.length ?? 0
      const pending = res.data?.stillMissing?.length ?? 0
      const failed = res.data?.failed ?? []
      const remaining = res.data?.remaining ?? 0

      setBulkMessage({
        // Nothing found is not an error — the courier simply has not issued
        // them yet, and saying "gagal" would send the operator hunting for a
        // fault that is not theirs.
        type: failed.length > 0 ? 'error' : 'success',
        text: [
          found > 0 ? `${found} nomor resi didapat` : null,
          pending > 0 ? `${pending} belum diterbitkan kurir` : null,
          failed.length > 0
            ? `${failed.length} gagal: ${failed.map((f: any) => `${f.orderId} (${f.message})`).join(', ')}`
            : null,
          // Said plainly rather than left to be inferred from a banner that
          // stubbornly will not clear.
          remaining > 0 ? `masih ada ${remaining} lagi — klik sekali lagi untuk melanjutkan` : null,
        ].filter(Boolean).join(' · ') || 'Tidak ada perubahan',
      })

      await fetchOrders({ background: true })
    } catch (err) {
      setBulkMessage({ type: 'error', text: await readError(err) })
    } finally {
      setBulkBusy(false)
    }
  }

  const handleDownloadAwb = async (platform: 'SHOPEE' | 'TIKTOK' = 'SHOPEE', confirmed = false) => {
    const targetOrders = platform === 'TIKTOK' ? tiktokAwbSelected : awbSelected
    if (targetOrders.length === 0) return
    const targetReprints = targetOrders.filter((o) => o.printed)
    // A reprint puts a second label with the same tracking number into the
    // warehouse; stuck on the wrong parcel it ships the wrong goods. Worth one
    // deliberate click before it happens.
    if (targetReprints.length > 0 && !confirmed) {
      setReprintConfirmPlatform(platform)
      return
    }
    setReprintConfirmPlatform(null)
    setBulkBusy(true)
    setBulkMessage(null)
    const platformLabel = platform === 'TIKTOK' ? 'TikTok Shop' : 'Shopee'
    try {
      const res = await api.post('/print/awb', { ids: targetOrders.map((o) => o.id) }, {
        responseType: 'blob',
        timeout: 300_000,
      })

      const disposition = res.headers?.['content-disposition'] || ''
      const suggested = /filename="([^"]+)"/.exec(disposition)?.[1]
      const blob = res.data as Blob

      const url = window.URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = suggested || `awb-${platform.toLowerCase()}-${Date.now()}`
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.URL.revokeObjectURL(url)

      const downloaded = Number(res.headers?.['x-awb-count']) || targetOrders.length
      let failed: { store: string; orderIds: string[]; rowIds: string[]; message: string }[] = []
      try {
        const raw = res.headers?.['x-awb-failed']
        if (raw) failed = JSON.parse(decodeURIComponent(raw))
      } catch {
        // A garbled report must not hide the labels that did download
      }

      if (failed.length > 0) {
        const failedIds = new Set(failed.flatMap((f) => f.rowIds))
        setBulkMessage({
          type: 'error',
          text: `AWB ${platformLabel} untuk ${downloaded} paket berhasil diunduh, tapi ${failedIds.size} paket gagal: ${
            failed.map((f) => `${f.store} — ${f.orderIds.join(', ')} (${f.message})`).join('; ')
          }. Pesanan yang gagal tetap terpilih, klik lagi untuk mencoba ulang.`,
        })
        // Keep only the ones that still need a label, so a retry is one click
        setSelected(failedIds)
      } else {
        setBulkMessage({ type: 'success', text: `AWB ${platformLabel} untuk ${downloaded} paket berhasil diunduh.` })
        setSelected(new Set())
      }
      await fetchOrders()
    } catch (err) {
      setBulkMessage({ type: 'error', text: await readError(err) })
    } finally {
      setBulkBusy(false)
    }
  }

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault()
    setPage(1)
    fetchOrders()
  }

  /**
   * Download all orders matching the active filters (across all pages) as an
   * Excel workbook with Daftar Pesanan, Picking List, and Ringkasan Paket.
   */
  const handleExportOrders = async () => {
    setExporting(true)
    setBulkMessage(null)
    try {
      const params: Record<string, string> = {
        ...currentFilters(),
        printFilter,
        sort,
      }
      await downloadFile('/orders/export', params, 'pesanan-export.xlsx')
    } catch (err) {
      setBulkMessage({
        type: 'error',
        text: await readFileError(err, 'Gagal mengunduh file export pesanan'),
      })
    } finally {
      setExporting(false)
    }
  }

  const clearFilters = () => {
    setSearch('')
    setPlatform('')
    setStoreId('')
    setStatus('')
    setCourier('')
    setPrintFilter('semua')
    setDateFrom(today)
    setDateTo(today)
    setPage(1)
  }

  // Today's range is the default, not something the operator chose, so it does
  // not by itself light up Reset or explain an empty table.
  const isDefaultRange = dateFrom === today && dateTo === today
  // Tabs are navigation, not filters, so they stay out of this — but the print
  // dropdown is one now that it no longer leads the page.
  const hasActiveFilters = platform || storeId || status || courier || !isDefaultRange || search
    || printFilter !== 'semua'
  /** What the collapsed filter button on a phone has to own up to hiding. */
  const activeFilterCount = [platform, storeId, status, courier, !isDefaultRange, printFilter !== 'semua', sort !== 'newest']
    .filter(Boolean).length
  const totalPages = Math.ceil(total / limit)

  return (
    // Room under the last order for the fixed selection bar, which would
    // otherwise sit on top of it.
    <div className={`space-y-4 ${selected.size > 0 ? 'pb-44 sm:pb-28' : ''}`}>
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-slate-100">Pesanan</h1>
          <p className="text-sm text-gray-500 dark:text-slate-400 mt-0.5">Kelola semua pesanan dari berbagai marketplace</p>
          {lastSyncedAt && (
            <p className="text-xs text-gray-500 dark:text-slate-400 mt-1 flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 shrink-0" />
              <span>
                Data terakhir disinkronkan <span className="font-medium">{relativeTime(lastSyncedAt)}</span>
                <span className="text-gray-400 dark:text-slate-500"> · {absoluteTime(lastSyncedAt)}</span>
              </span>
              <HelpTip term="sync.lastSynced" />
            </p>
          )}

          {/* Freshness was the only thing this corner reported, and "baru" is
              not "benar" — every discrepancy chased so far was found by opening
              Seller Centre in another tab and counting by hand. This says
              whether the last run's own numbers agreed with Shopee's. */}
          {syncStatus?.check && syncStatus.check.checked > 0 && (
            <div className="mt-1.5 flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setCheckOpen((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium transition-colors ${
                syncStatus.check.mismatched > 0
                  ? 'border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-950/60'
                  : 'border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-950/60'
              }`}
            >
              {syncStatus.check.mismatched > 0 ? (
                <>
                  <AlertTriangle className="w-3.5 h-3.5" />
                  {syncStatus.check.mismatched} toko tidak cocok dengan Shopee
                </>
              ) : (
                <>
                  <Check className="w-3.5 h-3.5" />
                  Cocok dengan Shopee ({syncStatus.check.matched} toko)
                </>
              )}
              <ChevronDown className={`w-3.5 h-3.5 transition-transform ${checkOpen ? 'rotate-180' : ''}`} />
            </button>
            <HelpTip term="check.shopee" />
            </div>
          )}
        </div>
        <div className="flex items-center gap-2 self-start sm:self-auto">
          <button onClick={handleSync} disabled={syncBusy} className="btn-primary flex items-center gap-2">
            {syncBusy ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <RefreshCw className="w-4 h-4" />
            )}
            <span>{syncBusy && !syncing ? 'Sync sedang berjalan' : 'Sync Pesanan'}</span>
          </button>
          <HelpTip term="btn.syncOrders" />
        </div>
      </div>

      {/* Standing sync health banner — visible without having to press Sync first */}
      {syncStatus && (syncStatus.needsReconnect > 0 || syncStatus.failing > 0 || syncStatus.partial > 0
        || syncStatus.autoSyncRunning === false) && (
        <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 px-4 py-3">
          <div className="flex items-start gap-2 text-sm text-amber-800 dark:text-amber-200">
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
            <div className="space-y-1">
              {/* Nothing is scheduled, so the list only moves when someone
                  presses Sync. Without this the sole clue is a "last synced"
                  stamp that quietly stops advancing. */}
              {syncStatus.autoSyncRunning === false && (
                <p>
                  <span className="font-semibold">Sync otomatis sedang tidak berjalan.</span>{' '}
                  Pesanan baru tidak akan masuk sendiri — tekan &ldquo;Sync Pesanan&rdquo; untuk menarik sekarang.
                  Sistem terus mencoba menyalakannya kembali sendiri.
                </p>
              )}
              {syncStatus.needsReconnect > 0 && (
                <p>
                  <span className="font-semibold">{syncStatus.needsReconnect} toko perlu dihubungkan ulang.</span>{' '}
                  Token Shopee-nya sudah kedaluwarsa, jadi pesanan tidak bisa ditarik sampai diotorisasi ulang di{' '}
                  <button onClick={() => router.push('/admin/stores')} className="underline font-medium">
                    Kelola Toko
                  </button>
                  .
                </p>
              )}
              {/* A partial run is the dangerous one: it looks like it worked,
                  but the statuses it lost were never refreshed, so those rows
                  keep showing whatever they said before. */}
              {syncStatus.partial > 0 && (
                <p>
                  <span className="font-semibold">
                    {syncStatus.partial} toko tersinkron sebagian.
                  </span>{' '}
                  Sebagian status gagal diambil dari Shopee, jadi pesanan pada status itu belum tentu terbarui.
                  Sync berikutnya akan mencoba lagi.
                </p>
              )}
              {syncStatus.stores
                .filter((s) => s.lastSyncStatus === 'ERROR' || s.lastSyncStatus === 'PARTIAL')
                .map((s) => (
                  <p key={s.id} className="text-xs break-words [overflow-wrap:anywhere]">
                    <span className="font-medium">{s.name}</span>
                    {s.lastSyncStatus === 'PARTIAL' && <span className="ml-1">(sebagian)</span>}
                    {s.needsReconnect ? ' — token kedaluwarsa' : ` — ${s.lastSyncError}`}
                  </p>
                ))}
            </div>
          </div>
        </div>
      )}

      {/* Sync has fallen behind, or nothing is consuming the queue.
          Kept apart from the amber banner above, and louder than it, because
          this is the one an operator can fix in a single click — and because the
          failure it reports is otherwise completely silent: every store stays
          "Terhubung", and only the "terakhir disinkronkan" stamp moves. */}
      {syncStatus && (syncIsStale || (syncStatus.redisReady && !syncStatus.workerRunning)) && (
        <div className="rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-900/20 px-4 py-3">
          <div className="flex flex-col sm:flex-row sm:items-center gap-3">
            <div className="flex items-start gap-2 text-sm text-red-800 dark:text-red-200 flex-1">
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
              <div className="space-y-1">
                {syncIsStale && lastSyncedAt && (
                  <p>
                    <span className="font-semibold">
                      Sync terakhir berhasil {relativeTime(lastSyncedAt)}.
                    </span>{' '}
                    Pesanan baru kemungkinan belum masuk — tekan tombol di samping untuk menarik sekarang.
                  </p>
                )}
                {syncStatus.redisReady && !syncStatus.workerRunning && (
                  <p>
                    <span className="font-semibold">Worker sync tidak berjalan.</span>{' '}
                    Sync manual tetap bekerja karena dijalankan langsung di server. Worker akan menyalakan
                    dirinya sendiri dalam beberapa menit; kalau pesan ini bertahan lebih dari 10 menit,
                    periksa service <span className="font-mono">mporder-worker</span>.
                  </p>
                )}
              </div>
            </div>
            <button
              onClick={handleSync}
              disabled={syncBusy}
              className="btn-primary shrink-0 flex items-center justify-center gap-2"
            >
              {syncBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
              <span>Sinkron sekarang</span>
            </button>
          </div>
        </div>
      )}

      {/* The comparison itself, opened only when asked for. Per store, per
          status: what Shopee said against what is stored. */}
      {checkOpen && (
        <div className="card p-4 space-y-4">
          <p className="text-xs text-gray-500 dark:text-slate-400">
            Angka Shopee diambil dari jawaban sync terakhir, dibandingkan dengan isi OrderPro untuk pesanan yang sama.
            Hanya status yang ditanyakan sync yang bisa dibandingkan.
          </p>

          {(syncStatus?.stores || []).filter((st) => st.check).map((store) => {
            const check = store.check!
            // Only the rows that say something. A full tally per store buries
            // the one line that matters behind nine that do not.
            const notable = check.statuses.filter((row) => row.unanswered || row.behind > 0)

            return (
              <div key={store.id} className="rounded-lg border border-gray-200 dark:border-slate-700 p-3">
                <div className="flex items-center justify-between gap-3 mb-1.5">
                  <p className="text-sm font-medium text-gray-900 dark:text-slate-100">{store.name}</p>
                  <span className={`text-xs font-medium ${
                    check.matched
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-amber-700 dark:text-amber-400'
                  }`}>
                    {check.matched ? 'cocok' : 'ada selisih'}
                  </span>
                </div>

                {check.matched ? (
                  <p className="text-xs text-gray-500 dark:text-slate-400">
                    Semua status yang diperiksa cocok dengan Shopee.
                  </p>
                ) : (
                  <div className="space-y-1">
                    {notable.map((row) => (
                      <div key={row.status} className="flex items-center justify-between gap-3 text-xs">
                        <span className="text-gray-600 dark:text-slate-300">
                          {STATUS_LABELS[row.status] || row.status}
                        </span>
                        {row.unanswered ? (
                          /* Shopee answered nothing for this status. Printing a
                             zero here would report a shortfall that does not
                             exist and send the operator chasing it. */
                          <span className="text-amber-700 dark:text-amber-400">
                            Shopee tidak menjawab — {row.local} tersimpan, belum terperiksa
                          </span>
                        ) : (
                          /* Named, not just counted: "1 beda" is a fact, "1
                             tercatat Sudah Diatur" is something to act on. */
                          <span className="text-gray-600 dark:text-slate-300">
                            Shopee <span className="font-medium">{row.shopee}</span>
                            {' · '}
                            <span className="font-medium text-amber-700 dark:text-amber-400">
                              {row.behind} tertinggal
                            </span>
                            {Object.keys(row.behindStatuses).length > 0 && (
                              <span className="text-gray-500 dark:text-slate-400">
                                {' '}(tercatat {Object.entries(row.behindStatuses)
                                  .map(([st, n]) => `${n} ${STATUS_LABELS[st] || st}`)
                                  .join(', ')})
                              </span>
                            )}
                          </span>
                        )}
                      </div>
                    ))}

                    {check.missingLocally > 0 && (
                      <p className="text-xs text-red-600 dark:text-red-400 pt-1">
                        {check.missingLocally} pesanan disebut Shopee tapi tidak tersimpan di sini.
                      </p>
                    )}
                  </div>
                )}

                {/* Shown whether or not the store matched. Shopee not
                    mentioning an order is not a disagreement — it is usually an
                    order that aged out of the window, and reconciliation drains
                    those on its own — so it must not turn the badge amber. But
                    burying it inside the mismatch branch would hide it exactly
                    when everything else looks fine. */}
                {check.staleCandidates > 0 && (
                  <p className="text-xs text-gray-500 dark:text-slate-400 mt-1.5">
                    {check.staleCandidates} pesanan aktif di sini tidak disebut Shopee putaran ini — biasanya sudah di luar jendela 15 hari, dan dibaca ulang sendiri oleh rekonsiliasi.
                  </p>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/* Deadline pressure. Counted across the whole filter rather than the
          open tab, because an order running out of time matters wherever the
          operator happens to be looking. */}
      {(urgency.overdue > 0 || urgency.dueToday > 0) && (
        <div className={`rounded-lg border px-4 py-3 text-sm flex flex-col sm:flex-row sm:items-center gap-3 ${
          urgency.overdue > 0
            ? 'border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-red-800 dark:text-red-200'
            : 'border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200'
        }`}>
          <div className="flex items-start gap-2 flex-1">
            <Clock className="w-4 h-4 mt-0.5 shrink-0" />
            <p>
              {urgency.overdue > 0 && (
                <span className="font-semibold">{urgency.overdue} pesanan lewat batas kirim Shopee</span>
              )}
              {urgency.overdue > 0 && urgency.dueToday > 0 && ' · '}
              {urgency.dueToday > 0 && <span>{urgency.dueToday} jatuh tempo hari ini</span>}
              {' '}<HelpTip term="urgency.banner" />
            </p>
          </div>
          {sort !== 'deadline' && (
            <button
              onClick={() => { setSort('deadline'); setPage(1) }}
              className="btn-secondary self-start sm:self-auto shrink-0"
            >
              Urutkan yang paling mepet
            </button>
          )}
        </div>
      )}

      {/* Orders that exist but cannot be printed yet */}
      {awaitingTracking > 0 && (
        <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 px-4 py-3 text-sm text-slate-700 dark:text-slate-300 flex flex-col sm:flex-row sm:items-center gap-3">
          <div className="flex items-start gap-2 flex-1">
            <Package className="w-4 h-4 mt-0.5 shrink-0" />
            <p>
              <span className="font-semibold">{awaitingTracking} pesanan belum punya nomor resi</span> — kurir belum
              menerbitkannya. Pesanan tetap ditampilkan, tapi belum bisa dicentang untuk dicetak.{' '}
              <HelpTip term="awaiting.tracking" />
            </p>
          </div>
          <div className="flex items-center gap-1.5 self-start sm:self-auto shrink-0">
            <button
              onClick={handleRefreshTrackingAll}
              disabled={bulkBusy}
              className="btn-secondary flex items-center gap-2"
            >
              {bulkBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
              Ambil semua nomor resi
            </button>
            <HelpTip term="btn.refreshTrackingAll" />
          </div>
        </div>
      )}

      {/* Primary tabs — marketplace status, the only counts Seller Centre can
          confirm. Print status moved down into the filter row: it is a local
          flag that no marketplace can vouch for, so it has no business being
          the first thing the operator navigates by. */}
      <div className="card p-1">
        <div className="flex gap-1 overflow-x-auto">
          {ORDER_TABS.map((t) => (
            // The "?" is the button's sibling, not its child: a button cannot
            // nest a button. It sits beside the count so the label stays whole.
            <div key={t.key} className="relative flex flex-1 min-w-0">
              <button
                onClick={() => handleTabChange(t.key)}
                // Label over count on a phone, so all four tabs fit without a
                // sideways scroll that hides "Dikirim" off the edge.
                className={`flex-1 min-w-0 flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-2 py-2 sm:py-2.5 px-1 sm:px-4 rounded-lg text-xs sm:text-sm font-medium transition-colors whitespace-nowrap ${
                  tab === t.key
                    ? 'bg-primary-600 text-white shadow-sm dark:bg-primary-600'
                    : 'text-gray-600 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-700/60'
                }`}
              >
                {t.label}
                <span className={`px-2 py-0.5 rounded-full text-[11px] sm:text-xs leading-none sm:leading-normal ${
                  tab === t.key
                    ? 'bg-white/20 text-white'
                    : 'bg-gray-100 dark:bg-slate-700 text-gray-600 dark:text-slate-300'
                }`}>
                  {tabCounts[t.key]}
                </span>
              </button>
              <HelpTipFor
                prefix="tab"
                value={t.key}
                tone={tab === t.key ? 'inverse' : 'default'}
                className="!absolute right-1.5 bottom-1.5 sm:bottom-auto sm:top-1/2 sm:-translate-y-1/2 sm:right-2"
              />
            </div>
          ))}
        </div>
      </div>

      {/* Sub-tabs, only inside Perlu Dikirim: "Perlu Diproses" still needs a
          shipment arranged, "Telah Diproses" already has one and is waiting to
          be printed. Two different jobs, two different buttons. */}
      {tab === 'toShip' && (
        <div className="flex justify-between sm:justify-start gap-2 sm:gap-4 px-1 overflow-x-auto">
          {ORDER_SUB_TABS.map((st) => (
            <button
              key={st.key}
              onClick={() => handleSubTabChange(st.key)}
              className={`py-1.5 text-xs sm:text-sm font-medium whitespace-nowrap border-b-2 transition-colors ${
                subTab === st.key
                  ? 'border-primary-600 text-primary-700 dark:text-primary-400'
                  : 'border-transparent text-gray-500 dark:text-slate-400 hover:text-gray-700 dark:hover:text-slate-200'
              }`}
            >
              {st.label} <span className="text-xs">({subTabCounts[st.key]})</span>
            </button>
          ))}
          <HelpTip term="subtab.group" className="self-center mr-1.5" />
        </div>
      )}

      {/* Filters */}
      <div className="card p-4">
        <form onSubmit={handleSearch} className="space-y-3">
          {/* Search bar */}
          <div className="flex gap-2 sm:gap-3">
            <div className="flex-1 min-w-0 relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 dark:text-slate-500" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Order ID / nama buyer"
                className="input pl-10 pr-9"
              />
              <span className="absolute right-2.5 top-1/2 -translate-y-1/2 flex">
                <HelpTip term="filter.search" />
              </span>
            </div>
            <button type="submit" className="btn-secondary px-3 sm:px-4" aria-label="Cari">
              <Search className="w-4 h-4" />
              <span className="hidden sm:inline">Cari</span>
            </button>
            {/* Phones only: eight dropdowns stacked above the list pushed the
                first order a full screen down. */}
            <button
              type="button"
              onClick={() => setFiltersOpen((v) => !v)}
              className={`sm:hidden btn-secondary px-3 relative ${filtersOpen ? 'ring-2 ring-primary-500/30' : ''}`}
              aria-expanded={filtersOpen}
              aria-label="Filter"
            >
              <Filter className="w-4 h-4" />
              {activeFilterCount > 0 && (
                <span className="absolute -top-1.5 -right-1.5 min-w-[18px] h-[18px] px-1 rounded-full bg-primary-600 text-white text-[10px] font-semibold flex items-center justify-center">
                  {activeFilterCount}
                </span>
              )}
            </button>
            {hasActiveFilters && (
              <button type="button" onClick={clearFilters} className="btn-ghost px-3 sm:px-4 text-red-600 dark:text-red-400" aria-label="Reset filter">
                <X className="w-4 h-4" />
                <span className="hidden sm:inline">Reset</span>
              </button>
            )}
          </div>

          {/* Filter row */}
          <div className={`${filtersOpen ? 'grid' : 'hidden'} sm:grid grid-cols-2 sm:grid-cols-3 lg:flex lg:flex-wrap gap-x-2.5 gap-y-3`}>
            <FilterField label="Platform" term="filter.platform" className="lg:min-w-[130px]">
              <select value={platform} onChange={(e) => { setPlatform(e.target.value); setPage(1) }} className="input w-full">
                <option value="">Semua Platform</option>
                <option value="SHOPEE">Shopee</option>
                <option value="TIKTOK">TikTok</option>
              </select>
            </FilterField>

            <FilterField label="Toko" term="filter.store" className="lg:min-w-[150px]">
              <select value={storeId} onChange={(e) => { setStoreId(e.target.value); setPage(1) }} className="input w-full">
                <option value="">Semua Toko</option>
                {stores.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </FilterField>

            {/* Only the statuses the active tab covers. Offering one it does
                not would hand the operator a choice that can only ever come
                back empty. On "Semua" the full list is available, which is how
                Dibatalkan and Selesai stay reachable while they have no tab. */}
            <FilterField label="Status" term="filter.status" className="lg:min-w-[140px]">
              <select
                value={status}
                onChange={(e) => { setStatus(e.target.value); setPage(1) }}
                className="input w-full"
                aria-label="Status pesanan"
              >
                <option value="">Semua Status</option>
                {(TAB_STATUSES[tab] ?? Object.keys(STATUS_LABELS)).map((st) => (
                  <option key={st} value={st}>{STATUS_LABELS[st] || st}</option>
                ))}
              </select>
            </FilterField>

            {/* Demoted from the page's main tabs — see the comment there. */}
            <FilterField label="Status Cetak" term="filter.print" className="lg:min-w-[150px]">
              <select
                value={printFilter}
                onChange={(e) => handlePrintFilterChange(e.target.value as PrintFilter)}
                className="input w-full"
                aria-label="Status cetak"
              >
                <option value="semua">Semua Status Cetak</option>
                <option value="belum">Belum Dicetak ({counts.belumDicetak})</option>
                <option value="sudah">Sudah Dicetak ({counts.sudahDicetak})</option>
              </select>
            </FilterField>

            <FilterField label="Urutkan" term="filter.sort" className="lg:min-w-[150px]">
              <select
                value={sort}
                onChange={(e) => { setSort(e.target.value as SortKey); setPage(1) }}
                className="input w-full"
                aria-label="Urutkan"
              >
                {SORT_OPTIONS.map((o) => (
                  <option key={o.key} value={o.key}>Urutkan: {o.label}</option>
                ))}
              </select>
            </FilterField>

            <FilterField label="Kurir" term="filter.courier" className="lg:min-w-[150px]">
              <select
                value={courier}
                onChange={(e) => { setCourier(e.target.value); setPage(1) }}
                className="input w-full"
                aria-label="Kurir"
              >
                <option value="">Semua Kurir</option>
                {/* Keep the active value selectable even when the current store
                    filter no longer lists it — otherwise the box reads "Semua
                    Kurir" while a courier filter is still narrowing the table. */}
                {(couriers.includes(courier) || !courier ? couriers : [courier, ...couriers]).map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </FilterField>

            <FilterField label="Dari tanggal" term="filter.dateFrom">
              <input
                type="date"
                value={dateFrom}
                onChange={(e) => { setDateFrom(e.target.value); setPage(1) }}
                className="input w-full"
                placeholder="Dari"
              />
            </FilterField>

            <FilterField label="Sampai tanggal" term="filter.dateTo">
              <input
                type="date"
                value={dateTo}
                onChange={(e) => { setDateTo(e.target.value); setPage(1) }}
                className="input w-full"
                placeholder="Sampai"
              />
            </FilterField>
          </div>
        </form>
      </div>

      {/* Table */}
      <div className="card overflow-hidden">
        {/* Pagination, above the rows: with 20-500 orders on screen the
            controls were a full scroll away from the filters that change what
            they page through. Rendered whenever there are rows, not only when
            the list spills past one page — the page-size control lives here,
            and hiding it at 500-per-page would strand the operator with no way
            back to 20. */}
        {total > 0 && (
          <div className="px-3 sm:px-4 py-3 border-b border-gray-200 dark:border-slate-700 flex flex-col sm:flex-row items-center justify-between gap-3 bg-gray-50 dark:bg-slate-800/80">
            <div className="flex items-center justify-between sm:justify-start gap-3 w-full sm:w-auto">
              <p className="text-xs sm:text-sm text-gray-500 dark:text-slate-400">
                Menampilkan {(page - 1) * limit + 1}–{Math.min(page * limit, total)} dari {total} pesanan
              </p>
              <div className="flex items-center gap-1.5 shrink-0">
                <select
                  value={limit}
                  onChange={(e) => { setLimit(Number(e.target.value)); setPage(1) }}
                  className="input py-1 text-sm w-auto min-w-[110px]"
                  aria-label="Jumlah per halaman"
                >
                  {[20, 50, 100, 200, 500].map((n) => (
                    <option key={n} value={n}>{n} / halaman</option>
                  ))}
                </select>
                <HelpTip term="filter.perPage" />
              </div>
            </div>
            <div className="flex items-center justify-between sm:justify-end gap-2 w-full sm:w-auto flex-wrap">
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={handleExportOrders}
                  disabled={exporting || loading}
                  className="btn-secondary flex items-center gap-2 text-sm py-1.5"
                >
                  {exporting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
                  <span>{exporting ? 'Mengunduh…' : 'Export Excel'}</span>
                </button>
                <HelpTip term="btn.exportOrders" />
              </div>
              {totalPages > 1 && (
              <div className="flex items-center gap-1">
                <button
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    disabled={page === 1}
                    className="btn-ghost p-2"
                  >
                    <ChevronLeft className="w-4 h-4" />
                  </button>
                  {Array.from({ length: Math.min(5, totalPages) }, (_, i) => {
                    const pageNum = Math.max(1, Math.min(page - 2, totalPages - 4)) + i
                    if (pageNum > totalPages) return null
                    return (
                      <button
                        key={pageNum}
                        onClick={() => setPage(pageNum)}
                        className={`w-9 h-9 rounded-lg text-sm font-medium transition-colors ${
                          page === pageNum
                            ? 'bg-primary-600 text-white'
                            : 'text-gray-600 dark:text-slate-400 hover:bg-gray-100 dark:hover:bg-slate-700'
                        }`}
                      >
                        {pageNum}
                      </button>
                    )
                  })}
                  <button
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                    disabled={page === totalPages}
                    className="btn-ghost p-2"
                  >
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </div>
                )}
            </div>
            </div>
          )}
          {/* Below `lg`, one card per order. Eleven columns squeezed into a phone
              width left the order ID and product names one letter per line. */}
          <div className="lg:hidden">
            {!loading && orders.length > 0 && (selectableUnprinted.length > 0 || selectablePrinted.length > 0) && (
              <div className="flex items-center gap-4 px-3 py-2 border-b border-gray-200 dark:border-slate-700 text-xs text-gray-600 dark:text-slate-300">
                <span className="inline-flex items-center gap-1 text-gray-400 dark:text-slate-500">
                  Pilih semua <HelpTip term="select.all" />
                </span>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={allOf(selectableUnprinted)}
                    onChange={() => toggleSelectGroup(selectableUnprinted)}
                    disabled={selectableUnprinted.length === 0}
                    className="w-4 h-4 rounded border-gray-300 text-primary-600 focus:ring-primary-500 disabled:opacity-40"
                  />
                  Belum dicetak
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={allOf(selectablePrinted)}
                    onChange={() => toggleSelectGroup(selectablePrinted)}
                    disabled={selectablePrinted.length === 0}
                    className="w-4 h-4 rounded border-gray-300 text-amber-500 focus:ring-amber-400 disabled:opacity-40"
                  />
                  Sudah dicetak
                </label>
              </div>
            )}
            {loading ? (
              <div className="px-4 py-16 text-center">
                <Loader2 className="w-8 h-8 animate-spin text-primary-600 mx-auto" />
                <p className="text-sm text-gray-500 dark:text-slate-400 mt-2">Memuat pesanan...</p>
              </div>
            ) : orders.length === 0 ? (
              <div className="px-4 py-16 text-center">
                <Package className="w-12 h-12 text-gray-300 dark:text-slate-600 mx-auto mb-3" />
                <p className="font-medium text-gray-900 dark:text-slate-200">Tidak ada pesanan</p>
                <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
                  {hasActiveFilters
                    ? 'Coba ubah filter atau kata kunci pencarian'
                    : 'Belum ada pesanan hari ini. Ubah rentang tanggal untuk melihat hari lain, atau klik "Sync" untuk mengambil pesanan terbaru'}
                </p>
              </div>
            ) : (
              <ul className="divide-y divide-gray-100 dark:divide-slate-700/60">
                {orders.map((order) => {
                  const enabled = isCheckboxEnabled(order)
                  const deadline = shipDeadline(order.shipByDate)
                  return (
                    <li
                      key={order.id}
                      className={`flex gap-3 px-3 py-3 transition-colors ${
                        selected.has(order.id) ? 'bg-primary-50/70 dark:bg-primary-950/30' : ''
                      }`}
                    >
                      {/* The whole strip is the tap target — a bare 16px box is
                          too small to hit reliably with a thumb. */}
                      <label
                        className={`-my-3 -ml-3 pl-3 pr-1 py-3 flex items-start ${enabled ? 'cursor-pointer' : ''}`}
                        title={enabled ? undefined : checkboxDisabledReason(order)}
                      >
                        <input
                          type="checkbox"
                          checked={selected.has(order.id)}
                          onChange={() => toggleSelect(order.id)}
                          disabled={!enabled}
                          className="mt-0.5 w-5 h-5 rounded border-gray-300 text-primary-600 focus:ring-primary-500 disabled:opacity-30"
                        />
                      </label>

                      <div className="min-w-0 flex-1 space-y-2">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="font-mono text-xs font-semibold text-gray-900 dark:text-slate-100 break-all">
                              {order.orderId}
                            </p>
                            <p className="text-xs text-gray-500 dark:text-slate-400 truncate">
                              {order.platform !== 'SHOPEE' && (
                                <span className={`${platformBadgeClass[order.platform] || 'badge'} mr-1 !px-1.5 !py-0 text-[10px]`}>
                                  {order.platform}
                                </span>
                              )}
                              {order.storeName} · {order.buyerName}
                            </p>
                          </div>
                          <div className="flex items-center gap-1 shrink-0 -mt-1 -mr-1">
                            <span className={`${statusBadgeClass[order.status] || 'badge'} whitespace-nowrap`}>
                              {STATUS_LABELS[order.status] || order.status.replace(/_/g, ' ')}
                            </span>
                            <HelpTipFor prefix="status" value={order.status} />
                            <OrderActions order={order} onDone={() => fetchOrders({ background: true })} />
                          </div>
                        </div>

                        {order.items.length > 0 && (
                          <div className="space-y-0.5">
                            {order.items.slice(0, 2).map((it, idx) => (
                              <p key={idx} className="text-[13px] leading-snug text-gray-800 dark:text-slate-200 line-clamp-2">
                                <span className="font-semibold text-gray-500 dark:text-slate-400">{it.quantity}×</span>{' '}
                                {it.name}
                                {it.variant && <span className="text-gray-500 dark:text-slate-400"> · {it.variant}</span>}
                              </p>
                            ))}
                            {order.items.length > 2 && (
                              <p className="text-xs text-gray-400 dark:text-slate-500">+{order.items.length - 2} produk lain</p>
                            )}
                          </div>
                        )}

                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                          <span className="inline-flex items-center gap-1 text-gray-600 dark:text-slate-300">
                            <Truck className="w-3.5 h-3.5 text-gray-400 dark:text-slate-500" />
                            {order.courier}
                          </span>
                          {order.trackingNumber && (
                            <span className="font-mono text-[11px] text-gray-500 dark:text-slate-400 break-all">{order.trackingNumber}</span>
                          )}
                          {deadline && (
                            <span className="inline-flex items-center gap-1">
                              <span className={`inline-flex items-center gap-1 ${DEADLINE_TONES[deadline.tone]}`} title={deadline.title}>
                                <Clock className="w-3.5 h-3.5" />
                                {deadline.label}
                              </span>
                              <HelpTip term="col.deadline" />
                            </span>
                          )}
                          {order.logisticsStatus && (
                            <span className="inline-flex items-center gap-1 text-gray-400 dark:text-slate-500">
                              {logisticsLabel[order.logisticsStatus] || order.logisticsStatus}
                              <HelpTipFor prefix="logistics" value={order.logisticsStatus} />
                            </span>
                          )}
                          {order.printed && <PrintBadge order={order} />}
                        </div>
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          <div className="hidden lg:block overflow-x-auto">
            <table className="w-full table-fixed">
              <colgroup>
                <col className="w-[64px]" />
                <col className="w-[12%]" />
                <col className="w-[8%]" />
                <col className="w-[8%]" />
                <col className="w-[10%]" />
                <col className="w-[16%]" />
                <col className="w-[10%]" />
                <col className="w-[17%]" />
                <col className="w-[9%]" />
                <col className="w-[8%]" />
                <col className="w-[52px]" />
              </colgroup>
              <thead className="bg-gray-50 dark:bg-slate-800/80 border-b border-gray-200 dark:border-slate-700">
                <tr>
                  <th className="table-header normal-case tracking-normal">
                    <div className="flex flex-col gap-1 text-[10px] font-medium">
                      <label
                        className="flex items-center gap-1 cursor-pointer"
                        title="Pilih semua pesanan yang belum dicetak di halaman ini"
                      >
                        <input
                          type="checkbox"
                          checked={allOf(selectableUnprinted)}
                          onChange={() => toggleSelectGroup(selectableUnprinted)}
                          disabled={selectableUnprinted.length === 0}
                          className="rounded border-gray-300 text-primary-600 focus:ring-primary-500 disabled:opacity-40"
                        />
                        Belum
                      </label>
                      <label
                        className="flex items-center gap-1 cursor-pointer"
                        title="Pilih semua pesanan yang sudah dicetak di halaman ini (untuk cetak ulang)"
                      >
                        <input
                          type="checkbox"
                          checked={allOf(selectablePrinted)}
                          onChange={() => toggleSelectGroup(selectablePrinted)}
                          disabled={selectablePrinted.length === 0}
                          className="rounded border-gray-300 text-amber-500 focus:ring-amber-400 disabled:opacity-40"
                        />
                        Sudah
                      </label>
                      <HelpTip term="select.all" />
                    </div>
                  </th>
                  <th className="table-header"><Labelled term="col.orderId">Order ID</Labelled></th>
                  <th className="table-header">Toko</th>
                  <th className="table-header">Platform</th>
                  <th className="table-header">Pembeli</th>
                  <th className="table-header"><Labelled term="col.products">Produk</Labelled></th>
                  <th className="table-header"><Labelled term="col.courier">Kurir</Labelled></th>
                  <th className="table-header"><Labelled term="col.status">Status</Labelled></th>
                  <th className="table-header"><Labelled term="col.deadline">Batas Kirim</Labelled></th>
                  <th className="table-header">Tanggal</th>
                  <th className="table-header"><Labelled term="col.actions">Aksi</Labelled></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-slate-700/60">
                {loading ? (
                  <tr>
                    <td colSpan={11} className="px-4 py-16 text-center">
                      <Loader2 className="w-8 h-8 animate-spin text-primary-600 mx-auto" />
                      <p className="text-sm text-gray-500 dark:text-slate-400 mt-2">Memuat pesanan...</p>
                    </td>
                  </tr>
                ) : orders.length === 0 ? (
                  <tr>
                    <td colSpan={11} className="px-4 py-16 text-center">
                      <Package className="w-12 h-12 text-gray-300 dark:text-slate-600 mx-auto mb-3" />
                      <p className="font-medium text-gray-900 dark:text-slate-200">Tidak ada pesanan</p>
                      <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
                        {hasActiveFilters
                          ? 'Coba ubah filter atau kata kunci pencarian'
                          : 'Belum ada pesanan hari ini. Ubah rentang tanggal untuk melihat hari lain, atau klik "Sync" untuk mengambil pesanan terbaru'}
                      </p>
                    </td>
                  </tr>
                ) : (
                  orders.map((order) => {
                    const enabled = isCheckboxEnabled(order)
                    return (
                      <tr key={order.id} className="hover:bg-gray-50 dark:hover:bg-slate-700/40 transition-colors">
                        {/* The title sits on the cell: a disabled input fires no
                            mouse events in some browsers, so its own tooltip may
                            never show. */}
                        <td className="table-cell" title={enabled ? undefined : checkboxDisabledReason(order)}>
                          <input
                            type="checkbox"
                            checked={selected.has(order.id)}
                            onChange={() => toggleSelect(order.id)}
                            disabled={!enabled}
                            className="rounded border-gray-300 text-primary-600 focus:ring-primary-500 disabled:opacity-40"
                          />
                        </td>
                        <td className="table-cell font-mono text-xs font-medium text-gray-900 dark:text-slate-100 break-all">
                          {order.orderId}
                          {order.packageNumber && (
                            <p className="text-[10px] text-gray-400 dark:text-slate-500 break-all" title="Nomor paket">
                              pkg {order.packageNumber}
                            </p>
                          )}
                          {order.printed && (
                            <div className="mt-1 font-sans">
                              <PrintBadge order={order} />
                            </div>
                          )}
                        </td>
                        <td className="table-cell text-sm break-words">{order.storeName}</td>
                        <td className="table-cell">
                          <span className={platformBadgeClass[order.platform] || 'badge'}>
                            {order.platform}
                          </span>
                        </td>
                        <td className="table-cell text-sm break-words">{order.buyerName}</td>
                        <td className="table-cell">
                          {order.items.length === 0 ? (
                            <span className="text-xs text-gray-400 dark:text-slate-500">—</span>
                          ) : (
                            <div
                              className="space-y-0.5"
                              title={order.items
                                .map((it) => `${it.quantity}x ${it.name}${it.variant ? ` (${it.variant})` : ''}`)
                                .join('\n')}
                            >
                              {order.items.slice(0, 2).map((it, idx) => (
                                <p key={idx} className="text-xs text-gray-700 dark:text-slate-300 break-words">
                                  <span className="text-gray-400 dark:text-slate-500 font-mono text-[10px]">
                                    {it.quantity}x
                                  </span>{' '}
                                  {it.name}
                                </p>
                              ))}
                              {order.items.length > 2 && (
                                <p className="text-xs text-gray-400 dark:text-slate-500">
                                  +{order.items.length - 2} produk lain
                                </p>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="table-cell text-sm break-words">
                          <div>
                            <p>{order.courier}</p>
                            {order.trackingNumber && (
                              <p className="text-[10px] text-gray-400 dark:text-slate-500 font-mono break-all">{order.trackingNumber}</p>
                            )}
                          </div>
                        </td>
                        <td className="table-cell">
                          <div className="flex flex-wrap items-center gap-1">
                            <span className={`${statusBadgeClass[order.status] || 'badge'} whitespace-nowrap`}>
                              {STATUS_LABELS[order.status] || order.status.replace(/_/g, ' ')}
                            </span>
                            <HelpTipFor prefix="status" value={order.status} />
                          </div>
                          {order.logisticsStatus && (
                            <p className="text-[10px] text-gray-400 dark:text-slate-500 mt-1 flex flex-wrap items-center gap-1">
                              {logisticsLabel[order.logisticsStatus] || order.logisticsStatus}
                              <HelpTipFor prefix="logistics" value={order.logisticsStatus} />
                            </p>
                          )}
                        </td>
                        {/* Blank rather than guessed when Shopee never sent a
                            deadline — an invented "aman" would be read as one. */}
                        <td className="table-cell text-xs whitespace-nowrap">
                          {(() => {
                            const deadline = shipDeadline(order.shipByDate)
                            if (!deadline) return <span className="text-gray-300 dark:text-slate-600">—</span>
                            return (
                              <span className={DEADLINE_TONES[deadline.tone]} title={deadline.title}>
                                {deadline.label}
                              </span>
                            )
                          })()}
                        </td>
                        <td className="table-cell text-xs text-gray-500 dark:text-slate-400 whitespace-nowrap">
                          {new Date(order.createdAt).toLocaleDateString('id-ID', {
                            day: '2-digit',
                            month: 'short',
                            year: 'numeric',
                          })}
                        </td>
                        <td className="table-cell">
                          <OrderActions order={order} onDone={() => fetchOrders({ background: true })} />
                        </td>
                      </tr>
                    )
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Bulk action result — only when no selection bar is showing.
            The bulk actions live in a bar fixed to the bottom of the viewport, but
            this message renders in normal page flow below a long table. Pressing a
            button there produced a result the operator never saw: it landed
            off-screen, behind or above the bar. While a selection exists the
            message is rendered inside that bar instead (see below), so it appears
            where the click happened. */}
        {bulkMessage && selected.size === 0 && (
          <div
            className={`rounded-lg border px-4 py-3 text-sm flex items-start justify-between gap-4 ${
              bulkMessage.type === 'success'
                ? 'bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800 text-green-700 dark:text-green-300'
                : 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800 text-red-700 dark:text-red-300'
            }`}
          >
            <span>{bulkMessage.text}</span>
            <button onClick={() => setBulkMessage(null)} className="shrink-0">
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {reprintConfirmPlatform && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
            onClick={() => setReprintConfirmPlatform(null)}
          >
            <div className="card w-full max-w-md p-5 space-y-3" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-start justify-between gap-4">
                <h3 className="font-semibold text-gray-900 dark:text-slate-100">Cetak ulang resi?</h3>
                <button onClick={() => setReprintConfirmPlatform(null)} className="btn-ghost p-1">
                  <X className="w-4 h-4" />
                </button>
              </div>
              <p className="text-sm text-gray-700 dark:text-slate-300">
                <span className="font-semibold">{reprintTargetReprints.length}</span> dari {reprintTargetOrders.length} pesanan
                ini <span className="font-semibold">sudah pernah dicetak</span>. Nomor resinya tetap sama.
              </p>
              <div className="rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 px-3 py-2 text-sm text-amber-800 dark:text-amber-200">
                Buang label lama pesanan ini sebelum menempel yang baru. Dua label dengan resi yang sama
                bisa tertempel di paket yang salah.
              </div>
              <div className="flex justify-end gap-2 pt-1">
                <button onClick={() => setReprintConfirmPlatform(null)} className="btn-secondary">Batal</button>
                <button
                  onClick={() => handleDownloadAwb(reprintConfirmPlatform, true)}
                  className={`btn text-white ${reprintConfirmPlatform === 'TIKTOK' ? 'bg-tiktok hover:bg-gray-800' : 'bg-shopee hover:bg-orange-600'}`}
                >
                  <Printer className="w-4 h-4" />
                  Ya, cetak {reprintTargetOrders.length} resi
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Bulk ship dialog. Shopee will not accept a pickup without an address
            and a time slot, and those are a shop-level setting — so the operator
            chooses once here and the whole selection is shipped with it. */}
        {massShipOpen && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
            onClick={() => { if (!bulkBusy) setMassShipOpen(false) }}
          >
            <div
              className="card w-full max-w-2xl p-5 space-y-3 max-h-[85vh] overflow-y-auto"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h3 className="font-semibold text-gray-900 dark:text-slate-100">Kirim Massal</h3>
                  <p className="text-xs text-gray-500 dark:text-slate-400 mt-0.5">
                    {shippableSelected.length} pesanan
                    {massShipOptions ? ` · ${massShipOptions.groups.length} kurir` : ''}
                  </p>
                </div>
                <button onClick={() => setMassShipOpen(false)} disabled={bulkBusy} className="btn-ghost p-1">
                  <X className="w-4 h-4" />
                </button>
              </div>

              {bulkMessage?.type === 'error' && (
                <div className="rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 px-3 py-2 text-sm text-red-700 dark:text-red-300 break-words [overflow-wrap:anywhere]">
                  {bulkMessage.text}
                </div>
              )}

              {bulkBusy && !massShipOptions && (
                <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-slate-400">
                  <Loader2 className="w-4 h-4 animate-spin" /> Menghubungi Shopee…
                </div>
              )}

              {massShipOptions && (
                <>
                  {/* One card per courier. KB Rule #2 still holds — exactly one
                      mode per shipment — it is simply decided per courier now,
                      because a pickup slot belongs to one courier's own schedule
                      and a shared one is rejected for everybody else. */}
                  {shippableGroups.map((group) => {
                    const choice = massChoices[group.key]
                    if (!choice) return null
                    const addresses = group.pickup?.address_list || []
                    const address = addresses.find((a) => a.address_id === choice.addressId)
                    const slots = address?.time_slot_list || []
                    const canPickup = group.availableModes.includes('pickup')
                    const canDropoff = group.availableModes.includes('dropoff')

                    return (
                      <div key={group.key} className="rounded-lg border border-gray-200 dark:border-slate-700 p-3 space-y-2.5">
                        <div className="flex items-start justify-between gap-3">
                          <div>
                            <p className="text-sm font-medium text-gray-900 dark:text-slate-100">{group.courier}</p>
                            <p className="text-xs text-gray-500 dark:text-slate-400">
                              {group.storeName} · {keptIds(group.orderRowIds).length} pesanan
                            </p>
                          </div>
                          <div className="flex items-start gap-2 shrink-0">
                          {canPickup && canDropoff ? (
                            <div className="flex gap-1 shrink-0">
                              {([
                                { key: 'pickup' as const, label: 'Dijemput' },
                                { key: 'dropoff' as const, label: 'Ke counter' },
                              ]).map((m) => (
                                <button
                                  key={m.key}
                                  type="button"
                                  disabled={bulkBusy}
                                  onClick={() => setChoice(group.key, { mode: m.key })}
                                  className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-40 ${
                                    choice.mode === m.key
                                      ? 'border-primary-600 bg-primary-50 text-primary-700 dark:bg-primary-900/30 dark:text-primary-300'
                                      : 'border-gray-200 dark:border-slate-700 text-gray-600 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-slate-800'
                                  }`}
                                >
                                  {m.label}
                                </button>
                              ))}
                            </div>
                          ) : (
                            /* Only one mode on offer — say which, rather than
                               showing a toggle that cannot move. */
                            <span className="text-xs text-gray-500 dark:text-slate-400 shrink-0 pt-0.5">
                              {canPickup ? 'Dijemput kurir' : 'Antar ke counter'}
                            </span>
                          )}
                            <button
                              type="button"
                              disabled={bulkBusy}
                              onClick={() => excludeFromMass(group.orderRowIds)}
                              className="p-1 text-red-500 hover:text-red-700 disabled:opacity-40"
                              aria-label={`Keluarkan semua pesanan ${group.courier} dari proses ini`}
                              title={`Keluarkan semua pesanan ${group.courier} dari proses ini`}
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </div>

                        <MassOrderList ids={keptIds(group.orderRowIds)} orderById={orderById} onRemove={excludeFromMass} disabled={bulkBusy} />

                        {/* The rule is the operators' own — Shopee offers
                            pickup for these couriers regardless — so it is stated
                            rather than enforced, and only shouts when the choice
                            actually contradicts it. */}
                        {group.dropoffOnly && (
                          <p className={`rounded-md border px-2.5 py-1.5 text-xs ${
                            choice.mode === 'pickup'
                              ? 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800 text-red-700 dark:text-red-300'
                              : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                          }`}>
                            {choice.mode === 'pickup'
                              ? `${group.courier} tidak menjemput paket — pilih "Ke counter", atau pengiriman ini akan menunggu kurir yang tidak datang.`
                              : `${group.courier} tidak bisa dijemput, jadi paket diantar ke counter.`}
                          </p>
                        )}

                        {choice.mode === 'dropoff' && (group.infoNeeded?.dropoff?.length ?? 0) > 0 && (
                          <p className="rounded-md bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 px-2.5 py-1.5 text-xs text-amber-700 dark:text-amber-300">
                            Channel ini meminta data tambahan untuk drop-off ({group.infoNeeded?.dropoff?.join(', ')}),
                            yang belum bisa diisi dari sini. Pesanan yang ditolak akan dilaporkan satu per satu.
                          </p>
                        )}

                        {choice.mode === 'pickup' && (
                          addresses.length === 0 && group.pickupSlotOptional ? (
                            <p className="rounded-md bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 px-2.5 py-1.5 text-xs text-slate-600 dark:text-slate-300">
                              TikTok Shop menggunakan alamat & jadwal penjemputan default dari Seller Center.
                            </p>
                          ) : (
                            <div className="grid sm:grid-cols-2 gap-2">
                              <select
                                className="input text-sm"
                                aria-label={`Alamat penjemputan ${group.courier}`}
                                value={choice.addressId ?? ''}
                                disabled={bulkBusy}
                                onChange={(e) => {
                                  const id = Number(e.target.value)
                                  const addr = addresses.find((a) => a.address_id === id)
                                  setChoice(group.key, {
                                    addressId: id,
                                    pickupTimeId: addr?.time_slot_list?.[0]?.pickup_time_id || '',
                                  })
                                }}
                              >
                                {addresses.map((a) => (
                                  <option key={a.address_id} value={a.address_id}>
                                    {[a.address, a.city, a.state].filter(Boolean).join(', ') || `Alamat #${a.address_id}`}
                                  </option>
                                ))}
                              </select>

                              <select
                                className="input text-sm"
                                aria-label={`Slot waktu ${group.courier}`}
                                value={choice.pickupTimeId}
                                disabled={bulkBusy || slots.length === 0}
                                onChange={(e) => setChoice(group.key, { pickupTimeId: e.target.value })}
                              >
                                {slots.length === 0 && <option value="">Tidak ada slot tersedia</option>}
                                {slots.map((slot) => (
                                  <option key={slot.pickup_time_id} value={slot.pickup_time_id}>
                                    {slot.time_text ||
                                      (slot.date ? new Date(slot.date * 1000).toLocaleString('id-ID') : slot.pickup_time_id)}
                                  </option>
                                ))}
                              </select>
                            </div>
                          )
                        )}
                      </div>
                    )
                  })}

                  {/* A courier Shopee would not answer for is shown rather than
                      dropped, so the operator knows those orders were left behind
                      instead of working it out from the count afterwards. */}
                  {blockedGroups.length > 0 && (
                    <div className="rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 px-3 py-2 space-y-1">
                      <p className="text-sm font-medium text-amber-800 dark:text-amber-300">Tidak bisa diatur dari sini</p>
                      {blockedGroups.map((g) => (
                        <p key={g.key} className="text-xs text-amber-700 dark:text-amber-300 break-words [overflow-wrap:anywhere]">
                          {g.courier} · {g.orderRowIds.length} pesanan — {g.error}
                        </p>
                      ))}
                    </div>
                  )}

                  <ExcludedNote count={massExcluded.size} onRestore={() => setMassExcluded(new Set())} disabled={bulkBusy} />

                  <p className="text-xs text-gray-500 dark:text-slate-400">
                    Tiap kurir dikirim dengan jadwalnya sendiri, satu per satu ke Shopee. Nomor resi tidak
                    ditunggu di sini — akan terisi pada sync berikutnya.
                  </p>

                  <div className="flex justify-end gap-2 pt-2">
                    <button onClick={() => setMassShipOpen(false)} disabled={bulkBusy} className="btn-ghost">
                      Batal
                    </button>
                    {/* Left enabled when a schedule is missing: handleMassShip
                        names the courier that still needs one, which a dead
                        button never could. */}
                    <button
                      onClick={handleMassShip}
                      disabled={bulkBusy || shippableGroups.length === 0}
                      className="btn-primary"
                    >
                      {bulkBusy && <Loader2 className="w-4 h-4 animate-spin" />}
                      {bulkProgress
                        ? `Mengirim ${bulkProgress.done}/${bulkProgress.total}…`
                        : `Kirim ${groupedOrderCount} pesanan`}
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {/* Bulk pickup re-scheduling. Same per-courier shape as Kirim Massal and
            for the same reason — a pickup slot id belongs to one courier's own
            schedule — but with no mode to choose: a retry is always a pickup. */}
        {massRetryOpen && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
            onClick={() => { if (!bulkBusy) setMassRetryOpen(false) }}
          >
            <div
              className="card w-full max-w-2xl p-5 space-y-3 max-h-[85vh] overflow-y-auto"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h3 className="font-semibold text-gray-900 dark:text-slate-100">Jadwalkan Ulang Pickup</h3>
                  <p className="text-xs text-gray-500 dark:text-slate-400 mt-0.5">
                    {retrySelected.length} pesanan
                    {massRetryOptions ? ` · ${massRetryOptions.groups.length} kurir` : ''}
                  </p>
                </div>
                <button onClick={() => setMassRetryOpen(false)} disabled={bulkBusy} className="btn-ghost p-1">
                  <X className="w-4 h-4" />
                </button>
              </div>

              {bulkMessage?.type === 'error' && (
                <div className="rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 px-3 py-2 text-sm text-red-700 dark:text-red-300 break-words [overflow-wrap:anywhere]">
                  {bulkMessage.text}
                </div>
              )}

              {bulkBusy && !massRetryOptions && (
                <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-slate-400">
                  <Loader2 className="w-4 h-4 animate-spin" /> Menghubungi Shopee…
                </div>
              )}

              {massRetryOptions && (
                <>
                  {retryGroups.map((group) => {
                    const choice = retryChoices[group.key]
                    if (!choice) return null
                    const addresses = group.pickup?.address_list || []
                    const address = addresses.find((a) => a.address_id === choice.addressId)
                    const slots = address?.time_slot_list || []

                    return (
                      <div key={group.key} className="rounded-lg border border-gray-200 dark:border-slate-700 p-3 space-y-2.5">
                        <div className="flex items-start justify-between gap-3">
                          <div>
                            <p className="text-sm font-medium text-gray-900 dark:text-slate-100">{group.courier}</p>
                            <p className="text-xs text-gray-500 dark:text-slate-400">
                              {group.storeName} · {keptIds(group.orderRowIds).length} pesanan
                            </p>
                          </div>
                          <button
                            type="button"
                            disabled={bulkBusy}
                            onClick={() => excludeFromMass(group.orderRowIds)}
                            className="p-1 text-red-500 hover:text-red-700 disabled:opacity-40 shrink-0"
                            aria-label={`Keluarkan semua pesanan ${group.courier} dari proses ini`}
                            title={`Keluarkan semua pesanan ${group.courier} dari proses ini`}
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>

                        <MassOrderList ids={keptIds(group.orderRowIds)} orderById={orderById} onRemove={excludeFromMass} disabled={bulkBusy} />

                        {/* Worth saying here too: re-booking a collection from a
                            courier that does not collect just fails again. */}
                        {group.dropoffOnly && (
                          <p className="rounded-md border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 px-2.5 py-1.5 text-xs text-red-700 dark:text-red-300">
                            {group.courier} tidak menjemput paket — penjemputan ulang kemungkinan besar gagal lagi. Antar ke counter.
                          </p>
                        )}

                        <div className="grid sm:grid-cols-2 gap-2">
                          <select
                            className="input text-sm"
                            aria-label={`Alamat penjemputan ${group.courier}`}
                            value={choice.addressId ?? ''}
                            disabled={bulkBusy}
                            onChange={(e) => {
                              const id = Number(e.target.value)
                              const addr = addresses.find((a) => a.address_id === id)
                              setRetryChoice(group.key, {
                                addressId: id,
                                pickupTimeId: addr?.time_slot_list?.[0]?.pickup_time_id || '',
                              })
                            }}
                          >
                            {addresses.map((a) => (
                              <option key={a.address_id} value={a.address_id}>
                                {[a.address, a.city, a.state].filter(Boolean).join(', ') || `Alamat #${a.address_id}`}
                              </option>
                            ))}
                          </select>

                          <select
                            className="input text-sm"
                            aria-label={`Slot waktu ${group.courier}`}
                            value={choice.pickupTimeId}
                            disabled={bulkBusy || slots.length === 0}
                            onChange={(e) => setRetryChoice(group.key, { pickupTimeId: e.target.value })}
                          >
                            {slots.length === 0 && <option value="">Tidak ada slot tersedia</option>}
                            {slots.map((slot) => (
                              <option key={slot.pickup_time_id} value={slot.pickup_time_id}>
                                {slot.time_text ||
                                  (slot.date ? new Date(slot.date * 1000).toLocaleString('id-ID') : slot.pickup_time_id)}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                    )
                  })}

                  <ExcludedNote count={massExcluded.size} onRestore={() => setMassExcluded(new Set())} disabled={bulkBusy} />

                  {blockedRetryGroups.length > 0 && (
                    <div className="rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 px-3 py-2 space-y-1">
                      <p className="text-sm font-medium text-amber-800 dark:text-amber-300">Tidak bisa dijadwalkan dari sini</p>
                      {blockedRetryGroups.map((g) => (
                        <p key={g.key} className="text-xs text-amber-700 dark:text-amber-300 break-words [overflow-wrap:anywhere]">
                          {g.courier} · {g.orderRowIds.length} pesanan — {g.error}
                        </p>
                      ))}
                    </div>
                  )}

                  <div className="flex justify-end gap-2 pt-2">
                    <button onClick={() => setMassRetryOpen(false)} disabled={bulkBusy} className="btn-ghost">
                      Batal
                    </button>
                    <button
                      onClick={handleMassRetry}
                      disabled={bulkBusy || retryGroups.length === 0}
                      className="btn-primary"
                    >
                      {bulkBusy && <Loader2 className="w-4 h-4 animate-spin" />}
                      {bulkProgress
                        ? `Menjadwalkan ${bulkProgress.done}/${bulkProgress.total}…`
                        : `Jadwalkan ${retryGroups.reduce((n, g) => n + keptIds(g.orderRowIds).length, 0)} pesanan`}
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {/* Selection Bar */}
        {selected.size > 0 && (
          // The sidebar is only there from `lg`; a fixed `left-64` on a phone
          // pushed the bar's buttons off the right edge of the screen.
          <div className="fixed bottom-0 left-0 lg:left-64 right-0 bg-white dark:bg-slate-800 border-t border-gray-200 dark:border-slate-700 shadow-[0_-4px_12px_rgba(0,0,0,0.06)] px-3 sm:px-6 pt-3 sm:pt-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:pb-4 z-20 max-h-[60vh] overflow-y-auto">
            {bulkMessage && (
              <div
                className={`rounded-lg border px-4 py-3 text-sm flex items-start justify-between gap-4 mb-3 ${
                  bulkMessage.type === 'success'
                    ? 'bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800 text-green-700 dark:text-green-300'
                    : 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800 text-red-700 dark:text-red-300'
                }`}
              >
                <span>{bulkMessage.text}</span>
                <button onClick={() => setBulkMessage(null)} className="shrink-0">
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}
            <div className="flex items-center justify-between gap-2 sm:gap-4 flex-wrap">
              <div className="text-sm text-gray-700 dark:text-slate-300">
                <span className="font-semibold">{selected.size} pesanan</span> dipilih
                {selectedPlatforms.size > 0 && (
                  <span className="text-gray-500 dark:text-slate-400">
                    {' '}({Array.from(selectedPlatforms).join(', ')})
                  </span>
                )}
              </div>
              {/* Tighter buttons on a phone so the usual pair — Sinkron and one
                  action — share a row instead of stacking three deep. */}
              <div className="flex items-center gap-2 sm:gap-3 flex-wrap max-sm:[&_button:not([data-helptip])]:px-3 max-sm:[&_button:not([data-helptip])]:py-2 max-sm:[&_button:not([data-helptip])]:text-xs">
                {/* First in the row because it comes first in the work: sync the
                    selection, then act on it. */}
                {syncSelected.length > 0 && (
                  <div className="flex items-center gap-1">
                    <button
                      onClick={handleSyncSelected}
                      disabled={bulkBusy}
                      className="btn-secondary flex items-center gap-2"
                    >
                      {bulkBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
                      Sinkron ({syncSelected.length})
                    </button>
                    <HelpTip term="btn.syncSelected" />
                  </div>
                )}
                {shippableSelected.length > 0 && (
                  <div className="flex items-center gap-1">
                    <button
                      onClick={openMassShip}
                      disabled={bulkBusy}
                      className="btn bg-shopee text-white hover:bg-orange-600"
                    >
                      {bulkBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Truck className="w-4 h-4" />}
                      Kirim Massal ({shippableSelected.length})
                    </button>
                    <HelpTip term="btn.massShip" />
                  </div>
                )}
                {/* Its own button because a retry is a different Shopee call:
                    sending these through Kirim Massal only re-reads the tracking
                    number and reports success without re-booking anything. */}
                {retrySelected.length > 0 && (
                  <div className="flex items-center gap-1">
                    <button
                      onClick={openMassRetry}
                      disabled={bulkBusy}
                      className="btn bg-amber-600 text-white hover:bg-amber-700"
                    >
                      {bulkBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <RotateCcw className="w-4 h-4" />}
                      Jadwalkan Ulang Pickup ({retrySelected.length})
                    </button>
                    <HelpTip term="btn.massRetry" />
                  </div>
                )}
                {/* The courier scans Shopee's own label — sorting codes and all —
                    so that is what the main button prints. The app-drawn receipt
                    stays as a fallback for when Shopee will not issue one. */}
                {awbSelected.length > 0 && (
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => handleDownloadAwb('SHOPEE')}
                      disabled={bulkBusy || awbTooMany}
                      title={
                        awbTooMany
                          ? `Maksimal ${AWB_MAX_PER_DOWNLOAD} paket sekali unduh`
                          : 'Unduh resi resmi dari Shopee'
                      }
                      className="btn bg-shopee text-white hover:bg-orange-600"
                    >
                      {bulkBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />}
                      Cetak Resi Shopee ({awbSelected.length})
                    </button>
                    <HelpTip term="btn.printAwb" />
                  </div>
                )}
                {shopeeCount > 0 && (
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => handlePrint('SHOPEE')}
                      title="Resi yang digambar oleh app, bukan dari Shopee — pakai hanya kalau resi resmi gagal diunduh"
                      className="btn-secondary"
                    >
                      <FileDown className="w-4 h-4" />
                      Resi Cadangan ({shopeeCount})
                    </button>
                    <HelpTip term="btn.printFallback" />
                  </div>
                )}
                {tiktokAwbSelected.length > 0 && (
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => handleDownloadAwb('TIKTOK')}
                      disabled={bulkBusy || tiktokAwbTooMany}
                      title={
                        tiktokAwbTooMany
                          ? `Maksimal ${AWB_MAX_PER_DOWNLOAD} paket sekali unduh`
                          : 'Unduh resi resmi PDF dari TikTok Shop'
                      }
                      className="btn bg-tiktok text-white hover:bg-gray-800"
                    >
                      {bulkBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />}
                      Cetak Resi TikTok ({tiktokAwbSelected.length})
                    </button>
                    <HelpTip term="btn.printTiktok" />
                  </div>
                )}
                {tiktokCount > 0 && (
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => handlePrint('TIKTOK')}
                      title="Resi cadangan yang digambar oleh app, pakai hanya kalau resi resmi TikTok gagal diunduh"
                      className="btn-secondary"
                    >
                      <FileDown className="w-4 h-4" />
                      Resi Cadangan TikTok ({tiktokCount})
                    </button>
                    <HelpTip term="btn.printFallback" />
                  </div>
                )}
                <button onClick={() => setSelected(new Set())} className="btn-ghost text-gray-500 dark:text-slate-400">
                  <X className="w-4 h-4" />
                  Batal
                </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

'use client'

import { useState, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useRouter } from 'next/navigation'
import api from '@/lib/api'
import HelpTip from '@/components/HelpTip'
import type { GlossaryKey } from '@/lib/glossary'
import {
  MoreHorizontal,
  Truck,
  RotateCcw,
  Ban,
  RefreshCw,
  MapPin,
  Check,
  X,
  Loader2,
  Split,
  Merge,
  FileDown,
  RefreshCcw,
  Printer,
} from 'lucide-react'

/**
 * One row of the Aksi menu: the action's name, and under it one line saying what
 * it does. A menu item is itself a button, so the explanation cannot be a "?"
 * button beside it — it is printed in place, where it needs no tap to be read.
 */
function MenuItem({ icon: Icon, label, hint, onClick, danger = false }: {
  icon: React.ComponentType<{ className?: string }>
  label: string
  hint: string
  onClick: () => void
  danger?: boolean
}) {
  return (
    <button
      onClick={onClick}
      className={`w-full text-left px-3 py-2 flex items-start gap-2 ${
        danger
          ? 'text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20'
          : 'hover:bg-gray-50 dark:hover:bg-slate-700'
      }`}
    >
      <Icon className="w-4 h-4 mt-0.5 shrink-0" />
      {/* divs, not spans: in dark mode a global rule recolours every span,
          which would flatten the hint to the same grey as the label. */}
      <div className="min-w-0">
        <div>{label}</div>
        <div className={`text-[11px] leading-snug font-normal ${danger ? 'text-red-500/80 dark:text-red-300/70' : 'text-gray-500 dark:text-slate-400'}`}>
          {hint}
        </div>
      </div>
    </button>
  )
}

/**
 * A form label with its "?". Not a <label> around the tip: a button inside a
 * label becomes the label's control, so clicking the words would press it.
 */
function FieldLabel({ term, children }: { term: GlossaryKey; children: React.ReactNode }) {
  return (
    <div className="mb-1.5 flex items-center gap-1 text-sm font-medium text-gray-700 dark:text-slate-300">
      {children}
      <HelpTip term={term} />
    </div>
  )
}

export interface ActionableOrder {
  id: string
  orderId: string
  packageNumber?: string
  platform: string
  status: string
  logisticsStatus?: string | null
  trackingNumber?: string | null
  awbFetchedAt?: string | null
  printed?: boolean
}

interface SplitItem {
  itemId: number
  modelId: number
  orderItemId: number
  promotionGroupId: number
  addOnDealId: number
  name: string
  variant?: string | null
  quantity: number
}

interface SplitOptions {
  orderStatus: string
  splittable: boolean
  maxPackages: number
  items: SplitItem[]
  lockedGroups: Array<{ key: string; reason: string; itemIds: number[] }>
}

interface ShippingOptions {
  platform?: 'SHOPEE' | 'TIKTOK'
  pickupSlotOptional?: boolean
  availableModes: string[]
  suggestedMode: string | null
  logisticsStatus: string | null
  /** Courier that does not collect — Pos and JNE. Advisory, not enforced. */
  dropoffOnly?: boolean
  courier?: string | null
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
}

interface TrackingEvent {
  update_time?: number
  description?: string
  logistics_status?: string
}

type Modal = 'ship' | 'retry' | 'cancel' | 'tracking' | 'split' | null

/**
 * Plain names for the statuses a sync can report moving between.
 *
 * The raw enum is what Shopee speaks; nobody re-arranging pickups thinks in
 * READY_TO_SHIP.
 */
const STATUS_NAMES: Record<string, string> = {
  UNPAID: 'Belum Bayar',
  READY_TO_SHIP: 'Perlu Diproses',
  RETRY_SHIP: 'Pickup Gagal',
  PROCESSED: 'Telah Diproses',
  SHIPPED: 'Dikirim',
  TO_CONFIRM_RECEIVE: 'Menunggu Diterima',
  COMPLETED: 'Selesai',
  IN_CANCEL: 'Minta Batal',
  CANCELLED: 'Dibatalkan',
}

const MODE_LABELS: Record<string, string> = {
  pickup: 'Dijemput kurir (pickup)',
  dropoff: 'Antar sendiri (dropoff)',
  non_integrated: 'Resi sendiri (non-integrated)',
}

const CANCEL_REASONS = [
  { value: 'OUT_OF_STOCK', label: 'Stok habis' },
  { value: 'UNDELIVERABLE_AREA', label: 'Area tidak terjangkau' },
]

/**
 * Per-order fulfillment actions.
 *
 * Which actions appear is driven by the order's current state — Shopee rejects
 * a ship_order on an already-processed package and a cancel on a shipped one,
 * so offering them would only produce confusing errors.
 */
export default function OrderActions({
  order,
  onDone,
}: {
  order: ActionableOrder
  onDone: () => void
}) {
  const router = useRouter()
  const [menuOpen, setMenuOpen] = useState(false)
  const [modal, setModal] = useState<Modal>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  // A failed action left the list out of date; refreshed on close (see failWith)
  const [stale, setStale] = useState(false)

  const [options, setOptions] = useState<ShippingOptions | null>(null)
  const [mode, setMode] = useState('')
  const [addressId, setAddressId] = useState<number | null>(null)
  const [pickupTimeId, setPickupTimeId] = useState('')
  const [trackingNumberInput, setTrackingNumberInput] = useState('')
  const [cancelReason, setCancelReason] = useState('OUT_OF_STOCK')
  const [events, setEvents] = useState<TrackingEvent[]>([])

  const [splitOptions, setSplitOptions] = useState<SplitOptions | null>(null)
  const [packageCount, setPackageCount] = useState(2)
  // itemKey -> package index (0-based)
  const [assignment, setAssignment] = useState<Record<string, number>>({})

  const buttonRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null)

  // The orders table scrolls inside `overflow-hidden`/`overflow-x-auto`
  // wrappers, which clip an absolutely positioned menu — the last rows and the
  // rightmost column lost most of it. The menu is portalled to <body> and
  // positioned against the button instead, flipping above it near the bottom
  // edge and pulling back in when it would run past the right edge.
  useEffect(() => {
    if (!menuOpen) {
      setMenuPos(null)
      return
    }

    const place = () => {
      const anchor = buttonRef.current?.getBoundingClientRect()
      if (!anchor) return

      const menu = menuRef.current?.getBoundingClientRect()
      const width = menu?.width || 224
      const height = menu?.height || 0
      const gap = 4
      const margin = 8

      let top = anchor.bottom + gap
      if (height && top + height > window.innerHeight - margin) {
        top = Math.max(margin, anchor.top - height - gap)
      }

      const left = Math.min(
        Math.max(margin, anchor.right - width),
        Math.max(margin, window.innerWidth - width - margin),
      )

      setMenuPos({ top, left })
    }

    place()
    // `true` so the table's own scroll container is heard, not just the window
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    return () => {
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
    }
  }, [menuOpen])

  const isShopee = order.platform === 'SHOPEE'
  const isTikTok = order.platform === 'TIKTOK'
  const isFulfillmentSupported = isShopee || isTikTok
  const platformLabel = isTikTok ? 'TikTok Shop' : 'Shopee'
  // Printable means the waybill exists and has not been printed from here yet.
  const canPrint = Boolean(order.trackingNumber) && !order.printed
  const canShip = isFulfillmentSupported && ['READY_TO_SHIP', 'RETRY_SHIP'].includes(order.status)
  const canRetry = isShopee && (order.status === 'RETRY_SHIP' || order.logisticsStatus === 'LOGISTICS_PICKUP_RETRY')
  const canCancel = isShopee && ['UNPAID', 'READY_TO_SHIP', 'PROCESSED'].includes(order.status)
  const canAnswerCancellation = isShopee && order.status === 'IN_CANCEL'
  const canTrack = isFulfillmentSupported && Boolean(order.trackingNumber)
  // Splitting and merging are only legal while READY_TO_SHIP (KB §6)
  const canSplit = isShopee && order.status === 'READY_TO_SHIP'
  const canUnsplit = canSplit && Boolean(order.packageNumber)
  const hasStoredAwb = isFulfillmentSupported && Boolean(order.awbFetchedAt)

  const itemKey = (i: SplitItem) => `${i.itemId}::${i.modelId}::${i.orderItemId}`

  const errorMessage = (err: any) =>
    err?.response?.data?.error || err?.message || 'Terjadi kesalahan'

  /**
   * Show a failure and queue a refresh of the list.
   *
   * The fulfillment endpoints re-sync the row from Shopee before rejecting, so a
   * refusal like "status is PROCESSED" means the badge still on screen is stale.
   * Leaving it there is what makes the error look like it contradicts the table.
   *
   * The refresh waits for the dialog to close: a re-read can drop this row from
   * the current filter, which unmounts this component and takes the message the
   * operator still has to read with it.
   */
  const failWith = (err: any) => {
    setError(errorMessage(err))
    setStale(true)
  }

  const closeAll = () => {
    if (stale) {
      setStale(false)
      onDone()
    }
    setModal(null)
    setMenuOpen(false)
    setError('')
    setNotice('')
    setOptions(null)
    setMode('')
    setAddressId(null)
    setPickupTimeId('')
    setTrackingNumberInput('')
    setEvents([])
    setSplitOptions(null)
    setAssignment({})
    setPackageCount(2)
  }

  const openSplit = async () => {
    setMenuOpen(false)
    setModal('split')
    setBusy(true)
    setError('')
    try {
      const res = await api.get<SplitOptions>(`/orders/${order.id}/split-options`)
      setSplitOptions(res.data)

      // Start everything in package 1, but keep locked groups together so the
      // operator cannot accidentally break a bundle by moving one member.
      const initial: Record<string, number> = {}
      res.data.items.forEach((i) => { initial[itemKey(i)] = 0 })
      setAssignment(initial)
    } catch (err) {
      failWith(err)
    } finally {
      setBusy(false)
    }
  }

  /** Move an item — and anything locked to it — into a package. */
  const assignItem = (item: SplitItem, packageIndex: number) => {
    if (!splitOptions) return

    const lockedWith = splitOptions.lockedGroups.find((g) => g.itemIds.includes(item.itemId))
    const affected = lockedWith
      ? splitOptions.items.filter((i) => lockedWith.itemIds.includes(i.itemId))
      : [item]

    setAssignment((prev) => {
      const next = { ...prev }
      affected.forEach((i) => { next[itemKey(i)] = packageIndex })
      return next
    })
  }

  const submitSplit = async () => {
    if (!splitOptions) return
    setBusy(true)
    setError('')
    try {
      const packages = Array.from({ length: packageCount }, (_, index) => ({
        items: splitOptions.items.filter((i) => assignment[itemKey(i)] === index),
      }))

      const res = await api.post<any>(`/orders/${order.id}/split`, { packages })
      setNotice(`Pesanan dipecah menjadi ${res.data?.packages ?? packageCount} paket.`)
      onDone()
    } catch (err) {
      failWith(err)
    } finally {
      setBusy(false)
    }
  }

  const submitUnsplit = async () => {
    setMenuOpen(false)
    setBusy(true)
    setError('')
    try {
      await api.post(`/orders/${order.id}/unsplit`)
      setNotice('Paket digabungkan kembali menjadi satu.')
      onDone()
    } catch (err) {
      failWith(err)
      setModal('split')
    } finally {
      setBusy(false)
    }
  }

  const downloadStoredAwb = async () => {
    setMenuOpen(false)
    setBusy(true)
    setError('')
    try {
      const res = await api.get(`/print/awb/${order.id}`, { responseType: 'blob' })
      const disposition = (res.headers as any)?.['content-disposition'] || ''
      const suggested = /filename="([^"]+)"/.exec(disposition)?.[1]

      const url = window.URL.createObjectURL(res.data as Blob)
      const link = document.createElement('a')
      link.href = url
      link.download = suggested || `awb-${order.orderId}`
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.URL.revokeObjectURL(url)
    } catch (err: any) {
      const body = err?.response?.data
      if (body instanceof Blob) {
        try {
          setError(JSON.parse(await body.text())?.error || 'Gagal mengunduh AWB')
        } catch {
          setError('Gagal mengunduh AWB')
        }
      } else {
        setError(errorMessage(err))
      }
    } finally {
      setBusy(false)
    }
  }

  const openShippingModal = async (which: 'ship' | 'retry') => {
    setMenuOpen(false)
    setModal(which)
    setBusy(true)
    setError('')
    try {
      // A package awaiting a retry is already arranged, and /shipping-options
      // refuses anything arranged — so this dialog used to open and immediately
      // report "Pengiriman paket ini sudah diatur sebelumnya", every time.
      const endpoint = which === 'retry' ? 'retry-options' : 'shipping-options'
      const res = await api.get<ShippingOptions>(`/orders/${order.id}/${endpoint}`)
      setOptions(res.data)
      setMode(res.data.suggestedMode || res.data.availableModes?.[0] || '')

      const firstAddress = res.data.pickup?.address_list?.[0]
      if (firstAddress) {
        setAddressId(firstAddress.address_id)
        setPickupTimeId(firstAddress.time_slot_list?.[0]?.pickup_time_id || '')
      }
    } catch (err) {
      failWith(err)
    } finally {
      setBusy(false)
    }
  }

  const selectedAddress = options?.pickup?.address_list?.find((a) => a.address_id === addressId)

  const submitShip = async () => {
    setBusy(true)
    setError('')
    try {
      const modeData: Record<string, any> = {}
      if (mode === 'pickup') {
        const hasAddresses = Boolean(options?.pickup?.address_list?.length)
        if (!options?.pickupSlotOptional || hasAddresses) {
          if (!addressId || !pickupTimeId) {
            setError('Pilih alamat dan slot waktu penjemputan terlebih dahulu')
            setBusy(false)
            return
          }
          modeData.address_id = addressId
          modeData.pickup_time_id = pickupTimeId
        }
      } else if (mode === 'non_integrated') {
        if (!trackingNumberInput.trim()) {
          setError('Nomor resi wajib diisi untuk mode non-integrated')
          setBusy(false)
          return
        }
        modeData.tracking_number = trackingNumberInput.trim()
      }

      const res = await api.post<any>(`/orders/${order.id}/ship`, { mode, modeData })
      const tracking = res.data?.trackingNumber

      setNotice(
        res.data?.alreadyArranged
          ? 'Pengiriman sudah pernah diatur sebelumnya — hanya resi yang diperbarui.'
          : tracking
            ? `Pengiriman diatur. Resi: ${tracking}`
            : 'Pengiriman diatur. Resi belum terbit, akan terisi di sync berikutnya.'
      )
      onDone()
    } catch (err) {
      failWith(err)
    } finally {
      setBusy(false)
    }
  }

  const submitRetry = async () => {
    setBusy(true)
    setError('')
    try {
      if (!addressId || !pickupTimeId) {
        setError('Pilih alamat dan slot waktu penjemputan terlebih dahulu')
        setBusy(false)
        return
      }
      await api.post(`/orders/${order.id}/retry-ship`, { addressId, pickupTimeId })
      setNotice('Penjemputan berhasil dijadwalkan ulang.')
      onDone()
    } catch (err) {
      failWith(err)
    } finally {
      setBusy(false)
    }
  }

  const submitCancel = async () => {
    setBusy(true)
    setError('')
    try {
      await api.post(`/orders/${order.id}/cancel`, { reason: cancelReason })
      setNotice('Pesanan dibatalkan.')
      onDone()
    } catch (err) {
      failWith(err)
    } finally {
      setBusy(false)
    }
  }

  const answerCancellation = async (operation: 'ACCEPT' | 'REJECT') => {
    setMenuOpen(false)
    setBusy(true)
    setError('')
    try {
      await api.post(`/orders/${order.id}/handle-cancellation`, { operation })
      onDone()
    } catch (err) {
      failWith(err)
    } finally {
      setBusy(false)
    }
  }

  /**
   * Re-read this one order from Shopee.
   *
   * The gap that made this necessary: an order processed in Seller Centre or
   * Komplace stays stale here until the next 15-minute run, and the operator
   * could see it was wrong with nothing to do but wait. "Ambil nomor resi" was
   * the closest thing available and never touched the status.
   */
  const syncOrder = async () => {
    setMenuOpen(false)
    setBusy(true)
    setError('')
    try {
      const res = await api.post<any>(`/orders/${order.id}/sync`)
      const changes = res.data?.changes || []

      // Naming the change is the point of the click. "Berhasil" would leave the
      // operator re-reading the row to work out whether anything moved.
      const statusChange = changes.find((c: any) => c.field === 'status')
      const trackingChange = changes.find((c: any) => c.field === 'trackingNumber')

      setNotice(
        changes.length === 0
          ? `Sudah sesuai dengan ${platformLabel} — tidak ada yang berubah.`
          : [
            statusChange
              ? `Status: ${STATUS_NAMES[statusChange.from] || statusChange.from} → ${STATUS_NAMES[statusChange.to] || statusChange.to}`
              : null,
            trackingChange?.to ? `Nomor resi: ${trackingChange.to}` : null,
            changes.some((c: any) => c.field === 'packages') ? 'Jumlah paket berubah' : null,
            !statusChange && !trackingChange?.to && !changes.some((c: any) => c.field === 'packages')
              ? 'Data pengiriman diperbarui'
              : null,
          ].filter(Boolean).join(' · ')
      )
      onDone()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const refreshTracking = async () => {
    setMenuOpen(false)
    setBusy(true)
    setError('')
    try {
      const res = await api.post<{ trackingNumber: string | null }>(`/orders/${order.id}/refresh-tracking`)
      // The success path used to be silent — the request completes, the row
      // re-fetches, and if the tracking number happened to be unchanged
      // nothing on screen moves, so the click looked like it did nothing.
      setNotice(
        res.data?.trackingNumber
          ? `Nomor resi: ${res.data.trackingNumber}`
          : 'Resi belum terbit dari kurir. Coba lagi nanti.'
      )
      onDone()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const openTracking = async () => {
    setMenuOpen(false)
    setModal('tracking')
    setBusy(true)
    setError('')
    try {
      const res = await api.get<{ events: TrackingEvent[] }>(`/orders/${order.id}/tracking-info`)
      setEvents(res.data?.events || [])
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const hasAnyAction =
    isFulfillmentSupported || canShip || canRetry || canCancel || canAnswerCancellation || canTrack || canSplit || hasStoredAwb

  if (!hasAnyAction) {
    return <span className="text-xs text-gray-400 dark:text-slate-500">—</span>
  }

  return (
    <div className="relative">
      <button
        ref={buttonRef}
        onClick={() => setMenuOpen((v) => !v)}
        disabled={busy}
        className="btn-ghost p-1.5"
        aria-label={`Aksi untuk pesanan ${order.orderId}`}
      >
        {busy && !modal ? <Loader2 className="w-4 h-4 animate-spin" /> : <MoreHorizontal className="w-4 h-4" />}
      </button>

      {menuOpen && typeof document !== 'undefined' && createPortal(
        <>
          <div className="fixed inset-0 z-[60]" onClick={() => setMenuOpen(false)} />
          <div
            ref={menuRef}
            style={{
              top: menuPos?.top ?? 0,
              left: menuPos?.left ?? 0,
              // Hidden for the frame before it is measured, so it never flashes
              // in the top-left corner.
              visibility: menuPos ? 'visible' : 'hidden',
            }}
            className="fixed w-64 max-w-[calc(100vw-1rem)] rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 shadow-lg z-[61] py-1 text-sm">
            {/* First, and available whatever the status: this is the action
                for "the row looks wrong", so it has to be reachable exactly
                when nothing else in this menu applies. */}
            {isFulfillmentSupported && (
              <>
                <MenuItem
                  icon={RefreshCcw}
                  label="Sinkron pesanan"
                  hint={`Baca ulang pesanan ini dari ${platformLabel}, kalau barisnya terlihat tidak sesuai.`}
                  onClick={syncOrder}
                />
                <div className="border-t border-gray-100 dark:border-slate-700 my-1" />
              </>
            )}
            {canShip && (
              <MenuItem
                icon={Truck}
                label="Atur pengiriman"
                hint="Pilih dijemput kurir atau diantar ke counter."
                onClick={() => openShippingModal('ship')}
              />
            )}
            {canPrint && (
              <MenuItem
                icon={Printer}
                label="Cetak resi"
                hint="Resi cadangan buatan aplikasi. Untuk resi resmi Shopee, centang pesanannya lalu pakai Cetak Resi Shopee."
                onClick={() => { setMenuOpen(false); router.push(`/print?ids=${order.id}`) }}
              />
            )}
            {canRetry && (
              <MenuItem
                icon={RotateCcw}
                label="Jadwalkan ulang pickup"
                hint="Minta kurir menjemput lagi, karena penjemputan sebelumnya gagal."
                onClick={() => openShippingModal('retry')}
              />
            )}
            {isFulfillmentSupported && (
              <MenuItem
                icon={RefreshCw}
                label="Ambil nomor resi"
                hint="Tanya kurir nomor resinya, kalau belum muncul."
                onClick={refreshTracking}
              />
            )}
            {canTrack && (
              <MenuItem
                icon={MapPin}
                label="Lacak pengiriman"
                hint="Lihat riwayat perjalanan paket."
                onClick={openTracking}
              />
            )}
            {hasStoredAwb && (
              <MenuItem
                icon={FileDown}
                label="Unduh AWB tersimpan"
                hint={`Unduh lagi label resi resmi ${platformLabel} yang sudah pernah diambil.`}
                onClick={downloadStoredAwb}
              />
            )}
            {canSplit && (
              <>
                <div className="border-t border-gray-100 dark:border-slate-700 my-1" />
                <MenuItem
                  icon={Split}
                  label="Pecah jadi beberapa paket"
                  hint="Bagi isi pesanan ke beberapa paket, masing-masing dengan resi sendiri. Hanya bisa sebelum pengiriman diatur."
                  onClick={openSplit}
                />
              </>
            )}
            {canUnsplit && (
              <MenuItem
                icon={Merge}
                label="Gabungkan kembali"
                hint="Satukan lagi paket-paket hasil pecahan menjadi satu pesanan."
                onClick={submitUnsplit}
              />
            )}
            {canAnswerCancellation && (
              <>
                <div className="border-t border-gray-100 dark:border-slate-700 my-1" />
                <MenuItem
                  icon={Check}
                  label="Setujui pembatalan buyer"
                  hint="Pesanan dibatalkan sesuai permintaan pembeli."
                  onClick={() => answerCancellation('ACCEPT')}
                />
                <MenuItem
                  icon={X}
                  label="Tolak pembatalan buyer"
                  hint="Pesanan tetap berjalan dan harus dikirim."
                  onClick={() => answerCancellation('REJECT')}
                />
              </>
            )}
            {canCancel && (
              <>
                <div className="border-t border-gray-100 dark:border-slate-700 my-1" />
                <MenuItem
                  icon={Ban}
                  label="Batalkan pesanan"
                  hint="Membatalkan pesanan atas nama penjual. Tidak bisa diurungkan."
                  danger
                  onClick={() => { setMenuOpen(false); setModal('cancel') }}
                />
              </>
            )}
          </div>
        </>,
        document.body,
      )}

      {(modal || notice) && typeof document !== 'undefined' && createPortal(
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/40 p-4" onClick={closeAll}>
          <div
            className="card w-full max-w-lg p-5 space-y-4 max-h-[85vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <h3 className="font-semibold text-gray-900 dark:text-slate-100">
                  {modal === 'ship' && 'Atur Pengiriman'}
                  {modal === 'retry' && 'Jadwalkan Ulang Pickup'}
                  {modal === 'cancel' && 'Batalkan Pesanan'}
                  {modal === 'tracking' && 'Riwayat Pengiriman'}
                  {modal === 'split' && 'Pecah Pesanan'}
                  {!modal && 'Hasil'}
                </h3>
                <p className="text-xs text-gray-500 dark:text-slate-400 font-mono mt-0.5">{order.orderId}</p>
              </div>
              <button onClick={closeAll} className="btn-ghost p-1">
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Shopee errors carry an unbroken request_id that overflows the box
                and gets clipped without an explicit break. */}
            {error && (
              <div className="rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 px-3 py-2 text-sm text-red-700 dark:text-red-300 break-words [overflow-wrap:anywhere]">
                {error}
              </div>
            )}

            {notice && (
              <div className="rounded-lg bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800 px-3 py-2 text-sm text-green-700 dark:text-green-300 break-words [overflow-wrap:anywhere]">
                {notice}
              </div>
            )}

            {busy && (
              <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-slate-400">
                <Loader2 className="w-4 h-4 animate-spin" /> Menghubungi {platformLabel}…
              </div>
            )}

            {/* Ship */}
            {modal === 'ship' && !busy && !notice && options && (
              <div className="space-y-4">
                <div>
                  <FieldLabel term="ship.mode">Mode pengiriman</FieldLabel>
                  {options.availableModes.length === 0 ? (
                    <p className="text-sm text-gray-500 dark:text-slate-400">
                      Channel ini tidak menawarkan mode pengiriman apa pun saat ini.
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {options.availableModes.map((m) => (
                        <label key={m} className="flex items-center gap-2 text-sm">
                          <input
                            type="radio"
                            name="ship-mode"
                            value={m}
                            checked={mode === m}
                            onChange={() => setMode(m)}
                          />
                          {MODE_LABELS[m] || m}
                        </label>
                      ))}
                    </div>
                  )}
                </div>

                {/* Shopee offers pickup for Pos and JNE all the same, so this
                    states the operators' rule rather than removing the option —
                    and only turns red once the choice contradicts it. */}
                {options.dropoffOnly && (
                  <p className={`rounded-md border px-3 py-2 text-xs ${
                    mode === 'pickup'
                      ? 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800 text-red-700 dark:text-red-300'
                      : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                  }`}>
                    {mode === 'pickup'
                      ? `${options.courier || 'Kurir ini'} tidak menjemput paket — pilih "Antar sendiri", atau pengiriman ini akan menunggu kurir yang tidak datang.`
                      : `${options.courier || 'Kurir ini'} tidak bisa dijemput, jadi paket harus diantar ke counter.`}
                  </p>
                )}

                {mode === 'pickup' && (
                  options.pickupSlotOptional && !(options.pickup?.address_list?.length) ? (
                    <p className="rounded-md bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs text-slate-600 dark:text-slate-300">
                      TikTok Shop akan menggunakan alamat & jadwal penjemputan default yang sudah diatur di Seller Center.
                    </p>
                  ) : (
                    <>
                      <div>
                        <FieldLabel term="ship.address">Alamat penjemputan</FieldLabel>
                        <select
                          className="input"
                          value={addressId ?? ''}
                          onChange={(e) => {
                            const id = Number(e.target.value)
                            setAddressId(id)
                            const addr = options.pickup?.address_list?.find((a) => a.address_id === id)
                            setPickupTimeId(addr?.time_slot_list?.[0]?.pickup_time_id || '')
                          }}
                        >
                          {(options.pickup?.address_list || []).map((a) => (
                            <option key={a.address_id} value={a.address_id}>
                              {[a.address, a.city, a.state].filter(Boolean).join(', ') || `Alamat #${a.address_id}`}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <FieldLabel term="ship.slot">Slot waktu</FieldLabel>
                        <select className="input" value={pickupTimeId} onChange={(e) => setPickupTimeId(e.target.value)}>
                          {(selectedAddress?.time_slot_list || []).map((slot) => (
                            <option key={slot.pickup_time_id} value={slot.pickup_time_id}>
                              {slot.time_text ||
                                (slot.date ? new Date(slot.date * 1000).toLocaleString('id-ID') : slot.pickup_time_id)}
                            </option>
                          ))}
                        </select>
                        {(selectedAddress?.time_slot_list || []).length === 0 && (
                          <p className="text-xs text-amber-600 dark:text-amber-400 mt-1">
                            Tidak ada slot tersedia. Biasanya berarti pesanan sudah dikirim atau batas waktu kirim terlewat.
                          </p>
                        )}
                      </div>
                    </>
                  )
                )}

                {mode === 'non_integrated' && (
                  <div>
                    <FieldLabel term="ship.tracking">Nomor resi</FieldLabel>
                    <input
                      className="input font-mono"
                      value={trackingNumberInput}
                      onChange={(e) => setTrackingNumberInput(e.target.value)}
                      placeholder="Masukkan nomor resi dari kurir"
                    />
                  </div>
                )}

                <div className="flex justify-end gap-2 pt-2">
                  <button onClick={closeAll} className="btn-ghost">Batal</button>
                  <button onClick={submitShip} disabled={!mode} className="btn-primary">
                    Kirim
                  </button>
                </div>
              </div>
            )}

            {/* Retry pickup */}
            {modal === 'retry' && !busy && !notice && options && (
              <div className="space-y-4">
                <div>
                  <FieldLabel term="ship.address">Alamat penjemputan</FieldLabel>
                  <select
                    className="input"
                    value={addressId ?? ''}
                    onChange={(e) => {
                      const id = Number(e.target.value)
                      setAddressId(id)
                      const addr = options.pickup?.address_list?.find((a) => a.address_id === id)
                      setPickupTimeId(addr?.time_slot_list?.[0]?.pickup_time_id || '')
                    }}
                  >
                    {(options.pickup?.address_list || []).map((a) => (
                      <option key={a.address_id} value={a.address_id}>
                        {[a.address, a.city, a.state].filter(Boolean).join(', ') || `Alamat #${a.address_id}`}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <FieldLabel term="ship.slot">Slot waktu</FieldLabel>
                  <select className="input" value={pickupTimeId} onChange={(e) => setPickupTimeId(e.target.value)}>
                    {(selectedAddress?.time_slot_list || []).map((slot) => (
                      <option key={slot.pickup_time_id} value={slot.pickup_time_id}>
                        {slot.time_text ||
                          (slot.date ? new Date(slot.date * 1000).toLocaleString('id-ID') : slot.pickup_time_id)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex justify-end gap-2 pt-2">
                  <button onClick={closeAll} className="btn-ghost">Batal</button>
                  <button onClick={submitRetry} className="btn-primary">Jadwalkan</button>
                </div>
              </div>
            )}

            {/* Cancel */}
            {modal === 'cancel' && !busy && !notice && (
              <div className="space-y-4">
                <p className="text-sm text-gray-600 dark:text-slate-400">
                  Pembatalan dikirim ke Shopee dan tidak bisa dibatalkan kembali. Seluruh paket pada pesanan ini
                  ikut dibatalkan.
                </p>
                <div>
                  <FieldLabel term="cancel.reason">Alasan</FieldLabel>
                  <select className="input" value={cancelReason} onChange={(e) => setCancelReason(e.target.value)}>
                    {CANCEL_REASONS.map((r) => (
                      <option key={r.value} value={r.value}>{r.label}</option>
                    ))}
                  </select>
                </div>
                <div className="flex justify-end gap-2 pt-2">
                  <button onClick={closeAll} className="btn-ghost">Kembali</button>
                  <button onClick={submitCancel} className="btn bg-red-600 text-white hover:bg-red-700">
                    Batalkan pesanan
                  </button>
                </div>
              </div>
            )}

            {/* Split */}
            {modal === 'split' && !busy && !notice && splitOptions && (
              <div className="space-y-4">
                {!splitOptions.splittable && (
                  <div className="rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 px-3 py-2 text-sm text-amber-700 dark:text-amber-300">
                    Status pesanan {splitOptions.orderStatus} — hanya READY_TO_SHIP yang bisa dipecah.
                  </div>
                )}

                {splitOptions.lockedGroups.length > 0 && (
                  <div className="rounded-lg bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 px-3 py-2 text-xs text-blue-700 dark:text-blue-300">
                    {splitOptions.lockedGroups.length} kelompok item terkunci ({splitOptions.lockedGroups
                      .map((g) => g.reason)
                      .filter((v, i, a) => a.indexOf(v) === i)
                      .join(', ')}) dan akan berpindah bersama-sama.
                  </div>
                )}

                <div className="flex items-center gap-2">
                  <div className="flex items-center gap-1 text-sm font-medium text-gray-700 dark:text-slate-300">
                    Jumlah paket
                    <HelpTip term="split.count" />
                  </div>
                  <select
                    className="input w-24"
                    value={packageCount}
                    onChange={(e) => {
                      const next = Number(e.target.value)
                      setPackageCount(next)
                      // Pull back anything assigned to a package that no longer exists
                      setAssignment((prev) => {
                        const updated = { ...prev }
                        Object.keys(updated).forEach((k) => {
                          if (updated[k] >= next) updated[k] = next - 1
                        })
                        return updated
                      })
                    }}
                  >
                    {Array.from({ length: splitOptions.maxPackages - 1 }, (_, i) => i + 2).map((n) => (
                      <option key={n} value={n}>{n}</option>
                    ))}
                  </select>
                </div>

                <div className="space-y-2">
                  {splitOptions.items.map((item) => {
                    const key = itemKey(item)
                    const locked = splitOptions.lockedGroups.find((g) => g.itemIds.includes(item.itemId))
                    return (
                      <div key={key} className="flex items-center justify-between gap-3 border border-gray-200 dark:border-slate-700 rounded-lg px-3 py-2">
                        <div className="min-w-0">
                          <p className="text-sm text-gray-900 dark:text-slate-100 truncate">{item.name}</p>
                          <p className="text-xs text-gray-500 dark:text-slate-400">
                            {item.variant ? `${item.variant} · ` : ''}Qty {item.quantity}
                            {locked && ` · ${locked.reason}`}
                          </p>
                        </div>
                        <select
                          className="input w-28 shrink-0"
                          value={assignment[key] ?? 0}
                          onChange={(e) => assignItem(item, Number(e.target.value))}
                        >
                          {Array.from({ length: packageCount }, (_, i) => (
                            <option key={i} value={i}>Paket {i + 1}</option>
                          ))}
                        </select>
                      </div>
                    )
                  })}
                </div>

                <p className="text-xs text-gray-500 dark:text-slate-400">
                  Semua item harus terbagi habis dan setiap paket wajib berisi minimal satu item.
                </p>

                <div className="flex justify-end gap-2 pt-2">
                  <button onClick={closeAll} className="btn-ghost">Batal</button>
                  <button onClick={submitSplit} disabled={!splitOptions.splittable} className="btn-primary">
                    Pecah
                  </button>
                </div>
              </div>
            )}

            {/* Tracking */}
            {modal === 'tracking' && !busy && (
              <div className="space-y-2">
                {events.length === 0 ? (
                  <p className="text-sm text-gray-500 dark:text-slate-400">Belum ada event pengiriman.</p>
                ) : (
                  <ol className="space-y-3">
                    {events.map((ev, i) => (
                      <li key={i} className="border-l-2 border-gray-200 dark:border-slate-700 pl-3">
                        <p className="text-sm text-gray-900 dark:text-slate-100">
                          {ev.description || ev.logistics_status || '—'}
                        </p>
                        {ev.update_time && (
                          <p className="text-xs text-gray-500 dark:text-slate-400">
                            {new Date(ev.update_time * 1000).toLocaleString('id-ID')}
                          </p>
                        )}
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            )}

            {notice && (
              <div className="flex justify-end pt-2">
                <button onClick={closeAll} className="btn-primary">Tutup</button>
              </div>
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}

'use client';

import React, { useState, useMemo } from 'react';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import {
  CreditCard,
  Banknote,
  Sparkles,
  Layers,
  CheckCircle2,
  Clock,
  Maximize2,
  CheckSquare,
  Square,
  Info,
  Crown,
} from 'lucide-react';
import { useToast } from '@/components/ui/Toast';
import { QrPaymentModal } from '@/components/staff/QrPaymentModal';
import { calculateSessionCheckout } from '@/lib/sessionCheckout';
import {
  formatPaiseAsRupees,
  getOwnPendingPaise,
  type PendingCustomerGroup,
  type PendingPaymentBookingLike,
} from '@/lib/pendingPayments';

interface SettlePendingPaymentModalProps {
  isOpen: boolean;
  onClose: () => void;
  booking?: PendingPaymentBookingLike | null;
  customerGroup?: PendingCustomerGroup<PendingPaymentBookingLike> | null;
  onViewBookingDetails?: (booking: PendingPaymentBookingLike) => void;
  onSuccess: () => void;
}

function formatPendingSessionDate(booking: PendingPaymentBookingLike): string {
  const raw = booking.session?.endedAt || booking.startTime || booking.updatedAt || booking.createdAt;
  if (!raw) return '—';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return '—';

  const now = new Date();
  const todayIST = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const yesterdayIST = new Date(now.getTime() - 24 * 60 * 60 * 1000).toLocaleDateString('en-CA', {
    timeZone: 'Asia/Kolkata',
  });
  const itemDateIST = date.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const timeStr = date.toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });

  if (itemDateIST === todayIST) return `Today, ${timeStr}`;
  if (itemDateIST === yesterdayIST) return `Yesterday, ${timeStr}`;
  const dateStr = date.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
  });
  return `${dateStr}, ${timeStr}`;
}

function computeDueRupees(
  bills: PendingPaymentBookingLike[],
  mode: 'standard' | 'discount' | 'offered',
  input: string
): number {
  const gross = bills.reduce((sum, b) => sum + getOwnPendingPaise(b), 0);
  if (mode === 'standard') return Math.round(gross) / 100;
  const valid = /^\d+(?:\.\d{1,2})?$/.test(input.trim());
  if (!valid) return Math.round(gross) / 100;
  const entered = Math.round(Number(input) * 100);
  try {
    const res = calculateSessionCheckout(
      gross,
      0,
      mode === 'discount' ? { discountPaise: entered } : { finalPricePaise: entered }
    );
    return Math.round(res.duePaise) / 100;
  } catch {
    return Math.round(gross) / 100;
  }
}

interface InnerProps {
  onClose: () => void;
  allBills: PendingPaymentBookingLike[];
  displayName: string;
  displayPhone: string;
  syndicatePass?: NonNullable<PendingCustomerGroup['syndicatePass']> | null;
  onViewBookingDetails?: (booking: PendingPaymentBookingLike) => void;
  onSuccess: () => void;
}

function SettlePendingPaymentContent({
  onClose,
  allBills,
  displayName,
  displayPhone,
  syndicatePass,
  onViewBookingDetails,
  onSuccess,
}: InnerProps) {
  const [submitting, setSubmitting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>(() => allBills.map((b) => b.id));
  const [settleMethod, setSettleMethod] = useState<'CASH' | 'UPI' | 'SPLIT'>('CASH');
  const [splitCash, setSplitCash] = useState('');
  const [splitUpi, setSplitUpi] = useState('');
  const [cashTendered, setCashTendered] = useState('');
  const [showQrPopup, setShowQrPopup] = useState(false);
  const [priceMode, setPriceMode] = useState<'standard' | 'discount' | 'offered'>('standard');
  const [priceInput, setPriceInput] = useState('');
  const [payNowMode, setPayNowMode] = useState<'full' | 'partial'>('full');
  const [payNowInput, setPayNowInput] = useState('');
  const toast = useToast();

  const selectedBills = useMemo(
    () => allBills.filter((b) => selectedIds.includes(b.id)),
    [allBills, selectedIds]
  );

  const selectedGrossPaise = useMemo(
    () => selectedBills.reduce((sum, b) => sum + getOwnPendingPaise(b), 0),
    [selectedBills]
  );

  const totalAllPaise = useMemo(
    () => allBills.reduce((sum, b) => sum + getOwnPendingPaise(b), 0),
    [allBills]
  );

  const validPriceInput = /^\d+(?:\.\d{1,2})?$/.test(priceInput.trim());
  const enteredPaise = validPriceInput ? Math.round(Number(priceInput) * 100) : null;
  let priceError = '';
  let checkout = calculateSessionCheckout(selectedGrossPaise, 0, {});

  if (priceMode !== 'standard') {
    if (enteredPaise === null) {
      priceError = 'Enter a valid rupee amount (up to 2 decimal places).';
    } else {
      try {
        checkout = calculateSessionCheckout(
          selectedGrossPaise,
          0,
          priceMode === 'discount' ? { discountPaise: enteredPaise } : { finalPricePaise: enteredPaise }
        );
      } catch (error) {
        priceError = error instanceof Error ? error.message : 'Invalid price';
      }
    }
  }

  const totalCollectPaise = checkout.duePaise;
  const totalCollectRupees = Math.round(totalCollectPaise) / 100;

  const validPayNowInput = /^\d+(?:\.\d{1,2})?$/.test(payNowInput.trim());
  const enteredPayNowPaise = validPayNowInput ? Math.round(Number(payNowInput) * 100) : null;
  let payNowError = '';
  if (payNowMode === 'partial' && totalCollectPaise > 0) {
    if (enteredPayNowPaise === null) {
      payNowError = 'Enter the amount customer is paying now (₹).';
    } else if (enteredPayNowPaise <= 0) {
      payNowError = 'Amount paying now must be greater than ₹0.';
    } else if (enteredPayNowPaise >= totalCollectPaise) {
      payNowError = `Use Pay Full for the full ₹${formatPaiseAsRupees(totalCollectPaise)} amount.`;
    }
  }

  const effectivePayNowPaise =
    payNowMode === 'partial' && !payNowError && enteredPayNowPaise !== null
      ? enteredPayNowPaise
      : totalCollectPaise;
  const effectivePayNowRupees = Math.round(effectivePayNowPaise) / 100;
  const remainingPendingAfterPayPaise = Math.max(0, totalCollectPaise - effectivePayNowPaise);

  const cashTenderedNum = parseFloat(cashTendered) || 0;
  const splitCashNum = parseFloat(splitCash) || 0;
  const splitUpiNum = parseFloat(splitUpi) || 0;
  const splitTotal = Math.round((splitCashNum + splitUpiNum) * 100) / 100;
  const splitDifference = Math.round((effectivePayNowRupees - splitTotal) * 100) / 100;
  const isSplitValid =
    settleMethod === 'SPLIT'
      ? Math.abs(splitDifference) < 0.01 && splitCashNum > 0 && splitUpiNum > 0
      : true;

  const cashPortion = settleMethod === 'SPLIT' ? splitCashNum : effectivePayNowRupees;
  const changeDue = Math.max(0, cashTenderedNum - cashPortion);

  const syncSplitDefaults = (targetRupees: number) => {
    if (targetRupees <= 0) {
      setSplitCash('0');
      setSplitUpi('0');
      return;
    }
    const half = Math.floor(targetRupees / 2);
    setSplitCash(half.toString());
    setSplitUpi(String(Math.round((targetRupees - half) * 100) / 100));
  };

  const resolveNextPayRupees = (
    bills: PendingPaymentBookingLike[],
    nextPriceMode: 'standard' | 'discount' | 'offered',
    nextPriceInput: string,
    nextPayMode: 'full' | 'partial',
    nextPayInput: string
  ): number => {
    const dueRupees = computeDueRupees(bills, nextPriceMode, nextPriceInput);
    if (nextPayMode === 'full') return dueRupees;
    const valid = /^\d+(?:\.\d{1,2})?$/.test(nextPayInput.trim());
    const entered = valid ? Number(nextPayInput) : 0;
    return entered > 0 && entered < dueRupees ? entered : 0;
  };

  const toggleBill = (id: string) => {
    const nextIds = selectedIds.includes(id)
      ? selectedIds.filter((x) => x !== id)
      : [...selectedIds, id];
    setSelectedIds(nextIds);
    if (settleMethod === 'SPLIT') {
      const nextBills = allBills.filter((b) => nextIds.includes(b.id));
      syncSplitDefaults(resolveNextPayRupees(nextBills, priceMode, priceInput, payNowMode, payNowInput));
    }
  };

  const handleSelectAll = () => {
    const allIds = allBills.map((b) => b.id);
    setSelectedIds(allIds);
    if (settleMethod === 'SPLIT') {
      syncSplitDefaults(resolveNextPayRupees(allBills, priceMode, priceInput, payNowMode, payNowInput));
    }
  };

  const handlePriceModeChange = (mode: 'standard' | 'discount' | 'offered') => {
    setPriceMode(mode);
    setPriceInput('');
    if (settleMethod === 'SPLIT') {
      syncSplitDefaults(resolveNextPayRupees(selectedBills, mode, '', payNowMode, payNowInput));
    }
  };

  const handlePriceInputChange = (val: string) => {
    setPriceInput(val);
    if (settleMethod === 'SPLIT') {
      syncSplitDefaults(resolveNextPayRupees(selectedBills, priceMode, val, payNowMode, payNowInput));
    }
  };

  const handlePayNowModeChange = (mode: 'full' | 'partial') => {
    setPayNowMode(mode);
    if (mode === 'full') {
      setPayNowInput('');
      if (settleMethod === 'SPLIT') {
        syncSplitDefaults(totalCollectRupees);
      }
    } else if (settleMethod === 'SPLIT') {
      syncSplitDefaults(0);
    }
  };

  const handlePayNowInputChange = (val: string) => {
    setPayNowInput(val);
    if (settleMethod === 'SPLIT') {
      syncSplitDefaults(resolveNextPayRupees(selectedBills, priceMode, priceInput, 'partial', val));
    }
  };

  const handleSelectSplit = () => {
    setSettleMethod('SPLIT');
    syncSplitDefaults(effectivePayNowRupees);
  };

  const handleSplitCashChange = (val: string) => {
    setSplitCash(val);
    const num = parseFloat(val);
    if (!isNaN(num) && num >= 0 && num <= effectivePayNowRupees) {
      setSplitUpi(String(Math.round((effectivePayNowRupees - num) * 100) / 100));
    }
  };

  const handleSplitUpiChange = (val: string) => {
    setSplitUpi(val);
    const num = parseFloat(val);
    if (!isNaN(num) && num >= 0 && num <= effectivePayNowRupees) {
      setSplitCash(String(Math.round((effectivePayNowRupees - num) * 100) / 100));
    }
  };

  const handleConfirmSettle = async () => {
    if (selectedBills.length === 0) {
      return toast.error('Select at least one pending session to settle.');
    }
    if (priceError) return toast.error(priceError);
    if (payNowError) return toast.error(payNowError);
    if (settleMethod === 'SPLIT' && !isSplitValid) {
      return toast.error('Split amounts must match the amount paying now.');
    }

    setSubmitting(true);
    try {
      const res = await fetch('/api/staff/payments/settle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bookingIds: selectedBills.map((b) => b.id),
          settlePaymentMethod: settleMethod,
          payNowPaise: payNowMode === 'partial' && totalCollectPaise > 0 ? effectivePayNowPaise : undefined,
          splitCashPaise: settleMethod === 'SPLIT' ? Math.round(splitCashNum * 100) : undefined,
          splitUpiPaise: settleMethod === 'SPLIT' ? Math.round(splitUpiNum * 100) : undefined,
          ...(priceMode === 'discount'
            ? { discountPaise: enteredPaise }
            : priceMode === 'offered'
            ? { finalPricePaise: enteredPaise }
            : {}),
        }),
      });

      const json = await res.json();
      if (json.success) {
        toast.success(
          json.data?.message ||
            `Payment of ₹${effectivePayNowRupees} settled successfully for ${displayName}.`
        );
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new Event('ds-booking-updated'));
        }
        onSuccess();
        onClose();
      } else {
        toast.error(json.error?.message || 'Failed to complete payment.');
      }
    } catch {
      toast.error('Network error settling payment. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const unselectedCount = allBills.length - selectedBills.length;

  return (
    <>
      <div className="space-y-4">
        {/* Customer Summary Header */}
        <div className="p-3.5 rounded-xl bg-ds-dark/90 border border-ds-border flex items-center justify-between gap-3">
          <div className="min-w-0">
            <span className="text-[10px] uppercase font-mono text-ds-text-dim block">Customer</span>
            <h3 className="text-base font-heading font-black text-white truncate">{displayName}</h3>
            <p className="text-[11px] font-mono text-ds-text-dim truncate">{displayPhone}</p>
            {syndicatePass && (
              <p className="text-[10px] font-mono text-purple-300 mt-1 flex items-center gap-1">
                <Crown className="w-3 h-3 text-purple-400" />
                <span>
                  {syndicatePass.planName} ({syndicatePass.remainingHours}h left)
                </span>
              </p>
            )}
          </div>
          <div className="text-right shrink-0">
            <span className="text-[10px] uppercase font-mono text-ds-text-dim block">
              Total Unpaid ({allBills.length} {allBills.length === 1 ? 'bill' : 'bills'})
            </span>
            <span className="text-xl font-mono font-black text-amber-300">
              ₹{formatPaiseAsRupees(totalAllPaise)}
            </span>
          </div>
        </div>

        {/* Itemized Pending Session History with Checkboxes */}
        <div className="rounded-xl bg-ds-dark/70 border border-ds-border p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-heading font-bold uppercase tracking-wider text-ds-ice">
              Pending Sessions ({selectedBills.length} of {allBills.length} selected)
            </span>
            {allBills.length > 1 && selectedBills.length < allBills.length && (
              <button
                type="button"
                onClick={handleSelectAll}
                className="text-[11px] font-mono font-bold text-cyan-400 hover:text-cyan-300 underline cursor-pointer"
              >
                Select All (₹{formatPaiseAsRupees(totalAllPaise)})
              </button>
            )}
          </div>

          <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
            {allBills.map((item) => {
              const checked = selectedIds.includes(item.id);
              const itemPaise = getOwnPendingPaise(item);
              const isPool =
                item.stationType === 'POOL_TABLE' ||
                item.stationName?.toUpperCase().includes('SNOOKER') ||
                item.stationName?.toUpperCase().includes('POOL');

              return (
                <div
                  key={item.id}
                  onClick={() => toggleBill(item.id)}
                  className={`p-2.5 rounded-xl border transition-all flex items-center gap-2.5 cursor-pointer ${
                    checked
                      ? 'bg-amber-500/10 border-amber-500/50 text-white'
                      : 'bg-ds-surface/40 border-ds-border/60 text-ds-text-dim opacity-70 hover:opacity-100'
                  }`}
                >
                  <button
                    type="button"
                    aria-label={`Select ${item.bookingRef || item.stationName}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleBill(item.id);
                    }}
                    className="shrink-0 text-amber-400 hover:text-amber-300"
                  >
                    {checked ? (
                      <CheckSquare className="w-4 h-4" />
                    ) : (
                      <Square className="w-4 h-4 text-ds-text-dim" />
                    )}
                  </button>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-xs font-heading font-bold text-white">
                        {isPool ? '🎱' : '🎮'} {item.stationName || 'Station'}
                      </span>
                      {item.bookingRef && (
                        <span className="text-[10px] font-mono text-ds-ice bg-ds-dark/80 px-1.5 py-0.5 rounded border border-ds-border/60">
                          {item.bookingRef}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 text-[11px] font-mono text-ds-text-muted mt-0.5 flex-wrap">
                      <span>{formatPendingSessionDate(item)}</span>
                      {item.durationMinutes ? <span>• {item.durationMinutes}m</span> : null}
                      {item.gameTitle && !isPool && <span className="truncate">• {item.gameTitle}</span>}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <span className="font-mono text-sm font-black text-amber-300">
                      ₹{formatPaiseAsRupees(itemPaise)}
                    </span>
                    {onViewBookingDetails && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onViewBookingDetails(item);
                        }}
                        title="View Full Session Details"
                        className="p-1.5 rounded-lg border border-ds-border/70 text-ds-text-dim hover:text-ds-ice hover:border-ds-accent transition-colors"
                      >
                        <Info className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Price Adjustment Controls */}
        <div className="rounded-xl bg-ds-dark/70 border border-ds-border p-3 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="text-ds-text-dim font-mono uppercase text-[10px]">Price Mode:</span>
            <div className="flex items-center gap-1">
              {(['standard', 'discount', 'offered'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => handlePriceModeChange(mode)}
                  className={`px-2.5 py-1 rounded text-xs font-heading font-bold uppercase transition-all ${
                    priceMode === mode
                      ? 'bg-ds-accent text-white shadow-sm'
                      : 'text-ds-text-dim hover:text-white hover:bg-ds-surface'
                  }`}
                >
                  {mode === 'standard' ? 'Standard' : mode === 'discount' ? 'Discount' : 'Edit price'}
                </button>
              ))}
            </div>
          </div>

          {priceMode !== 'standard' && (
            <div className="pt-2 border-t border-ds-border/40 space-y-1">
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  placeholder={priceMode === 'discount' ? 'Discount on selected (₹)' : 'Offered total price (₹)'}
                  value={priceInput}
                  onChange={(e) => handlePriceInputChange(e.target.value)}
                  className="w-full bg-ds-dark border border-ds-border rounded-lg px-3 py-1.5 text-xs text-ds-text font-mono focus:border-ds-accent focus:outline-none"
                />
              </div>
              {priceError && <p className="text-[11px] text-rose-400 font-mono">{priceError}</p>}
            </div>
          )}
        </div>

        {/* Desk Payment Collection Card */}
        <div className="p-4 rounded-xl bg-gradient-to-r from-amber-500/15 via-yellow-500/10 to-transparent border-2 border-amber-500/40 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-amber-300 font-heading font-black text-xs uppercase tracking-wider">
              <Clock className="w-4 h-4 text-amber-400 shrink-0" />
              <span>Collect Selected ({selectedBills.length})</span>
            </div>
            <span className="px-2.5 py-0.5 rounded-full font-mono text-xs font-black bg-amber-500 text-black shadow-sm">
              Total Due: ₹{totalCollectRupees}
            </span>
          </div>

          {/* Settle Method Selector */}
          <div className="pt-2 border-t border-amber-500/30 space-y-2">
            <span className="text-[11px] font-heading font-bold uppercase tracking-wider text-amber-200 block">
              How is customer paying at desk?
            </span>
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => setSettleMethod('CASH')}
                className={`p-2.5 rounded-xl border flex items-center justify-center gap-1.5 transition-all font-heading font-bold text-xs ${
                  settleMethod === 'CASH'
                    ? 'bg-emerald-500/20 border-emerald-400 text-white shadow-sm ring-1 ring-emerald-400'
                    : 'bg-black/40 border-white/10 text-white/60 hover:text-white'
                }`}
              >
                <Banknote className="w-4 h-4 text-emerald-400" />
                <span>Cash Desk</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setSettleMethod('UPI');
                  if (effectivePayNowRupees > 0) {
                    setShowQrPopup(true);
                  }
                }}
                className={`p-2.5 rounded-xl border flex items-center justify-center gap-1.5 transition-all font-heading font-bold text-xs ${
                  settleMethod === 'UPI'
                    ? 'bg-cyan-500/20 border-cyan-400 text-white shadow-sm ring-1 ring-cyan-400'
                    : 'bg-black/40 border-white/10 text-white/60 hover:text-white'
                }`}
              >
                <Sparkles className="w-4 h-4 text-cyan-400" />
                <span>UPI / GPay</span>
              </button>
              <button
                type="button"
                onClick={handleSelectSplit}
                className={`p-2.5 rounded-xl border flex items-center justify-center gap-1.5 transition-all font-heading font-bold text-xs ${
                  settleMethod === 'SPLIT'
                    ? 'bg-amber-500/20 border-amber-400 text-white shadow-sm ring-1 ring-amber-400'
                    : 'bg-black/40 border-white/10 text-white/60 hover:text-white'
                }`}
              >
                <Layers className="w-4 h-4 text-amber-400" />
                <span>Split (Both)</span>
              </button>
            </div>

            {/* Full vs Part Pay Toggle */}
            {totalCollectPaise > 0 && (
              <div className="p-3 rounded-xl bg-black/45 border border-amber-500/25 space-y-2.5 mt-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-mono uppercase tracking-wider text-ds-text-dim">
                    Collection Amount:
                  </span>
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      onClick={() => handlePayNowModeChange('full')}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-heading font-bold border transition-all ${
                        payNowMode === 'full'
                          ? 'bg-emerald-500/25 border-emerald-400 text-white'
                          : 'bg-ds-surface/60 border-ds-border text-ds-text-muted hover:text-white'
                      }`}
                    >
                      Pay Full (₹{formatPaiseAsRupees(totalCollectPaise)})
                    </button>
                    <button
                      type="button"
                      onClick={() => handlePayNowModeChange('partial')}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-heading font-bold border transition-all ${
                        payNowMode === 'partial'
                          ? 'bg-cyan-500/25 border-cyan-400 text-white'
                          : 'bg-ds-surface/60 border-ds-border text-ds-text-muted hover:text-white'
                      }`}
                    >
                      Part Pay (Balance Later)
                    </button>
                  </div>
                </div>

                {payNowMode === 'partial' && (
                  <div className="space-y-2 pt-1.5 border-t border-white/10">
                    <div className="flex items-center justify-between gap-3">
                      <label className="text-[11px] font-mono text-cyan-300 font-semibold shrink-0">
                        Paying Now (₹):
                      </label>
                      <input
                        type="number"
                        min="1"
                        step="0.01"
                        placeholder="e.g. 200"
                        value={payNowInput}
                        onChange={(e) => handlePayNowInputChange(e.target.value)}
                        className="w-36 bg-ds-dark border border-cyan-400/50 rounded-lg px-2.5 py-1.5 text-sm text-white font-mono text-right focus:border-cyan-300 focus:outline-none"
                      />
                    </div>
                    {payNowError ? (
                      <p className="text-[11px] text-rose-400 font-mono">{payNowError}</p>
                    ) : (
                      <div className="flex items-center justify-between text-[11px] font-mono px-2.5 py-1.5 rounded-lg bg-amber-500/15 border border-amber-500/30">
                        <span className="text-emerald-300 font-bold">
                          Collect Now: ₹{formatPaiseAsRupees(effectivePayNowPaise)}
                        </span>
                        <span className="text-amber-300 font-bold">
                          Remaining Pending: ₹{formatPaiseAsRupees(remainingPendingAfterPayPaise)}
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Split Payment Distribution Inputs */}
            {settleMethod === 'SPLIT' && (
              <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 space-y-3 animate-in fade-in duration-200 mt-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-amber-300 font-heading font-bold uppercase tracking-wider flex items-center gap-1.5">
                    <Layers className="w-3.5 h-3.5 text-amber-400" />
                    <span>Split Distribution (₹{effectivePayNowRupees})</span>
                  </span>
                  <span className={`text-[11px] font-mono font-bold ${isSplitValid ? 'text-emerald-400' : 'text-rose-400'}`}>
                    {isSplitValid
                      ? '✓ Balanced'
                      : splitDifference > 0
                      ? `₹${splitDifference} remaining`
                      : `₹${Math.abs(splitDifference)} extra`}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="text-[11px] font-mono text-emerald-400 font-semibold flex items-center gap-1">
                      <Banknote className="w-3 h-3" />
                      Cash Portion (₹)
                    </label>
                    <input
                      type="number"
                      min="0"
                      max={effectivePayNowRupees}
                      placeholder="0"
                      value={splitCash}
                      onChange={(e) => handleSplitCashChange(e.target.value)}
                      className="w-full bg-ds-dark border border-ds-border rounded-lg px-3 py-2 text-sm text-ds-text font-mono focus:border-emerald-400 focus:outline-none"
                    />
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px] font-mono">
                      <span className="text-cyan-400 font-semibold flex items-center gap-1">
                        <Sparkles className="w-3 h-3" />
                        UPI / GPay (₹)
                      </span>
                      {splitUpiNum > 0 && (
                        <button
                          type="button"
                          onClick={() => setShowQrPopup(true)}
                          className="text-[10px] text-cyan-400 underline hover:text-cyan-300 cursor-pointer font-bold"
                        >
                          Show QR (₹{splitUpiNum})
                        </button>
                      )}
                    </div>
                    <input
                      type="number"
                      min="0"
                      max={effectivePayNowRupees}
                      placeholder="0"
                      value={splitUpi}
                      onChange={(e) => handleSplitUpiChange(e.target.value)}
                      className="w-full bg-ds-dark border border-ds-border rounded-lg px-3 py-2 text-sm text-ds-text font-mono focus:border-cyan-400 focus:outline-none"
                    />
                  </div>
                </div>
              </div>
            )}

            {/* Cash Change Helper */}
            {settleMethod === 'CASH' && (
              <div className="p-2.5 rounded-xl bg-black/50 border border-white/10 space-y-2 mt-2">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-ds-text-dim uppercase font-mono">Cash Change Helper:</span>
                  {cashTenderedNum >= effectivePayNowRupees && cashTenderedNum > 0 && (
                    <Badge variant="success" size="sm" className="font-mono text-[10px] animate-in zoom-in-75">
                      Change to return: ₹{changeDue}
                    </Badge>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    placeholder="₹ Cash Received"
                    value={cashTendered}
                    onChange={(e) => setCashTendered(e.target.value)}
                    className="w-full bg-ds-dark border border-ds-border rounded-lg px-2.5 py-1.5 text-xs text-ds-text font-mono focus:border-emerald-400 focus:outline-none"
                  />
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => setCashTendered(effectivePayNowRupees.toString())}
                      className="px-2 py-1 text-[10px] font-mono font-bold rounded bg-ds-surface border border-ds-border hover:border-emerald-500 text-emerald-400"
                    >
                      Exact
                    </button>
                    <button
                      type="button"
                      onClick={() => setCashTendered('500')}
                      className="px-2 py-1 text-[10px] font-mono font-bold rounded bg-ds-surface border border-ds-border hover:border-emerald-500 text-white"
                    >
                      ₹500
                    </button>
                  </div>
                </div>
              </div>
            )}

            {settleMethod === 'UPI' && (
              <div className="p-2.5 rounded-xl bg-cyan-950/30 border border-cyan-500/30 text-xs text-ds-text-dim flex items-center justify-between gap-2 mt-2">
                <div className="flex items-center gap-2 min-w-0">
                  <Sparkles className="w-4 h-4 text-cyan-400 shrink-0" />
                  <span className="truncate">Scan counter UPI QR to collect ₹{effectivePayNowRupees}.</span>
                </div>
                <button
                  type="button"
                  onClick={() => setShowQrPopup(true)}
                  className="text-[10px] font-mono font-bold text-cyan-300 hover:text-white bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/40 px-2 py-0.5 rounded-lg flex items-center gap-1 shrink-0 transition-all cursor-pointer shadow-sm"
                >
                  <Maximize2 className="w-3 h-3" />
                  <span>Popup QR</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Operational Consequences Notice */}
        <div className="rounded-xl bg-ds-surface/50 border border-ds-border p-3.5 space-y-2 text-xs">
          <span className="text-[11px] font-heading font-bold uppercase tracking-wider text-ds-text-dim block">
            What happens when you confirm:
          </span>
          <div className="space-y-1.5 text-ds-text-muted text-[11px]">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <span>
                {payNowMode === 'partial' && remainingPendingAfterPayPaise > 0 ? (
                  <>
                    <strong className="text-emerald-300">₹{formatPaiseAsRupees(effectivePayNowPaise)}</strong> collected now;{' '}
                    <strong className="text-amber-300">₹{formatPaiseAsRupees(remainingPendingAfterPayPaise)}</strong> remains in Pending.
                  </>
                ) : (
                  <>
                    <strong className="text-white">₹{totalCollectRupees}</strong> across{' '}
                    <strong className="text-white">{selectedBills.length}</strong>{' '}
                    {selectedBills.length === 1 ? 'session' : 'sessions'} will be marked <strong className="text-emerald-400">COMPLETED</strong>.
                  </>
                )}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <span>
                Payment method stored in Admin Panel as <strong className="text-cyan-300 font-mono font-bold">{settleMethod}</strong>.
              </span>
            </div>
            {unselectedCount > 0 ? (
              <div className="flex items-center gap-2">
                <Clock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                <span>
                  Remaining <strong className="text-amber-300">{unselectedCount}</strong> unchecked{' '}
                  {unselectedCount === 1 ? 'session' : 'sessions'} will stay in Pending.
                </span>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                <span>All selected bills will be cleared from the Pending section.</span>
              </div>
            )}
          </div>
        </div>

        {/* Action Buttons */}
        <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-ds-border/60">
          <Button
            variant="outline"
            size="sm"
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="text-xs sm:text-sm py-1.5 sm:py-2 px-3 sm:px-4 font-heading font-semibold"
          >
            Cancel
          </Button>

          <Button
            variant="accent"
            size="sm"
            type="button"
            onClick={handleConfirmSettle}
            disabled={
              submitting ||
              selectedBills.length === 0 ||
              Boolean(priceError) ||
              Boolean(payNowError) ||
              (settleMethod === 'SPLIT' && !isSplitValid)
            }
            className="text-xs sm:text-sm font-bold flex items-center gap-1.5 py-1.5 sm:py-2 px-3.5 sm:px-4 bg-emerald-600 hover:bg-emerald-500 text-white shadow-md shadow-emerald-500/20 disabled:opacity-50"
          >
            <CreditCard className="w-3.5 h-3.5" />
            <span>
              {submitting
                ? 'Processing...'
                : selectedBills.length === 0
                ? 'Select at least 1 bill'
                : payNowMode === 'partial' && remainingPendingAfterPayPaise > 0
                ? `Collect ₹${effectivePayNowRupees} & Keep ₹${formatPaiseAsRupees(remainingPendingAfterPayPaise)} Pending`
                : settleMethod === 'SPLIT'
                ? `Collect ₹${splitCashNum} Cash + ₹${splitUpiNum} UPI & Settle`
                : `Collect ₹${totalCollectRupees} & Complete (${selectedBills.length})`}
            </span>
          </Button>
        </div>
      </div>

      <QrPaymentModal
        isOpen={showQrPopup}
        onClose={() => setShowQrPopup(false)}
        amountRupees={settleMethod === 'SPLIT' ? splitUpiNum : effectivePayNowRupees}
        customerName={displayName}
        stationName={
          selectedBills.length > 1
            ? `${selectedBills.length} Pending Sessions`
            : selectedBills[0]?.stationName || 'Station'
        }
        bookingRef={
          selectedBills.length > 1
            ? `${selectedBills.length} Bills`
            : selectedBills[0]?.bookingRef || ''
        }
        onPaymentVerified={() => {
          setShowQrPopup(false);
          toast.success(`Exit payment verified for ${displayName}`);
        }}
      />
    </>
  );
}

export function SettlePendingPaymentModal({
  isOpen,
  onClose,
  booking,
  customerGroup,
  onViewBookingDetails,
  onSuccess,
}: SettlePendingPaymentModalProps) {
  const allBills = useMemo<PendingPaymentBookingLike[]>(() => {
    if (customerGroup?.bookings && customerGroup.bookings.length > 0) {
      return customerGroup.bookings;
    }
    if (booking) {
      return [booking];
    }
    return [];
  }, [customerGroup, booking]);

  if (!isOpen || allBills.length === 0) return null;

  const displayName = customerGroup?.customerName || booking?.customerName || 'Gamer';
  const displayPhone = customerGroup?.customerPhone || booking?.customerPhone || 'Walk-in Guest';
  const instanceKey = `${customerGroup?.groupKey || booking?.id || ''}-${allBills.map((b) => b.id).join(',')}`;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={allBills.length > 1 ? `Pending History — ${displayName}` : 'Complete Pending Payment'}
      size="md"
    >
      <SettlePendingPaymentContent
        key={instanceKey}
        onClose={onClose}
        allBills={allBills}
        displayName={displayName}
        displayPhone={displayPhone}
        syndicatePass={customerGroup?.syndicatePass}
        onViewBookingDetails={onViewBookingDetails}
        onSuccess={onSuccess}
      />
    </Modal>
  );
}

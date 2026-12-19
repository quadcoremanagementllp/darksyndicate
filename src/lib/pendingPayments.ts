export interface PendingPaymentBookingLike {
  id: string;
  bookingRef?: string | null;
  userId?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  customerEmail?: string | null;
  stationId?: string;
  stationName?: string;
  stationType?: string;
  facilityName?: string;
  gameTitle?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  durationMinutes?: number;
  totalPricePaise?: number;
  ownPendingPaise?: number;
  paymentStatus?: string | null;
  paymentMethod?: string | null;
  status?: string | null;
  notes?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  session?: {
    id?: string | null;
    startedAt?: string | null;
    endedAt?: string | null;
    scheduledEndAt?: string | null;
    gameTitle?: string | null;
  } | null;
  payments?: Array<{
    status: string;
    amountPaise: number;
    refunds?: Array<{ amountPaise: number }>;
  }>;
  priorPendingTabs?: Array<{
    bookingId: string;
    bookingRef?: string;
    stationName: string;
    stationType: string;
    gameTitle?: string | null;
    amountPaise: number;
  }>;
  syndicatePass?: {
    id: string;
    planName: string;
    tier: string;
    discountPercent: number;
    totalHours: number;
    usedHours: number;
    remainingMinutes: number;
    remainingHours: number;
    hasHoursAvailable: boolean;
  } | null;
}

export interface PendingCustomerGroup<T extends PendingPaymentBookingLike = PendingPaymentBookingLike> {
  groupKey: string;
  customerName: string;
  customerPhone: string | null;
  customerEmail: string | null;
  userId: string | null;
  totalDuePaise: number;
  sessionCount: number;
  latestActivityAt: string | null;
  oldestActivityAt: string | null;
  bookings: T[];
  syndicatePass: NonNullable<T['syndicatePass']> | null;
}

const GENERIC_NAMES = new Set(['', 'walk-in', 'walk-in gamer', 'walkin', 'gamer', 'guest', 'customer']);

export function normalizePendingPhone(phone?: string | null): string {
  if (!phone) return '';
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 10) return '';
  const last10 = digits.slice(-10);
  if (/^0+$/.test(last10)) return '';
  return last10;
}

export function getPendingBookingKey(booking: PendingPaymentBookingLike): string {
  const phoneDigits = normalizePendingPhone(booking.customerPhone);
  if (phoneDigits) return `phone:${phoneDigits}`;

  const email = (booking.customerEmail || '').trim().toLowerCase();
  if (email && email !== 'guest@darksyndicate.in' && !email.startsWith('gamer_')) {
    return `email:${email}`;
  }

  if (booking.userId && booking.userId !== 'guest' && email !== 'guest@darksyndicate.in') {
    return `user:${booking.userId}`;
  }

  const cleanName = (booking.customerName || '').trim().replace(/\s+/g, ' ');
  if (cleanName && !GENERIC_NAMES.has(cleanName.toLowerCase())) {
    return `name:${cleanName.toLowerCase()}`;
  }

  return `booking:${booking.id}`;
}

export function formatPaiseAsRupees(paise: number): string {
  const safe = Number.isFinite(paise) ? Math.round(paise) : 0;
  return safe % 100 === 0 ? (safe / 100).toFixed(0) : (safe / 100).toFixed(2);
}

export function getOwnPendingPaise(booking: PendingPaymentBookingLike): number {
  if (typeof booking.ownPendingPaise === 'number' && Number.isFinite(booking.ownPendingPaise)) {
    return Math.max(0, Math.round(booking.ownPendingPaise));
  }

  if (Array.isArray(booking.payments) && booking.payments.length > 0) {
    const pendingSum = booking.payments
      .filter((p) => p.status === 'PENDING')
      .reduce((sum, p) => sum + Math.max(0, p.amountPaise || 0), 0);
    if (pendingSum > 0) return pendingSum;

    const paidSum = booking.payments
      .filter((p) => ['COMPLETED', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(p.status))
      .reduce((sum, p) => {
        const refunded = (p.refunds || []).reduce((rSum, r) => rSum + (r.amountPaise || 0), 0);
        return sum + Math.max(0, (p.amountPaise || 0) - refunded);
      }, 0);
    return Math.max(0, (booking.totalPricePaise || 0) - paidSum);
  }

  return Math.max(0, Math.round(booking.totalPricePaise || 0));
}

function getBookingActivityTimestamp(booking: PendingPaymentBookingLike): number {
  const iso = booking.session?.endedAt || booking.updatedAt || booking.startTime || booking.createdAt;
  if (!iso) return 0;
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

function getBookingActivityIso(booking: PendingPaymentBookingLike): string | null {
  return booking.session?.endedAt || booking.updatedAt || booking.startTime || booking.createdAt || null;
}

function chooseBestCustomerName(current: string, candidate?: string | null): string {
  const next = (candidate || '').trim().replace(/\s+/g, ' ');
  if (!next) return current;
  const currGeneric = GENERIC_NAMES.has(current.toLowerCase());
  const nextGeneric = GENERIC_NAMES.has(next.toLowerCase());
  if (currGeneric && !nextGeneric) return next;
  if (!currGeneric && nextGeneric) return current;
  return next.length > current.length ? next : current;
}

export function groupPendingBookings<T extends PendingPaymentBookingLike>(
  bookings: T[]
): PendingCustomerGroup<T>[] {
  const seenIds = new Set<string>();
  const map = new Map<string, PendingCustomerGroup<T>>();

  for (const booking of bookings) {
    if (!booking?.id || seenIds.has(booking.id)) continue;
    seenIds.add(booking.id);

    const key = getPendingBookingKey(booking);
    const ownPaise = getOwnPendingPaise(booking);
    const existing = map.get(key);

    if (!existing) {
      map.set(key, {
        groupKey: key,
        customerName: (booking.customerName || 'Walk-in Guest').trim(),
        customerPhone: booking.customerPhone || null,
        customerEmail: booking.customerEmail || null,
        userId: booking.userId || null,
        totalDuePaise: ownPaise,
        sessionCount: 1,
        latestActivityAt: getBookingActivityIso(booking),
        oldestActivityAt: getBookingActivityIso(booking),
        bookings: [booking],
        syndicatePass: booking.syndicatePass || null,
      });
    } else {
      existing.bookings.push(booking);
      existing.sessionCount += 1;
      existing.totalDuePaise += ownPaise;
      existing.customerName = chooseBestCustomerName(existing.customerName, booking.customerName);
      if (!existing.customerPhone && booking.customerPhone) {
        existing.customerPhone = booking.customerPhone;
      }
      if (!existing.customerEmail && booking.customerEmail && booking.customerEmail !== 'guest@darksyndicate.in') {
        existing.customerEmail = booking.customerEmail;
      }
      if (!existing.syndicatePass && booking.syndicatePass) {
        existing.syndicatePass = booking.syndicatePass;
      }
    }
  }

  const groups = Array.from(map.values()).map((group) => {
    const sorted = [...group.bookings].sort(
      (a, b) => getBookingActivityTimestamp(b) - getBookingActivityTimestamp(a)
    );
    return {
      ...group,
      bookings: sorted,
      latestActivityAt: getBookingActivityIso(sorted[0]) || group.latestActivityAt,
      oldestActivityAt: getBookingActivityIso(sorted[sorted.length - 1]) || group.oldestActivityAt,
    };
  });

  groups.sort((a, b) => {
    const aMs = a.latestActivityAt ? new Date(a.latestActivityAt).getTime() : 0;
    const bMs = b.latestActivityAt ? new Date(b.latestActivityAt).getTime() : 0;
    return bMs - aMs;
  });

  return groups;
}

/**
 * Distributes a total discount across booking dues without letting any booking go negative.
 */
export function distributeDiscountPaise(duesPaise: number[], totalDiscountPaise: number): number[] {
  const totalDue = duesPaise.reduce((s, d) => s + d, 0);
  if (
    !Number.isSafeInteger(totalDiscountPaise) ||
    totalDiscountPaise < 0 ||
    totalDiscountPaise > totalDue
  ) {
    throw new Error('Discount cannot exceed total pending balance.');
  }
  if (duesPaise.length === 0) return [];
  if (totalDiscountPaise === 0) return duesPaise.map(() => 0);

  const allocations: number[] = [];
  let remainingDiscount = totalDiscountPaise;
  let remainingCapacity = totalDue;

  for (let i = 0; i < duesPaise.length; i++) {
    const due = duesPaise[i];
    remainingCapacity -= due;
    if (i === duesPaise.length - 1) {
      allocations.push(remainingDiscount);
      break;
    }
    const minShare = Math.max(0, remainingDiscount - remainingCapacity);
    const maxShare = Math.min(due, remainingDiscount);
    const proportional = totalDue > 0 ? Math.round((totalDiscountPaise * due) / totalDue) : 0;
    const share = Math.min(maxShare, Math.max(minShare, proportional));
    allocations.push(share);
    remainingDiscount -= share;
  }

  return allocations;
}

/**
 * Allocates combined split Cash + UPI amounts cleanly across settled bookings
 * so total Cash and total UPI match exact settled amounts with zero double-counting.
 */
export interface CustomerIdentityLike {
  userId?: string | null;
  email?: string | null;
  phone?: string | null;
  name?: string | null;
}

/**
 * Safely determines whether an active session and a prior pending booking
 * belong to the same customer without ever merging anonymous Walk-in Guests.
 */
export function isMatchingCustomerTab(a: CustomerIdentityLike, b: CustomerIdentityLike): boolean {
  const phoneA = normalizePendingPhone(a.phone);
  const phoneB = normalizePendingPhone(b.phone);
  if (phoneA && phoneB) {
    return phoneA === phoneB;
  }

  const emailA = (a.email || '').trim().toLowerCase();
  const emailB = (b.email || '').trim().toLowerCase();
  const isRealUserA = Boolean(a.userId && a.userId !== 'guest' && emailA !== 'guest@darksyndicate.in');
  const isRealUserB = Boolean(b.userId && b.userId !== 'guest' && emailB !== 'guest@darksyndicate.in');

  if (isRealUserA && isRealUserB && a.userId === b.userId) {
    return true;
  }

  // If one side has a phone number and the other side is a different real user without matching phone, don't cross-merge by name alone
  if (phoneA && !phoneB && isRealUserA) return false;
  if (phoneB && !phoneA && isRealUserB) return false;

  const nameA = (a.name || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const nameB = (b.name || '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (nameA.length >= 2 && nameA === nameB && !GENERIC_NAMES.has(nameA)) {
    return true;
  }

  return false;
}

export interface PartialSettlementAllocation {
  duePaise: number;
  paidNowPaise: number;
  remainingPendingPaise: number;
  cashPaise: number;
  upiPaise: number;
}

/**
 * Allocates an immediate payment (full or partial) across bills in FIFO order (oldest first),
 * leaving any unpaid remainder as PENDING on the remaining bills.
 */
export function allocatePartialSettlement(
  duesPaise: number[],
  payingNowPaise: number,
  method: 'CASH' | 'UPI' | 'SPLIT' | 'PENDING',
  splitCashPaise = 0,
  splitUpiPaise = 0
): PartialSettlementAllocation[] {
  const totalDue = duesPaise.reduce((s, d) => s + d, 0);
  if (
    !Number.isSafeInteger(payingNowPaise) ||
    payingNowPaise < 0 ||
    payingNowPaise > totalDue
  ) {
    throw new Error('Paying amount must be between ₹0 and total due.');
  }

  const effectivePayNow = method === 'PENDING' ? 0 : payingNowPaise;
  if (method === 'SPLIT' && splitCashPaise + splitUpiPaise !== effectivePayNow) {
    throw new Error('Split Cash + UPI amounts must exactly equal the amount paying now.');
  }

  let remPay = effectivePayNow;
  const paidPerItem = duesPaise.map((due) => {
    const safeDue = Math.max(0, due);
    const paidNowPaise = Math.min(safeDue, remPay);
    remPay -= paidNowPaise;
    return {
      duePaise: safeDue,
      paidNowPaise,
      remainingPendingPaise: safeDue - paidNowPaise,
    };
  });

  if (method === 'SPLIT') {
    const splitAlloc = allocateSplitPayments(
      paidPerItem.map((p) => p.paidNowPaise),
      splitCashPaise,
      splitUpiPaise
    );
    return paidPerItem.map((p, idx) => ({
      ...p,
      cashPaise: splitAlloc[idx].cashPaise,
      upiPaise: splitAlloc[idx].upiPaise,
    }));
  }

  return paidPerItem.map((p) => ({
    ...p,
    cashPaise: method === 'CASH' ? p.paidNowPaise : 0,
    upiPaise: method === 'UPI' ? p.paidNowPaise : 0,
  }));
}

export function allocateSplitPayments(
  duesAfterDiscountPaise: number[],
  splitCashPaise: number,
  splitUpiPaise: number
): Array<{ cashPaise: number; upiPaise: number }> {
  const totalDue = duesAfterDiscountPaise.reduce((s, d) => s + d, 0);
  if (
    !Number.isSafeInteger(splitCashPaise) ||
    !Number.isSafeInteger(splitUpiPaise) ||
    splitCashPaise < 0 ||
    splitUpiPaise < 0 ||
    splitCashPaise + splitUpiPaise !== totalDue
  ) {
    throw new Error('Split Cash + UPI amounts must exactly equal total due.');
  }

  let remCash = splitCashPaise;
  let remUpi = splitUpiPaise;

  return duesAfterDiscountPaise.map((due) => {
    const cashPaise = Math.min(due, remCash);
    remCash -= cashPaise;
    const upiPaise = Math.min(due - cashPaise, remUpi);
    remUpi -= upiPaise;
    return { cashPaise, upiPaise };
  });
}

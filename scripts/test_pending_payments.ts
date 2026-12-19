import assert from 'node:assert/strict';
import test from 'node:test';
import {
  allocatePartialSettlement,
  allocateSplitPayments,
  distributeDiscountPaise,
  formatPaiseAsRupees,
  getOwnPendingPaise,
  groupPendingBookings,
  isMatchingCustomerTab,
  normalizePendingPhone,
  type PendingPaymentBookingLike,
} from '../src/lib/pendingPayments';

test('formatPaiseAsRupees avoids rounding away half-rupees', () => {
  assert.equal(formatPaiseAsRupees(21300), '213');
  assert.equal(formatPaiseAsRupees(21350), '213.50');
  assert.equal(formatPaiseAsRupees(0), '0');
});

test('normalizePendingPhone strips formatting and rejects placeholder zeros', () => {
  assert.equal(normalizePendingPhone('+91 81220-01244'), '8122001244');
  assert.equal(normalizePendingPhone('918122001244'), '8122001244');
  assert.equal(normalizePendingPhone('0000000000'), '');
  assert.equal(normalizePendingPhone('12345'), '');
  assert.equal(normalizePendingPhone(null), '');
});

test('groupPendingBookings groups multiple pending sessions by phone without double counting', () => {
  const bookings: Array<PendingPaymentBookingLike & { unpaidPaise?: number }> = [
    {
      id: 'b-today',
      bookingRef: 'DS-1',
      customerName: 'Akash',
      customerPhone: '+91 9876543210',
      stationName: 'P1',
      totalPricePaise: 20000,
      ownPendingPaise: 20000,
      unpaidPaise: 70000, // simulates priorUnpaidPaise from legacy API; must NOT be double counted
      startTime: '2026-12-17T15:00:00+05:30',
    },
    {
      id: 'b-yesterday',
      bookingRef: 'DS-2',
      customerName: 'Akash Kumar',
      customerPhone: '9876543210',
      stationName: 'S2',
      totalPricePaise: 50000,
      ownPendingPaise: 50000,
      unpaidPaise: 70000,
      startTime: '2026-12-16T20:00:00+05:30',
    },
    {
      id: 'b-other',
      bookingRef: 'DS-3',
      customerName: 'Abi Gamer',
      customerPhone: '9043936137',
      stationName: 'S2',
      totalPricePaise: 25000,
      ownPendingPaise: 25000,
      startTime: '2026-12-17T10:00:00+05:30',
    },
  ];

  const groups = groupPendingBookings(bookings);
  assert.equal(groups.length, 2);

  // Akash appears first because latestActivityAt (15:00 today) is newer than Abi (10:00 today)
  assert.equal(groups[0].groupKey, 'phone:9876543210');
  assert.equal(groups[0].customerName, 'Akash Kumar');
  assert.equal(groups[0].sessionCount, 2);
  assert.equal(groups[0].totalDuePaise, 70000);
  assert.deepEqual(groups[0].bookings.map((b) => b.id), ['b-today', 'b-yesterday']);

  assert.equal(groups[1].groupKey, 'phone:9043936137');
  assert.equal(groups[1].totalDuePaise, 25000);
});

test('groupPendingBookings never merges anonymous Walk-in Gamer entries sharing guest account', () => {
  const bookings: PendingPaymentBookingLike[] = [
    {
      id: 'anon-1',
      userId: 'shared-guest-id',
      customerEmail: 'guest@darksyndicate.in',
      customerName: 'Walk-in Gamer',
      customerPhone: null,
      totalPricePaise: 15000,
      startTime: '2026-12-17T12:00:00+05:30',
    },
    {
      id: 'anon-2',
      userId: 'shared-guest-id',
      customerEmail: 'guest@darksyndicate.in',
      customerName: 'Walk-in Gamer',
      customerPhone: '',
      totalPricePaise: 25000,
      startTime: '2026-12-17T14:00:00+05:30',
    },
    {
      id: 'named-no-phone-1',
      userId: 'shared-guest-id',
      customerEmail: 'guest@darksyndicate.in',
      customerName: 'Karthik',
      totalPricePaise: 10000,
      startTime: '2026-12-17T11:00:00+05:30',
    },
    {
      id: 'named-no-phone-2',
      userId: 'shared-guest-id',
      customerEmail: 'guest@darksyndicate.in',
      customerName: 'karthik ',
      totalPricePaise: 12000,
      startTime: '2026-12-17T13:00:00+05:30',
    },
  ];

  const groups = groupPendingBookings(bookings);
  assert.equal(groups.length, 3);
  const karthik = groups.find((g) => g.groupKey === 'name:karthik');
  assert.ok(karthik);
  assert.equal(karthik.sessionCount, 2);
  assert.equal(karthik.totalDuePaise, 22000);
});

test('getOwnPendingPaise respects partial completed payments when ownPendingPaise omitted', () => {
  const paise = getOwnPendingPaise({
    id: 'partial-1',
    totalPricePaise: 20000,
    payments: [
      { status: 'COMPLETED', amountPaise: 15000 },
      { status: 'PENDING', amountPaise: 5000 },
    ],
  });
  assert.equal(paise, 5000);
});

test('distributeDiscountPaise allocates total discount cleanly without negative dues', () => {
  const discounts = distributeDiscountPaise([20000, 50000], 10000);
  assert.equal(discounts.reduce((s, d) => s + d, 0), 10000);
  assert.ok(discounts[0] >= 0 && discounts[0] <= 20000);
  assert.ok(discounts[1] >= 0 && discounts[1] <= 50000);

  const fullDiscount = distributeDiscountPaise([20000, 50000], 70000);
  assert.deepEqual(fullDiscount, [20000, 50000]);

  assert.throws(() => distributeDiscountPaise([20000, 50000], 80000), /cannot exceed/i);
});

test('allocateSplitPayments divides Cash + UPI across multi-bill totals with zero double count', () => {
  const dues = [20000, 50000];
  const alloc = allocateSplitPayments(dues, 40000, 30000);
  assert.deepEqual(alloc, [
    { cashPaise: 20000, upiPaise: 0 },
    { cashPaise: 20000, upiPaise: 30000 },
  ]);
  const totalCash = alloc.reduce((s, a) => s + a.cashPaise, 0);
  const totalUpi = alloc.reduce((s, a) => s + a.upiPaise, 0);
  assert.equal(totalCash, 40000);
  assert.equal(totalUpi, 30000);
  alloc.forEach((a, idx) => assert.equal(a.cashPaise + a.upiPaise, dues[idx]));

  assert.throws(() => allocateSplitPayments(dues, 10000, 10000), /must exactly equal/i);
});

test('isMatchingCustomerTab matches same phone/user and isolates anonymous Walk-in Guests', () => {
  assert.equal(
    isMatchingCustomerTab(
      { userId: 'u1', email: 'a@test.in', phone: '+91 9876543210', name: 'Akash' },
      { userId: 'u2', email: 'b@test.in', phone: '9876543210', name: 'Akash Kumar' }
    ),
    true
  );

  // Two different phone numbers with identical name must NEVER merge
  assert.equal(
    isMatchingCustomerTab(
      { userId: 'u1', email: 'a@test.in', phone: '9876543210', name: 'Akash' },
      { userId: 'u2', email: 'b@test.in', phone: '9111111111', name: 'Akash' }
    ),
    false
  );

  // Shared guest@darksyndicate.in UUID with Walk-in Gamer must NEVER merge
  assert.equal(
    isMatchingCustomerTab(
      { userId: 'shared-guest-uuid', email: 'guest@darksyndicate.in', phone: null, name: 'Walk-in Gamer' },
      { userId: 'shared-guest-uuid', email: 'guest@darksyndicate.in', phone: null, name: 'Walk-in Gamer' }
    ),
    false
  );
  assert.equal(
    isMatchingCustomerTab(
      { userId: 'shared-guest-uuid', email: 'guest@darksyndicate.in', phone: null, name: 'Ravi' },
      { userId: 'shared-guest-uuid', email: 'guest@darksyndicate.in', phone: null, name: 'Suresh' }
    ),
    false
  );
});

test('allocatePartialSettlement handles 250 + 100 = 350 with 200 paid now and 150 pending later (FIFO)', () => {
  const alloc = allocatePartialSettlement([25000, 10000], 20000, 'CASH');
  assert.deepEqual(alloc, [
    { duePaise: 25000, paidNowPaise: 20000, remainingPendingPaise: 5000, cashPaise: 20000, upiPaise: 0 },
    { duePaise: 10000, paidNowPaise: 0, remainingPendingPaise: 10000, cashPaise: 0, upiPaise: 0 },
  ]);
  const totalPaid = alloc.reduce((s, a) => s + a.paidNowPaise, 0);
  const totalPending = alloc.reduce((s, a) => s + a.remainingPendingPaise, 0);
  assert.equal(totalPaid, 20000);
  assert.equal(totalPending, 15000);
});

test('allocatePartialSettlement distributes split Cash + UPI across FIFO partial pay', () => {
  const alloc = allocatePartialSettlement([25000, 10000], 30000, 'SPLIT', 18000, 12000);
  assert.deepEqual(alloc, [
    { duePaise: 25000, paidNowPaise: 25000, remainingPendingPaise: 0, cashPaise: 18000, upiPaise: 7000 },
    { duePaise: 10000, paidNowPaise: 5000, remainingPendingPaise: 5000, cashPaise: 0, upiPaise: 5000 },
  ]);
  assert.throws(() => allocatePartialSettlement([25000, 10000], 40000, 'CASH'), /between ₹0 and total due/i);
  assert.throws(() => allocatePartialSettlement([25000, 10000], 20000, 'SPLIT', 10000, 5000), /exactly equal/i);
});

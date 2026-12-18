import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { apiSuccess, ConflictError, handleApiError, NotFoundError, ValidationError } from '@/lib/errors';
import { requireRole } from '@/lib/session';
import { calculateSessionCheckout } from '@/lib/sessionCheckout';
import { getGamerActivePass, redeemMembershipHours } from '@/lib/memberships';
import { allocateSplitPayments, distributeDiscountPaise } from '@/lib/pendingPayments';
import { z } from 'zod';

const settlePaymentSchema = z
  .object({
    bookingId: z.string().min(1).optional(),
    bookingIds: z.array(z.string().min(1)).min(1).max(50).optional(),
    settlePaymentMethod: z.enum(['CASH', 'UPI', 'SPLIT', 'SYNDICATE_PASS']),
    splitCashPaise: z.number().int().min(0).optional(),
    splitUpiPaise: z.number().int().min(0).optional(),
    discountPaise: z.number().int().min(0).max(100_000_000).optional(),
    finalPricePaise: z.number().int().min(0).max(100_000_000).optional(),
    settleAdditionalBookingIds: z.array(z.string()).max(50).optional(),
  })
  .refine((data) => Boolean(data.bookingId || (data.bookingIds && data.bookingIds.length > 0)), {
    message: 'At least one bookingId is required',
  });

export async function POST(req: NextRequest) {
  try {
    const staffSession = await requireRole('STAFF', 'ADMIN', 'SUPER_ADMIN');
    const staffName = `${staffSession.firstName} ${staffSession.lastName}`.trim();
    const body = await req.json();
    const {
      bookingId,
      bookingIds,
      settlePaymentMethod,
      splitCashPaise,
      splitUpiPaise,
      discountPaise,
      finalPricePaise,
      settleAdditionalBookingIds,
    } = settlePaymentSchema.parse(body);

    if (discountPaise !== undefined && finalPricePaise !== undefined) {
      throw new ValidationError('Choose a discount or a final price, not both.');
    }

    const usingExplicitArray = Array.isArray(bookingIds) && bookingIds.length > 0;
    const rawCandidateIds = usingExplicitArray
      ? bookingIds!
      : [bookingId!, ...(settleAdditionalBookingIds || [])];
    const uniqueCandidateIds = [...new Set(rawCandidateIds.filter(Boolean))];

    const settledSummary = await prisma.$transaction(
      async (tx) => {
        // Legacy fallback: resolve TRANSFERRED_FROM only when caller used single bookingId without explicit list
        let targetIds = uniqueCandidateIds;
        if (!usingExplicitArray && bookingId) {
          const lead = await tx.booking.findUnique({
            where: { id: bookingId },
            select: { notes: true },
          });
          const match = lead?.notes?.match(/\[TRANSFERRED_FROM:\s*bookingId=([a-zA-Z0-9_-]+)/i);
          if (match?.[1] && !targetIds.includes(match[1])) {
            targetIds = [...targetIds, match[1]];
          }
        }

        const bookings = await tx.booking.findMany({
          where: { id: { in: targetIds } },
          include: {
            station: true,
            user: true,
            payments: {
              include: { refunds: { where: { status: 'COMPLETED' } } },
              orderBy: { createdAt: 'desc' },
            },
            session: true,
          },
          orderBy: { startTime: 'desc' },
        });

        if (bookings.length === 0) {
          throw new NotFoundError('Booking not found');
        }
        if (bookings.length !== targetIds.length) {
          const foundSet = new Set(bookings.map((b) => b.id));
          const missing = targetIds.find((id) => !foundSet.has(id));
          throw new NotFoundError(`Booking ${missing || ''} not found`.trim());
        }

        // Compute exact outstanding due per booking inside the transaction
        const candidates = bookings.map((b) => {
          if (b.status === 'CANCELLED' || b.status === 'NO_SHOW') {
            throw new ConflictError(`Booking ${b.bookingRef} is ${b.status} and cannot be settled.`);
          }
          const paidPaise = b.payments
            .filter((p) => ['COMPLETED', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(p.status))
            .reduce(
              (sum, p) =>
                sum + p.amountPaise - p.refunds.reduce((rSum, r) => rSum + r.amountPaise, 0),
              0
            );
          const pendingPayments = b.payments.filter((p) => p.status === 'PENDING');
          const pendingSumPaise = pendingPayments.reduce((sum, p) => sum + p.amountPaise, 0);
          const rawDuePaise =
            pendingSumPaise > 0
              ? pendingSumPaise
              : b.status === 'PENDING'
              ? Math.max(0, b.totalPricePaise - paidPaise)
              : 0;

          return {
            booking: b,
            paidPaise,
            pendingPayments,
            rawDuePaise,
          };
        });

        const unsettled = candidates.filter(
          (c) => c.rawDuePaise > 0 || c.pendingPayments.length > 0 || c.booking.status === 'PENDING'
        );

        if (unsettled.length === 0) {
          throw new ConflictError('Selected bookings have no outstanding balance or are already settled.');
        }

        const totalGrossDuePaise = unsettled.reduce((sum, c) => sum + c.rawDuePaise, 0);
        if (totalGrossDuePaise <= 0 && settlePaymentMethod !== 'SYNDICATE_PASS') {
          throw new ConflictError('Selected bookings have no outstanding balance.');
        }

        let combinedCheckout: ReturnType<typeof calculateSessionCheckout>;
        try {
          combinedCheckout = calculateSessionCheckout(totalGrossDuePaise, 0, {
            discountPaise,
            finalPricePaise,
          });
        } catch (error) {
          throw new ValidationError(error instanceof Error ? error.message : 'Invalid checkout price');
        }

        const rawDues = unsettled.map((c) => c.rawDuePaise);
        let discountsPerBooking = rawDues.map(() => 0);
        if (combinedCheckout.discountPaise > 0) {
          discountsPerBooking = distributeDiscountPaise(rawDues, combinedCheckout.discountPaise);
        }

        const extrasPerBooking = rawDues.map(() => 0);
        if (combinedCheckout.duePaise > totalGrossDuePaise && extrasPerBooking.length > 0) {
          extrasPerBooking[0] = combinedCheckout.duePaise - totalGrossDuePaise;
        }

        const duesAfterPerBooking = rawDues.map(
          (due, idx) => Math.max(0, due - discountsPerBooking[idx] + extrasPerBooking[idx])
        );
        const totalDueAtDesk = duesAfterPerBooking.reduce((sum, d) => sum + d, 0);
        const now = new Date();
        const isMultiBill = unsettled.length > 1;
        const istTimestamp = now.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

        if (settlePaymentMethod === 'SPLIT') {
          const cashPaise = splitCashPaise || 0;
          const upiPaise = splitUpiPaise || 0;
          if (cashPaise + upiPaise !== totalDueAtDesk) {
            throw new ValidationError(
              `Split amounts (Cash ₹${(cashPaise / 100).toFixed(2)} + UPI ₹${(upiPaise / 100).toFixed(2)}) must equal total bill ₹${(totalDueAtDesk / 100).toFixed(2)}.`
            );
          }

          const splitAllocations = allocateSplitPayments(duesAfterPerBooking, cashPaise, upiPaise);

          for (let i = 0; i < unsettled.length; i++) {
            const item = unsettled[i];
            const alloc = splitAllocations[i];

            for (const pp of item.pendingPayments) {
              try {
                await tx.payment.delete({ where: { id: pp.id } });
              } catch {
                await tx.payment.update({ where: { id: pp.id }, data: { status: 'FAILED' } });
              }
            }

            const hasBothParts = alloc.cashPaise > 0 && alloc.upiPaise > 0;
            if (alloc.cashPaise > 0) {
              await tx.payment.create({
                data: {
                  bookingId: item.booking.id,
                  userId: item.booking.userId,
                  amountPaise: alloc.cashPaise,
                  method: 'CASH',
                  status: 'COMPLETED',
                  paidAt: now,
                  recordedByStaffId: staffSession.userId,
                  notes: hasBothParts
                    ? `Split payment: Cash portion (₹${(alloc.cashPaise / 100).toFixed(2)}) collected by ${staffName}`
                    : `${isMultiBill ? 'Combined split settlement: ' : 'Split payment: '}Cash portion (₹${(alloc.cashPaise / 100).toFixed(2)}) collected by ${staffName}`,
                },
              });
            }

            if (alloc.upiPaise > 0) {
              await tx.payment.create({
                data: {
                  bookingId: item.booking.id,
                  userId: item.booking.userId,
                  amountPaise: alloc.upiPaise,
                  method: 'UPI',
                  status: 'COMPLETED',
                  paidAt: now,
                  recordedByStaffId: staffSession.userId,
                  notes: hasBothParts
                    ? `Split payment: UPI/GPay portion (₹${(alloc.upiPaise / 100).toFixed(2)}) collected by ${staffName}`
                    : `${isMultiBill ? 'Combined split settlement: ' : 'Split payment: '}UPI/GPay portion (₹${(alloc.upiPaise / 100).toFixed(2)}) collected by ${staffName}`,
                },
              });
            }
          }
        } else if (settlePaymentMethod === 'SYNDICATE_PASS') {
          const leadBooking = unsettled[0].booking;
          const activePass = await getGamerActivePass({
            userId: leadBooking.userId,
            phone: leadBooking.customerPhone,
          });
          if (!activePass || !activePass.hasHoursAvailable) {
            throw new ValidationError('Player does not have an active Syndicate Pass with available hours.');
          }

          for (let i = 0; i < unsettled.length; i++) {
            const item = unsettled[i];
            const scheduledMins = item.booking.durationMinutes || 60;
            const deductionNotes = `Deducted ${(scheduledMins / 60).toFixed(1)} hrs on ${item.booking.station?.name || 'station'} (${activePass.planNameSnapshot})`;
            const deduction = await redeemMembershipHours({
              membershipId: activePass.id,
              durationMinutes: scheduledMins,
              bookingId: item.booking.id,
              stationName: item.booking.station?.name || 'Gaming Station',
              stationType: item.booking.station?.stationType,
              gameTitle: item.booking.gameTitle,
              staffId: staffSession.userId,
              staffName,
              notes: deductionNotes,
              tx,
            });

            const passNotes = `Syndicate Pass: Deducted ${deduction.hoursDeducted} hrs (${activePass.planNameSnapshot}). Remaining: ${deduction.balanceAfterHours} hrs. Authorized by ${staffName}`;
            const primaryPending = item.pendingPayments[0];
            if (primaryPending) {
              await tx.payment.update({
                where: { id: primaryPending.id },
                data: {
                  amountPaise: 0,
                  method: 'OTHER',
                  status: 'COMPLETED',
                  paidAt: now,
                  recordedByStaffId: staffSession.userId,
                  receiptNumber: `PASS-${activePass.id.slice(0, 6).toUpperCase()}-${Date.now().toString().slice(-4)}`,
                  notes: passNotes,
                },
              });
              for (const extraPending of item.pendingPayments.slice(1)) {
                await tx.payment.delete({ where: { id: extraPending.id } }).catch(async () => {
                  await tx.payment.update({ where: { id: extraPending.id }, data: { status: 'FAILED' } });
                });
              }
            } else {
              await tx.payment.create({
                data: {
                  bookingId: item.booking.id,
                  userId: item.booking.userId,
                  amountPaise: 0,
                  method: 'OTHER',
                  status: 'COMPLETED',
                  paidAt: now,
                  recordedByStaffId: staffSession.userId,
                  receiptNumber: `PASS-${activePass.id.slice(0, 6).toUpperCase()}-${Date.now().toString().slice(-4)}`,
                  notes: passNotes,
                },
              });
            }

            await tx.booking.update({
              where: { id: item.booking.id },
              data: {
                status: 'COMPLETED',
                totalPricePaise: 0,
                membershipPlanName: activePass.planNameSnapshot,
                notes: `${item.booking.notes || ''}\n[SYNDICATE_PASS: ${deduction.hoursDeducted} hrs deducted from ${activePass.planNameSnapshot}. ${deduction.balanceAfterHours} hrs remaining. Authorized by ${staffName}]`.trim(),
              },
            });
          }

          return {
            settledCount: unsettled.length,
            bookingIds: unsettled.map((u) => u.booking.id),
            bookingId: leadBooking.id,
            bookingRef: leadBooking.bookingRef,
            customerName: leadBooking.customerName || leadBooking.bookingRef,
            totalCollectedPaise: 0,
          };
        } else {
          // Single method: CASH or UPI
          for (let i = 0; i < unsettled.length; i++) {
            const item = unsettled[i];
            const dueAfter = duesAfterPerBooking[i];
            const primaryPending = item.pendingPayments[0];
            const paymentNotes = isMultiBill
              ? `Combined pending settlement (${settlePaymentMethod}) of ₹${(dueAfter / 100).toFixed(2)} by ${staffName}`
              : `Pending payment collected via ${settlePaymentMethod} by ${staffName}`;

            if (dueAfter === 0) {
              for (const pp of item.pendingPayments) {
                await tx.payment.delete({ where: { id: pp.id } }).catch(async () => {
                  await tx.payment.update({ where: { id: pp.id }, data: { status: 'FAILED' } });
                });
              }
            } else if (primaryPending) {
              await tx.payment.update({
                where: { id: primaryPending.id },
                data: {
                  amountPaise: dueAfter,
                  method: settlePaymentMethod,
                  status: 'COMPLETED',
                  paidAt: now,
                  recordedByStaffId: staffSession.userId,
                  notes: paymentNotes,
                },
              });
              for (const extraPending of item.pendingPayments.slice(1)) {
                await tx.payment.delete({ where: { id: extraPending.id } }).catch(async () => {
                  await tx.payment.update({ where: { id: extraPending.id }, data: { status: 'FAILED' } });
                });
              }
            } else {
              await tx.payment.create({
                data: {
                  bookingId: item.booking.id,
                  userId: item.booking.userId,
                  amountPaise: dueAfter,
                  method: settlePaymentMethod,
                  status: 'COMPLETED',
                  paidAt: now,
                  recordedByStaffId: staffSession.userId,
                  notes: paymentNotes,
                },
              });
            }
          }
        }

        // Update all settled booking statuses, final prices, customer spend & logs
        const spendByUserId = new Map<string, number>();

        for (let i = 0; i < unsettled.length; i++) {
          const item = unsettled[i];
          const discountForBooking = discountsPerBooking[i];
          const extraForBooking = extrasPerBooking[i];
          const dueAfter = duesAfterPerBooking[i];
          const updatedTotalPricePaise = Math.max(
            0,
            item.booking.totalPricePaise - discountForBooking + extraForBooking
          );

          await tx.booking.update({
            where: { id: item.booking.id },
            data: {
              status: 'COMPLETED',
              totalPricePaise: updatedTotalPricePaise,
              discountPaise: (item.booking.discountPaise || 0) + discountForBooking,
              notes: `${item.booking.notes || ''}\n[Payment settled: ₹${(dueAfter / 100).toFixed(2)} via ${settlePaymentMethod}${isMultiBill ? ` (combined ${unsettled.length} bills)` : ''} by ${staffName} on ${istTimestamp}]`.trim(),
            },
          });

          if (item.booking.userId && dueAfter > 0) {
            spendByUserId.set(
              item.booking.userId,
              (spendByUserId.get(item.booking.userId) || 0) + dueAfter
            );
          }

          await tx.staffActivityLog
            .create({
              data: {
                userId: staffSession.userId,
                action: 'SETTLE_PENDING_PAYMENT',
                entityType: 'booking',
                entityId: item.booking.id,
                details: {
                  method: settlePaymentMethod,
                  amountPaise: dueAfter,
                  finalPricePaise: updatedTotalPricePaise,
                  discountPaise: discountForBooking,
                  combinedBillsCount: unsettled.length,
                  staffName,
                },
              },
            })
            .catch(() => {});

          await tx.auditLog
            .create({
              data: {
                userId: staffSession.userId,
                action: 'PAYMENT',
                entityType: 'Booking',
                entityId: item.booking.id,
                oldValue: { paymentStatus: 'PENDING', bookingRef: item.booking.bookingRef },
                newValue: {
                  paymentStatus: 'COMPLETED',
                  method: settlePaymentMethod,
                  amountPaise: dueAfter,
                  bookingRef: item.booking.bookingRef,
                  combinedBillsCount: unsettled.length,
                },
              },
            })
            .catch(() => {});
        }

        for (const [uid, addSpend] of spendByUserId.entries()) {
          if (addSpend > 0) {
            await tx.customerProfile.upsert({
              where: { userId: uid },
              create: { userId: uid, totalSpent: addSpend },
              update: { totalSpent: { increment: addSpend } },
            });
          }
        }

        const primary = unsettled[0].booking;
        return {
          settledCount: unsettled.length,
          bookingIds: unsettled.map((u) => u.booking.id),
          bookingId: primary.id,
          bookingRef: primary.bookingRef,
          customerName: primary.customerName || primary.bookingRef,
          totalCollectedPaise: totalDueAtDesk,
        };
      },
      { maxWait: 15000, timeout: 25000 }
    );

    const amountLabel = (settledSummary.totalCollectedPaise / 100).toFixed(2);
    const billsLabel =
      settledSummary.settledCount > 1 ? ` across ${settledSummary.settledCount} sessions` : '';

    return apiSuccess({
      message: `Payment of ₹${amountLabel} settled via ${settlePaymentMethod}${billsLabel} for ${settledSummary.customerName}.`,
      bookingId: settledSummary.bookingId,
      bookingIds: settledSummary.bookingIds,
      bookingRef: settledSummary.bookingRef,
      settledCount: settledSummary.settledCount,
      totalCollectedPaise: settledSummary.totalCollectedPaise,
    });
  } catch (error) {
    return handleApiError(error);
  }
}

import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { apiSuccess, ConflictError, handleApiError, NotFoundError, ValidationError } from '@/lib/errors';
import { requireRole } from '@/lib/session';
import { calculateSessionCheckout } from '@/lib/sessionCheckout';
import { getGamerActivePass, redeemMembershipHours } from '@/lib/memberships';
import { allocatePartialSettlement, distributeDiscountPaise } from '@/lib/pendingPayments';
import { z } from 'zod';

const settlePaymentSchema = z
  .object({
    bookingId: z.string().min(1).optional(),
    bookingIds: z.array(z.string().min(1)).min(1).max(50).optional(),
    settlePaymentMethod: z.enum(['CASH', 'UPI', 'SPLIT', 'SYNDICATE_PASS']),
    payNowPaise: z.number().int().min(1).max(100_000_000).optional(),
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
      payNowPaise,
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

        // Oldest-first (FIFO) order so partial payments clear oldest pending bills first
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
          orderBy: [{ startTime: 'asc' }, { createdAt: 'asc' }],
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
          extrasPerBooking[extrasPerBooking.length - 1] = combinedCheckout.duePaise - totalGrossDuePaise;
        }

        const duesAfterPerBooking = rawDues.map(
          (due, idx) => Math.max(0, due - discountsPerBooking[idx] + extrasPerBooking[idx])
        );
        const totalDueAtDesk = duesAfterPerBooking.reduce((sum, d) => sum + d, 0);
        const now = new Date();
        const isMultiBill = unsettled.length > 1;
        const istTimestamp = now.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

        if (settlePaymentMethod === 'SYNDICATE_PASS') {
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
            fullyClearedCount: unsettled.length,
            bookingIds: unsettled.map((u) => u.booking.id),
            bookingId: leadBooking.id,
            bookingRef: leadBooking.bookingRef,
            customerName: leadBooking.customerName || leadBooking.bookingRef,
            totalCollectedPaise: 0,
            partialRemainingPaise: 0,
          };
        }

        // CASH, UPI, or SPLIT (Full OR Partial Payment)
        const effectivePayNowPaise = payNowPaise ?? totalDueAtDesk;
        if (effectivePayNowPaise > totalDueAtDesk) {
          throw new ValidationError(
            `Paying amount (₹${(effectivePayNowPaise / 100).toFixed(2)}) cannot exceed total pending due (₹${(totalDueAtDesk / 100).toFixed(2)}).`
          );
        }

        let allocations;
        try {
          allocations = allocatePartialSettlement(
            duesAfterPerBooking,
            effectivePayNowPaise,
            settlePaymentMethod,
            splitCashPaise || 0,
            splitUpiPaise || 0
          );
        } catch (error) {
          throw new ValidationError(error instanceof Error ? error.message : 'Invalid settlement allocation');
        }

        const spendByUserId = new Map<string, number>();
        let fullyClearedCount = 0;

        for (let i = 0; i < unsettled.length; i++) {
          const item = unsettled[i];
          const alloc = allocations[i];
          const discountForBooking = discountsPerBooking[i];
          const extraForBooking = extrasPerBooking[i];
          const updatedTotalPricePaise = Math.max(
            0,
            item.booking.totalPricePaise - discountForBooking + extraForBooking
          );

          if (alloc.remainingPendingPaise === 0) {
            fullyClearedCount += 1;
          }

          // If this bill wasn't touched at all by FIFO partial pay and has no price adjustments, leave its single pending payment untouched
          const untouchedPendingOnly =
            alloc.paidNowPaise === 0 &&
            discountForBooking === 0 &&
            extraForBooking === 0 &&
            item.pendingPayments.length === 1 &&
            item.pendingPayments[0].amountPaise === alloc.remainingPendingPaise &&
            item.booking.status === 'COMPLETED';

          if (!untouchedPendingOnly) {
            for (const pp of item.pendingPayments) {
              try {
                await tx.payment.delete({ where: { id: pp.id } });
              } catch {
                await tx.payment.update({ where: { id: pp.id }, data: { status: 'FAILED' } });
              }
            }

            const hasBothSplitParts = alloc.cashPaise > 0 && alloc.upiPaise > 0;
            const isPartialOnThisBill = alloc.paidNowPaise > 0 && alloc.remainingPendingPaise > 0;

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
                  notes:
                    settlePaymentMethod === 'SPLIT'
                      ? hasBothSplitParts
                        ? `Split payment: Cash portion (₹${(alloc.cashPaise / 100).toFixed(2)}) collected by ${staffName}`
                        : `${isMultiBill ? 'Combined split settlement: ' : 'Split payment: '}Cash portion (₹${(alloc.cashPaise / 100).toFixed(2)}) collected by ${staffName}`
                      : isPartialOnThisBill
                      ? `Partial pending collection (CASH: ₹${(alloc.cashPaise / 100).toFixed(2)}, remaining ₹${(alloc.remainingPendingPaise / 100).toFixed(2)}) by ${staffName}`
                      : isMultiBill
                      ? `Combined pending settlement (CASH) of ₹${(alloc.cashPaise / 100).toFixed(2)} by ${staffName}`
                      : `Pending payment collected via CASH by ${staffName}`,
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
                  notes:
                    settlePaymentMethod === 'SPLIT'
                      ? hasBothSplitParts
                        ? `Split payment: UPI/GPay portion (₹${(alloc.upiPaise / 100).toFixed(2)}) collected by ${staffName}`
                        : `${isMultiBill ? 'Combined split settlement: ' : 'Split payment: '}UPI/GPay portion (₹${(alloc.upiPaise / 100).toFixed(2)}) collected by ${staffName}`
                      : isPartialOnThisBill
                      ? `Partial pending collection (UPI: ₹${(alloc.upiPaise / 100).toFixed(2)}, remaining ₹${(alloc.remainingPendingPaise / 100).toFixed(2)}) by ${staffName}`
                      : isMultiBill
                      ? `Combined pending settlement (UPI) of ₹${(alloc.upiPaise / 100).toFixed(2)} by ${staffName}`
                      : `Pending payment collected via UPI by ${staffName}`,
                },
              });
            }

            if (alloc.remainingPendingPaise > 0) {
              await tx.payment.create({
                data: {
                  bookingId: item.booking.id,
                  userId: item.booking.userId,
                  amountPaise: alloc.remainingPendingPaise,
                  method: 'OTHER',
                  status: 'PENDING',
                  recordedByStaffId: staffSession.userId,
                  notes: `Remaining pending balance (₹${(alloc.remainingPendingPaise / 100).toFixed(2)}) after ₹${(alloc.paidNowPaise / 100).toFixed(2)} collected via ${settlePaymentMethod} by ${staffName}`,
                },
              });
            }

            const settleTag =
              alloc.remainingPendingPaise > 0
                ? `[Partial payment: ₹${(alloc.paidNowPaise / 100).toFixed(2)} collected via ${settlePaymentMethod}; ₹${(alloc.remainingPendingPaise / 100).toFixed(2)} remaining pending by ${staffName} on ${istTimestamp}]`
                : `[Payment settled: ₹${(alloc.paidNowPaise / 100).toFixed(2)} via ${settlePaymentMethod}${isMultiBill ? ` (combined ${unsettled.length} bills)` : ''} by ${staffName} on ${istTimestamp}]`;

            await tx.booking.update({
              where: { id: item.booking.id },
              data: {
                status: 'COMPLETED',
                totalPricePaise: updatedTotalPricePaise,
                discountPaise: (item.booking.discountPaise || 0) + discountForBooking,
                notes: `${item.booking.notes || ''}\n${settleTag}`.trim(),
              },
            });

            if (item.booking.userId && alloc.paidNowPaise > 0) {
              spendByUserId.set(
                item.booking.userId,
                (spendByUserId.get(item.booking.userId) || 0) + alloc.paidNowPaise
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
                    amountPaise: alloc.paidNowPaise,
                    remainingPendingPaise: alloc.remainingPendingPaise,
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
                    paymentStatus: alloc.remainingPendingPaise > 0 ? 'PENDING' : 'COMPLETED',
                    method: settlePaymentMethod,
                    amountPaise: alloc.paidNowPaise,
                    remainingPendingPaise: alloc.remainingPendingPaise,
                    bookingRef: item.booking.bookingRef,
                    combinedBillsCount: unsettled.length,
                  },
                },
              })
              .catch(() => {});
          }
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

        const primary = unsettled[unsettled.length - 1].booking;
        return {
          settledCount: unsettled.length,
          fullyClearedCount,
          bookingIds: unsettled.map((u) => u.booking.id),
          bookingId: primary.id,
          bookingRef: primary.bookingRef,
          customerName: primary.customerName || primary.bookingRef,
          totalCollectedPaise: effectivePayNowPaise,
          partialRemainingPaise: totalDueAtDesk - effectivePayNowPaise,
        };
      },
      { maxWait: 15000, timeout: 25000 }
    );

    const amountLabel = (settledSummary.totalCollectedPaise / 100).toFixed(2);
    const billsLabel =
      settledSummary.settledCount > 1 ? ` across ${settledSummary.settledCount} sessions` : '';
    const remainingLabel =
      settledSummary.partialRemainingPaise > 0
        ? ` (₹${(settledSummary.partialRemainingPaise / 100).toFixed(2)} remains pending)`
        : '';

    return apiSuccess({
      message: `Payment of ₹${amountLabel} collected via ${settlePaymentMethod}${billsLabel} for ${settledSummary.customerName}${remainingLabel}.`,
      bookingId: settledSummary.bookingId,
      bookingIds: settledSummary.bookingIds,
      bookingRef: settledSummary.bookingRef,
      settledCount: settledSummary.settledCount,
      fullyClearedCount: settledSummary.fullyClearedCount,
      totalCollectedPaise: settledSummary.totalCollectedPaise,
      partialRemainingPaise: settledSummary.partialRemainingPaise,
    });
  } catch (error) {
    return handleApiError(error);
  }
}

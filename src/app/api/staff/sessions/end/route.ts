import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { apiSuccess, ForbiddenError, handleApiError, NotFoundError, ValidationError } from '@/lib/errors';
import { requireRole } from '@/lib/session';
import { canManageStaffSession, sessionHourlyRatePaise, sessionPlayerCount } from '@/lib/staffSessionRules';
import { calculateSessionCheckout } from '@/lib/sessionCheckout';
import { getGamerActivePass, redeemMembershipHours } from '@/lib/memberships';
import { allocatePartialSettlement } from '@/lib/pendingPayments';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';

const endSessionSchema = z.object({
  sessionId: z.string().optional(),
  stationId: z.string().optional(),
  bookingId: z.string().optional(),
  extraMinutes: z.number().optional(),
  passMinutes: z.number().int().min(15).max(600).optional(),
  settlePaymentMethod: z.enum(['CASH', 'UPI', 'CARD', 'SPLIT', 'PENDING', 'SYNDICATE_PASS']).optional(),
  payNowPaise: z.number().int().min(0).max(100_000_000).optional(),
  splitCashPaise: z.number().int().min(0).optional(),
  splitUpiPaise: z.number().int().min(0).optional(),
  transferTab: z.boolean().optional(),
  settleAdditionalBookingIds: z.array(z.string()).max(20).optional(),
  discountPaise: z.number().int().min(0).max(100_000_000).optional(),
  finalPricePaise: z.number().int().min(0).max(100_000_000).optional(),
  refundConfirmed: z.boolean().optional(),
});

async function settleDeskOrPartialCheckout(params: {
  tx: Prisma.TransactionClient;
  bookingId: string;
  userId: string;
  bookingNotes: string | null | undefined;
  stationName: string;
  currentDuePaise: number;
  finalPricePaise: number;
  currentPendingPaymentIds: string[];
  settlePaymentMethod: 'CASH' | 'UPI' | 'CARD' | 'SPLIT' | undefined;
  payNowPaise: number | undefined;
  splitCashPaise: number | undefined;
  splitUpiPaise: number | undefined;
  settleAdditionalBookingIds: string[] | undefined;
  staffUserId: string;
  staffName: string;
}) {
  const {
    tx,
    bookingId,
    userId,
    bookingNotes,
    stationName,
    currentDuePaise,
    finalPricePaise,
    currentPendingPaymentIds,
    settlePaymentMethod,
    payNowPaise,
    splitCashPaise,
    splitUpiPaise,
    settleAdditionalBookingIds,
    staffUserId,
    staffName,
  } = params;

  const additionalIds = [...new Set((settleAdditionalBookingIds || []).filter((id) => id && id !== bookingId))];
  const priorBookings = additionalIds.length > 0
    ? await tx.booking.findMany({
        where: { id: { in: additionalIds } },
        include: {
          payments: {
            where: { status: 'PENDING' },
            select: { id: true, amountPaise: true },
          },
        },
        orderBy: [{ startTime: 'asc' }, { createdAt: 'asc' }],
      })
    : [];

  type FifoBill = {
    bookingId: string;
    userId: string;
    notes: string | null;
    duePaise: number;
    isCurrent: boolean;
    pendingPaymentIds: string[];
  };

  const fifoBills: FifoBill[] = [];
  for (const pb of priorBookings) {
    const due = pb.payments.reduce((s, p) => s + p.amountPaise, 0);
    if (due > 0) {
      fifoBills.push({
        bookingId: pb.id,
        userId: pb.userId,
        notes: pb.notes,
        duePaise: due,
        isCurrent: false,
        pendingPaymentIds: pb.payments.map((p) => p.id),
      });
    }
  }

  fifoBills.push({
    bookingId,
    userId,
    notes: bookingNotes || null,
    duePaise: Math.max(0, currentDuePaise),
    isCurrent: true,
    pendingPaymentIds: currentPendingPaymentIds,
  });

  const totalCombinedDuePaise = fifoBills.reduce((s, b) => s + b.duePaise, 0);
  const effectivePayNowPaise = payNowPaise !== undefined ? payNowPaise : totalCombinedDuePaise;

  if (effectivePayNowPaise > totalCombinedDuePaise) {
    throw new ValidationError(
      `Paying amount (₹${(effectivePayNowPaise / 100).toFixed(2)}) cannot exceed total bill (₹${(totalCombinedDuePaise / 100).toFixed(2)}).`
    );
  }

  if (totalCombinedDuePaise === 0) {
    if (currentPendingPaymentIds.length > 0) {
      await tx.payment.deleteMany({ where: { id: { in: currentPendingPaymentIds } } }).catch(async () => {
        await tx.payment.updateMany({ where: { id: { in: currentPendingPaymentIds } }, data: { status: 'FAILED' } });
      });
    }
    return { collectedPaise: 0, remainingPendingPaise: 0 };
  }

  const allocMethod: 'CASH' | 'UPI' | 'SPLIT' | 'PENDING' =
    effectivePayNowPaise === 0
      ? 'PENDING'
      : settlePaymentMethod === 'SPLIT'
      ? 'SPLIT'
      : settlePaymentMethod === 'UPI'
      ? 'UPI'
      : 'CASH';

  let allocations;
  try {
    allocations = allocatePartialSettlement(
      fifoBills.map((b) => b.duePaise),
      effectivePayNowPaise,
      allocMethod,
      splitCashPaise || 0,
      splitUpiPaise || 0
    );
  } catch (error) {
    throw new ValidationError(error instanceof Error ? error.message : 'Invalid checkout payment split');
  }

  const now = new Date();
  const singleMethodForDb: 'CASH' | 'UPI' | 'OTHER' =
    settlePaymentMethod === 'UPI' ? 'UPI' : settlePaymentMethod === 'CARD' ? 'OTHER' : 'CASH';
  const isCombined = fifoBills.length > 1;
  const spendByUserId = new Map<string, number>();

  for (let i = 0; i < fifoBills.length; i++) {
    const bill = fifoBills[i];
    const alloc = allocations[i];

    // If a prior bill wasn't paid down at all, preserve its existing PENDING payment as-is
    if (!bill.isCurrent && alloc.paidNowPaise === 0) {
      continue;
    }

    if (bill.pendingPaymentIds.length > 0) {
      await tx.payment.deleteMany({ where: { id: { in: bill.pendingPaymentIds } } }).catch(async () => {
        await tx.payment.updateMany({ where: { id: { in: bill.pendingPaymentIds } }, data: { status: 'FAILED' } });
      });
    }

    if (alloc.cashPaise > 0) {
      await tx.payment.create({
        data: {
          bookingId: bill.bookingId,
          userId: bill.userId,
          amountPaise: alloc.cashPaise,
          method: singleMethodForDb === 'OTHER' && settlePaymentMethod === 'CARD' ? 'OTHER' : 'CASH',
          status: 'COMPLETED',
          paidAt: now,
          recordedByStaffId: staffUserId,
          notes:
            settlePaymentMethod === 'SPLIT'
              ? `Split payment: Cash portion (₹${(alloc.cashPaise / 100).toFixed(2)}) collected by ${staffName}`
              : bill.isCurrent
              ? `Session checkout collected via ${singleMethodForDb} by ${staffName}; final price ₹${(finalPricePaise / 100).toFixed(2)}`
              : `Desk tab settled (${singleMethodForDb}) in combined bill by ${staffName}`,
        },
      });
    }

    if (alloc.upiPaise > 0) {
      await tx.payment.create({
        data: {
          bookingId: bill.bookingId,
          userId: bill.userId,
          amountPaise: alloc.upiPaise,
          method: 'UPI',
          status: 'COMPLETED',
          paidAt: now,
          recordedByStaffId: staffUserId,
          notes:
            settlePaymentMethod === 'SPLIT'
              ? `Split payment: UPI/GPay portion (₹${(alloc.upiPaise / 100).toFixed(2)}) collected by ${staffName}`
              : bill.isCurrent
              ? `Session checkout collected via UPI by ${staffName}; final price ₹${(finalPricePaise / 100).toFixed(2)}`
              : `Desk tab settled (UPI) in combined bill by ${staffName}`,
        },
      });
    }

    if (alloc.remainingPendingPaise > 0) {
      await tx.payment.create({
        data: {
          bookingId: bill.bookingId,
          userId: bill.userId,
          amountPaise: alloc.remainingPendingPaise,
          method: 'OTHER',
          status: 'PENDING',
          recordedByStaffId: staffUserId,
          notes:
            alloc.paidNowPaise > 0
              ? `Remaining pending (₹${(alloc.remainingPendingPaise / 100).toFixed(2)}) after partial ₹${(alloc.paidNowPaise / 100).toFixed(2)} paid on ${stationName} by ${staffName}`
              : `Pending exit payment (₹${(alloc.remainingPendingPaise / 100).toFixed(2)}) marked by ${staffName}`,
        },
      });

      const pendingTag =
        alloc.paidNowPaise > 0
          ? `[PENDING_SETTLEMENT: ₹${(alloc.remainingPendingPaise / 100).toFixed(2)} remaining pending after ₹${(alloc.paidNowPaise / 100).toFixed(2)} paid by ${staffName}]`
          : `[PENDING_SETTLEMENT: ₹${(alloc.remainingPendingPaise / 100).toFixed(2)} pending collection marked by ${staffName}]`;

      await tx.booking.update({
        where: { id: bill.bookingId },
        data: {
          notes: `${bill.notes || ''}\n${pendingTag}`.trim(),
        },
      });
    } else if (!bill.isCurrent && isCombined && alloc.paidNowPaise > 0) {
      await tx.booking.update({
        where: { id: bill.bookingId },
        data: {
          status: 'COMPLETED',
          notes: `${bill.notes || ''}\n[Payment settled: ₹${(alloc.paidNowPaise / 100).toFixed(2)} in combined checkout on ${stationName} by ${staffName}]`.trim(),
        },
      });
    }

    if (alloc.paidNowPaise > 0 && bill.userId) {
      spendByUserId.set(bill.userId, (spendByUserId.get(bill.userId) || 0) + alloc.paidNowPaise);
    }
  }

  for (const [uid, addSpend] of spendByUserId.entries()) {
    if (addSpend > 0) {
      await tx.customerProfile.updateMany({
        where: { userId: uid },
        data: { totalSpent: { increment: addSpend } },
      });
    }
  }

  return {
    collectedPaise: effectivePayNowPaise,
    remainingPendingPaise: totalCombinedDuePaise - effectivePayNowPaise,
  };
}

export async function POST(req: NextRequest) {
  try {
    const staffSession = await requireRole('STAFF', 'ADMIN', 'SUPER_ADMIN');
    const staffName = `${staffSession.firstName} ${staffSession.lastName}`.trim();
    const body = await req.json();
    const { sessionId, stationId, bookingId, extraMinutes, passMinutes, settlePaymentMethod, payNowPaise, splitCashPaise, splitUpiPaise, transferTab, settleAdditionalBookingIds, discountPaise, finalPricePaise, refundConfirmed } = endSessionSchema.parse(body);
    if (discountPaise !== undefined && finalPricePaise !== undefined) {
      throw new ValidationError('Choose a discount or a final price, not both.');
    }

    if (!sessionId && !stationId && !bookingId) {
      throw new NotFoundError('Either sessionId, stationId, or bookingId is required');
    }

    // 1. Try finding by real sessionId
    let session = null;
    if (sessionId && !sessionId.startsWith('active-') && !sessionId.startsWith('pseudo-') && !sessionId.startsWith('session-')) {
      session = await prisma.gamingSession.findUnique({
        where: { id: sessionId },
        include: { station: true, booking: true },
      });
    }

    // 2. Try finding by bookingId (prefer active sessions first)
    if (!session && bookingId) {
      session = await prisma.gamingSession.findFirst({
        where: { bookingId, status: { in: ['ACTIVE', 'PAUSED', 'EXTENDED', 'OVERDUE'] } },
        include: { station: true, booking: true },
      });
      if (!session) {
        session = await prisma.gamingSession.findFirst({
          where: { bookingId },
          include: { station: true, booking: true },
        });
      }
    }

    // 3. Try finding active/extended/overdue session by stationId
    if (!session && stationId) {
      session = await prisma.gamingSession.findFirst({
        where: { stationId, status: { in: ['ACTIVE', 'PAUSED', 'EXTENDED', 'OVERDUE'] } },
        include: { station: true, booking: true },
      });
    }

    if (session) {
      if (session.status === 'COMPLETED') {
        if (session.stationId) {
          await prisma.gamingStation.update({
            where: { id: session.stationId },
            data: { status: 'AVAILABLE' },
          }).catch(() => {});
        }
        return apiSuccess({
          transferred: false,
          message: `Session on ${session.station?.name || 'station'} has already ended. Station marked as Available.`,
          extraMinutes: 0,
          overtimePaise: 0,
          finalPricePaise: session.booking?.totalPricePaise || 0,
          discountPaise: session.booking?.discountPaise || 0,
          refundedPaise: 0,
          bookingId: session.bookingId,
          bookingRef: session.booking?.bookingRef,
          customerName: session.booking?.customerName,
          customerPhone: session.booking?.customerPhone,
        });
      }
      if (!canManageStaffSession(staffSession.role, staffSession.userId, session.staffId)) {
        throw new ForbiddenError('Only the staff member who started this session or an administrator can end it.');
      }
      const overtimeMinutes = extraMinutes && extraMinutes > 0 ? Math.floor(extraMinutes) : 0;
      const hourlyRatePaise = sessionHourlyRatePaise(
        session.station?.stationType,
        session.station?.pricePerHourPaise || 15000,
        sessionPlayerCount(session.booking?.notes, session.station?.stationType)
      );
      const overtimePaise = overtimeMinutes > 0 ? Math.round(hourlyRatePaise * (overtimeMinutes / 60)) : 0;
      if (transferTab && (discountPaise !== undefined || finalPricePaise !== undefined)) {
        throw new ValidationError('Settle the session to apply a checkout discount or offered price.');
      }

      const checkoutResult = await prisma.$transaction(async (tx) => {
        const payments = session.bookingId ? await tx.payment.findMany({
          where: { bookingId: session.bookingId },
          include: { refunds: { where: { status: 'COMPLETED' } } },
          orderBy: { createdAt: 'desc' },
        }) : [];
        const paidPaise = payments
          .filter((payment) => ['COMPLETED', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(payment.status))
          .reduce((sum, payment) => sum + payment.amountPaise - payment.refunds.reduce((refundSum, refund) => refundSum + refund.amountPaise, 0), 0);
        const grossPaise = (session.booking?.totalPricePaise || 0) + overtimePaise;
        let checkout;
        try {
          checkout = calculateSessionCheckout(grossPaise, paidPaise, { discountPaise, finalPricePaise });
        } catch (error) {
          throw new ValidationError(error instanceof Error ? error.message : 'Invalid checkout price');
        }
        if (checkout.refundPaise > 0 && !transferTab) {
          if (!refundConfirmed) throw new ValidationError('Confirm the amount returned to the customer before ending this session.');
          const refundable = payments
            .filter((payment) => ['COMPLETED', 'PARTIALLY_REFUNDED'].includes(payment.status))
            .map((payment) => ({ payment, balance: payment.amountPaise - payment.refunds.reduce((sum, refund) => sum + refund.amountPaise, 0) }))
            .filter(({ balance }) => balance > 0);
          if (refundable.some(({ payment }) => payment.method === 'RAZORPAY' || payment.method === 'CASHFREE' || payment.gatewayPaymentId)) {
            throw new ValidationError('Online payments need a gateway refund. Ask an administrator to process it before reducing the final price.');
          }
          if (refundable.reduce((sum, item) => sum + item.balance, 0) < checkout.refundPaise) {
            throw new ValidationError('The prepaid amount cannot be refunded from available payment records.');
          }
          let remainingRefund = checkout.refundPaise;
          for (const { payment, balance } of refundable) {
            if (remainingRefund <= 0) break;
            const refundAmount = Math.min(remainingRefund, balance);
            await tx.refund.create({ data: {
              paymentId: payment.id,
              amountPaise: refundAmount,
              reason: `Checkout price adjustment for ${session.booking?.bookingRef || session.id} by ${staffName}`,
              status: 'COMPLETED',
              processedById: staffSession.userId,
              processedAt: new Date(),
            } });
            await tx.payment.update({ where: { id: payment.id }, data: {
              status: refundAmount === balance ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
            } });
            remainingRefund -= refundAmount;
          }
          const profile = await tx.customerProfile.findUnique({ where: { userId: session.booking!.userId } });
          if (profile) {
            await tx.customerProfile.update({ where: { userId: session.booking!.userId }, data: {
              totalSpent: Math.max(0, profile.totalSpent - checkout.refundPaise),
            } });
          }
        }
        // End session & record overtime
        await tx.gamingSession.update({
          where: { id: session.id },
          data: {
            status: 'COMPLETED',
            endedAt: new Date(),
            ...(overtimeMinutes > 0 ? {
              extensionMinutes: { increment: overtimeMinutes },
              extensionPaise: { increment: overtimePaise },
            } : {}),
            staffId: session.staffId || staffSession.userId,
          },
        });

        // Store the final offered price and its discount with the completed booking.
        let settlementMeta = { collectedPaise: 0, remainingPendingPaise: 0 };
        if (session.bookingId) {
          const currentDiscount = session.booking?.discountPaise || 0;
          await tx.booking.update({
            where: { id: session.bookingId },
            data: {
              status: 'COMPLETED',
              totalPricePaise: checkout.finalPricePaise,
              discountPaise: currentDiscount + checkout.discountPaise,
              ...((discountPaise !== undefined || finalPricePaise !== undefined) ? {
                notes: `${session.booking?.notes || ''}\n[Checkout: original ₹${(grossPaise / 100).toFixed(2)}, final ₹${(checkout.finalPricePaise / 100).toFixed(2)}, discount ₹${(checkout.discountPaise / 100).toFixed(2)}, by ${staffName}]`.trim(),
              } : {}),
            },
          });

          if (settlePaymentMethod === 'PENDING') {
            // PENDING SETTLEMENT FLOW:
            // Station will be freed immediately, but payment remains unpaid in the Pending section!
            await tx.booking.update({
              where: { id: session.bookingId },
              data: {
                notes: `${session.booking?.notes || ''}\n[PENDING_SETTLEMENT: ₹${(checkout.duePaise / 100).toFixed(2)} pending collection marked by ${staffName}]`.trim(),
              },
            });

            const hasPendingPayment = payments.some((payment) => payment.status === 'PENDING');
            if (hasPendingPayment) {
              await tx.payment.updateMany({
                where: {
                  bookingId: session.bookingId,
                  status: 'PENDING',
                },
                data: {
                  amountPaise: checkout.duePaise,
                  method: 'OTHER',
                  notes: `Pending exit payment (₹${(checkout.duePaise / 100).toFixed(2)}) marked by ${staffName}`,
                  recordedByStaffId: staffSession.userId,
                },
              });
            } else if (checkout.duePaise > 0 && session.booking) {
              await tx.payment.create({
                data: {
                  bookingId: session.bookingId,
                  userId: session.booking.userId,
                  amountPaise: checkout.duePaise,
                  method: 'OTHER',
                  status: 'PENDING',
                  recordedByStaffId: staffSession.userId,
                  notes: `Pending exit payment (₹${(checkout.duePaise / 100).toFixed(2)}) marked by ${staffName}`,
                },
              });
            }
          } else if (transferTab) {
            // TRANSFER TAB FLOW:
            // Keep pending payments as PENDING so they can be settled at final game checkout!
            // If overtime occurred, record it as an additional PENDING payment on this booking
            if (overtimePaise > 0 && session.booking) {
              await tx.payment.create({
                data: {
                  bookingId: session.bookingId,
                  userId: session.booking.userId,
                  amountPaise: overtimePaise,
                  method: 'OTHER',
                  status: 'PENDING',
                  recordedByStaffId: staffSession.userId,
                  notes: `Overtime (+${overtimeMinutes} mins) added to open tab transferred to next game by ${staffName}`,
                },
              });
            }
          } else {
            if (
              settlePaymentMethod === 'SYNDICATE_PASS' ||
              (!settlePaymentMethod && Boolean(
                session.booking?.membershipPlanName ||
                (session.booking?.notes && (
                  session.booking.notes.toLowerCase().includes('syndicate pass') ||
                  session.booking.notes.includes('[SYNDICATE_PASS:')
                ))
              ))
            ) {
              // Delete temporary draft tab placeholder lines upon Syndicate Pass checkout
              if (payments.some((payment) => payment.status === 'PENDING')) {
                try {
                  await tx.payment.deleteMany({ where: { bookingId: session.bookingId, status: 'PENDING' } });
                } catch {
                  await tx.payment.updateMany({ where: { bookingId: session.bookingId, status: 'PENDING' }, data: { status: 'FAILED' } });
                }
              }

              // Syndicate Pass hour deduction flow
              const activePass = await getGamerActivePass({
                userId: session.booking?.userId,
                phone: session.booking?.customerPhone,
              });
              if (!activePass || !activePass.hasHoursAvailable) {
                throw new ValidationError('Player does not have an active Syndicate Pass with available hours.');
              }

              const scheduledMins = session.booking?.durationMinutes || 60;
              let sessionMinutes = scheduledMins + overtimeMinutes;
              if (passMinutes && passMinutes >= 30) {
                sessionMinutes = Math.min(scheduledMins + overtimeMinutes, passMinutes);
              } else if (session.startedAt) {
                const elapsedMins = Math.max(1, Math.ceil((Date.now() - new Date(session.startedAt).getTime()) / 60000));
                if (elapsedMins < scheduledMins) {
                  sessionMinutes = Math.min(scheduledMins, Math.max(30, Math.ceil(elapsedMins / 30) * 30));
                } else if (overtimeMinutes > 0) {
                  sessionMinutes = Math.max(30, Math.ceil((scheduledMins + overtimeMinutes) / 30) * 30);
                }
              }
              const hoursDeductedDec = (sessionMinutes / 60).toFixed(1);
              const deductionNotes = `Deducted ${hoursDeductedDec} hrs (${sessionMinutes}m) on ${session.station?.name || 'station'} (${activePass.planNameSnapshot})`;

              const deduction = await redeemMembershipHours({
                membershipId: activePass.id,
                durationMinutes: sessionMinutes,
                bookingId: session.bookingId,
                sessionId: session.id,
                stationName: session.station?.name || 'Gaming Station',
                stationType: session.station?.stationType,
                gameTitle: session.booking?.gameTitle,
                staffId: staffSession.userId,
                staffName,
                notes: deductionNotes,
                tx,
              });

              if (session.booking) {
                await tx.payment.create({
                  data: {
                    bookingId: session.bookingId,
                    userId: session.booking.userId,
                    amountPaise: 0,
                    method: 'OTHER',
                    status: 'COMPLETED',
                    paidAt: new Date(),
                    receiptNumber: `PASS-${activePass.id.slice(0, 6).toUpperCase()}-${Date.now().toString().slice(-4)}`,
                    recordedByStaffId: staffSession.userId,
                    notes: `Syndicate Pass: Deducted ${deduction.hoursDeducted} hrs (${activePass.planNameSnapshot}). Balance remaining: ${deduction.balanceAfterHours} hrs. Authorized by ${staffName}`,
                  },
                });

                await tx.booking.update({
                  where: { id: session.bookingId },
                  data: {
                    totalPricePaise: 0,
                    membershipPlanName: activePass.planNameSnapshot,
                    notes: `${session.booking.notes || ''}\n[SYNDICATE_PASS: ${deduction.hoursDeducted} hrs deducted from ${activePass.planNameSnapshot}. ${deduction.balanceAfterHours} hrs remaining. Authorized by ${staffName}]`.trim(),
                  },
                });
              }
            } else if (session.booking) {
              settlementMeta = await settleDeskOrPartialCheckout({
                tx,
                bookingId: session.bookingId,
                userId: session.booking.userId,
                bookingNotes: session.booking.notes,
                stationName: session.station?.name || 'station',
                currentDuePaise: checkout.duePaise,
                finalPricePaise: checkout.finalPricePaise,
                currentPendingPaymentIds: payments.filter((p) => p.status === 'PENDING').map((p) => p.id),
                settlePaymentMethod,
                payNowPaise,
                splitCashPaise,
                splitUpiPaise,
                settleAdditionalBookingIds,
                staffUserId: staffSession.userId,
                staffName,
              });
            }
          }
        }

        // Free up station immediately so new players can use it
        if (session.stationId) {
          await tx.gamingStation.update({
            where: { id: session.stationId },
            data: { status: 'AVAILABLE' },
          });
        }

        // Log staff activity
        await tx.staffActivityLog.create({
          data: {
            userId: staffSession.userId,
            action: transferTab ? 'TRANSFER_TAB' : 'END_SESSION',
            entityType: 'session',
            entityId: session.id,
            details: {
              stationName: session.station?.name,
              overtimeMinutes,
              overtimePaise,
              originalPricePaise: grossPaise,
              finalPricePaise: checkout.finalPricePaise,
              discountPaise: checkout.discountPaise,
              refundedPaise: checkout.refundPaise,
              collectedNowPaise: settlementMeta.collectedPaise,
              remainingPendingPaise: settlementMeta.remainingPendingPaise,
              staffName,
              transferTab: Boolean(transferTab),
              settledAdditional: settleAdditionalBookingIds || [],
            },
          },
        }).catch(() => {});
        return { ...checkout, ...settlementMeta };
      });

      return apiSuccess({
        transferred: Boolean(transferTab),
        isPending: settlePaymentMethod === 'PENDING' || checkoutResult.remainingPendingPaise > 0,
        message: settlePaymentMethod === 'PENDING'
          ? `Session on ${session.station?.name || 'station'} ended. Station is now Available. Payment of ₹${(checkoutResult.duePaise / 100).toFixed(2)} moved to Pending payments.`
          : transferTab
          ? `Session on ${session.station?.name || 'station'} ended and station is now Available! Open tab preserved for next game.`
          : checkoutResult.remainingPendingPaise > 0
          ? `Session ended on ${session.station?.name || 'station'}. Collected ₹${(checkoutResult.collectedPaise / 100).toFixed(2)}; ₹${(checkoutResult.remainingPendingPaise / 100).toFixed(2)} kept in Pending.`
          : `Session on ${session.station?.name || 'station'} ended at ₹${(checkoutResult.finalPricePaise / 100).toFixed(2)}. Station is now Available.`,
        extraMinutes: overtimeMinutes,
        overtimePaise,
        finalPricePaise: checkoutResult.finalPricePaise,
        discountPaise: checkoutResult.discountPaise,
        refundedPaise: checkoutResult.refundPaise,
        bookingId: session.bookingId,
        bookingRef: session.booking?.bookingRef,
        customerName: session.booking?.customerName,
        customerPhone: session.booking?.customerPhone,
      });
    } else {
      // Fallback: If no GamingSession row was found, complete Booking & free GamingStation directly
      const fallbackBooking = bookingId
        ? await prisma.booking.findUnique({
            where: { id: bookingId },
            include: { station: true, user: true, session: true },
          })
        : null;

      const targetStationId = stationId || fallbackBooking?.stationId;
      const targetStation = targetStationId
        ? await prisma.gamingStation.findUnique({ where: { id: targetStationId } })
        : null;

      const overtimeMinutes = extraMinutes && extraMinutes > 0 ? Math.floor(extraMinutes) : 0;
      const hourlyRatePaise = sessionHourlyRatePaise(
        targetStation?.stationType || fallbackBooking?.station?.stationType,
        targetStation?.pricePerHourPaise || fallbackBooking?.station?.pricePerHourPaise || 15000,
        sessionPlayerCount(fallbackBooking?.notes, targetStation?.stationType || fallbackBooking?.station?.stationType)
      );
      const overtimePaise = overtimeMinutes > 0 ? Math.round(hourlyRatePaise * (overtimeMinutes / 60)) : 0;

      const fallbackResult = await prisma.$transaction(async (tx) => {
        let settlementMeta = { collectedPaise: 0, remainingPendingPaise: 0 };
        let checkout: ReturnType<typeof calculateSessionCheckout> = {
          finalPricePaise: fallbackBooking?.totalPricePaise || 0,
          discountPaise: 0,
          duePaise: 0,
          refundPaise: 0,
        };

        if (fallbackBooking) {
          const payments = await tx.payment.findMany({
            where: { bookingId: fallbackBooking.id },
            include: { refunds: { where: { status: 'COMPLETED' } } },
            orderBy: { createdAt: 'desc' },
          });

          const paidPaise = payments
            .filter((payment) => ['COMPLETED', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(payment.status))
            .reduce((sum, payment) => sum + payment.amountPaise - payment.refunds.reduce((refundSum, refund) => refundSum + refund.amountPaise, 0), 0);

          const grossPaise = (fallbackBooking.totalPricePaise || 0) + overtimePaise;

          try {
            checkout = calculateSessionCheckout(grossPaise, paidPaise, { discountPaise, finalPricePaise });
          } catch (error) {
            throw new ValidationError(error instanceof Error ? error.message : 'Invalid checkout price');
          }

          if (checkout.refundPaise > 0 && !transferTab) {
            if (!refundConfirmed) throw new ValidationError('Confirm the amount returned to the customer before ending this booking.');
          }

          const currentDiscount = fallbackBooking.discountPaise || 0;
          await tx.booking.update({
            where: { id: fallbackBooking.id },
            data: {
              status: 'COMPLETED',
              totalPricePaise: checkout.finalPricePaise,
              discountPaise: currentDiscount + checkout.discountPaise,
              ...((discountPaise !== undefined || finalPricePaise !== undefined) ? {
                notes: `${fallbackBooking.notes || ''}\n[Checkout: original ₹${(grossPaise / 100).toFixed(2)}, final ₹${(checkout.finalPricePaise / 100).toFixed(2)}, discount ₹${(checkout.discountPaise / 100).toFixed(2)}, by ${staffName}]`.trim(),
              } : {}),
            },
          });

          if (settlePaymentMethod === 'PENDING') {
            await tx.booking.update({
              where: { id: fallbackBooking.id },
              data: {
                notes: `${fallbackBooking.notes || ''}\n[PENDING_SETTLEMENT: ₹${(checkout.duePaise / 100).toFixed(2)} pending collection marked by ${staffName}]`.trim(),
              },
            });

            const hasPendingPayment = payments.some((p) => p.status === 'PENDING');
            if (hasPendingPayment) {
              await tx.payment.updateMany({
                where: { bookingId: fallbackBooking.id, status: 'PENDING' },
                data: {
                  amountPaise: checkout.duePaise,
                  method: 'OTHER',
                  notes: `Pending exit payment (₹${(checkout.duePaise / 100).toFixed(2)}) marked by ${staffName}`,
                  recordedByStaffId: staffSession.userId,
                },
              });
            } else if (checkout.duePaise > 0) {
              await tx.payment.create({
                data: {
                  bookingId: fallbackBooking.id,
                  userId: fallbackBooking.userId,
                  amountPaise: checkout.duePaise,
                  method: 'OTHER',
                  status: 'PENDING',
                  recordedByStaffId: staffSession.userId,
                  notes: `Pending exit payment (₹${(checkout.duePaise / 100).toFixed(2)}) marked by ${staffName}`,
                },
              });
            }
          } else if (!transferTab) {
            if (
              settlePaymentMethod === 'SYNDICATE_PASS' ||
              (!settlePaymentMethod && Boolean(
                fallbackBooking.membershipPlanName ||
                (fallbackBooking.notes && (
                  fallbackBooking.notes.toLowerCase().includes('syndicate pass') ||
                  fallbackBooking.notes.includes('[SYNDICATE_PASS:')
                ))
              ))
            ) {
              if (payments.some((p) => p.status === 'PENDING')) {
                try {
                  await tx.payment.deleteMany({ where: { bookingId: fallbackBooking.id, status: 'PENDING' } });
                } catch {
                  await tx.payment.updateMany({ where: { bookingId: fallbackBooking.id, status: 'PENDING' }, data: { status: 'FAILED' } });
                }
              }

              const activePass = await getGamerActivePass({
                userId: fallbackBooking.userId,
                phone: fallbackBooking.customerPhone,
              });
              if (!activePass || !activePass.hasHoursAvailable) {
                throw new ValidationError('Player does not have an active Syndicate Pass with available hours.');
              }

              const scheduledMins = fallbackBooking.durationMinutes || 60;
              let sessionMinutes = scheduledMins + overtimeMinutes;
              if (passMinutes && passMinutes >= 30) {
                sessionMinutes = Math.min(scheduledMins + overtimeMinutes, passMinutes);
              } else if (fallbackBooking.session?.startedAt || fallbackBooking.startTime) {
                const startRef = fallbackBooking.session?.startedAt || fallbackBooking.startTime;
                const elapsedMins = Math.max(1, Math.ceil((Date.now() - new Date(startRef).getTime()) / 60000));
                if (elapsedMins < scheduledMins) {
                  sessionMinutes = Math.min(scheduledMins, Math.max(30, Math.ceil(elapsedMins / 30) * 30));
                } else if (overtimeMinutes > 0) {
                  sessionMinutes = Math.max(30, Math.ceil((scheduledMins + overtimeMinutes) / 30) * 30);
                }
              }
              const stationObj = targetStation || fallbackBooking.station;
              const hoursDeductedDec = (sessionMinutes / 60).toFixed(1);
              const deductionNotes = `Deducted ${hoursDeductedDec} hrs (${sessionMinutes}m) on ${stationObj?.name || 'station'} (${activePass.planNameSnapshot})`;

              const deduction = await redeemMembershipHours({
                membershipId: activePass.id,
                durationMinutes: sessionMinutes,
                bookingId: fallbackBooking.id,
                stationName: stationObj?.name || 'Gaming Station',
                stationType: stationObj?.stationType,
                gameTitle: fallbackBooking.gameTitle,
                staffId: staffSession.userId,
                staffName,
                notes: deductionNotes,
                tx,
              });

              await tx.payment.create({
                data: {
                  bookingId: fallbackBooking.id,
                  userId: fallbackBooking.userId,
                  amountPaise: 0,
                  method: 'OTHER',
                  status: 'COMPLETED',
                  paidAt: new Date(),
                  receiptNumber: `PASS-${activePass.id.slice(0, 6).toUpperCase()}-${Date.now().toString().slice(-4)}`,
                  recordedByStaffId: staffSession.userId,
                  notes: `Syndicate Pass: Deducted ${deduction.hoursDeducted} hrs (${activePass.planNameSnapshot}). Balance remaining: ${deduction.balanceAfterHours} hrs. Authorized by ${staffName}`,
                },
              });

              await tx.booking.update({
                where: { id: fallbackBooking.id },
                data: {
                  totalPricePaise: 0,
                  membershipPlanName: activePass.planNameSnapshot,
                  notes: `${fallbackBooking.notes || ''}\n[SYNDICATE_PASS: ${deduction.hoursDeducted} hrs deducted from ${activePass.planNameSnapshot}. ${deduction.balanceAfterHours} hrs remaining. Authorized by ${staffName}]`.trim(),
                },
              });
            } else {
              settlementMeta = await settleDeskOrPartialCheckout({
                tx,
                bookingId: fallbackBooking.id,
                userId: fallbackBooking.userId,
                bookingNotes: fallbackBooking.notes,
                stationName: (targetStation || fallbackBooking.station)?.name || 'station',
                currentDuePaise: checkout.duePaise,
                finalPricePaise: checkout.finalPricePaise,
                currentPendingPaymentIds: payments.filter((p) => p.status === 'PENDING').map((p) => p.id),
                settlePaymentMethod,
                payNowPaise,
                splitCashPaise,
                splitUpiPaise,
                settleAdditionalBookingIds,
                staffUserId: staffSession.userId,
                staffName,
              });
            }
          }
        }

        if (targetStationId) {
          await tx.gamingStation.update({
            where: { id: targetStationId },
            data: { status: 'AVAILABLE' },
          });
        }

        await tx.staffActivityLog.create({
          data: {
            userId: staffSession.userId,
            action: transferTab ? 'TRANSFER_TAB' : 'END_SESSION',
            entityType: 'booking',
            entityId: fallbackBooking?.id || targetStationId,
            details: {
              stationName: targetStation?.name,
              overtimeMinutes,
              overtimePaise,
              finalPricePaise: checkout.finalPricePaise,
              discountPaise: checkout.discountPaise,
              collectedNowPaise: settlementMeta.collectedPaise,
              remainingPendingPaise: settlementMeta.remainingPendingPaise,
              staffName,
              transferTab: Boolean(transferTab),
            },
          },
        }).catch(() => {});

        return { ...checkout, ...settlementMeta };
      });

      return apiSuccess({
        transferred: Boolean(transferTab),
        isPending: settlePaymentMethod === 'PENDING' || fallbackResult.remainingPendingPaise > 0,
        message: settlePaymentMethod === 'PENDING'
          ? `Booking on ${targetStation?.name || 'station'} concluded. Station is now Available. Payment of ₹${(fallbackResult.duePaise / 100).toFixed(2)} moved to Pending payments.`
          : transferTab
          ? `Booking on ${targetStation?.name || 'station'} concluded and station is now Available! Open tab preserved for next game.`
          : fallbackResult.remainingPendingPaise > 0
          ? `Booking concluded on ${targetStation?.name || 'station'}. Collected ₹${(fallbackResult.collectedPaise / 100).toFixed(2)}; ₹${(fallbackResult.remainingPendingPaise / 100).toFixed(2)} kept in Pending.`
          : `Booking on ${targetStation?.name || 'station'} concluded at ₹${(fallbackResult.finalPricePaise / 100).toFixed(2)}. Station is now Available.`,
        extraMinutes: overtimeMinutes,
        overtimePaise,
        finalPricePaise: fallbackResult.finalPricePaise,
        discountPaise: fallbackResult.discountPaise,
        refundedPaise: fallbackResult.refundPaise,
        bookingId: fallbackBooking?.id,
        bookingRef: fallbackBooking?.bookingRef,
        customerName: fallbackBooking?.customerName,
        customerPhone: fallbackBooking?.customerPhone,
      });
    }
  } catch (error) {
    return handleApiError(error);
  }
}

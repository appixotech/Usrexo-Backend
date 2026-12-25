import { RentalUnit } from '@prisma/client';

export interface BookingPricingProduct {
  dailyPrice: number;
  hourlyPrice?: number | null;
  weeklyPrice?: number | null;
  securityDeposit: number;
  minRentalDays: number;
}

export type QuoteMode = 'DATE' | 'HOURLY';

export interface BookingPricingInput {
  product: BookingPricingProduct;
  startDate: Date;
  endDate: Date;
  mode?: QuoteMode;
  hours?: number;
  /** Backwards compatibility for clients sending rentalUnit directly */
  rentalUnit?: RentalUnit;
  /** Backwards compatibility for clients sending hours in quantity */
  quantity?: number;
}

export interface BookingPricingResult {
  appliedPlan: RentalUnit;
  effectiveEndDate: Date;
  daySpan: number;
  quantity: number;
  ratePerUnit: number;
  rentalSubtotal: number;
  securityDeposit: number;
  totalPayable: number;
  dailyEquivalentTotal: number;
  savings: number;
  breakdownLabel: string;
  weeklyTip: string | null;
  hourlyEnabled: boolean;
  minRentalDays: number;
  validationError: string | null;
}

function formatInr(amount: number): string {
  return `₹${Math.round(amount).toLocaleString('en-IN')}`;
}

export function calculateBookingPrice(input: BookingPricingInput): BookingPricingResult {
  const { product, startDate, endDate } = input;
  const minRentalDays = Math.max(1, product.minRentalDays || 1);
  const dailyPrice = Math.max(0, Math.round(product.dailyPrice));
  const securityDeposit = Math.max(0, Math.round(product.securityDeposit));
  const hourlyEnabled = product.hourlyPrice != null && product.hourlyPrice > 0 && minRentalDays <= 1;
  // Only apply a weekly discount when the owner explicitly sets weeklyPrice (no surprise discounts)
  const weeklyRate =
    product.weeklyPrice != null && product.weeklyPrice > 0 ? Math.round(product.weeklyPrice) : null;

  const isHourlyRequest = input.mode === 'HOURLY' || (input.mode == null && input.rentalUnit === RentalUnit.HOURLY);

  if (isHourlyRequest) {
    const rawHours = input.hours ?? input.quantity ?? 4;
    const hours = Math.min(12, Math.max(2, Math.floor(rawHours)));

    if (product.hourlyPrice == null || product.hourlyPrice <= 0) {
      return {
        appliedPlan: RentalUnit.HOURLY,
        effectiveEndDate: startDate,
        daySpan: 1,
        quantity: hours,
        ratePerUnit: 0,
        rentalSubtotal: 0,
        securityDeposit,
        totalPayable: securityDeposit,
        dailyEquivalentTotal: dailyPrice,
        savings: 0,
        breakdownLabel: 'Hourly booking not available',
        weeklyTip: null,
        hourlyEnabled,
        minRentalDays,
        validationError: 'Hourly booking is not enabled for this item. Please choose dates instead.',
      };
    }

    if (minRentalDays > 1) {
      return {
        appliedPlan: RentalUnit.HOURLY,
        effectiveEndDate: startDate,
        daySpan: 1,
        quantity: hours,
        ratePerUnit: Math.round(product.hourlyPrice),
        rentalSubtotal: 0,
        securityDeposit,
        totalPayable: securityDeposit,
        dailyEquivalentTotal: dailyPrice * minRentalDays,
        savings: 0,
        breakdownLabel: `Minimum ${minRentalDays} days required`,
        weeklyTip: null,
        hourlyEnabled,
        minRentalDays,
        validationError: `This item requires a minimum rental of ${minRentalDays} days.`,
      };
    }

    const hourlyRate = Math.round(product.hourlyPrice);
    const rentalSubtotal = hourlyRate * hours;
    return {
      appliedPlan: RentalUnit.HOURLY,
      effectiveEndDate: startDate,
      daySpan: 1,
      quantity: hours,
      ratePerUnit: hourlyRate,
      rentalSubtotal,
      securityDeposit,
      totalPayable: rentalSubtotal + securityDeposit,
      dailyEquivalentTotal: dailyPrice,
      savings: Math.max(0, dailyPrice - rentalSubtotal),
      breakdownLabel: `${formatInr(hourlyRate)} × ${hours} ${hours === 1 ? 'hour' : 'hours'}`,
      weeklyTip: null,
      hourlyEnabled,
      minRentalDays,
      validationError: null,
    };
  }

  const startDay = Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate());
  const endDay = Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate());
  if (endDay < startDay) {
    return {
      appliedPlan: RentalUnit.DAILY,
      effectiveEndDate: startDate,
      daySpan: 0,
      quantity: 0,
      ratePerUnit: dailyPrice,
      rentalSubtotal: 0,
      securityDeposit,
      totalPayable: securityDeposit,
      dailyEquivalentTotal: 0,
      savings: 0,
      breakdownLabel: 'Invalid date range',
      weeklyTip: null,
      hourlyEnabled,
      minRentalDays,
      validationError: 'Return date must be on or after start date.',
    };
  }

  const daySpan = Math.max(1, Math.floor((endDay - startDay) / 86400000) + 1);
  const dailyTotal = daySpan * dailyPrice;

  let validationError: string | null = null;
  if (daySpan < minRentalDays) {
    validationError = `This item requires a minimum rental of ${minRentalDays} ${minRentalDays === 1 ? 'day' : 'days'}.`;
  }

  // Automatic best-price comparison for 7+ days (only when owner configured a weekly rate)
  if (weeklyRate !== null && daySpan >= 7) {
    const fullWeeks = Math.floor(daySpan / 7);
    const extraDays = daySpan % 7;
    const rawExtraCost = extraDays * dailyPrice;
    const cappedExtraToWeek = extraDays > 0 && rawExtraCost >= weeklyRate;

    const weeklyTotal = cappedExtraToWeek
      ? (fullWeeks + 1) * weeklyRate
      : fullWeeks * weeklyRate + rawExtraCost;

    if (weeklyTotal < dailyTotal) {
      const savings = dailyTotal - weeklyTotal;
      if (extraDays === 0 || cappedExtraToWeek) {
        const billedWeeks = cappedExtraToWeek ? fullWeeks + 1 : fullWeeks;
        return {
          appliedPlan: RentalUnit.WEEKLY,
          effectiveEndDate: endDate,
          daySpan,
          quantity: billedWeeks,
          ratePerUnit: weeklyRate,
          rentalSubtotal: weeklyTotal,
          securityDeposit,
          totalPayable: weeklyTotal + securityDeposit,
          dailyEquivalentTotal: dailyTotal,
          savings,
          breakdownLabel: `${formatInr(weeklyRate)} × ${billedWeeks} ${billedWeeks === 1 ? 'week' : 'weeks'}${
            cappedExtraToWeek ? ' (extra days capped)' : ''
          }`,
          weeklyTip: null,
          hourlyEnabled,
          minRentalDays,
          validationError,
        };
      }

      const weekPartTotal = fullWeeks * weeklyRate;
      const weekLabel = `${fullWeeks} ${fullWeeks === 1 ? 'week' : 'weeks'} (${formatInr(weekPartTotal)})`;
      const extraLabel = `${extraDays} extra ${extraDays === 1 ? 'day' : 'days'} (${formatInr(rawExtraCost)})`;
      return {
        appliedPlan: RentalUnit.WEEKLY,
        effectiveEndDate: endDate,
        daySpan,
        quantity: daySpan,
        ratePerUnit: Math.round(weeklyTotal / daySpan),
        rentalSubtotal: weeklyTotal,
        securityDeposit,
        totalPayable: weeklyTotal + securityDeposit,
        dailyEquivalentTotal: dailyTotal,
        savings,
        breakdownLabel: `${weekLabel} + ${extraLabel}`,
        weeklyTip: null,
        hourlyEnabled,
        minRentalDays,
        validationError,
      };
    }
  }

  // Helpful nudge when booking slightly under 7 days costs >= 1 week
  let weeklyTip: string | null = null;
  if (weeklyRate !== null && !validationError && daySpan < 7 && weeklyRate < dailyPrice * 7 && dailyTotal >= weeklyRate) {
    const extraDaysNeeded = 7 - daySpan;
    const diff = weeklyRate - dailyTotal;
    weeklyTip =
      diff <= 0
        ? `Add ${extraDaysNeeded} more ${extraDaysNeeded === 1 ? 'day' : 'days'} to unlock the weekly rate for ₹0 extra!`
        : `Add ${extraDaysNeeded} more ${extraDaysNeeded === 1 ? 'day' : 'days'} at the weekly rate for just ${formatInr(diff)} more.`;
  }

  return {
    appliedPlan: RentalUnit.DAILY,
    effectiveEndDate: endDate,
    daySpan,
    quantity: daySpan,
    ratePerUnit: dailyPrice,
    rentalSubtotal: dailyTotal,
    securityDeposit,
    totalPayable: dailyTotal + securityDeposit,
    dailyEquivalentTotal: dailyTotal,
    savings: 0,
    breakdownLabel: `${formatInr(dailyPrice)} × ${daySpan} ${daySpan === 1 ? 'day' : 'days'}`,
    weeklyTip,
    hourlyEnabled,
    minRentalDays,
    validationError,
  };
}

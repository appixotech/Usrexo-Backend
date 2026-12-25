import { RentalUnit } from '@prisma/client';
import { calculateBookingPrice } from './booking-pricing';

describe('calculateBookingPrice', () => {
  const baseProduct = {
    dailyPrice: 800,
    hourlyPrice: 200,
    weeklyPrice: 4800,
    securityDeposit: 3000,
    minRentalDays: 1,
  };

  it('uses DAILY pricing for 3 days (never overcharges a full week)', () => {
    const res = calculateBookingPrice({
      product: baseProduct,
      startDate: new Date('2026-12-26'),
      endDate: new Date('2026-12-28'),
      mode: 'DATE',
    });

    expect(res.appliedPlan).toBe(RentalUnit.DAILY);
    expect(res.daySpan).toBe(3);
    expect(res.quantity).toBe(3);
    expect(res.rentalSubtotal).toBe(2400);
    expect(res.savings).toBe(0);
    expect(res.totalPayable).toBe(5400);
    expect(res.validationError).toBeNull();
  });

  it('shows a helpful weekly tip at 6 days when 7th day is free', () => {
    const res = calculateBookingPrice({
      product: baseProduct,
      startDate: new Date('2026-12-01'),
      endDate: new Date('2026-12-06'),
      mode: 'DATE',
    });

    expect(res.appliedPlan).toBe(RentalUnit.DAILY);
    expect(res.rentalSubtotal).toBe(4800);
    expect(res.weeklyTip).toContain('₹0 extra');
  });

  it('automatically applies WEEKLY pricing at 7 days with savings', () => {
    const res = calculateBookingPrice({
      product: baseProduct,
      startDate: new Date('2026-12-01'),
      endDate: new Date('2026-12-07'),
      mode: 'DATE',
    });

    expect(res.appliedPlan).toBe(RentalUnit.WEEKLY);
    expect(res.daySpan).toBe(7);
    expect(res.quantity).toBe(1);
    expect(res.ratePerUnit).toBe(4800);
    expect(res.rentalSubtotal).toBe(4800);
    expect(res.dailyEquivalentTotal).toBe(5600);
    expect(res.savings).toBe(800);
    expect(res.totalPayable).toBe(7800);
  });

  it('charges 1 week + 2 extra days for 9 days (not 2 full weeks)', () => {
    const res = calculateBookingPrice({
      product: baseProduct,
      startDate: new Date('2026-12-01'),
      endDate: new Date('2026-12-09'),
      mode: 'DATE',
    });

    expect(res.appliedPlan).toBe(RentalUnit.WEEKLY);
    expect(res.daySpan).toBe(9);
    expect(res.rentalSubtotal).toBe(6400);
    expect(res.dailyEquivalentTotal).toBe(7200);
    expect(res.savings).toBe(800);
    expect(res.breakdownLabel).toContain('1 week');
    expect(res.breakdownLabel).toContain('2 extra days');
  });

  it('caps 6 extra days at 1 additional week (13 days = 2 weeks)', () => {
    const res = calculateBookingPrice({
      product: baseProduct,
      startDate: new Date('2026-12-01'),
      endDate: new Date('2026-12-13'),
      mode: 'DATE',
    });

    expect(res.appliedPlan).toBe(RentalUnit.WEEKLY);
    expect(res.quantity).toBe(2);
    expect(res.rentalSubtotal).toBe(9600);
    expect(res.dailyEquivalentTotal).toBe(10400);
    expect(res.savings).toBe(800);
  });

  it('enforces minRentalDays for DATE and blocks HOURLY when minRentalDays > 1', () => {
    const product = { ...baseProduct, minRentalDays: 3 };
    const shortDate = calculateBookingPrice({
      product,
      startDate: new Date('2026-12-01'),
      endDate: new Date('2026-12-02'),
      mode: 'DATE',
    });
    expect(shortDate.validationError).toContain('minimum rental of 3 days');

    const hourly = calculateBookingPrice({
      product,
      startDate: new Date('2026-12-01'),
      endDate: new Date('2026-12-01'),
      mode: 'HOURLY',
      hours: 4,
    });
    expect(hourly.validationError).toContain('minimum rental of 3 days');
  });

  it('calculates valid HOURLY mode clamped to 2..12 hours', () => {
    const res = calculateBookingPrice({
      product: baseProduct,
      startDate: new Date('2026-12-01'),
      endDate: new Date('2026-12-05'),
      mode: 'HOURLY',
      hours: 1,
    });

    expect(res.appliedPlan).toBe(RentalUnit.HOURLY);
    expect(res.quantity).toBe(2);
    expect(res.rentalSubtotal).toBe(400);
    expect(res.effectiveEndDate.toISOString()).toBe(new Date('2026-12-01').toISOString());
    expect(res.validationError).toBeNull();
  });

  it('rejects HOURLY when product has no hourlyPrice', () => {
    const res = calculateBookingPrice({
      product: { ...baseProduct, hourlyPrice: null },
      startDate: new Date('2026-12-01'),
      endDate: new Date('2026-12-01'),
      mode: 'HOURLY',
      hours: 4,
    });

    expect(res.validationError).toContain('not enabled');
  });

  it('overrides legacy WEEKLY rentalUnit when booking only 3 days', () => {
    const res = calculateBookingPrice({
      product: baseProduct,
      startDate: new Date('2026-12-01'),
      endDate: new Date('2026-12-03'),
      rentalUnit: RentalUnit.WEEKLY,
    });

    expect(res.appliedPlan).toBe(RentalUnit.DAILY);
    expect(res.rentalSubtotal).toBe(2400);
  });

  it('uses DAILY rate for 7+ days when owner did not set weeklyPrice (no surprise discount)', () => {
    const res = calculateBookingPrice({
      product: { ...baseProduct, weeklyPrice: null },
      startDate: new Date('2026-12-01'),
      endDate: new Date('2026-12-07'),
      mode: 'DATE',
    });

    expect(res.appliedPlan).toBe(RentalUnit.DAILY);
    expect(res.rentalSubtotal).toBe(5600);
    expect(res.savings).toBe(0);
    expect(res.weeklyTip).toBeNull();
  });
});

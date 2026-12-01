import { priced } from './procurement.service';

describe('priced (quote price with GST on top)', () => {
  it('adds the GST rate to the price and keeps how it was built', () => {
    expect(priced(1000, 18)).toEqual({ unitPrice: 1180, basePrice: 1000, gstPercent: 18 });
    expect(priced(85.5, 12).unitPrice).toBe(95.76);
  });
  it('leaves the price alone without a rate', () => {
    expect(priced(1200)).toEqual({ unitPrice: 1200, basePrice: undefined, gstPercent: undefined });
    expect(priced(1200, 0).unitPrice).toBe(1200);
  });
});

import { convertProductsPrice } from './opportunities.service';

describe('convertProductsPrice', () => {
  it('converts MXN product totals to USD using positive exchange rate', () => {
    expect(convertProductsPrice(2000, 'USD', 20)).toBe(100);
  });

  it('keeps the original MXN total when currency is MXN or omitted', () => {
    expect(convertProductsPrice(2000, 'MXN', 20)).toBe(2000);
    expect(convertProductsPrice(2000)).toBe(2000);
  });

  it('avoids division by zero when tipoCambio is zero, negative, or missing', () => {
    expect(convertProductsPrice(2000, 'USD', 0)).toBe(2000);
    expect(convertProductsPrice(2000, 'USD', -5)).toBe(2000);
    expect(convertProductsPrice(2000, 'USD', null)).toBe(2000);
  });
});

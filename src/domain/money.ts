import Decimal from "decimal.js";
import { assert } from "./errors";
export interface MoneyProps {
  amount: string;
  currency: string;
}
const Exact = Decimal.clone({ precision: 40 });
const currencies = new Set(Intl.supportedValuesOf("currency"));
const MAX = "999999999999999999.99";
export class Money {
  private constructor(
    private readonly value: Decimal,
    public readonly currency: string,
  ) {
    assert(
      value.isFinite() && value.abs().lte(MAX) && value.decimalPlaces() <= 2,
      "MONEY_OUT_OF_RANGE",
    );
    Object.freeze(this);
  }
  static from(props: MoneyProps): Money {
    assert(
      typeof props.amount === "string" &&
        /^(0|[1-9]\d*)\.\d{2}$/.test(props.amount),
      "INVALID_MONEY",
      400,
    );
    assert(currencies.has(props.currency), "INVALID_CURRENCY", 400);
    return new Money(new Exact(props.amount), props.currency);
  }
  static rehydrate(props: MoneyProps): Money {
    assert(
      /^-?(0|[1-9]\d*)\.\d{2}$/.test(props.amount),
      "INVALID_PERSISTED_MONEY",
    );
    return new Money(new Exact(props.amount), props.currency);
  }
  static zero(currency: string): Money {
    return Money.from({ amount: "0.00", currency });
  }
  private assertSameCurrency(other: Money): void {
    assert(this.currency === other.currency, "CURRENCY_MISMATCH");
  }
  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.value.add(other.value), this.currency);
  }
  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.value.sub(other.value), this.currency);
  }
  negate(): Money {
    return new Money(this.value.negated(), this.currency);
  }
  isZero(): boolean {
    return this.value.isZero();
  }
  isPositive(): boolean {
    return this.value.gt(0);
  }
  isNegative(): boolean {
    return this.value.lt(0);
  }
  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.value.lt(other.value);
  }
  equals(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.value.eq(other.value);
  }
  toJSON(): MoneyProps {
    return { amount: this.toString(), currency: this.currency };
  }
  toString(): string {
    return this.value.toFixed(2);
  }
}

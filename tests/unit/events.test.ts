import { test, expect } from "bun:test";
import { WalletBalanceChanged, eventProps } from "../../src/domain/events";
test("event snapshots remain stable when source or serialized data is mutated", () => {
  const data = { money: { amount: "1.00", currency: "BRL" } };
  const event = WalletBalanceChanged.from(
    eventProps("wallet", "correlation", data),
  );
  data.money.amount = "999.00";
  const payload = event.toJSON() as {
    data: typeof data;
    version: number;
    occurredAt: string;
  };
  expect(payload.data.money.amount).toBe("1.00");
  payload.data.money.amount = "888.00";
  expect((event.toJSON() as typeof payload).data.money.amount).toBe("1.00");
  expect(payload.version).toBe(1);
  expect(typeof payload.occurredAt).toBe("string");
});

import { describe, test, expect } from "bun:test";
import { Money } from "../../src/domain/money";
import {
  Wallet,
  WagerTransaction,
  WalletLedgerEntry,
  decideEffect,
} from "../../src/domain/wagering";
import { canonicalHash, parseCommand } from "../../src/application/contracts";
const money = (amount: string, currency = "BRL") =>
  Money.from({ amount, currency });
const command = (kind = "BET") => ({
  providerId: "provider-a",
  externalTransactionId: "ext-1",
  playerId: "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
  walletId: "0192f291-27dd-7d3f-8071-5f8685deef37",
  roundId: "round",
  gameId: "game",
  kind,
  money: { amount: "25.00", currency: "BRL" },
});
describe("Money", () => {
  test("adds exactly without mutating either operand", () => {
    const a = money("0.10");
    expect(a.add(money("0.20")).toString()).toBe("0.30");
    expect(a.toString()).toBe("0.10");
  });
  for (const amount of [
    "",
    "NaN",
    "Infinity",
    "1e2",
    "1.001",
    "1",
    "-1.00",
    " 1.00",
    "9999999999999999999.00",
  ]) {
    test("rejects invalid external amount " + amount, () =>
      expect(() => money(amount)).toThrow(),
    );
  }
  test("rejects currency mismatch and preserves negative internal results", () => {
    expect(() => money("1.00").add(money("1.00", "USD"))).toThrow(
      "CURRENCY_MISMATCH",
    );
    expect(money("1.00").subtract(money("2.00")).toString()).toBe("-1.00");
    expect(money("1.00").negate().toJSON().amount).toBe("-1.00");
  });
});
describe("Financial domain", () => {
  test("opening starts at version one; rejected debit cannot mutate balance", () => {
    const wallet = Wallet.open({
      id: "wallet",
      playerId: "player",
      initialBalance: money("100.00"),
    });
    expect(wallet.version).toBe(1);
    expect(() => wallet.debit(money("101.00"))).toThrow("INSUFFICIENT_FUNDS");
    expect(wallet.balance.toString()).toBe("100.00");
    wallet.debit(money("80.00"));
    expect(wallet.balance.toString()).toBe("20.00");
    expect(wallet.version).toBe(2);
  });
  test("ledger validates arithmetic and exposes no mutating fields", () => {
    const entry = WalletLedgerEntry.create({
      id: "a",
      walletId: "w",
      transactionId: "t",
      direction: "DEBIT",
      money: money("2.00"),
      balanceBefore: money("3.00"),
      balanceAfter: money("1.00"),
      createdAt: new Date(),
    });
    expect(entry.isBalanced()).toBe(true);
    expect(Object.isFrozen(entry)).toBe(true);
    expect(() =>
      WalletLedgerEntry.create({ ...entry, balanceAfter: money("2.00") }),
    ).toThrow();
  });
  test("terminal transactions cannot change status", () => {
    const tx = WagerTransaction.create(
      "id",
      parseCommand(command()),
      "key",
      "hash",
    );
    tx.markProcessed(undefined, new Date());
    expect(() => tx.reject("INSUFFICIENT_FUNDS")).toThrow(
      "INVALID_TRANSACTION_STATE",
    );
    expect(WagerTransaction.rehydrate(tx.state).status).toBe("PROCESSED");
  });
  test("LOSS has no financial effect and reversal uses the reference direction", () => {
    expect(
      decideEffect(
        parseCommand({
          ...command("LOSS"),
          money: { amount: "0.00", currency: "BRL" },
        }),
      ),
    ).toBeUndefined();
    const ref = {
      ...parseCommand(command("WIN")),
      id: "ref",
      status: "PROCESSED",
      direction: "CREDIT",
    } as const;
    expect(
      decideEffect(
        parseCommand({
          ...command("ROLLBACK"),
          referenceExternalTransactionId: "ext-1",
        }),
        ref,
      ),
    ).toBe("DEBIT");
  });
  test("rejects wrong reference amount, context, and type", () => {
    const refund = parseCommand({
      ...command("REFUND"),
      referenceExternalTransactionId: "ext-1",
    });
    const ref = {
      ...parseCommand(command()),
      id: "ref",
      status: "PROCESSED",
      direction: "DEBIT",
    } as const;
    expect(decideEffect(refund, ref)).toBe("CREDIT");
    expect(() =>
      decideEffect(refund, {
        ...ref,
        money: { amount: "24.00", currency: "BRL" },
      }),
    ).toThrow("REFERENCE_AMOUNT_MISMATCH");
    expect(() => decideEffect(refund, { ...ref, providerId: "other" })).toThrow(
      "REFERENCE_CONTEXT_MISMATCH",
    );
    expect(() => decideEffect(refund, { ...ref, kind: "WIN" })).toThrow(
      "INVALID_REFERENCE_KIND",
    );
  });
});
describe("Input integrity", () => {
  test("canonical hash ignores key order but detects changed business values", () => {
    const a = parseCommand(command());
    expect(canonicalHash(a)).toBe(
      canonicalHash({ ...a, money: { currency: "BRL", amount: "25.00" } }),
    );
    expect(canonicalHash(a)).not.toBe(
      canonicalHash({ ...a, roundId: "other" }),
    );
  });
  test("blocks OPENING, unknown administrative fields and missing reversal reference", () => {
    expect(() => parseCommand(command("OPENING"))).toThrow();
    expect(() => parseCommand({ ...command(), status: "PROCESSED" })).toThrow();
    expect(() => parseCommand(command("REFUND"))).toThrow();
  });
});
test("Money rejects unknown ISO currency codes", () =>
  expect(() => Money.from({ amount: "1.00", currency: "ZZZ" })).toThrow());
test("transaction input cannot be rewritten through exposed state", () => {
  const tx = WagerTransaction.create(
    "id",
    parseCommand(command()),
    "key",
    "hash",
  );
  try {
    tx.state.command.money.amount = "999.00";
  } catch {
    /* Frozen domain input rejects mutation. */
  }
  expect(tx.state.command.money.amount).toBe("25.00");
});

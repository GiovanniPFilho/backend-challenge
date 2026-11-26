import { assert } from "./errors";
import { Money, type MoneyProps } from "./money";
export type Kind = "OPENING" | "BET" | "WIN" | "LOSS" | "REFUND" | "ROLLBACK";
export type Status =
  | "PENDING"
  | "PENDING_REFERENCE"
  | "PROCESSED"
  | "REJECTED"
  | "FAILED";
export type Direction = "DEBIT" | "CREDIT";
export interface Command {
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: Exclude<Kind, "OPENING">;
  money: MoneyProps;
  referenceExternalTransactionId?: string;
}
export interface Reference extends Omit<Command, "kind"> {
  id: string;
  kind: Kind;
  status: Status;
  direction?: Direction;
}
export interface WalletState {
  id: string;
  playerId: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}
export class Wallet {
  private constructor(private readonly data: WalletState) {}
  static open(props: {
    id: string;
    playerId: string;
    initialBalance: Money;
  }): Wallet {
    assert(!props.initialBalance.isNegative(), "NEGATIVE_BALANCE");
    return new Wallet({
      id: props.id,
      playerId: props.playerId,
      balance: props.initialBalance,
      version: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
  static rehydrate(state: WalletState): Wallet {
    return new Wallet({ ...state });
  }
  get id(): string {
    return this.data.id;
  }
  get playerId(): string {
    return this.data.playerId;
  }
  get createdAt(): Date {
    return new Date(this.data.createdAt);
  }
  get updatedAt(): Date {
    return new Date(this.data.updatedAt);
  }
  get balance(): Money {
    return this.data.balance;
  }
  get version(): number {
    return this.data.version;
  }
  debit(money: Money, reversal = false): void {
    assert(!money.isNegative(), "NEGATIVE_MOVEMENT");
    assert(
      !this.balance.isLessThan(money),
      reversal ? "REVERSAL_INSUFFICIENT_FUNDS" : "INSUFFICIENT_FUNDS",
    );
    this.apply(this.balance.subtract(money));
  }
  credit(money: Money): void {
    assert(!money.isNegative(), "NEGATIVE_MOVEMENT");
    this.apply(this.balance.add(money));
  }
  private apply(next: Money): void {
    if (!next.equals(this.balance)) {
      this.data.balance = next;
      this.data.version += 1;
      this.data.updatedAt = new Date();
    }
  }
}
export interface TransactionState {
  id: string;
  command: Command;
  idempotencyKey: string;
  payloadHash: string;
  status: Status;
  referenceTransactionId?: string;
  failureCode?: string;
  processedAt?: Date;
}
export class WagerTransaction {
  private constructor(private readonly data: TransactionState) {}
  static create(
    id: string,
    command: Command,
    idempotencyKey: string,
    payloadHash: string,
  ): WagerTransaction {
    assert(
      !["REFUND", "ROLLBACK"].includes(command.kind) ||
        command.referenceExternalTransactionId,
      "REFERENCE_REQUIRED",
      400,
    );
    return new WagerTransaction({
      id,
      command: freezeCommand(command),
      idempotencyKey,
      payloadHash,
      status: "PENDING",
    });
  }
  static rehydrate(state: TransactionState): WagerTransaction {
    return new WagerTransaction({
      ...state,
      command: freezeCommand(state.command),
    });
  }
  get state(): TransactionState {
    return { ...this.data };
  }
  get status(): Status {
    return this.data.status;
  }
  isTerminal(): boolean {
    return ["PROCESSED", "REJECTED", "FAILED"].includes(this.status);
  }
  matchesPayload(hash: string): boolean {
    return hash === this.data.payloadHash;
  }
  affectsBalance(): boolean {
    return this.data.command.kind !== "LOSS";
  }
  requiresReference(): boolean {
    return ["REFUND", "ROLLBACK"].includes(this.data.command.kind);
  }
  private transition(status: Status): void {
    assert(!this.isTerminal(), "INVALID_TRANSACTION_STATE");
    this.data.status = status;
  }
  markPendingReference(): void {
    this.transition("PENDING_REFERENCE");
  }
  markProcessed(referenceTransactionId: string | undefined, at: Date): void {
    this.transition("PROCESSED");
    this.data.referenceTransactionId = referenceTransactionId;
    this.data.processedAt = at;
  }
  reject(code: string): void {
    this.transition("REJECTED");
    this.data.failureCode = code;
  }
  fail(code: string): void {
    this.transition("FAILED");
    this.data.failureCode = code;
  }
}
export interface LedgerProps {
  id: string;
  walletId: string;
  transactionId: string;
  direction: Direction;
  money: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  createdAt: Date;
}
export class WalletLedgerEntry implements LedgerProps {
  readonly id!: string;
  readonly walletId!: string;
  readonly transactionId!: string;
  readonly direction!: Direction;
  readonly money!: Money;
  readonly balanceBefore!: Money;
  readonly balanceAfter!: Money;
  readonly createdAt!: Date;
  private constructor(props: LedgerProps) {
    Object.assign(this, props);
    Object.freeze(this);
  }
  static create(props: LedgerProps): WalletLedgerEntry {
    const entry = new WalletLedgerEntry(props);
    assert(props.money.isPositive() && entry.isBalanced(), "UNBALANCED_LEDGER");
    return entry;
  }
  static rehydrate(props: LedgerProps): WalletLedgerEntry {
    return new WalletLedgerEntry(props);
  }
  isBalanced(): boolean {
    return (
      this.direction === "CREDIT"
        ? this.balanceBefore.add(this.money)
        : this.balanceBefore.subtract(this.money)
    ).equals(this.balanceAfter);
  }
}
export function decideEffect(
  command: Command,
  reference?: Reference,
): Direction | undefined {
  if (command.referenceExternalTransactionId) {
    assert(reference, "REFERENCE_NOT_FOUND");
    assert(
      ["providerId", "playerId", "walletId", "roundId"].every(
        (key) =>
          command[key as keyof Command] === reference[key as keyof Reference],
      ) && command.money.currency === reference.money.currency,
      "REFERENCE_CONTEXT_MISMATCH",
    );
    assert(reference.status === "PROCESSED", "INVALID_REFERENCE_STATUS");
  }
  if (command.kind === "BET") return "DEBIT";
  if (command.kind === "LOSS") return undefined;
  if (command.kind === "WIN") {
    if (reference) assert(reference.kind === "BET", "INVALID_REFERENCE_KIND");
    return "CREDIT";
  }
  assert(reference, "REFERENCE_NOT_FOUND");
  assert(
    command.kind === "REFUND"
      ? reference.kind === "BET"
      : ["BET", "WIN", "REFUND"].includes(reference.kind),
    "INVALID_REFERENCE_KIND",
  );
  assert(
    Money.from(command.money).equals(Money.from(reference.money)),
    "REFERENCE_AMOUNT_MISMATCH",
  );
  return command.kind === "REFUND" || reference.direction === "DEBIT"
    ? "CREDIT"
    : "DEBIT";
}

function freezeCommand(command: Command): Command {
  return Object.freeze({
    ...command,
    money: Object.freeze({ ...command.money }),
  });
}

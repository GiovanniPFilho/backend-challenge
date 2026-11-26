import { randomUUID } from "node:crypto";
import { Database, sqlState } from "../infrastructure/database";
import { readScope, readArguments } from "../infrastructure/authorized-query";
import { AppError, assert } from "../domain/errors";
import { Money, type MoneyProps } from "../domain/money";
import {
  WalletBalanceChanged,
  WagerTransactionProcessed,
  eventProps,
} from "../domain/events";
import { canonicalHash, openWalletSchema } from "./contracts";
import {
  SYSTEM,
  authorizePlayer,
  requireOperator,
  type Actor,
} from "./identity";
import { enqueue } from "./financial-engine";
export interface WalletView {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
}
export interface ReconciliationView {
  walletId: string;
  storedBalance: MoneyProps;
  calculatedBalance: MoneyProps;
  difference: MoneyProps;
  consistent: boolean;
  checkedEntries: number;
}
export class WalletService {
  constructor(readonly db: Database) {}
  async openWallet(input: unknown, actor: Actor = SYSTEM): Promise<WalletView> {
    requireOperator(actor);
    const props = openWalletSchema.parse(input);
    const id = randomUUID();
    const balance = Money.from(props.initialBalance);
    try {
      return await this.db.transaction(async (em) => {
        await em.execute(
          "INSERT INTO wallets(id,player_id,currency,balance,version) VALUES (?,?,?,?,1)",
          [id, props.playerId, balance.currency, balance.toString()],
        );
        if (balance.isPositive()) {
          const txid = randomUUID();
          await em.execute(
            "INSERT INTO wager_transactions(id,provider_id,external_transaction_id,idempotency_key,payload_hash,wallet_id,player_id,round_id,game_id,kind,status,amount,currency,direction,command,result,processed_at) VALUES (?,'__internal__',?,?,?, ?,?,'__opening__','__opening__','OPENING','PROCESSED',?,?,'CREDIT','{}'::jsonb,?::jsonb,now())",
            [
              txid,
              txid,
              txid,
              canonicalHash({ id, balance: balance.toJSON() }),
              id,
              props.playerId,
              balance.toString(),
              balance.currency,
              JSON.stringify({
                transactionId: txid,
                status: "PROCESSED",
                balance: balance.toJSON(),
                idempotentReplay: false,
              }),
            ],
          );
          await em.execute(
            "INSERT INTO wallet_ledger_entries(id,wallet_id,transaction_id,direction,currency,amount,balance_before,balance_after) VALUES (?,?,?,'CREDIT',?,?,0.00,?)",
            [
              randomUUID(),
              id,
              txid,
              balance.currency,
              balance.toString(),
              balance.toString(),
            ],
          );
          await enqueue(
            em,
            txid,
            WagerTransactionProcessed.from(
              eventProps(txid, txid, {
                transactionId: txid,
                walletId: id,
                kind: "OPENING",
              }),
            ),
          );
          await enqueue(
            em,
            txid,
            WalletBalanceChanged.from(
              eventProps(id, txid, {
                walletId: id,
                transactionId: txid,
                direction: "CREDIT",
                money: balance.toJSON(),
                balanceBefore: Money.zero(balance.currency).toJSON(),
                balanceAfter: balance.toJSON(),
                walletVersion: 1,
              }),
            ),
          );
        }
        return {
          id,
          playerId: props.playerId,
          balance: balance.toJSON(),
          version: 1,
        };
      });
    } catch (error) {
      if (sqlState(error) === "23505")
        throw new AppError("WALLET_ALREADY_EXISTS", 409);
      throw error;
    }
  }
  async getWallet(id: string, actor: Actor = SYSTEM): Promise<WalletView> {
    const w = (
      await this.db.rows<{
        id: string;
        player_id: string;
        balance: string;
        currency: string;
        version: number;
      }>(
        "SELECT id,player_id,balance::text,currency,version FROM wallets WHERE id = ?" +
          readScope(actor, false),
        [id, ...readArguments(actor, false)],
      )
    )[0];
    assert(w, "WALLET_NOT_FOUND", 404);
    authorizePlayer(actor, w.player_id);
    return {
      id: w.id,
      playerId: w.player_id,
      balance: { amount: w.balance, currency: w.currency },
      version: w.version,
    };
  }
  async ledger(
    id: string,
    cursor: string | undefined,
    limit: number,
    actor: Actor = SYSTEM,
  ): Promise<object> {
    await this.getWallet(id, actor);
    assert(
      Number.isInteger(limit) && limit >= 1 && limit <= 100,
      "INVALID_LIMIT",
      400,
    );
    let after = "0";
    if (cursor) {
      try {
        assert(cursor.length <= 512, "INVALID_CURSOR", 400);
        const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString());
        assert(
          decoded.walletId === id &&
            typeof decoded.after === "string" &&
            /^\d{1,19}$/.test(decoded.after) &&
            BigInt(decoded.after) <= 9223372036854775807n,
          "INVALID_CURSOR",
          400,
        );
        after = decoded.after;
      } catch {
        throw new AppError("INVALID_CURSOR", 400);
      }
    }
    const rows = await this.db.rows<{
      entry_no: string;
      id: string;
      transaction_id: string;
      direction: string;
      amount: string;
      currency: string;
      balance_before: string;
      balance_after: string;
      created_at: Date;
    }>(
      "SELECT entry_no::text,id,transaction_id,direction,amount::text,currency,balance_before::text,balance_after::text,created_at FROM wallet_ledger_entries WHERE wallet_id = ? AND entry_no > ?::bigint ORDER BY entry_no LIMIT ?",
      [id, after, limit + 1],
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map((row) => ({
        id: row.id,
        transactionId: row.transaction_id,
        direction: row.direction,
        money: { amount: row.amount, currency: row.currency },
        balanceBefore: { amount: row.balance_before, currency: row.currency },
        balanceAfter: { amount: row.balance_after, currency: row.currency },
        createdAt: row.created_at,
      })),
      nextCursor:
        rows.length > limit && last
          ? Buffer.from(
              JSON.stringify({ walletId: id, after: last.entry_no }),
            ).toString("base64url")
          : null,
    };
  }
  async reconcile(
    id: string,
    actor: Actor = SYSTEM,
  ): Promise<ReconciliationView> {
    requireOperator(actor);
    const row = (
      await this.db.rows<{
        balance: string;
        calculated: string;
        currency: string;
        count: string;
      }>(
        "SELECT w.balance::text,w.currency,coalesce(sum(CASE l.direction WHEN 'CREDIT' THEN l.amount ELSE -l.amount END),0.00)::text AS calculated,count(l.id)::text AS count FROM wallets w LEFT JOIN wallet_ledger_entries l ON l.wallet_id = w.id WHERE w.id = ? GROUP BY w.id",
        [id],
      )
    )[0];
    assert(row, "WALLET_NOT_FOUND", 404);
    const stored = Money.rehydrate({
      amount: row.balance,
      currency: row.currency,
    });
    const calculated = Money.rehydrate({
      amount: row.calculated,
      currency: row.currency,
    });
    const difference = stored.subtract(calculated);
    return {
      walletId: id,
      storedBalance: stored.toJSON(),
      calculatedBalance: calculated.toJSON(),
      difference: difference.toJSON(),
      consistent: difference.isZero(),
      checkedEntries: Number(row.count),
    };
  }
}

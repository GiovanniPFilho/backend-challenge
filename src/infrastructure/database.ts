import { EntitySchema, LockMode } from "@mikro-orm/core";
import { MikroORM, type EntityManager } from "@mikro-orm/postgresql";
import { Wallet } from "../domain/wagering";
import { Money } from "../domain/money";
import { AppError } from "../domain/errors";
import type { Actor } from "../application/identity";
export class WalletRecord {
  id!: string;
  playerId!: string;
  currency!: string;
  balance!: string;
  version!: number;
  createdAt!: Date;
  updatedAt!: Date;
}
const walletSchema = new EntitySchema({
  class: WalletRecord,
  tableName: "wallets",
  properties: {
    id: { type: "uuid", primary: true },
    playerId: { type: "uuid", fieldName: "player_id" },
    currency: { type: "string" },
    balance: { type: "string", columnType: "numeric" },
    version: { type: "integer" },
    createdAt: { type: Date, fieldName: "created_at" },
    updatedAt: { type: Date, fieldName: "updated_at" },
  },
});
export class Database {
  private constructor(readonly orm: MikroORM) {}
  static async connect(url: string): Promise<Database> {
    const orm = await MikroORM.init({
      clientUrl: url,
      entities: [walletSchema],
      debug: false,
      pool: { min: 0, max: 8, acquireTimeoutMillis: 5000 },
      driverOptions: {
        connection: { application_name: "wagering", statement_timeout: 5000 },
      },
    });
    return new Database(orm);
  }
  async transaction<T>(work: (em: EntityManager) => Promise<T>): Promise<T> {
    return this.orm.em.fork().transactional(async (em) => {
      await em.execute("SET LOCAL lock_timeout = '2s'");
      return work(em);
    });
  }
  async rows<T extends object>(
    sql: string,
    args: unknown[] = [],
  ): Promise<T[]> {
    return this.orm.em.fork().execute<T[]>(sql, args);
  }
  async lockedWallet(
    em: EntityManager,
    id: string,
    actor?: Actor,
  ): Promise<{ record: WalletRecord; wallet: Wallet }> {
    const record = await em.findOne(
      WalletRecord,
      {
        id,
        ...(actor && !actor.roles.includes("operator")
          ? { playerId: { $in: [...actor.playerIds] } }
          : {}),
      },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
    );
    if (!record) throw new AppError("WALLET_NOT_FOUND", 404);
    return {
      record,
      wallet: Wallet.rehydrate({
        id: record.id,
        playerId: record.playerId,
        balance: Money.rehydrate({
          amount: record.balance,
          currency: record.currency,
        }),
        version: record.version,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      }),
    };
  }
  async close(): Promise<void> {
    await this.orm.close(true);
  }
}
export type SqlManager = EntityManager;
export function sqlState(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const e = error as { code?: string; cause?: unknown };
  return e.code && /^[0-9A-Z]{5}$/.test(e.code) ? e.code : sqlState(e.cause);
}

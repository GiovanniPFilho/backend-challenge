import { createHash } from "node:crypto";
import { z } from "zod";
import { Money } from "../domain/money";
import { AppError } from "../domain/errors";
import type { Command } from "../domain/wagering";
const identifier = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\x00-\x1F\x7F]+$/);
export const moneySchema = z
  .strictObject({ amount: z.string().max(32), currency: z.literal("BRL") })
  .superRefine((value, ctx) => {
    try {
      Money.from(value);
    } catch {
      ctx.addIssue({ code: "custom", message: "INVALID_MONEY" });
    }
  });
export const commandSchema = z
  .strictObject({
    providerId: identifier.refine(
      (value) => !value.startsWith("__"),
      "RESERVED_PROVIDER",
    ),
    externalTransactionId: identifier,
    playerId: z.uuid(),
    walletId: z.uuid(),
    roundId: identifier,
    gameId: identifier,
    kind: z.enum(["BET", "WIN", "LOSS", "REFUND", "ROLLBACK"]),
    money: moneySchema,
    referenceExternalTransactionId: identifier.optional(),
  })
  .superRefine((value, ctx) => {
    if (
      ["REFUND", "ROLLBACK"].includes(value.kind) &&
      !value.referenceExternalTransactionId
    )
      ctx.addIssue({ code: "custom", message: "REFERENCE_REQUIRED" });
    if ((value.kind === "LOSS") !== (value.money.amount === "0.00"))
      ctx.addIssue({ code: "custom", message: "INVALID_OPERATION_AMOUNT" });
    if (
      ["BET", "LOSS"].includes(value.kind) &&
      value.referenceExternalTransactionId
    )
      ctx.addIssue({ code: "custom", message: "UNEXPECTED_REFERENCE" });
  });
export function parseCommand(input: unknown): Command {
  return commandSchema.parse(input);
}
export const openWalletSchema = z.strictObject({
  playerId: z.uuid(),
  initialBalance: moneySchema,
});
export function idempotencyKey(value: unknown): string {
  if (typeof value !== "string" || !/^[\x21-\x7E]{1,256}$/.test(value))
    throw new AppError("INVALID_IDEMPOTENCY_KEY", 400);
  return value;
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}
export function canonicalHash(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}

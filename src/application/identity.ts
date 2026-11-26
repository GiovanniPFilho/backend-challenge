import { assert } from "../domain/errors";
export interface Actor {
  subject: string;
  providerId?: string;
  playerIds: readonly string[];
  roles: readonly string[];
}
export const SYSTEM: Actor = Object.freeze({
  subject: "internal-worker",
  playerIds: [],
  roles: ["operator"],
});
export function requireOperator(actor: Actor): void {
  assert(actor.roles.includes("operator"), "FORBIDDEN", 403);
}
export function authorizePlayer(
  actor: Actor,
  playerId: string,
  providerId?: string,
): void {
  if (actor.roles.includes("operator")) return;
  assert(
    actor.roles.includes("provider") &&
      actor.playerIds.includes(playerId) &&
      (!providerId || actor.providerId === providerId),
    "RESOURCE_NOT_FOUND",
    404,
  );
}

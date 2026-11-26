import type { Actor } from "../application/identity";

export function readScope(actor: Actor, provider: boolean): string {
  if (actor.roles.includes("operator")) return "";
  if (!actor.roles.includes("provider") || !actor.playerIds.length)
    return " AND FALSE";
  return (
    " AND player_id::text IN (" +
    actor.playerIds.map(() => "?").join(",") +
    ")" +
    (provider ? " AND provider_id = ?" : "")
  );
}
export function readArguments(actor: Actor, provider: boolean): string[] {
  if (
    actor.roles.includes("operator") ||
    !actor.roles.includes("provider") ||
    !actor.playerIds.length
  )
    return [];
  return [...actor.playerIds, ...(provider ? [actor.providerId ?? ""] : [])];
}

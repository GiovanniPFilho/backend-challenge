import { Database } from "../src/infrastructure/database";
const url = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
if (!url) throw new Error("MIGRATION_DATABASE_URL is required");
const db = await Database.connect(url);
try {
  await db.transaction(async (em) => {
    await em.execute("SELECT pg_advisory_xact_lock(81294213)");
    await em.execute(
      "CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const applied = await em.execute<{ version: string }[]>(
      "SELECT version FROM schema_migrations WHERE version = ?",
      ["001_core"],
    );
    if (process.argv[2] === "down") {
      if (process.env.ALLOW_MIGRATION_DOWN !== "true")
        throw new Error(
          "Set ALLOW_MIGRATION_DOWN=true only for a disposable database; down deletes financial data",
        );
      if (applied.length) {
        await em.execute(
          await Bun.file(
            new URL("../migrations/001_core.down.sql", import.meta.url),
          ).text(),
        );
        await em.execute("DELETE FROM schema_migrations WHERE version = ?", [
          "001_core",
        ]);
      }
    } else if (!applied.length) {
      await em.execute(
        await Bun.file(
          new URL("../migrations/001_core.up.sql", import.meta.url),
        ).text(),
      );
      await em.execute("INSERT INTO schema_migrations(version) VALUES (?)", [
        "001_core",
      ]);
    }
  });
  process.stdout.write("Migrations completed\n");
} finally {
  await db.close();
}

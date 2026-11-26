import { test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { testDatabase } from "../support/database";
import { Database } from "../../src/infrastructure/database";
test("versioned migration supports up, down and up on a separate disposable database", async () => {
  const admin = await testDatabase();
  const name =
    "wagering_migration_" + randomUUID().replaceAll("-", "") + "_test";
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = "/" + name;
  let target: Database | undefined;
  try {
    await admin.rows("CREATE DATABASE " + name);
    const migrate = async (direction: string) => {
      const proc = Bun.spawn(
        [process.execPath, "scripts/migrate.ts", direction],
        {
          env: {
            ...process.env,
            DATABASE_URL: url.href,
            MIGRATION_DATABASE_URL: url.href,
            ALLOW_MIGRATION_DOWN: "true",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const code = await proc.exited;
      const error = await new Response(proc.stderr).text();
      expect(error).toBe("");
      expect(code).toBe(0);
    };
    await migrate("up");
    target = await Database.connect(url.href);
    expect(
      await target.rows(
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'wallets'",
      ),
    ).toHaveLength(1);
    await migrate("down");
    expect(
      await target.rows(
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'wallets'",
      ),
    ).toHaveLength(0);
    await migrate("up");
    expect(
      await target.rows(
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'wallets'",
      ),
    ).toHaveLength(1);
  } finally {
    await target?.close();
    await admin.rows("DROP DATABASE IF EXISTS " + name);
    await admin.close();
  }
});

export {};
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL required");
for (const database of ["wagering", "wagering_test"]) {
  const target = new URL(url);
  target.pathname = "/" + database;
  const child = Bun.spawn(["bun", "scripts/migrate.ts", "up"], {
    env: {
      ...process.env,
      DATABASE_URL: target.href,
      MIGRATION_DATABASE_URL: target.href,
    },
    stdout: "inherit",
    stderr: "inherit",
  });
  if ((await child.exited) !== 0) throw new Error("Migration failed");
}
const init = Bun.spawn(["bun", "scripts/queues.ts"], {
  stdout: "inherit",
  stderr: "inherit",
});
if ((await init.exited) !== 0) throw new Error("Queue initialization failed");

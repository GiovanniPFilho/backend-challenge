import { Database } from "../../src/infrastructure/database";
export async function testDatabase(): Promise<Database> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test"))
    throw new Error(
      "Set TEST_DATABASE_URL to a disposable database whose name ends in _test",
    );
  return Database.connect(url);
}

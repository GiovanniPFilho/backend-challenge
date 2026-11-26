import { Database } from "../../src/infrastructure/database";
import { WageringService } from "../../src/application/wagering-service";
const db = await Database.connect(process.env.DATABASE_URL!);
try {
  process.stdout.write(
    JSON.stringify(
      await new WageringService(db).process(
        JSON.parse(process.argv[2]!),
        process.argv[3]!,
      ),
    ),
  );
} finally {
  await db.close();
}

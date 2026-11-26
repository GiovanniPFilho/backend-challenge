import { createApplication } from "./bootstrap";
import { configuration } from "./infrastructure/config";
import { logger } from "./infrastructure/telemetry";
try {
  const config = configuration();
  const app = await createApplication(config);
  await app.listen(config.port, config.host);
  logger.info(
    { port: config.port, authentication: config.authMode },
    "Wagering processor started",
  );
} catch {
  logger.fatal(
    "Application startup failed; verify configuration and dependencies",
  );
  process.exitCode = 1;
}

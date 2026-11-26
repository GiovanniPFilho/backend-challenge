import { z } from "zod";
const envSchema = z.object({
  DATABASE_URL: z.url(),
  REDIS_URL: z.url().default("redis://127.0.0.1:6379"),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  HOST: z.string().default("0.0.0.0"),
  AUTH_MODE: z.enum(["oidc", "demo"]).default("oidc"),
  NODE_ENV: z.string().default("development"),
  OIDC_ISSUER: z.url().optional(),
  OIDC_JWKS_URL: z.url().optional(),
  OIDC_AUDIENCE: z.string().default("wagering"),
  SQS_ENDPOINT: z.url().default("http://127.0.0.1:4566"),
  AWS_REGION: z.string().default("us-east-1"),
  AWS_ACCESS_KEY_ID: z.string().default("test"),
  AWS_SECRET_ACCESS_KEY: z.string().default("test"),
  RUN_WORKERS: z.enum(["true", "false"]).default("true"),
  SQS_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(100).default(5),
  SQS_VISIBILITY_SECONDS: z.coerce.number().int().min(10).max(3600).default(30),
  RATE_TRANSACTIONS_SECOND: z.coerce.number().int().positive().default(100),
  RATE_TRANSACTIONS_MINUTE: z.coerce.number().int().positive().default(3000),
});
export function configuration(env: NodeJS.ProcessEnv = process.env) {
  const e = envSchema.parse(env);
  if (e.AUTH_MODE === "demo" && e.NODE_ENV === "production")
    throw new Error("Demo authentication is forbidden in production");
  if (e.AUTH_MODE === "oidc" && (!e.OIDC_ISSUER || !e.OIDC_JWKS_URL))
    throw new Error("OIDC_ISSUER and OIDC_JWKS_URL are required");
  return {
    databaseUrl: e.DATABASE_URL,
    redisUrl: e.REDIS_URL,
    port: e.PORT,
    host: e.HOST,
    authMode: e.AUTH_MODE,
    issuer: e.OIDC_ISSUER ?? "",
    jwksUrl: e.OIDC_JWKS_URL ?? "",
    audience: e.OIDC_AUDIENCE,
    sqsEndpoint: e.SQS_ENDPOINT,
    region: e.AWS_REGION,
    accessKeyId: e.AWS_ACCESS_KEY_ID,
    secretAccessKey: e.AWS_SECRET_ACCESS_KEY,
    workers: e.RUN_WORKERS === "true",
    maxAttempts: e.SQS_MAX_ATTEMPTS,
    visibilitySeconds: e.SQS_VISIBILITY_SECONDS,
    transactionSecondLimit: e.RATE_TRANSACTIONS_SECOND,
    transactionMinuteLimit: e.RATE_TRANSACTIONS_MINUTE,
  };
}
export type Configuration = ReturnType<typeof configuration>;

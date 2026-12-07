import { z } from "zod";

const portSchema = z.coerce.number().int().min(1).max(65535);
const booleanSchema = z
  .enum(["true", "false"])
  .transform((value) => value === "true");

const environmentSchema = z
  .object({
    BOTICAYA_DB_HOST: z.string().min(1).default("localhost"),
    BOTICAYA_DB_PORT: portSchema.default(5432),
    BOTICAYA_DB_NAME: z.string().min(1).default("boticaya_dev"),
    BOTICAYA_DB_USER: z.string().min(1),
    BOTICAYA_DB_PASSWORD: z.string().min(1),
    BOTICAYA_DB_SSL: booleanSchema.default(false),
    BOTICAYA_DB_CA_FILE: z.string().min(1).optional(),
    BOTICAYA_DB_CA_PEM: z.string().min(1).optional(),
    BOTICAYA_HOST: z.string().min(1).default("127.0.0.1"),
    PORT: portSchema.default(8081),
    BOTICAYA_ORDERS_ENABLED: booleanSchema.default(false),
    BOTICAYA_ACCESS_TOKEN_SECRET: z.string().min(32).optional(),
    SUPABASE_URL: z.url().refine((value) => new URL(value).protocol === "https:").optional(),
    SUPABASE_SERVICE_ROLE_KEY: z.string().min(20).optional(),
    BOTICAYA_IMAGE_ADMIN_ENABLED: booleanSchema.default(false),
    BETTERSTACK_INGEST_URL: z.url().refine((value) => new URL(value).protocol === "https:").optional(),
    BETTERSTACK_SOURCE_TOKEN: z.string().regex(/^[A-Za-z0-9_-]{8,200}$/).optional(),
  })
  .superRefine((config, context) => {
    if (config.BOTICAYA_ORDERS_ENABLED && !config.BOTICAYA_ACCESS_TOKEN_SECRET) {
      context.addIssue({ code: "custom", path: ["BOTICAYA_ACCESS_TOKEN_SECRET"], message: "Required for orders" });
    }
    if (config.BOTICAYA_IMAGE_ADMIN_ENABLED) {
      for (const field of ["BOTICAYA_ACCESS_TOKEN_SECRET", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"] as const) {
        if (!config[field]) context.addIssue({ code: "custom", path: [field], message: "Required for image admin" });
      }
    }
    if (config.BOTICAYA_DB_CA_FILE && config.BOTICAYA_DB_CA_PEM) {
      context.addIssue({ code: "custom", path: ["BOTICAYA_DB_CA_PEM"], message: "Choose one CA source" });
    }
    const loopback = ["localhost", "127.0.0.1", "::1"].includes(
      config.BOTICAYA_DB_HOST,
    );
    if ((!loopback || config.BOTICAYA_DB_CA_FILE || config.BOTICAYA_DB_CA_PEM) && !config.BOTICAYA_DB_SSL) {
      context.addIssue({
        code: "custom",
        path: ["BOTICAYA_DB_SSL"],
        message: "TLS is required",
      });
    }
  });

export function readConfig(environment: NodeJS.ProcessEnv) {
  const result = environmentSchema.safeParse(environment);
  if (!result.success) {
    const fields = result.error.issues
      .map((issue) => issue.path.join("."))
      .join(", ");
    throw new Error(`Invalid environment variables: ${fields}`);
  }
  return result.data;
}

export type ApiConfig = ReturnType<typeof readConfig>;

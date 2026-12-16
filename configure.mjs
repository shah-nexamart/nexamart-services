import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

const secret = () => randomBytes(32).toString("hex");
const config = {
  DB_ADMIN_PASSWORD: secret(),
  DB_PASSWORD: secret(),
  JWT_ACCESS_SECRET: secret(),
  JWT_REFRESH_SECRET: secret(),
  INTERNAL_KEY: secret(),
  APP_KEY: "base64:" + randomBytes(32).toString("base64"),
  DEMO_DATA: process.argv.includes("--demo"),
  COOKIE_SECURE: "false",
  WEB_ORIGIN: "http://localhost:3000",
};
writeFileSync(
  ".env",
  Object.entries(config)
    .map(([k, v]) => k + "=" + v)
    .join("\n") + "\n",
  { flag: "wx", mode: 0o600 },
);

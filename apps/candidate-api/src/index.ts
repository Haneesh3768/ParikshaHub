import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import express from "express";
import { db, pool } from "./db/client.js";
import { paymentRouter } from "./payment/payment-routes.js";
import { startOutboxRelay, stopOutboxRelay } from "./payment/outbox-relay.js";

const app = express();
const port = Number(process.env.PORT ?? 3001);
const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));

app.use(express.json({ limit: "32kb" }));
app.use((request, response, next) => {
  const origin = request.header("origin") ?? "";
  if (/^http:\/\/(localhost|127\.0\.0\.1):3002$/.test(origin)) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Vary", "Origin");
  }
  next();
});
app.get("/healthz", (_request, response) => {
  response.status(200).json({ status: "ok", service: "candidate-api" });
});
app.use(paymentRouter);
app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
  console.error(error);
  response.status(500).json({ error: "internal_error" });
});

await migrate(db, { migrationsFolder });
const relayTimer = startOutboxRelay();

const server = app.listen(port, "0.0.0.0", () => {
  console.log("candidate-api listening on port " + port);
});

async function shutdown(): Promise<void> {
  server.close();
  clearInterval(relayTimer);
  await stopOutboxRelay();
  await pool.end();
}
process.on("SIGINT", () => void shutdown().finally(() => process.exit(0)));
process.on("SIGTERM", () => void shutdown().finally(() => process.exit(0)));

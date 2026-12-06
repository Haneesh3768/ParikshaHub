import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";

export type DemoRole = "candidate" | "board_admin" | "operations" | "department";
type DemoUser = { username: string; role: DemoRole; password: string };
type Session = { username: string; role: DemoRole; expiresAt: number };

const cookieName = "pariksha_demo_session";
const sessionHours = 8;
const signingSecret = process.env.DEMO_AUTH_SECRET ?? "local-demo-auth-secret-change-before-public-deployment";
const users: DemoUser[] = [
  { username: "candidate", role: "candidate", password: process.env.DEMO_CANDIDATE_PASSWORD ?? "demo-candidate" },
  { username: "board-admin", role: "board_admin", password: process.env.DEMO_BOARD_ADMIN_PASSWORD ?? "demo-board" },
  { username: "operations", role: "operations", password: process.env.DEMO_OPERATIONS_PASSWORD ?? "demo-operations" },
  { username: "department", role: "department", password: process.env.DEMO_DEPARTMENT_PASSWORD ?? "demo-department" },
];

function sign(value: string): string {
  return createHmac("sha256", signingSecret).update(value).digest("base64url");
}

function makeToken(user: DemoUser): string {
  const payload = Buffer.from(JSON.stringify({ username: user.username, role: user.role, expiresAt: Date.now() + sessionHours * 60 * 60 * 1000 })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

function sessionFrom(request: IncomingMessage): Session | null {
  const rawCookie = request.headers.cookie?.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${cookieName}=`));
  const token = rawCookie?.slice(cookieName.length + 1);
  if (!token) return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const expected = Buffer.from(sign(payload));
  const received = Buffer.from(signature);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Session;
    if (session.expiresAt <= Date.now() || !users.some((user) => user.username === session.username && user.role === session.role)) return null;
    return session;
  } catch { return null; }
}

function reply(response: ServerResponse, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("cache-control", "no-store");
  response.end(JSON.stringify(body));
}

function roleCanAccess(path: string, method: string, role: DemoRole): boolean {
  if (path.endsWith("/healthz")) return true;
  if (path.startsWith("/api/integration/")) return false;
  if (path.startsWith("/api/candidate/")) {
    if (path.includes("/payment-callbacks") || path.includes("/payment-reconciliations")) return false;
    if (/\/objections\/[^/]+\/decision$/.test(path)) return role === "board_admin";
    return role === "candidate" || role === "board_admin";
  }
  if (!path.startsWith("/api/examination/")) return true;
  if (role === "board_admin") return true;
  if (role === "department") return method === "GET" && path.includes("/results");
  if (role === "candidate") return method === "GET" && (path.includes("/results") || /\/admit-cards\/status\//.test(path));
  if (role === "operations") {
    if (path.includes("/scans/")) return method === "GET" || method === "POST";
    if (path.includes("/allocation/") || path.includes("/admit-cards/")) return method === "GET";
    if (path.includes("/scoring/") || path.includes("/notifications/")) return method === "GET";
    if (path.includes("/results")) return method === "GET";
  }
  return false;
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > 4096) throw new Error("request_too_large");
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

export function demoAuth(): Plugin {
  if (!process.env.DEMO_AUTH_SECRET) console.warn("DEMO_AUTH_SECRET is using a local-only default; set it before public deployment.");
  return {
    name: "parikshahub-demo-auth",
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const path = new URL(request.url ?? "/", "http://localhost").pathname;
        const method = request.method ?? "GET";
        if (path === "/auth/login" && method === "POST") {
          try {
            const body = await readJson(request);
            const user = users.find((candidate) => candidate.username === body.username && candidate.password === body.password);
            if (!user) return reply(response, 401, { error: "invalid_demo_credentials" });
            const secure = process.env.DEMO_AUTH_COOKIE_SECURE === "true" ? "; Secure" : "";
            response.setHeader("set-cookie", `${cookieName}=${makeToken(user)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${sessionHours * 60 * 60}${secure}`);
            return reply(response, 200, { username: user.username, role: user.role });
          } catch { return reply(response, 400, { error: "invalid_login_request" }); }
        }
        if (path === "/auth/logout" && method === "POST") {
          response.setHeader("set-cookie", `${cookieName}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
          return reply(response, 200, { status: "signed_out" });
        }
        if (path === "/auth/session" && method === "GET") {
          const session = sessionFrom(request);
          return session ? reply(response, 200, { username: session.username, role: session.role }) : reply(response, 401, { error: "sign_in_required" });
        }
        if (path.startsWith("/api/")) {
          const session = sessionFrom(request);
          if (!session) return reply(response, 401, { error: "sign_in_required" });
          if (!roleCanAccess(path, method, session.role)) return reply(response, 403, { error: "role_forbidden" });
        }
        next();
      });
    },
  };
}

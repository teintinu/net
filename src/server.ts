import { readFile } from "node:fs/promises";
import { createApiHandler } from "./api.ts";
import type { Inventory } from "./inventory.ts";
import {
  createHealthState,
  healthResponse,
  isHealthPath,
  type HealthState,
} from "./health.ts";
import { applySecurityHeaders, createOidcAuth, oidcConfigFromEnv } from "./oidc.ts";
import { detectRuntimeContext } from "./runtime-context.ts";

const publicFiles: Record<string, { path: string; type: string }> = {
  "/": { path: "./public/index.html", type: "text/html; charset=utf-8" },
  "/app.js": { path: "./public/app.js", type: "text/javascript; charset=utf-8" },
  "/app.css": { path: "./public/app.css", type: "text/css; charset=utf-8" },
};

export function createServerHandler(
  inventory: Inventory,
  health: HealthState = createHealthState(),
): (request: Request) => Promise<Response> {
  const api = createApiHandler(inventory);
  const auth = createOidcAuth(oidcConfigFromEnv());
  return async (request) => {
    const url = new URL(request.url);
    const https = auth?.config.publicUrl.startsWith("https://") === true ||
      request.headers.get("x-forwarded-proto") === "https";
    const secured = (response: Response) => applySecurityHeaders(response, { https });

    // Sondas do Kubernetes e de monitoramento externo: nunca passam pelo login
    // nem pelo redirecionamento HTTPS (o kubelet chama o pod em HTTP).
    if (isHealthPath(url.pathname)) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return secured(new Response("Método não permitido.", {
          status: 405,
          headers: { Allow: "GET, HEAD" },
        }));
      }
      return secured(healthResponse(health, inventory, url.pathname));
    }

    if (auth) {
      // O cookie de login é Secure: em HTTP o navegador o descarta e o retorno
      // do Keycloak chega sem state. Força HTTPS antes de qualquer outro passo.
      if (auth.config.publicUrl.startsWith("https://") && !servedOverHttps(request, url)) {
        const target = new URL(auth.config.publicUrl);
        target.pathname = url.pathname;
        target.search = url.search;
        return secured(new Response(null, { status: 308, headers: { Location: target.toString() } }));
      }
      const handled = await auth.handle(request);
      if (handled) return secured(handled);
      const session = auth.session(request);
      if (!session) {
        if (url.pathname.startsWith("/api/")) {
          return secured(Response.json({
            code: "AUTH_REQUIRED",
            error: "Autenticação necessária.",
            recovery: "Entre com a conta autorizada no Keycloak.",
            loginUrl: "/auth/login",
          }, { status: 401 }));
        }
        return secured(new Response(null, {
          status: 302,
          headers: { Location: `/auth/login?next=${encodeURIComponent(url.pathname + url.search)}` },
        }));
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        const origin = request.headers.get("origin");
        if (origin) {
          let allowed = false;
          try {
            allowed = new URL(origin).origin === auth.config.publicUrl;
          } catch {
            allowed = false;
          }
          if (!allowed) {
            return secured(Response.json({ code: "ORIGIN_REJECTED", error: "Origem não autorizada." }, { status: 403 }));
          }
        }
      }
    } else if (url.pathname === "/api/auth/session") {
      return secured(Response.json({
        authentication: "none",
        email: null,
        name: null,
        runtime: detectRuntimeContext(),
      }));
    }

    let response: Response;
    if (url.pathname.startsWith("/api/")) {
      response = await api(request);
      return secured(response);
    }
    if (request.method !== "GET") {
      return secured(new Response("Método não permitido.", { status: 405 }));
    }

    const file = publicFiles[url.pathname];
    if (!file) {
      return secured(new Response("Não encontrado.", { status: 404 }));
    }
    try {
      response = new Response(await readFile(file.path), {
        headers: {
          "Content-Type": file.type,
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy":
            "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
        },
      });
      return secured(response);
    } catch (error) {
      console.error(`Falha ao carregar asset ${file.path}:`, error);
      return secured(new Response("Asset indisponível.", { status: 500 }));
    }
  };
}

export function startServer(
  inventory: Inventory,
  health: HealthState = createHealthState(),
): ReturnType<typeof Bun.serve> {
  const port = Number(process.env.PORT ?? "17777");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT deve ser um inteiro entre 1 e 65535.");
  }
  return Bun.serve({
    // Padrão em loopback: o container define HOST=0.0.0.0 explicitamente no compose/Dockerfile.
    hostname: process.env.HOST ?? "127.0.0.1",
    port,
    fetch: createServerHandler(inventory, health),
  });
}

function servedOverHttps(request: Request, url: URL): boolean {
  if (url.protocol === "https:") return true;
  const forwarded = request.headers.get("x-forwarded-proto");
  return forwarded?.split(",")[0]?.trim().toLowerCase() === "https";
}

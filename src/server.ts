import { readFile } from "node:fs/promises";
import { createApiHandler } from "./api.ts";
import type { Inventory } from "./inventory.ts";

const publicFiles: Record<string, { path: string; type: string }> = {
  "/": { path: "./public/index.html", type: "text/html; charset=utf-8" },
  "/app.js": { path: "./public/app.js", type: "text/javascript; charset=utf-8" },
  "/app.css": { path: "./public/app.css", type: "text/css; charset=utf-8" },
};

export function createServerHandler(
  inventory: Inventory,
): (request: Request) => Promise<Response> {
  const api = createApiHandler(inventory);
  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      return api(request);
    }
    if (request.method !== "GET") {
      return new Response("Método não permitido.", { status: 405 });
    }

    const file = publicFiles[url.pathname];
    if (!file) {
      return new Response("Não encontrado.", { status: 404 });
    }
    try {
      return new Response(await readFile(file.path), {
        headers: {
          "Content-Type": file.type,
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy":
            "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
        },
      });
    } catch (error) {
      console.error(`Falha ao carregar asset ${file.path}:`, error);
      return new Response("Asset indisponível.", { status: 500 });
    }
  };
}

export function startServer(inventory: Inventory): ReturnType<typeof Bun.serve> {
  const port = Number(process.env.PORT ?? "17777");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT deve ser um inteiro entre 1 e 65535.");
  }
  return Bun.serve({
    // Padrão em loopback: o container define HOST=0.0.0.0 explicitamente no compose/Dockerfile.
    hostname: process.env.HOST ?? "127.0.0.1",
    port,
    fetch: createServerHandler(inventory),
  });
}

import { describe, expect, test } from "bun:test";
import { createServerHandler } from "../src/server.ts";
import { createHealthState } from "../src/health.ts";
import type { Inventory } from "../src/inventory.ts";
import { createMockInventory } from "./mock-inventory.ts";

function emptyInventory(): Inventory {
  return createMockInventory();
}

describe("createServerHandler", () => {
  test("serves the API through the SPA handler and rejects unknown paths", async () => {
    const handler = createServerHandler(emptyInventory());
    const api = await handler(new Request("http://localhost/api/nodes"));
    expect(api.status).toBe(200);
    expect(await api.json()).toMatchObject({
      network: {
        total: 0,
        sshOnline: 0,
        sshOffline: 0,
      },
      nodes: [],
    });

    const missing = await handler(new Request("http://localhost/private.txt"));
    expect(missing.status).toBe(404);
  });

  test("does not cache rebuilt SPA assets across container updates", async () => {
    const handler = createServerHandler(emptyInventory());
    const response = await handler(new Request("http://localhost/app.js"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-cache");
  });

  test("reports where the panel runs in the session endpoint", async () => {
    const handler = createServerHandler(emptyInventory());
    const previous = process.env.KUBE_NODE_MANAGER_RUNTIME;
    try {
      delete process.env.KUBE_NODE_MANAGER_RUNTIME;
      const local = await handler(new Request("http://localhost/api/auth/session"));
      expect(local.status).toBe(200);
      expect(await local.json()).toMatchObject({
        authentication: "none",
        runtime: { kind: "local", label: "local", webLabel: "Web app local" },
      });

      process.env.KUBE_NODE_MANAGER_RUNTIME = "kubernetes";
      const clustered = await handler(new Request("http://localhost/api/auth/session"));
      expect(await clustered.json()).toMatchObject({
        runtime: { kind: "kubernetes", label: "cluster", webLabel: "Web app no cluster" },
      });
    } finally {
      if (previous === undefined) delete process.env.KUBE_NODE_MANAGER_RUNTIME;
      else process.env.KUBE_NODE_MANAGER_RUNTIME = previous;
    }
  });

  test("força HTTPS antes de iniciar o login, para o cookie Secure não ser descartado", async () => {
    const oidcEnv: Record<string, string> = {
      KUBE_NODE_MANAGER_OIDC_ISSUER: "https://auth.hoda5.com/realms/master",
      KUBE_NODE_MANAGER_OIDC_CLIENT_ID: "net-teintinu-manager",
      KUBE_NODE_MANAGER_OIDC_CLIENT_SECRET: "client-secret",
      KUBE_NODE_MANAGER_OIDC_PUBLIC_URL: "https://net.teintinu.com",
      KUBE_NODE_MANAGER_OIDC_SESSION_SECRET: "session-secret",
      KUBE_NODE_MANAGER_OIDC_ALLOWED_EMAILS: "josefernandotolentino@gmail.com",
    };
    const previous = Object.fromEntries(Object.keys(oidcEnv).map((key) => [key, process.env[key]]));
    try {
      Object.assign(process.env, oidcEnv);
      const handler = createServerHandler(emptyInventory());

      const insecure = await handler(new Request("http://net.teintinu.com/auth/login?next=/projetos"));
      expect(insecure.status).toBe(308);
      expect(insecure.headers.get("location")).toBe("https://net.teintinu.com/auth/login?next=/projetos");

      const secure = await handler(new Request("http://net.teintinu.com/auth/login", {
        headers: { "x-forwarded-proto": "https" },
      }));
      expect(secure.status).toBe(302);
      expect(secure.headers.get("location")).toContain("https://auth.hoda5.com/");
      expect(secure.headers.get("set-cookie")).toContain("Secure");
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe("sondas /health e /ready", () => {
  test("responde as duas rotas sem login e sem cache", async () => {
    const handler = createServerHandler(emptyInventory());

    const health = await handler(new Request("http://localhost/health"));
    expect(health.status).toBe(200);
    expect(health.headers.get("cache-control")).toBe("no-store");
    expect(await health.json()).toMatchObject({ status: "ok" });

    const ready = await handler(new Request("http://localhost/ready"));
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({
      status: "ready",
      checks: [{ name: "database", ok: true }, { name: "web", ok: true }],
    });
  });

  test("responde 503 em /ready quando o inventário não está acessível", async () => {
    const inventory = emptyInventory();
    inventory.ping = () => {
      throw new Error("database is locked");
    };
    const handler = createServerHandler(inventory);
    const ready = await handler(new Request("http://localhost/ready"));
    expect(ready.status).toBe(503);
    const body = await ready.json() as { status: string; checks: Array<{ name: string; ok: boolean }> };
    expect(body.status).toBe("not-ready");
    expect(body.checks.find((check) => check.name === "database")).toMatchObject({ ok: false });
    // Liveness continua 200: o pod não deve ser reiniciado, só retirado do balanceamento.
    expect((await handler(new Request("http://localhost/health"))).status).toBe(200);
  });

  test("responde 503 em /ready durante o encerramento gracioso", async () => {
    const health = createHealthState();
    const handler = createServerHandler(emptyInventory(), health);
    expect((await handler(new Request("http://localhost/ready"))).status).toBe(200);
    health.draining = true;
    const ready = await handler(new Request("http://localhost/ready"));
    expect(ready.status).toBe(503);
    expect((await handler(new Request("http://localhost/health"))).status).toBe(200);
  });

  test("as sondas não passam pelo login nem pelo redirecionamento HTTPS", async () => {
    const oidcEnv: Record<string, string> = {
      KUBE_NODE_MANAGER_OIDC_ISSUER: "https://auth.hoda5.com/realms/master",
      KUBE_NODE_MANAGER_OIDC_CLIENT_ID: "net-teintinu-manager",
      KUBE_NODE_MANAGER_OIDC_CLIENT_SECRET: "client-secret",
      KUBE_NODE_MANAGER_OIDC_PUBLIC_URL: "https://net.teintinu.com",
      KUBE_NODE_MANAGER_OIDC_SESSION_SECRET: "session-secret",
      KUBE_NODE_MANAGER_OIDC_ALLOWED_EMAILS: "josefernandotolentino@gmail.com",
    };
    const previous = Object.fromEntries(Object.keys(oidcEnv).map((key) => [key, process.env[key]]));
    try {
      Object.assign(process.env, oidcEnv);
      const handler = createServerHandler(emptyInventory());
      const health = await handler(new Request("http://net.teintinu.com/health"));
      expect(health.status).toBe(200);
      const ready = await handler(new Request("http://net.teintinu.com/ready"));
      expect(ready.status).toBe(200);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

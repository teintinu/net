import { describe, expect, test } from "bun:test";
import {
  ensureAutomationClient,
  ensureKeycloakSecurity,
  ensureManagerOidcClient,
  keycloakRealmDisplayName,
  keycloakSmtpIssues,
  type KeycloakAdminConfig,
} from "../src/keycloak.ts";
import type { FetchLike } from "../src/oidc.ts";

const config: KeycloakAdminConfig = {
  baseUrl: "https://auth.hoda5.com",
  realm: "master",
  username: "admin",
  password: "admin-password",
};

interface Call {
  method: string;
  url: string;
  body: unknown;
}

function router(handlers: Array<{ match: (method: string, url: string) => boolean; respond: (call: Call) => Response }>): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown = undefined;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call: Call = { method, url, body };
    calls.push(call);
    const handler = handlers.find((candidate) => candidate.match(method, url));
    if (!handler) throw new Error(`sem handler para ${method} ${url}`);
    return handler.respond(call);
  }) as FetchLike;
  return { fetch: fetchMock, calls };
}

describe("keycloak", () => {
  test("endurece o realm, exige TOTP e reporta SMTP ausente", async () => {
    let requiredActions: string[] | null = null;
    let realmUpdate: Record<string, unknown> | null = null;
    const { fetch, calls } = router([
      {
        match: (method, url) => method === "POST" && url.endsWith("/realms/master/protocol/openid-connect/token"),
        respond: () => Response.json({ access_token: "admin-token" }),
      },
      {
        match: (method, url) => method === "GET" && url.endsWith("/admin/realms/master"),
        respond: () => Response.json({ realm: "master", registrationAllowed: true }),
      },
      {
        match: (method, url) => method === "PUT" && url.endsWith("/admin/realms/master"),
        respond: (call) => {
          realmUpdate = call.body as Record<string, unknown>;
          return new Response(null, { status: 204 });
        },
      },
      {
        match: (method, url) => method === "GET" && url.includes("/admin/realms/master/users?"),
        respond: () => Response.json([{ id: "u1", email: "josefernandotolentino@gmail.com", requiredActions: [] }]),
      },
      {
        match: (method, url) => method === "GET" && url.endsWith("/users/u1/credentials"),
        respond: () => Response.json([]),
      },
      {
        match: (method, url) => method === "PUT" && url.endsWith("/users/u1"),
        respond: (call) => {
          requiredActions = (call.body as { requiredActions?: string[] }).requiredActions ?? [];
          return new Response(null, { status: 204 });
        },
      },
    ]);

    const status = await ensureKeycloakSecurity(config, {
      allowedEmails: ["josefernandotolentino@gmail.com"],
      now: () => new Date("2026-11-03T12:00:00.000Z"),
    }, fetch);

    expect(status).toMatchObject({
      realm: "master",
      displayName: "auth.hoda5.com",
      registrationAllowed: false,
      bruteForceProtected: true,
      mfaRequired: true,
      smtpConfigured: false,
      checkedAt: "2026-11-03T12:00:00.000Z",
    });
    expect(status.passwordPolicy).toContain("length(12)");
    expect(realmUpdate).toMatchObject({
      displayName: "auth.hoda5.com",
      registrationAllowed: false,
      bruteForceProtected: true,
      failureFactor: 5,
      resetPasswordAllowed: true,
    });
    expect(requiredActions as string[] | null).toContain("CONFIGURE_TOTP");
    expect(calls.some((call) => call.method === "POST" && call.url.includes("protocol/openid-connect/token"))).toBe(true);
  });

  test("reconhece MFA já configurada e SMTP presente", async () => {
    const { fetch } = router([
      {
        match: (method, url) => method === "POST" && url.endsWith("/realms/master/protocol/openid-connect/token"),
        respond: () => Response.json({ access_token: "admin-token" }),
      },
      {
        match: (method, url) => method === "GET" && url.endsWith("/admin/realms/master"),
        respond: () => Response.json({
          realm: "master",
          smtpServer: {
            host: "smtp.gmail.com",
            port: "587",
            starttls: "true",
            ssl: "false",
            auth: "true",
            user: "josefernandotolentino@gmail.com",
            password: "**********",
            from: "josefernandotolentino@gmail.com",
          },
        }),
      },
      {
        match: (method, url) => method === "PUT" && url.endsWith("/admin/realms/master"),
        respond: () => new Response(null, { status: 204 }),
      },
      {
        match: (method, url) => method === "GET" && url.includes("/admin/realms/master/users?"),
        respond: () => Response.json([{ id: "u1", email: "josefernandotolentino@gmail.com", requiredActions: ["CONFIGURE_TOTP"] }]),
      },
      {
        match: (method, url) => method === "GET" && url.endsWith("/users/u1/credentials"),
        respond: () => Response.json([{ type: "otp" }]),
      },
      {
        match: (method, url) => method === "PUT" && url.endsWith("/users/u1"),
        respond: () => new Response(null, { status: 204 }),
      },
    ]);

    const status = await ensureKeycloakSecurity(config, { allowedEmails: ["josefernandotolentino@gmail.com"] }, fetch);
    expect(status.mfaRequired).toBe(true);
    expect(status.smtpConfigured).toBe(true);
  });

  test("cria a conta de serviço da automação com roles do realm-management", async () => {
    let created = false;
    let assignedRoles: unknown = null;
    const { fetch } = router([
      {
        match: (method, url) => method === "POST" && url.endsWith("/realms/master/protocol/openid-connect/token"),
        respond: () => Response.json({ access_token: "admin-token" }),
      },
      {
        match: (method, url) => method === "GET" && url.includes("/admin/realms/master/clients?clientId=knm-automation"),
        respond: () => Response.json(created ? [{ id: "a1", clientId: "knm-automation" }] : []),
      },
      {
        match: (method, url) => method === "POST" && url.endsWith("/admin/realms/master/clients"),
        respond: () => {
          created = true;
          return new Response(null, { status: 201 });
        },
      },
      {
        match: (method, url) => method === "GET" && url.endsWith("/clients/a1/service-account-user"),
        respond: () => Response.json({ id: "sa1", username: "service-account-knm-automation" }),
      },
      {
        match: (method, url) => method === "GET" && url.includes("/clients?clientId=realm-management"),
        respond: () => Response.json([{ id: "rm1" }]),
      },
      {
        match: (method, url) => method === "GET" && url.endsWith("/clients/rm1/roles"),
        respond: () => Response.json([
          { id: "r1", name: "manage-realm" },
          { id: "r2", name: "manage-clients" },
          { id: "r3", name: "manage-users" },
          { id: "r4", name: "view-users" },
          { id: "r5", name: "view-realm" },
        ]),
      },
      {
        match: (method, url) => method === "POST" && url.endsWith("/users/sa1/role-mappings/clients/rm1"),
        respond: (call) => {
          assignedRoles = call.body;
          return new Response(null, { status: 204 });
        },
      },
      {
        match: (method, url) => method === "GET" && url.endsWith("/clients/a1/client-secret"),
        respond: () => Response.json({ value: "automation-secret" }),
      },
    ]);

    const automation = await ensureAutomationClient(config, {}, fetch);
    expect(automation).toEqual({ clientId: "knm-automation", clientSecret: "automation-secret" });
    expect(assignedRoles).toEqual([
      { id: "r1", name: "manage-realm" },
      { id: "r2", name: "manage-clients" },
      { id: "r3", name: "manage-users" },
      { id: "r4", name: "view-users" },
    ]);
  });

  test("usa client credentials quando a conta de serviço está configurada", async () => {
    let tokenBody: URLSearchParams | null = null;
    const { fetch } = router([
      {
        match: (method, url) => method === "POST" && url.endsWith("/realms/master/protocol/openid-connect/token"),
        respond: (call) => {
          tokenBody = call.body as unknown as URLSearchParams;
          return Response.json({ access_token: "service-token" });
        },
      },
      {
        match: (method, url) => method === "GET" && url.endsWith("/admin/realms/master"),
        respond: () => Response.json({ realm: "master" }),
      },
      {
        match: (method, url) => method === "PUT" && url.endsWith("/admin/realms/master"),
        respond: () => new Response(null, { status: 204 }),
      },
      {
        match: (method, url) => method === "GET" && url.includes("/users?"),
        respond: () => Response.json([]),
      },
    ]);

    // O router só desserializa JSON; o formulário do token é enviado como URLSearchParams.
    const original = fetch;
    const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.body instanceof URLSearchParams) {
        tokenBody = init.body;
        return Response.json({ access_token: "service-token" });
      }
      return original(input, init);
    }) as FetchLike;
    await ensureKeycloakSecurity(
      { baseUrl: "https://auth.hoda5.com", realm: "master", clientId: "knm-automation", clientSecret: "automation-secret" },
      { allowedEmails: ["josefernandotolentino@gmail.com"] },
      wrapped,
    );
    const observed = tokenBody as URLSearchParams | null;
    expect(observed?.get("grant_type")).toBe("client_credentials");
    expect(observed?.get("client_id")).toBe("knm-automation");
  });

  test("cria o client OIDC do manager e devolve o segredo", async () => {
    let created = false;
    let clientUpdate: Record<string, unknown> | null = null;
    const { fetch } = router([
      {
        match: (method, url) => method === "POST" && url.endsWith("/realms/master/protocol/openid-connect/token"),
        respond: () => Response.json({ access_token: "admin-token" }),
      },
      {
        match: (method, url) => method === "GET" && url.includes("/admin/realms/master/clients?clientId="),
        respond: () => Response.json(created ? [{ id: "c1", clientId: "net-teintinu-manager" }] : []),
      },
      {
        match: (method, url) => method === "POST" && url.endsWith("/admin/realms/master/clients"),
        respond: () => {
          created = true;
          return new Response(null, { status: 201 });
        },
      },
      {
        match: (method, url) => method === "GET" && url.endsWith("/admin/realms/master/clients/c1"),
        respond: () => Response.json({ id: "c1", clientId: "net-teintinu-manager", publicClient: true }),
      },
      {
        match: (method, url) => method === "PUT" && url.endsWith("/admin/realms/master/clients/c1"),
        respond: (call) => {
          clientUpdate = call.body as Record<string, unknown>;
          return new Response(null, { status: 204 });
        },
      },
      {
        match: (method, url) => method === "GET" && url.endsWith("/clients/c1/client-secret"),
        respond: () => Response.json({ value: "oidc-client-secret" }),
      },
    ]);

    const client = await ensureManagerOidcClient(config, {
      clientId: "net-teintinu-manager",
      publicUrl: "https://net.teintinu.com",
    }, fetch);

    expect(client).toEqual({
      issuer: "https://auth.hoda5.com/realms/master",
      clientId: "net-teintinu-manager",
      clientSecret: "oidc-client-secret",
    });
    expect(clientUpdate).toBeNull();
  });

  test("atualiza client existente com redirect e PKCE", async () => {
    let clientUpdate: Record<string, unknown> | null = null;
    const { fetch } = router([
      {
        match: (method, url) => method === "POST" && url.endsWith("/realms/master/protocol/openid-connect/token"),
        respond: () => Response.json({ access_token: "admin-token" }),
      },
      {
        match: (method, url) => method === "GET" && url.includes("/admin/realms/master/clients?clientId="),
        respond: () => Response.json([{ id: "c1", clientId: "net-teintinu-manager" }]),
      },
      {
        match: (method, url) => method === "GET" && url.endsWith("/admin/realms/master/clients/c1"),
        respond: () => Response.json({ id: "c1", clientId: "net-teintinu-manager" }),
      },
      {
        match: (method, url) => method === "PUT" && url.endsWith("/admin/realms/master/clients/c1"),
        respond: (call) => {
          clientUpdate = call.body as Record<string, unknown>;
          return new Response(null, { status: 204 });
        },
      },
      {
        match: (method, url) => method === "GET" && url.endsWith("/clients/c1/client-secret"),
        respond: () => Response.json({ value: "oidc-client-secret" }),
      },
    ]);

    await ensureManagerOidcClient(config, {
      clientId: "net-teintinu-manager",
      publicUrl: "https://net.teintinu.com",
    }, fetch);

    expect(clientUpdate).toMatchObject({
      clientId: "net-teintinu-manager",
      publicClient: false,
      standardFlowEnabled: true,
      redirectUris: ["https://net.teintinu.com/auth/callback"],
      webOrigins: ["https://net.teintinu.com"],
    });
  });
});

describe("keycloakRealmDisplayName", () => {
  test("usa o endereço público do Keycloak como nome do autenticador", () => {
    expect(keycloakRealmDisplayName("https://auth.hoda5.com", {})).toBe("auth.hoda5.com");
    expect(keycloakRealmDisplayName("https://auth.hoda5.com/", {})).toBe("auth.hoda5.com");
  });

  test("aceita nome personalizado pela variável de ambiente", () => {
    expect(keycloakRealmDisplayName("https://auth.hoda5.com", {
      KUBE_NODE_MANAGER_KEYCLOAK_DISPLAY_NAME: "  auth.teintinu.com ",
    })).toBe("auth.teintinu.com");
  });

  test("cai para o texto do endereço quando a URL não é válida", () => {
    expect(keycloakRealmDisplayName("auth.hoda5.com/realms/master", {})).toBe("auth.hoda5.com");
  });
});

describe("keycloakSmtpIssues", () => {
  const ready = {
    host: "smtp.gmail.com",
    port: "587",
    starttls: "true",
    ssl: "false",
    auth: "true",
    user: "josefernandotolentino@gmail.com",
    password: "**********",
    from: "josefernandotolentino@gmail.com",
  };

  test("não aponta pendências quando o Gmail está pronto para autenticar", () => {
    expect(keycloakSmtpIssues(ready)).toEqual([]);
    expect(keycloakSmtpIssues({ ...ready, replyTo: "", envelopeFrom: "" })).toEqual([]);
  });

  test("aponta Authentication desligado, que impede o Gmail de enviar", () => {
    expect(keycloakSmtpIssues({ ...ready, auth: "false" })[0]).toContain("Authentication desligado");
    expect(keycloakSmtpIssues({ ...ready, auth: "false" })).toHaveLength(1);
  });

  test("aponta Reply to e Envelope from fora do remetente", () => {
    const issues = keycloakSmtpIssues({ ...ready, replyTo: "noreply@hoda5.com", envelopeFrom: "outro@hoda5.com" });
    expect(issues).toContain("Reply to deve ficar em branco");
    expect(issues).toContain("Envelope from deve ficar em branco");
  });

  test("aponta configuração vazia", () => {
    expect(keycloakSmtpIssues(undefined)).toContain("host SMTP não configurado");
    expect(keycloakSmtpIssues({})).toContain("porta deve ser 587");
  });
});

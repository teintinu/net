import { describe, expect, test } from "bun:test";
import {
  applySecurityHeaders,
  createOidcAuth,
  oidcConfigFromEnv,
  type FetchLike,
  type OidcConfig,
} from "../src/oidc.ts";

const nowMs = 1_700_000_000_000;
const config: OidcConfig = {
  issuer: "https://auth.hoda5.com/realms/master",
  clientId: "net-teintinu-manager",
  clientSecret: "client-secret",
  publicUrl: "https://net.teintinu.com",
  allowedEmails: ["josefernandotolentino@gmail.com"],
  sessionSecret: "session-secret",
  sessionTtlSeconds: 3600,
};

function cookieValue(response: Response, name: string): string | null {
  const cookies = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie") ?? ""];
  for (const entry of cookies) {
    for (const part of entry.split(/,(?=\s*[a-z0-9_-]+=)/i)) {
      const [pair] = part.trim().split(";");
      if (pair?.startsWith(`${name}=`)) return pair.slice(name.length + 1);
    }
  }
  return null;
}

describe("oidc", () => {
  test("only enables authentication with complete configuration", () => {
    expect(oidcConfigFromEnv({})).toBeNull();
    const parsed = oidcConfigFromEnv({
      KUBE_NODE_MANAGER_OIDC_ISSUER: "https://auth.hoda5.com/realms/master/",
      KUBE_NODE_MANAGER_OIDC_CLIENT_ID: "net-teintinu-manager",
      KUBE_NODE_MANAGER_OIDC_CLIENT_SECRET: "secret",
      KUBE_NODE_MANAGER_OIDC_PUBLIC_URL: "https://net.teintinu.com/",
      KUBE_NODE_MANAGER_OIDC_SESSION_SECRET: "session",
      KUBE_NODE_MANAGER_OIDC_ALLOWED_EMAILS: "JoseFernandoTolentino@gmail.com, outro@example.com",
    });
    expect(parsed).toMatchObject({
      issuer: "https://auth.hoda5.com/realms/master",
      publicUrl: "https://net.teintinu.com",
      allowedEmails: ["josefernandotolentino@gmail.com", "outro@example.com"],
    });
  });

  test("redireciona para o Keycloak com state e PKCE sem exigir sessão", async () => {
    const auth = createOidcAuth(config, { now: () => nowMs })!;
    const response = await auth.handle(new Request("https://net.teintinu.com/auth/login?next=/api/projects"));
    expect(response?.status).toBe(302);
    const location = new URL(response!.headers.get("location")!);
    expect(location.origin).toBe("https://auth.hoda5.com");
    expect(location.searchParams.get("client_id")).toBe("net-teintinu-manager");
    expect(location.searchParams.get("redirect_uri")).toBe("https://net.teintinu.com/auth/callback");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("state")).toBeTruthy();
    expect(response!.headers.get("set-cookie")).toContain("knm_oidc=");
    expect(response!.headers.get("set-cookie")).toContain("HttpOnly");
    expect(response!.headers.get("set-cookie")).toContain("Secure");
  });

  test("troca o código, valida o e-mail autorizado e cria a sessão", async () => {
    const fetchMock = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/protocol/openid-connect/token")) {
        return Response.json({ access_token: "token" });
      }
      if (url.endsWith("/protocol/openid-connect/userinfo")) {
        return Response.json({
          email: "josefernandotolentino@gmail.com",
          email_verified: true,
          name: "José Fernando",
        });
      }
      throw new Error(`URL inesperada: ${url}`);
    }) as FetchLike;
    const auth = createOidcAuth(config, { now: () => nowMs, fetch: fetchMock })!;
    const login = await auth.handle(new Request("https://net.teintinu.com/auth/login?next=/projetos"));
    const state = new URL(login!.headers.get("location")!).searchParams.get("state")!;
    const stateCookie = cookieValue(login!, "knm_oidc")!;

    const callback = await auth.handle(new Request(
      `https://net.teintinu.com/auth/callback?code=abc&state=${state}`,
      { headers: { cookie: `knm_oidc=${stateCookie}` } },
    ));
    expect(callback?.status).toBe(302);
    expect(callback!.headers.get("location")).toBe("/projetos");
    const sessionCookie = cookieValue(callback!, "knm_session")!;
    expect(sessionCookie).toBeTruthy();
    expect(callback!.headers.get("set-cookie")).toContain("Max-Age=0");

    const session = auth.session(new Request("https://net.teintinu.com/", {
      headers: { cookie: `knm_session=${sessionCookie}` },
    }));
    expect(session).toMatchObject({
      email: "josefernandotolentino@gmail.com",
      name: "José Fernando",
    });

    const tampered = auth.session(new Request("https://net.teintinu.com/", {
      headers: { cookie: `knm_session=${sessionCookie}x` },
    }));
    expect(tampered).toBeNull();
  });

  test("renova o login automaticamente quando o state expira", async () => {
    let clock = nowMs;
    const auth = createOidcAuth(config, { now: () => clock })!;
    const login = await auth.handle(new Request("https://net.teintinu.com/auth/login?next=/projetos"));
    const state = new URL(login!.headers.get("location")!).searchParams.get("state")!;
    const stateCookie = cookieValue(login!, "knm_oidc")!;
    expect(login!.headers.get("set-cookie")).toContain("Max-Age=1800");

    clock = nowMs + 31 * 60 * 1000;
    const expired = await auth.handle(new Request(
      `https://net.teintinu.com/auth/callback?code=abc&state=${state}`,
      { headers: { cookie: `knm_oidc=${stateCookie}` } },
    ));
    expect(expired?.status).toBe(302);
    const retry = new URL(expired!.headers.get("location")!, "https://net.teintinu.com");
    expect(retry.pathname).toBe("/auth/login");
    expect(retry.searchParams.get("next")).toBe("/projetos");
    expect(retry.searchParams.get("attempt")).toBe("1");

    const retryLogin = await auth.handle(new Request(retry.toString()));
    const retryState = new URL(retryLogin!.headers.get("location")!).searchParams.get("state")!;
    const retryCookie = cookieValue(retryLogin!, "knm_oidc")!;
    clock = nowMs + 62 * 60 * 1000;
    const failed = await auth.handle(new Request(
      `https://net.teintinu.com/auth/callback?code=abc&state=${retryState}`,
      { headers: { cookie: `knm_oidc=${retryCookie}` } },
    ));
    expect(failed?.status).toBe(400);
    const page = await failed!.text();
    expect(page).toContain("Não foi possível concluir o login");
    expect(page).toContain("Entrar novamente");
    expect(page).toContain("/auth/login?next=%2Fprojetos");
  });

  test("renova o login quando outra aba trocou o state", async () => {
    const auth = createOidcAuth(config, { now: () => nowMs })!;
    const first = await auth.handle(new Request("https://net.teintinu.com/auth/login"));
    const firstState = new URL(first!.headers.get("location")!).searchParams.get("state")!;
    const second = await auth.handle(new Request("https://net.teintinu.com/auth/login"));
    const secondCookie = cookieValue(second!, "knm_oidc")!;

    const response = await auth.handle(new Request(
      `https://net.teintinu.com/auth/callback?code=abc&state=${firstState}`,
      { headers: { cookie: `knm_oidc=${secondCookie}` } },
    ));
    expect(response?.status).toBe(302);
    expect(new URL(response!.headers.get("location")!, "https://net.teintinu.com").searchParams.get("attempt"))
      .toBe("1");
  });

  test("explica quando o navegador não devolve o cookie de login", async () => {
    const auth = createOidcAuth(config, { now: () => nowMs })!;
    const login = await auth.handle(new Request("https://net.teintinu.com/auth/login"));
    const state = new URL(login!.headers.get("location")!).searchParams.get("state")!;
    const response = await auth.handle(new Request(
      `https://net.teintinu.com/auth/callback?code=abc&state=${state}`,
    ));
    expect(response?.status).toBe(400);
    const page = await response!.text();
    expect(page).toContain("cookie de login");
    expect(page).toContain("/auth/login?next=%2F");
  });

  test("recusa conta fora da lista permitida", async () => {
    const fetchMock = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/protocol/openid-connect/token")) return Response.json({ access_token: "token" });
      return Response.json({ email: "intruso@example.com", email_verified: true });
    }) as FetchLike;
    const auth = createOidcAuth(config, { now: () => nowMs, fetch: fetchMock })!;
    const login = await auth.handle(new Request("https://net.teintinu.com/auth/login"));
    const state = new URL(login!.headers.get("location")!).searchParams.get("state")!;
    const stateCookie = cookieValue(login!, "knm_oidc")!;
    const callback = await auth.handle(new Request(
      `https://net.teintinu.com/auth/callback?code=abc&state=${state}`,
      { headers: { cookie: `knm_oidc=${stateCookie}` } },
    ));
    expect(callback?.status).toBe(403);
    expect(await callback!.text()).toContain("não tem acesso");
    expect(cookieValue(callback!, "knm_session")).toBeNull();
  });

  test("expõe a sessão atual e adiciona headers de segurança", async () => {
    const auth = createOidcAuth(config, { now: () => nowMs })!;
    const anonymous = await auth.handle(new Request("https://net.teintinu.com/api/auth/session"));
    expect(anonymous?.status).toBe(200);
    expect(await anonymous!.json()).toMatchObject({ authentication: "keycloak", email: null });

    const secured = applySecurityHeaders(new Response("ok"), { https: true });
    expect(secured.headers.get("x-frame-options")).toBe("DENY");
    expect(secured.headers.get("x-content-type-options")).toBe("nosniff");
    expect(secured.headers.get("strict-transport-security")).toContain("max-age=31536000");
    const insecure = applySecurityHeaders(new Response("ok"), { https: false });
    expect(insecure.headers.get("strict-transport-security")).toBeNull();
  });
});


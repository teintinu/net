import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { detectRuntimeContext } from "./runtime-context.ts";

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  publicUrl: string;
  allowedEmails: string[];
  sessionSecret: string;
  sessionTtlSeconds: number;
}

export interface OidcSession {
  email: string;
  name: string;
  expiresAt: number;
}

export type FetchLike = typeof fetch;

export interface OidcDependencies {
  fetch?: FetchLike;
  now?: () => number;
}

export interface OidcAuth {
  config: OidcConfig;
  handle(request: Request): Promise<Response | null>;
  session(request: Request): OidcSession | null;
  loginUrl(next?: string): string;
}

const sessionCookie = "knm_session";
const stateCookie = "knm_oidc";
// Alinhado ao loginTimeout padrão do Keycloak (30 min): o primeiro acesso passa
// pela configuração do TOTP e pode consumir mais que os 10 min anteriores.
const stateTtlSeconds = 30 * 60;
const defaultSessionTtlSeconds = 12 * 60 * 60;

interface StatePayload {
  state: string;
  verifier: string;
  next: string;
  expiresAt: number;
  /** Já renovamos o state uma vez automaticamente para este login. */
  attempt: boolean;
}

export function oidcConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): OidcConfig | null {
  const issuer = env.KUBE_NODE_MANAGER_OIDC_ISSUER?.trim().replace(/\/+$/, "");
  const clientId = env.KUBE_NODE_MANAGER_OIDC_CLIENT_ID?.trim();
  const clientSecret = env.KUBE_NODE_MANAGER_OIDC_CLIENT_SECRET?.trim();
  const publicUrl = env.KUBE_NODE_MANAGER_OIDC_PUBLIC_URL?.trim().replace(/\/+$/, "");
  const sessionSecret = env.KUBE_NODE_MANAGER_OIDC_SESSION_SECRET?.trim();
  const allowedEmails = (env.KUBE_NODE_MANAGER_OIDC_ALLOWED_EMAILS ?? "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  if (!issuer || !clientId || !clientSecret || !publicUrl || !sessionSecret || allowedEmails.length === 0) {
    return null;
  }
  return {
    issuer,
    clientId,
    clientSecret,
    publicUrl,
    allowedEmails,
    sessionSecret,
    sessionTtlSeconds: defaultSessionTtlSeconds,
  };
}

export function createOidcAuth(
  config: OidcConfig | null,
  dependencies: OidcDependencies = {},
): OidcAuth | null {
  if (!config) return null;
  const fetchImpl = dependencies.fetch ?? fetch;
  const now = dependencies.now ?? (() => Date.now());
  const secureCookie = config.publicUrl.startsWith("https://");
  const loginPath = "/auth/login";
  const callbackPath = "/auth/callback";

  const redirect = (location: string, headers: Record<string, string> = {}) =>
    new Response(null, { status: 302, headers: { Location: location, ...headers } });

  const html = (status: number, message: string) =>
    new Response(message, {
      status,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });

  const readSession = (request: Request): OidcSession | null => {
    const value = readCookie(request.headers.get("cookie"), sessionCookie);
    if (!value) return null;
    const session = verifySigned<OidcSession>(value, config.sessionSecret);
    if (!session || session.expiresAt <= now()) return null;
    return session;
  };

  const loginUrl = (next = "/"): string =>
    `${loginPath}?next=${encodeURIComponent(safeNext(next))}`;

  return {
    config,
    loginUrl,
    session: readSession,
    async handle(request: Request): Promise<Response | null> {
      const url = new URL(request.url);
      if (url.pathname === "/api/auth/session") {
        const session = readSession(request);
        return Response.json({
          authentication: "keycloak",
          email: session?.email ?? null,
          name: session?.name ?? null,
          runtime: detectRuntimeContext(),
        });
      }
      if (url.pathname === loginPath && request.method === "GET") {
        const state = randomBytes(24).toString("hex");
        const verifier = randomBytes(32).toString("base64url");
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        const next = safeNext(url.searchParams.get("next") ?? "/");
        const payload = signValue(
          {
            state,
            verifier,
            next,
            expiresAt: now() / 1000 + stateTtlSeconds,
            attempt: url.searchParams.get("attempt") === "1",
          } satisfies StatePayload,
          config.sessionSecret,
        );
        const authorization = `${config.issuer}/protocol/openid-connect/auth?${new URLSearchParams({
          response_type: "code",
          client_id: config.clientId,
          redirect_uri: `${config.publicUrl}${callbackPath}`,
          scope: "openid email profile",
          state,
          code_challenge: challenge,
          code_challenge_method: "S256",
        }).toString()}`;
        return redirect(authorization, {
          "Set-Cookie": cookie(stateCookie, payload, { secure: secureCookie, maxAge: stateTtlSeconds }),
        });
      }
      if (url.pathname === callbackPath && request.method === "GET") {
        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        const rawState = readCookie(request.headers.get("cookie"), stateCookie);
        const statePayload = rawState
          ? verifySigned<StatePayload>(rawState, config.sessionSecret)
          : null;
        const expired = Boolean(
          statePayload && statePayload.state === state && statePayload.expiresAt <= now() / 1000,
        );
        if (!code || !state || !statePayload || statePayload.state !== state || expired) {
          const next = safeNext(statePayload?.next ?? "/");
          const reason = expired || (statePayload && statePayload.state === state)
            ? "O tempo para concluir o login terminou."
            : statePayload
              ? "Outro acesso iniciou um login neste navegador."
              : "O navegador não enviou o cookie de login.";
          console.warn(`Login OIDC recusado: ${reason}`);
          if (code && statePayload && !statePayload.attempt) {
            // Renova o state uma vez sem pedir nada ao usuário: a sessão do
            // Keycloak já está aberta e o próximo login conclui direto.
            return redirect(`${loginPath}?${new URLSearchParams({ next, attempt: "1" })}`);
          }
          return loginFailurePage(reason, next);
        }
        const tokenResponse = await fetchImpl(`${config.issuer}/protocol/openid-connect/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            redirect_uri: `${config.publicUrl}${callbackPath}`,
            client_id: config.clientId,
            client_secret: config.clientSecret,
            code_verifier: statePayload.verifier,
          }),
        }).catch(() => null);
        if (!tokenResponse?.ok) {
          return html(502, "O Keycloak não confirmou o login. Tente novamente em /auth/login.");
        }
        const tokens = await tokenResponse.json().catch(() => null) as { access_token?: string } | null;
        if (!tokens?.access_token) {
          return html(502, "O Keycloak não devolveu um token de acesso. Tente novamente.");
        }
        const userInfoResponse = await fetchImpl(`${config.issuer}/protocol/openid-connect/userinfo`, {
          headers: { Authorization: `Bearer ${tokens.access_token}` },
        }).catch(() => null);
        if (!userInfoResponse?.ok) {
          return html(502, "Não foi possível ler o perfil no Keycloak. Tente novamente.");
        }
        const profile = await userInfoResponse.json().catch(() => null) as {
          email?: string;
          email_verified?: boolean;
          name?: string;
          preferred_username?: string;
        } | null;
        const email = profile?.email?.trim().toLowerCase();
        if (!email || !config.allowedEmails.includes(email)) {
          return html(
            403,
            "Esta conta não tem acesso ao gerenciador. Use a conta autorizada e tente novamente.",
          );
        }
        if (profile?.email_verified === false) {
          return html(403, "A conta precisa ter o e-mail verificado no Keycloak.");
        }
        const session: OidcSession = {
          email,
          name: profile?.name ?? profile?.preferred_username ?? email,
          expiresAt: now() + config.sessionTtlSeconds * 1000,
        };
        const headers = new Headers({ Location: safeNext(statePayload.next) });
        headers.append("Set-Cookie", cookie(sessionCookie, signValue(session, config.sessionSecret), {
          secure: secureCookie,
          maxAge: config.sessionTtlSeconds,
        }));
        headers.append("Set-Cookie", `${stateCookie}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureCookie ? "; Secure" : ""}`);
        return new Response(null, { status: 302, headers });
      }
      if (url.pathname === "/auth/logout" && request.method === "GET") {
        const endSession = `${config.issuer}/protocol/openid-connect/logout?${new URLSearchParams({
          client_id: config.clientId,
          post_logout_redirect_uri: `${config.publicUrl}${loginPath}`,
        }).toString()}`;
        return redirect(endSession, {
          "Set-Cookie": `${sessionCookie}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureCookie ? "; Secure" : ""}`,
        });
      }
      return null;
    },
  };
}

function signValue(value: unknown, secret: string): string {
  const payload = Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

function verifySigned<T>(value: string, secret: string): T | null {
  const [payload, signature] = value.split(".");
  if (!payload || !signature) return null;
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  const left = Buffer.from(signature);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

function cookie(
  name: string,
  value: string,
  options: { secure: boolean; maxAge: number },
): string {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${options.maxAge}${options.secure ? "; Secure" : ""}`;
}

function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim();
    }
  }
  return null;
}

function safeNext(value: string): string {
  if (!value.startsWith("/") || value.startsWith("//")) return "/";
  return value;
}

function escapeHtml(value: string): string {
  const entities: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  };
  return value.replace(/[&<>"']/g, (char) => entities[char] ?? char);
}

function loginFailurePage(reason: string, next: string): Response {
  const retryHref = `/auth/login?${new URLSearchParams({ next: safeNext(next) })}`;
  const body = `<!doctype html>
<html lang="pt-BR">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Entrar novamente · nodecraft</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #020617; color: #e2e8f0; font: 16px/1.55 system-ui, sans-serif; }
      main { max-width: 34rem; margin: 1.5rem; padding: 2rem; border: 1px solid #1e293b; border-radius: 1rem; background: #0f172a; }
      h1 { margin: 0 0 0.9rem; font-size: 1.3rem; }
      p { margin: 0 0 1rem; color: #94a3b8; }
      a { display: inline-block; margin-top: 0.4rem; padding: 0.7rem 1.2rem; border-radius: 0.75rem; background: #34d399; color: #020617; font-weight: 600; text-decoration: none; }
    </style>
  </head>
  <body>
    <main>
      <h1>Não foi possível concluir o login</h1>
      <p>${escapeHtml(reason)}</p>
      <p>Clique em “Entrar novamente”: sua conta já está autenticada no Keycloak e o acesso é imediato. Se o aviso se repetir, libere cookies para este site — bloqueadores de conteúdo e janelas privadas podem descartá-los.</p>
      <a href="${escapeHtml(retryHref)}">Entrar novamente</a>
    </main>
  </body>
</html>`;
  return new Response(body, {
    status: 400,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

/** Headers de segurança comuns a todas as respostas do app. */
export function applySecurityHeaders(
  response: Response,
  options: { https: boolean },
): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (options.https) {
    headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  return new Response(response.body, { status: response.status, headers });
}

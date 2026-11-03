import type { FetchLike } from "./oidc.ts";

export interface KeycloakAdminConfig {
  /** Ex.: https://auth.hoda5.com */
  baseUrl: string;
  /** Realm que contém o usuário administrador e os clients. */
  realm: string;
  /** Credencial humana (usada só até a conta de serviço existir). */
  username?: string;
  password?: string;
  /** Conta de serviço da automação (não depende de MFA). */
  clientId?: string;
  clientSecret?: string;
}

export interface KeycloakAutomationClient {
  clientId: string;
  clientSecret: string;
}

export interface KeycloakSecurityStatus {
  realm: string;
  /** Nome exibido no app autenticador junto ao código TOTP. */
  displayName?: string;
  /** Pendências do SMTP, em português, para a tela "Como resolver". */
  smtpIssues?: string[];
  registrationAllowed: boolean;
  bruteForceProtected: boolean;
  passwordPolicy: string | null;
  mfaRequired: boolean;
  smtpConfigured: boolean;
  checkedAt: string;
}

export interface ManagerOidcClient {
  issuer: string;
  clientId: string;
  clientSecret: string;
}

export class KeycloakError extends Error {
  code: string;
  recovery: string;
  status: number;

  constructor(code: string, message: string, recovery: string, status = 502) {
    super(message);
    this.name = "KeycloakError";
    this.code = code;
    this.recovery = recovery;
    this.status = status;
  }
}

export const defaultManagerAllowedEmails = ["josefernandotolentino@gmail.com"];
const requiredPasswordPolicy = "length(12) and digits(1) and lowerCase(1) and upperCase(1) and specialChars(1)";

/**
 * Nome que o aplicativo autenticador mostra junto ao código. O Keycloak usa o
 * display name do realm como issuer do TOTP; o realm master nasce como
 * "Keycloak", então espelhamos o endereço público.
 */
export function keycloakRealmDisplayName(
  baseUrl: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const override = env.KUBE_NODE_MANAGER_KEYCLOAK_DISPLAY_NAME?.trim();
  if (override) return override;
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return baseUrl.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  }
}

interface KeycloakRealm {
  realm?: string;
  displayName?: string;
  registrationAllowed?: boolean;
  resetPasswordAllowed?: boolean;
  bruteForceProtected?: boolean;
  permanentLockout?: boolean;
  maxFailureWaitSeconds?: number;
  minimumQuickLoginWaitSeconds?: number;
  waitIncrementSeconds?: number;
  quickLoginCheckMilliSeconds?: number;
  maxDeltaTimeSeconds?: number;
  failureFactor?: number;
  passwordPolicy?: string;
  smtpServer?: Record<string, string>;
}

interface KeycloakUser {
  id: string;
  username?: string;
  email?: string;
  enabled?: boolean;
  requiredActions?: string[];
}

export async function fetchKeycloakAdminToken(
  config: KeycloakAdminConfig,
  fetchImpl: FetchLike = fetch,
): Promise<string> {
  const form = config.clientId && config.clientSecret
    ? new URLSearchParams({
      grant_type: "client_credentials",
      client_id: config.clientId,
      client_secret: config.clientSecret,
    })
    : config.username && config.password
      ? new URLSearchParams({
        grant_type: "password",
        client_id: "admin-cli",
        username: config.username,
        password: config.password,
      })
      : null;
  if (!form) {
    throw new KeycloakError(
      "KEYCLOAK_CREDENTIALS_MISSING",
      "O app não tem credencial para acessar a API administrativa do Keycloak.",
      "Abra a preparação do projeto auth para gerar a credencial de automação.",
      409,
    );
  }
  const response = await fetchImpl(`${config.baseUrl}/realms/${config.realm}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  }).catch(() => null);
  if (!response?.ok) {
    throw new KeycloakError(
      "KEYCLOAK_LOGIN_FAILED",
      "Não foi possível autenticar no Keycloak com a conta administrativa.",
      "Confira a senha guardada em Acesso ao Keycloak e se o auth.hoda5.com responde.",
      502,
    );
  }
  const body = await response.json().catch(() => null) as { access_token?: string } | null;
  if (!body?.access_token) {
    throw new KeycloakError(
      "KEYCLOAK_LOGIN_FAILED",
      "O Keycloak não devolveu o token administrativo.",
      "Tente novamente; se persistir, confira os logs do Keycloak.",
      502,
    );
  }
  return body.access_token;
}

export async function ensureKeycloakSecurity(
  config: KeycloakAdminConfig,
  options: { allowedEmails?: string[]; now?: () => Date } = {},
  fetchImpl: FetchLike = fetch,
): Promise<KeycloakSecurityStatus> {
  const now = options.now ?? (() => new Date());
  const allowedEmails = (options.allowedEmails ?? defaultManagerAllowedEmails)
    .map((email) => email.toLowerCase());
  const token = await fetchKeycloakAdminToken(config, fetchImpl);
  const realm = await request<KeycloakRealm>(config, token, `/admin/realms/${config.realm}`, {}, fetchImpl);

  // Não reenvia smtpServer: a API pode devolver a senha mascarada e o PUT
  // sobrescreveria a credencial SMTP real.
  const { smtpServer: _smtpServer, ...realmWithoutSmtp } = realm;
  const hardened: KeycloakRealm = {
    ...realmWithoutSmtp,
    displayName: keycloakRealmDisplayName(config.baseUrl),
    registrationAllowed: false,
    resetPasswordAllowed: true,
    bruteForceProtected: true,
    permanentLockout: false,
    maxFailureWaitSeconds: 900,
    minimumQuickLoginWaitSeconds: 60,
    waitIncrementSeconds: 60,
    quickLoginCheckMilliSeconds: 1000,
    maxDeltaTimeSeconds: 43_200,
    failureFactor: 5,
    passwordPolicy: requiredPasswordPolicy,
  };
  await request(config, token, `/admin/realms/${config.realm}`, {
    method: "PUT",
    body: JSON.stringify(hardened),
  }, fetchImpl);

  let mfaRequired = true;
  for (const email of allowedEmails) {
    const users = await request<KeycloakUser[]>(
      config,
      token,
      `/admin/realms/${config.realm}/users?email=${encodeURIComponent(email)}&exact=true&max=5`,
      {},
      fetchImpl,
    );
    const user = users[0];
    if (!user) {
      mfaRequired = false;
      continue;
    }
    const credentials = await request<Array<{ type?: string }>>(
      config,
      token,
      `/admin/realms/${config.realm}/users/${user.id}/credentials`,
      {},
      fetchImpl,
    );
    const hasOtp = credentials.some((credential) => credential.type === "otp");
    const actions = new Set(user.requiredActions ?? []);
    if (!hasOtp) actions.add("CONFIGURE_TOTP");
    if (!hasOtp) {
      await request(config, token, `/admin/realms/${config.realm}/users/${user.id}`, {
        method: "PUT",
        body: JSON.stringify({ ...user, requiredActions: [...actions] }),
      }, fetchImpl);
    } else if (actions.has("CONFIGURE_TOTP")) {
      actions.delete("CONFIGURE_TOTP");
      await request(config, token, `/admin/realms/${config.realm}/users/${user.id}`, {
        method: "PUT",
        body: JSON.stringify({ ...user, requiredActions: [...actions] }),
      }, fetchImpl);
    }
    mfaRequired = mfaRequired && (hasOtp || actions.has("CONFIGURE_TOTP"));
  }

  const smtpServer = (realm.smtpServer ?? {}) as Record<string, string>;
  const smtpIssues = keycloakSmtpIssues(smtpServer);
  return {
    realm: config.realm,
    displayName: hardened.displayName ?? keycloakRealmDisplayName(config.baseUrl),
    registrationAllowed: false,
    bruteForceProtected: true,
    passwordPolicy: requiredPasswordPolicy,
    mfaRequired,
    smtpConfigured: smtpIssues.length === 0,
    smtpIssues,
    checkedAt: now().toISOString(),
  };
}

/**
 * O que ainda falta no SMTP do realm. Só considera pronto quando o Keycloak
 * realmente consegue autenticar e enviar: Gmail exige AUTH em 587/StartTLS e
 * recusa remetente diferente do usuário.
 */
export function keycloakSmtpIssues(
  smtpServer: Record<string, string> | undefined,
): string[] {
  const smtp = smtpServer ?? {};
  const from = (smtp.from ?? "").trim().toLowerCase();
  const sameAsFrom = (value: string | undefined) =>
    !value?.trim() || value.trim().toLowerCase() === from;
  const issues: string[] = [];
  if (!smtp.host?.trim()) issues.push("host SMTP não configurado");
  if ((smtp.port ?? "").trim() !== "587") issues.push("porta deve ser 587");
  if ((smtp.starttls ?? "").trim() !== "true") issues.push("Enable StartTLS desmarcado");
  if ((smtp.ssl ?? "").trim() === "true") issues.push("Enable SSL deve ficar desmarcado");
  if ((smtp.auth ?? "").trim() !== "true") issues.push("Authentication desligado (ligue a chave e informe usuário e senha de app)");
  if (!(smtp.user ?? "").trim()) issues.push("username vazio");
  if (!(smtp.password ?? "").trim()) issues.push("senha de app vazia");
  if (!from) issues.push("From vazio");
  if (!sameAsFrom(smtp.replyTo)) issues.push("Reply to deve ficar em branco");
  if (!sameAsFrom(smtp.envelopeFrom)) issues.push("Envelope from deve ficar em branco");
  return issues;
}

export async function ensureAutomationClient(
  config: KeycloakAdminConfig,
  options: { clientId?: string } = {},
  fetchImpl: FetchLike = fetch,
): Promise<KeycloakAutomationClient> {
  const clientId = options.clientId ?? "knm-automation";
  const token = await fetchKeycloakAdminToken(config, fetchImpl);
  const clients = await request<Array<{ id: string }>>(
    config,
    token,
    `/admin/realms/${config.realm}/clients?clientId=${encodeURIComponent(clientId)}`,
    {},
    fetchImpl,
  );
  const representation = {
    clientId,
    name: "Automação do kube-node-manager",
    enabled: true,
    protocol: "openid-connect",
    publicClient: false,
    clientAuthenticatorType: "client-secret",
    standardFlowEnabled: false,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: true,
  };
  let id = clients[0]?.id;
  if (!id) {
    await request(config, token, `/admin/realms/${config.realm}/clients`, {
      method: "POST",
      body: JSON.stringify(representation),
    }, fetchImpl);
    const created = await request<Array<{ id: string }>>(
      config,
      token,
      `/admin/realms/${config.realm}/clients?clientId=${encodeURIComponent(clientId)}`,
      {},
      fetchImpl,
    );
    id = created[0]?.id;
  } else {
    const existing = await request<Record<string, unknown>>(
      config,
      token,
      `/admin/realms/${config.realm}/clients/${id}`,
      {},
      fetchImpl,
    );
    await request(config, token, `/admin/realms/${config.realm}/clients/${id}`, {
      method: "PUT",
      body: JSON.stringify({ ...existing, ...representation }),
    }, fetchImpl);
  }
  if (!id) {
    throw new KeycloakError(
      "KEYCLOAK_AUTOMATION_FAILED",
      "O client de automação não foi criado no Keycloak.",
      "Tente novamente; confira os clients no realm master.",
      502,
    );
  }
  const serviceAccount = await request<{ id?: string }>(
    config,
    token,
    `/admin/realms/${config.realm}/clients/${id}/service-account-user`,
    {},
    fetchImpl,
  );
  if (!serviceAccount.id) {
    throw new KeycloakError(
      "KEYCLOAK_AUTOMATION_FAILED",
      "O client de automação não tem conta de serviço.",
      "Ative Service accounts enabled no client knm-automation.",
      502,
    );
  }
  // No realm master o client de roles se chama master-realm; nos demais, realm-management.
  let realmManagement = await request<Array<{ id: string }>>(
    config,
    token,
    `/admin/realms/${config.realm}/clients?clientId=realm-management`,
    {},
    fetchImpl,
  );
  if (realmManagement.length === 0) {
    realmManagement = await request<Array<{ id: string }>>(
      config,
      token,
      `/admin/realms/${config.realm}/clients?clientId=master-realm`,
      {},
      fetchImpl,
    );
  }
  const realmManagementId = realmManagement[0]?.id;
  if (!realmManagementId) {
    throw new KeycloakError(
      "KEYCLOAK_AUTOMATION_FAILED",
      "O client realm-management não foi encontrado.",
      "Confirme que o realm master está íntegro no Keycloak.",
      502,
    );
  }
  const roles = await request<Array<{ id: string; name: string }>>(
    config,
    token,
    `/admin/realms/${config.realm}/clients/${realmManagementId}/roles`,
    {},
    fetchImpl,
  );
  const wanted = roles.filter((role) =>
    ["manage-realm", "manage-clients", "manage-users", "view-users"].includes(role.name));
  await request(config, token, `/admin/realms/${config.realm}/users/${serviceAccount.id}/role-mappings/clients/${realmManagementId}`, {
    method: "POST",
    body: JSON.stringify(wanted),
  }, fetchImpl);
  const secret = await request<{ value?: string }>(
    config,
    token,
    `/admin/realms/${config.realm}/clients/${id}/client-secret`,
    {},
    fetchImpl,
  );
  if (!secret.value) {
    throw new KeycloakError(
      "KEYCLOAK_AUTOMATION_FAILED",
      "O Keycloak não devolveu o segredo do client de automação.",
      "Confira se o client knm-automation é confidencial.",
      502,
    );
  }
  return { clientId, clientSecret: secret.value };
}

export async function ensureManagerOidcClient(
  config: KeycloakAdminConfig,
  options: { clientId: string; publicUrl: string },
  fetchImpl: FetchLike = fetch,
): Promise<ManagerOidcClient> {
  const token = await fetchKeycloakAdminToken(config, fetchImpl);
  const redirectUri = `${options.publicUrl.replace(/\/+$/, "")}/auth/callback`;
  const webOrigin = options.publicUrl.replace(/\/+$/, "");
  const clients = await request<Array<{ id: string; clientId?: string }>>(
    config,
    token,
    `/admin/realms/${config.realm}/clients?clientId=${encodeURIComponent(options.clientId)}`,
    {},
    fetchImpl,
  );
  const representation = {
    clientId: options.clientId,
    name: "Gerenciador net.teintinu.com",
    enabled: true,
    protocol: "openid-connect",
    publicClient: false,
    clientAuthenticatorType: "client-secret",
    standardFlowEnabled: true,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: false,
    redirectUris: [redirectUri],
    webOrigins: [webOrigin],
    attributes: {
      "pkce.code.challenge.method": "S256",
      "post.logout.redirect.uris": `${webOrigin}/*`,
    },
  };
  let clientId = clients[0]?.id;
  if (!clientId) {
    await request(config, token, `/admin/realms/${config.realm}/clients`, {
      method: "POST",
      body: JSON.stringify(representation),
    }, fetchImpl);
    const created = await request<Array<{ id: string }>>(
      config,
      token,
      `/admin/realms/${config.realm}/clients?clientId=${encodeURIComponent(options.clientId)}`,
      {},
      fetchImpl,
    );
    clientId = created[0]?.id;
  } else {
    const existing = await request<Record<string, unknown>>(
      config,
      token,
      `/admin/realms/${config.realm}/clients/${clientId}`,
      {},
      fetchImpl,
    );
    await request(config, token, `/admin/realms/${config.realm}/clients/${clientId}`, {
      method: "PUT",
      body: JSON.stringify({ ...existing, ...representation }),
    }, fetchImpl);
  }
  if (!clientId) {
    throw new KeycloakError(
      "KEYCLOAK_CLIENT_FAILED",
      "O client OIDC do gerenciador não foi encontrado depois da criação.",
      "Repita a publicação do projeto net e confira o client net-teintinu-manager no Keycloak.",
      502,
    );
  }
  const secret = await request<{ value?: string }>(
    config,
    token,
    `/admin/realms/${config.realm}/clients/${clientId}/client-secret`,
    {},
    fetchImpl,
  );
  if (!secret.value) {
    throw new KeycloakError(
      "KEYCLOAK_CLIENT_SECRET_FAILED",
      "O Keycloak não devolveu o segredo do client OIDC.",
      "Confira se o client net-teintinu-manager é confidencial no Keycloak.",
      502,
    );
  }
  return {
    issuer: `${config.baseUrl.replace(/\/+$/, "")}/realms/${config.realm}`,
    clientId: options.clientId,
    clientSecret: secret.value,
  };
}

async function request<T>(
  config: KeycloakAdminConfig,
  token: string,
  path: string,
  init: { method?: string; body?: string },
  fetchImpl: FetchLike,
): Promise<T> {
  const response = await fetchImpl(`${config.baseUrl}${path}`, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: init.body,
  }).catch(() => null);
  if (!response?.ok) {
    throw new KeycloakError(
      "KEYCLOAK_REQUEST_FAILED",
      `O Keycloak recusou a operação ${init.method ?? "GET"} ${path} (HTTP ${response?.status ?? "sem resposta"}).`,
      "Confira a conta administrativa e os logs do Keycloak. Nenhuma alteração de DNS foi feita.",
      response?.status === 401 ? 401 : 502,
    );
  }
  if (response.status === 204 || response.headers.get("content-length") === "0") {
    return undefined as T;
  }
  return await response.json().catch(() => undefined) as T;
}

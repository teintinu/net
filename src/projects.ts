export type ProjectKind = "identity" | "cluster-manager" | "application";
export type ProjectStatus = "not-prepared" | "preparing" | "ready" | "failed";
export type ProjectAuthMode = "none" | "optional" | "required";

/** Dados editáveis de um projeto no catálogo. */
export interface ProjectInput {
  id: string;
  hostname: string;
  name: string;
  description: string;
  /** Repositório Git de onde o app lê o projeto e o manifesto de deploy. */
  repoUrl: string;
  /** URLs públicas do serviço, separadas por ";" no cadastro; a primeira é a principal. */
  urls: string[];
  /** Branch que publica: o merge nela dispara o deploy. */
  branch: string;
  /** Caminho do YAML aplicado no cluster, relativo à raiz do repositório. */
  manifestPath: string;
  authMode: ProjectAuthMode;
  port: number;
  healthPath: string;
  /** Zona DNS gerenciada pelo app; null quando o DNS é externo. */
  zone: string | null;
}

export interface ManagedProject extends ProjectInput {
  kind: ProjectKind;
  status: ProjectStatus;
  createdAt: string;
  updatedAt: string;
}

export const defaultBranch = "production";
export const defaultManifestPath = "deploy/kubernetes.yaml";
export const managedZones = ["hoda5.com", "teintinu.com"] as const;
/**
 * Contrato obrigatório de todo projeto publicado: liveness em `/health` e
 * readiness em `/ready`. As duas rotas são verificadas depois de cada deploy.
 */
export const healthCheckPath = "/health";
export const readinessCheckPath = "/ready";

export const initialProjects: ReadonlyArray<
  Omit<ManagedProject, "status" | "createdAt" | "updatedAt">
> = [
  {
    id: "auth",
    hostname: "auth.hoda5.com",
    name: "Autenticação central",
    kind: "identity",
    description: "Keycloak para autenticação compartilhada entre os projetos.",
    repoUrl: "",
    urls: [],
    branch: defaultBranch,
    manifestPath: "",
    authMode: "required",
    port: 8080,
    healthPath: healthCheckPath,
    zone: "hoda5.com",
  },
  {
    id: "net",
    hostname: "net.teintinu.com",
    name: "Gerenciador do cluster",
    kind: "cluster-manager",
    description: "Gerenciador Kubernetes e DNS autoritativo com login obrigatório e controle administrativo.",
    repoUrl: "",
    urls: [],
    branch: defaultBranch,
    manifestPath: "",
    authMode: "required",
    port: 17777,
    healthPath: healthCheckPath,
    zone: "teintinu.com",
  },
];

/**
 * O card de projetos resume a implantação: só é "Pronto" quando a publicação
 * foi confirmada (certificado + HTTPS + DNS). O wizard segue mostrando os
 * passos finos, inclusive os que ainda faltam.
 */
export function projectStatusFromPublicationState(
  state: string | null | undefined,
): ProjectStatus {
  if (!state) return "not-prepared";
  if (state === "published") return "ready";
  if (state === "failed") return "failed";
  return "preparing";
}

const idPattern = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const hostnamePattern =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))+$/;
const branchPattern = /^(?!-)(?!.*\.\.)[A-Za-z0-9._\-/]{1,120}$/;
const manifestPathPattern = /^(?!\/)(?!.*\.\.)[A-Za-z0-9._\-/]+\.(?:ya?ml)$/;
const reservedIds = new Set(["dns", "api", "www"]);

export class ProjectInputError extends Error {
  field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = "ProjectInputError";
    this.field = field;
  }
}

const urlHostPattern =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))+$/;

/**
 * Normaliza as URLs públicas do serviço. Aceita `host`, `https://host` ou
 * `https://host/caminho`; a primeira da lista é a URL principal exibida na
 * página de infraestrutura. Sem lista, usa o próprio hostname do projeto.
 */
export function normalizePublicUrls(values: readonly string[], hostname: string): string[] {
  const urls: string[] = [];
  for (const raw of values) {
    const text = (raw ?? "").trim();
    if (!text) continue;
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
    let parsed: URL;
    try {
      parsed = new URL(withScheme);
    } catch {
      throw new ProjectInputError("urls", `URL inválida: ${text}. Use https://host ou host.`);
    }
    if (parsed.protocol !== "https:" || !urlHostPattern.test(parsed.hostname)) {
      throw new ProjectInputError("urls", `URL inválida: ${text}. Use https://host ou host.`);
    }
    const normalized = `${parsed.protocol}//${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`.replace(/\/+$/, "");
    if (!urls.includes(normalized)) urls.push(normalized);
    if (urls.length > 8) throw new ProjectInputError("urls", "Informe no máximo 8 URLs.");
  }
  return urls;
}

function requireText(value: string | undefined, field: string, message: string): string {
  const text = (value ?? "").trim();
  if (!text) throw new ProjectInputError(field, message);
  return text;
}

/**
 * Valida e normaliza o cadastro do projeto. O hostname é sempre minúsculo e
 * sem esquema/caminho; porta e health check alimentam o Ingress e as sondas.
 */
export function validateProjectInput(input: ProjectInput): ProjectInput {
  const id = requireText(input.id, "id", "Informe o identificador do projeto.").toLowerCase();
  if (!idPattern.test(id)) {
    throw new ProjectInputError(
      "id",
      "Use apenas letras minúsculas, números e hífen (até 40 caracteres), começando e terminando por letra ou número.",
    );
  }
  if (reservedIds.has(id)) {
    throw new ProjectInputError("id", `O identificador '${id}' é reservado.`);
  }

  const hostname = requireText(input.hostname, "hostname", "Informe o hostname público.")
    .toLowerCase()
    .replace(/\.$/, "");
  if (!hostnamePattern.test(hostname)) {
    throw new ProjectInputError(
      "hostname",
      "Hostname inválido: use o domínio completo (ex.: app.exemplo.com), sem http://, porta ou caminho.",
    );
  }

  const name = requireText(input.name, "name", "Informe o nome do projeto.");
  if (name.length > 80) {
    throw new ProjectInputError("name", "O nome deve ter no máximo 80 caracteres.");
  }

  const description = (input.description ?? "").trim();
  if (description.length > 600) {
    throw new ProjectInputError("description", "A descrição deve ter no máximo 600 caracteres.");
  }

  const repoUrl = requireText(input.repoUrl, "repoUrl", "Informe a URL do repositório Git.")
    .replace(/\.git$/, "");
  if (!/^https:\/\/\S+$/i.test(repoUrl) && !/^(?:git@|ssh:\/\/)\S+$/i.test(repoUrl)) {
    throw new ProjectInputError(
      "repoUrl",
      "Use https://… ou git@host:owner/repo — sem espaços e sem credenciais embutidas.",
    );
  }

  const urls = normalizePublicUrls(input.urls ?? [], hostname);

  const branch = requireText(input.branch ?? "", "branch", "Informe a branch de publicação.");
  if (!branchPattern.test(branch) || branch.startsWith("refs/")) {
    throw new ProjectInputError("branch", "Branch inválida: use apenas letras, números, ponto, hífen, _ e barra.");
  }

  const manifestPath = requireText(input.manifestPath ?? "", "manifestPath", "Informe o caminho do YAML de deploy.");
  if (!manifestPathPattern.test(manifestPath)) {
    throw new ProjectInputError(
      "manifestPath",
      "Caminho relativo inválido: use algo como deploy/kubernetes.yaml (sem barra inicial, sem ..).",
    );
  }

  if (!["none", "optional", "required"].includes(input.authMode)) {
    throw new ProjectInputError("authMode", "Autenticação inválida: use nenhuma, opcional ou obrigatória.");
  }

  const port = Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ProjectInputError("port", "A porta deve ser um inteiro entre 1 e 65535.");
  }

  const healthPath = requireText(input.healthPath ?? "", "healthPath", "Informe o caminho de health check.");
  if (healthPath !== healthCheckPath) {
    throw new ProjectInputError(
      "healthPath",
      `Todo projeto expõe ${healthCheckPath} (liveness) e ${readinessCheckPath} (readiness); o health check é sempre ${healthCheckPath}.`,
    );
  }

  const zone = input.zone?.trim().toLowerCase() || null;
  if (zone) {
    if (!hostnamePattern.test(zone) || !hostname.endsWith(`.${zone}`)) {
      throw new ProjectInputError("zone", `O hostname ${hostname} não pertence à zona ${zone}.`);
    }
  }

  return {
    id,
    hostname,
    name,
    description,
    repoUrl,
    urls,
    branch,
    manifestPath,
    authMode: input.authMode,
    port,
    healthPath,
    zone,
  };
}

/** Zona gerenciada que cobre o hostname, quando existir (DNS automático). */
export function managedZoneForHostname(hostname: string): string | null {
  const host = hostname.trim().toLowerCase();
  return managedZones.find((zone) => host.endsWith(`.${zone}`) || host === zone) ?? null;
}

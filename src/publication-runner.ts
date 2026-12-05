import type { Inventory } from "./inventory.ts";
import type { ManagedNode } from "./node.ts";
import { runRemoteScript, type RemoteRunner } from "./remote.ts";
import { managedDnsZones, type ManagedDnsZoneName } from "./dns-zones.ts";
import { ensureBaseZones } from "./dns-bootstrap.ts";
import { readClusterWorkloads, type ClusterWorkloads } from "./cluster-workloads.ts";
import {
  buildDeployContext,
  deployKeycloak,
  deployManager,
  ensureCertManager,
  verifyProjectDeployment,
  type DeployProgress,
  type DeployProjectId,
} from "./project-deploy.ts";
import { reconcileProjectDns } from "./project-dns.ts";
import { ensureClusterEndpointRecord } from "./cluster-endpoint.ts";
import {
  defaultManagerAllowedEmails,
  ensureAutomationClient,
  ensureKeycloakSecurity,
  ensureManagerOidcClient,
  type KeycloakAdminConfig,
} from "./keycloak.ts";
import type { FetchLike } from "./oidc.ts";
import type { ManagerOidcEnv } from "./project-deploy.ts";

export type PublicationState =
  | "waiting-dns"
  | "waiting-registrar"
  | "waiting-image"
  | "deploying"
  | "waiting-certificate"
  | "waiting-health"
  | "published"
  | "failed";

export interface PublicationCheck {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface ProjectPublication {
  projectId: DeployProjectId;
  hostname: string;
  state: PublicationState;
  checks: PublicationCheck[];
  detail: string;
  steps: Array<{ stepId: string; state: string; message: string }>;
  certificateReady: boolean;
  httpsStatus: string | null;
  updatedAt: string;
  attempts: number;
  nextAttemptAt: string | null;
}

export interface RegistryGlue {
  host: string;
  addresses: string[];
}

export interface DnsZoneHealth {
  zone: ManagedDnsZoneName;
  publicNameservers: string[];
  delegatedToUs: boolean;
  dsPublished: boolean;
  /** DS publicados no registrador (chave + digest), para comparar com as chaves locais. */
  publicDs: Array<{ keyTag: number; digest: string }>;
  soaSerialPrimary: number | null;
  soaSerialSecondary: number | null;
  serialsInSync: boolean;
  dnssecSigned: boolean;
  detail: string;
}

export interface DnsHealth {
  zones: DnsZoneHealth[];
  hostnames: Array<{ hostname: string; addresses: string[] }>;
  /** Glue publicado no registro (.com) para os nameservers do domínio. */
  registryGlue: RegistryGlue[];
  checkedAt: string;
}

const publicationsSettingKey = "project-publications";
const publicationIntervalMs = 2 * 60_000;
const retryBackoffMs = 5 * 60_000;
const maxAttemptsBeforeBackoff = 2;

export class PublicationError extends Error {
  code: string;
  recovery: string;
  status: number;

  constructor(code: string, message: string, recovery: string, status = 409) {
    super(message);
    this.name = "PublicationError";
    this.code = code;
    this.recovery = recovery;
    this.status = status;
  }
}

/** Lê o serial e a saúde pública das zonas a partir de um nó (somente leitura). */
export async function probeDnsHealth(
  node: ManagedNode,
  options: { runRemote?: RemoteRunner; now?: () => Date } = {},
): Promise<DnsHealth> {
  const runRemote = options.runRemote ?? runRemoteScript;
  const now = options.now ?? (() => new Date());
  const hostnames = ["net.teintinu.com", "auth.hoda5.com"];
  const script = `set -eu
if ! command -v dig >/dev/null 2>&1; then echo "DNS_TOOLS_MISSING"; exit 0; fi
for zone in ${managedDnsZones.join(" ")}; do
  ns_public="$(dig +short +time=3 +tries=1 @1.1.1.1 NS "$zone" 2>/dev/null | sort -u | paste -sd ';' -)"
  ds_public="$(dig +short +time=3 +tries=1 @1.1.1.1 DS "$zone" 2>/dev/null | paste -sd ';' -)"
  serial_primary="$(dig +short +time=3 +tries=1 SOA "$zone" @ns1.hoda5.com 2>/dev/null | awk 'NF >= 7 { print $3 }' | head -n 1)"
  serial_secondary="$(dig +short +time=3 +tries=1 SOA "$zone" @ns2.hoda5.com 2>/dev/null | awk 'NF >= 7 { print $3 }' | head -n 1)"
  rrsig="$(dig +dnssec +time=3 +tries=1 SOA "$zone" @ns1.hoda5.com 2>/dev/null | grep -c 'RRSIG' || true)"
  printf 'ZONE_NS_%s=%s\\n' "$zone" "\${ns_public:-none}"
  printf 'ZONE_DS_%s=%s\\n' "$zone" "\${ds_public:-none}"
  printf 'ZONE_SERIAL1_%s=%s\\n' "$zone" "\${serial_primary:-none}"
  printf 'ZONE_SERIAL2_%s=%s\\n' "$zone" "\${serial_secondary:-none}"
  printf 'ZONE_RRSIG_%s=%s\\n' "$zone" "\${rrsig:-0}"
done
glue="$(dig +noall +additional NS ${managedDnsZones[0]} @a.gtld-servers.net 2>/dev/null | awk '$4 == "A" { print $1 "=" $5 }' | paste -sd ';' -)"
printf 'REGISTRY_GLUE=%s\n' "\${glue:-none}"
for host in ${hostnames.join(" ")}; do
  addresses="$(dig +short +time=3 +tries=1 @1.1.1.1 A "$host" 2>/dev/null | sort -u | paste -sd ';' -)"
  printf 'HOST_A_%s=%s\\n' "$host" "\${addresses:-none}"
done
echo "DNS_HEALTH_DONE"`;
  const output = await runRemote(node, script, 60_000);
  return parseDnsHealth(output, now);
}

export function parseDnsHealth(output: string, now: () => Date = () => new Date()): DnsHealth {
  if (!output.includes("DNS_HEALTH_DONE")) {
    throw new PublicationError(
      "DNS_HEALTH_FAILED",
      "A verificação pública de DNS não retornou resultado.",
      "Confirme que o nó usado tem o comando dig e acesso à internet. Nada foi alterado.",
      502,
    );
  }
  const values = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    values.set(line.slice(0, separator), line.slice(separator + 1).trim());
  }
  const list = (value: string | undefined): string[] =>
    !value || value === "none" ? [] : value.split(";").map((entry) => entry.trim().replace(/\.$/, "")).filter(Boolean);
  const serial = (value: string | undefined): number | null =>
    value && value !== "none" && /^\d+$/.test(value) ? Number(value) : null;
  const expected = ["ns1.hoda5.com", "ns2.hoda5.com"];
  const zones: DnsZoneHealth[] = managedDnsZones.map((zone) => {
    const publicNameservers = list(values.get(`ZONE_NS_${zone}`));
    const delegatedToUs = expected.every((nameserver) => publicNameservers.includes(nameserver)) &&
      publicNameservers.length === expected.length;
    const dsEntries = list(values.get(`ZONE_DS_${zone}`));
    const dsPublished = dsEntries.length > 0;
    const publicDs = dsEntries
      .map((entry) => entry.split(/\s+/).filter(Boolean))
      .filter((parts) => parts.length >= 4)
      // O dig divide campos longos (digest) em blocos separados por espaço.
      .map((parts) => ({ keyTag: Number(parts[0]), digest: parts.slice(3).join("").toUpperCase() }))
      .filter((record) => Number.isInteger(record.keyTag) && record.digest.length > 0);
    const soaSerialPrimary = serial(values.get(`ZONE_SERIAL1_${zone}`));
    const soaSerialSecondary = serial(values.get(`ZONE_SERIAL2_${zone}`));
    const serialsInSync = soaSerialPrimary !== null && soaSerialPrimary === soaSerialSecondary;
    const dnssecSigned = (values.get(`ZONE_RRSIG_${zone}`) ?? "0") !== "0";
    const problems = [
      delegatedToUs ? null : `delegação pública não aponta apenas para ${expected.join(" e ")}`,
      dsPublished ? null : "sem DS público (DNSSEC não delegado)",
      serialsInSync ? null : "seriais do SOA diferentes entre ns1 e ns2",
      dnssecSigned ? null : "sem assinatura RRSIG no primário",
    ].filter((item): item is string => item !== null);
    return {
      zone,
      publicNameservers,
      delegatedToUs,
      dsPublished,
      publicDs,
      soaSerialPrimary,
      soaSerialSecondary,
      serialsInSync,
      dnssecSigned,
      detail: problems.length === 0
        ? "Delegação, DS, replicação e assinatura conferem."
        : problems.join("; "),
    };
  });
  const hostnameList = ["net.teintinu.com", "auth.hoda5.com"].map((hostname) => ({
    hostname,
    addresses: list(values.get(`HOST_A_${hostname}`)),
  }));
  const registryGlue: RegistryGlue[] = [];
  for (const entry of list(values.get("REGISTRY_GLUE"))) {
    const [host, address] = entry.split("=");
    if (!host || !address) continue;
    const normalized = host.replace(/\.$/, "").toLowerCase();
    const existing = registryGlue.find((item) => item.host === normalized);
    if (existing) existing.addresses.push(address);
    else registryGlue.push({ host: normalized, addresses: [address] });
  }
  return { zones, hostnames: hostnameList, registryGlue, checkedAt: now().toISOString() };
}

export interface ConversePublicationsDeps {
  runRemote?: RemoteRunner;
  now?: () => Date;
  probeHealth?: typeof probeDnsHealth;
  deployCertManager?: typeof ensureCertManager;
  deployKeycloakApp?: typeof deployKeycloak;
  deployManagerApp?: typeof deployManager;
  verifyDeployment?: typeof verifyProjectDeployment;
  readWorkloads?: typeof readClusterWorkloads;
  reconcileDns?: typeof reconcileProjectDns;
  hardenKeycloak?: typeof ensureKeycloakSecurity;
  ensureManagerClient?: typeof ensureManagerOidcClient;
  ensureAutomation?: typeof ensureAutomationClient;
  fetch?: FetchLike;
  /** Quando false, apenas valida e não aplica recursos no cluster. */
  apply?: boolean;
  /** Limita a convergência a um projeto (usado pelo "Preparar projeto"). */
  onlyProjectId?: DeployProjectId;
}

/**
 * Automação completa por projeto: valida DNS/DNSSEC/delegação pública, reconcilia o
 * registro, aplica cert-manager + Ingress + aplicação e confirma certificado e HTTPS.
 * Tudo é idempotente e reexecutado automaticamente até convergir.
 */
export async function convergePublications(
  inventory: Inventory,
  dependencies: ConversePublicationsDeps = {},
): Promise<ProjectPublication[]> {
  const runRemote = dependencies.runRemote ?? runRemoteScript;
  const now = dependencies.now ?? (() => new Date());
  const probeHealth = dependencies.probeHealth ?? probeDnsHealth;
  const certManager = dependencies.deployCertManager ?? ensureCertManager;
  const keycloakApp = dependencies.deployKeycloakApp ?? deployKeycloak;
  const managerApp = dependencies.deployManagerApp ?? deployManager;
  const verifyDeployment = dependencies.verifyDeployment ?? verifyProjectDeployment;
  const readWorkloads = dependencies.readWorkloads ?? readClusterWorkloads;
  const reconcileDns = dependencies.reconcileDns ?? reconcileProjectDns;
  const hardenKeycloak = dependencies.hardenKeycloak ?? ensureKeycloakSecurity;
  const ensureManagerClient = dependencies.ensureManagerClient ?? ensureManagerOidcClient;
  const ensureAutomation = dependencies.ensureAutomation ?? ensureAutomationClient;
  const fetchImpl = dependencies.fetch ?? fetch;
  const apply = dependencies.apply ?? true;
  const keycloakBaseUrl = "https://auth.hoda5.com";
  const keycloakAdminPassword = inventory.getTsigSecret("keycloak-admin:auth");
  const allowedEmails = (inventory.getSetting("manager-allowed-emails") ?? defaultManagerAllowedEmails.join(","))
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  let keycloakConfig: KeycloakAdminConfig | null = null;
  const automationSecret = inventory.getTsigSecret("keycloak-automation");
  if (automationSecret) {
    keycloakConfig = {
      baseUrl: keycloakBaseUrl,
      realm: "master",
      clientId: "knm-automation",
      clientSecret: automationSecret,
    };
  } else if (keycloakAdminPassword) {
    // Cria a conta de serviço antes de o MFA ser exigido para o usuário humano.
    try {
      const automation = await ensureAutomation({
        baseUrl: keycloakBaseUrl,
        realm: "master",
        username: "admin",
        password: keycloakAdminPassword,
      }, {}, fetchImpl);
      inventory.saveTsigSecret("keycloak-automation", automation.clientSecret, now().toISOString());
      keycloakConfig = {
        baseUrl: keycloakBaseUrl,
        realm: "master",
        clientId: automation.clientId,
        clientSecret: automation.clientSecret,
      };
    } catch {
      keycloakConfig = {
        baseUrl: keycloakBaseUrl,
        realm: "master",
        username: "admin",
        password: keycloakAdminPassword,
      };
    }
  }

  const publications = readPublications(inventory);
  const controlPlane = resolveControlPlane(inventory);
  if (!controlPlane) {
    return setAll(
      inventory,
      publications,
      "failed",
      "Nenhum nó com o serviço k3s ativo foi encontrado; o app não consegue ler o cluster.",
      now,
      dependencies.onlyProjectId,
    );
  }

  await ensureBaseZones(inventory).catch(() => ({ created: false, message: "" }));
  await ensureClusterEndpointRecord(inventory).catch(() => undefined);
  await reconcileDns({ inventory }).catch(() => undefined);

  let health: DnsHealth | null = null;
  try {
    health = await probeHealth(controlPlane, { runRemote, now });
    inventory.setSetting("dns-health", JSON.stringify(health));
    for (const zone of health.zones) {
      inventory.saveDnsDelegation({
        zone: zone.zone,
        nameservers: zone.publicNameservers,
        ds: [],
        confirmedAt: inventory.getDnsDelegation(zone.zone)?.confirmedAt ?? health.checkedAt,
        lastCheckedAt: health.checkedAt,
        lastCheckValidated: zone.delegatedToUs && zone.dsPublished && zone.serialsInSync && zone.dnssecSigned,
        lastCheckDetail: zone.detail,
      });
    }
  } catch (error) {
    health = null;
    void error;
  }

  let workloads: ClusterWorkloads | null = null;
  try {
    workloads = await readWorkloads(controlPlane);
  } catch {
    workloads = null;
  }

  const allTargets: Array<{ projectId: DeployProjectId; hostname: string; zone: ManagedDnsZoneName }> = [
    { projectId: "auth", hostname: "auth.hoda5.com", zone: "hoda5.com" },
    { projectId: "net", hostname: "net.teintinu.com", zone: "teintinu.com" },
  ];
  const targets = allTargets.filter(
    (target) => !dependencies.onlyProjectId || target.projectId === dependencies.onlyProjectId,
  );

  const results: ProjectPublication[] = [];
  for (const target of targets) {
    const previous = publications[target.projectId];
    const startedAt = now();
    if (previous?.nextAttemptAt && Date.parse(previous.nextAttemptAt) > startedAt.getTime()) {
      results.push(previous);
      continue;
    }
    const zoneHealth = health?.zones.find((zone) => zone.zone === target.zone) ?? null;
    const hostnameHealth = health?.hostnames.find((entry) => entry.hostname === target.hostname) ?? null;
    const ingress = workloads?.ingresses.find((candidate) => candidate.hosts.includes(target.hostname)) ?? null;
    const lbAddresses = workloads?.services
      .filter((candidate) => candidate.type === "LoadBalancer")
      .flatMap((candidate) => candidate.addresses) ?? [];
    const addresses = hostnameHealth?.addresses ?? [];
    const resolvesToCluster = addresses.length > 0 &&
      (lbAddresses.length === 0 || addresses.some((address) => lbAddresses.includes(address)));

    const checks: PublicationCheck[] = [
      {
        id: "dns-delegation",
        label: `Delegação pública de ${target.zone}`,
        ok: zoneHealth?.delegatedToUs ?? false,
        detail: zoneHealth?.delegatedToUs
          ? `NS públicos: ${zoneHealth.publicNameservers.join(", ")}.`
          : zoneHealth
            ? `NS públicos: ${zoneHealth.publicNameservers.join(", ") || "nenhum"}.`
            : "Não foi possível consultar.",
      },
      {
        id: "dns-ds",
        label: `DS publicado no registrador (${target.zone})`,
        ok: zoneHealth?.dsPublished ?? false,
        detail: zoneHealth?.dsPublished ? "DS presente na resposta pública." : "Nenhum DS público; publique o DS no registrador.",
      },
      {
        id: "dns-replication",
        label: "Replicação primário → secundário",
        ok: zoneHealth?.serialsInSync ?? false,
        detail: zoneHealth?.serialsInSync
          ? `Serial ${zoneHealth.soaSerialPrimary} nos dois nameservers.`
          : "Seriais diferentes ou nameserver sem resposta.",
      },
      {
        id: "dns-signed",
        label: "Zonas assinadas (DNSSEC)",
        ok: zoneHealth?.dnssecSigned ?? false,
        detail: zoneHealth?.dnssecSigned ? "RRSIG presente no primário." : "Sem RRSIG no primário.",
      },
      {
        id: "dns-host",
        label: `${target.hostname} aponta para o cluster`,
        ok: resolvesToCluster,
        detail: addresses.length === 0
          ? "O hostname não resolve publicamente."
          : `${target.hostname} → ${addresses.join(", ")}${lbAddresses.length > 0 ? ` (Ingress: ${lbAddresses.join(", ")})` : ""}.`,
      },
      {
        id: "ingress",
        label: "Ingress do projeto",
        ok: ingress !== null,
        detail: ingress
          ? `Ingress ${ingress.namespace}/${ingress.name}${ingress.tlsHosts.includes(target.hostname) ? " com TLS" : " sem TLS"}.`
          : "Nenhum Ingress com esse hostname.",
      },
    ];

    const base: ProjectPublication = {
      projectId: target.projectId,
      hostname: target.hostname,
      state: previous?.state === "published" ? "published" : "waiting-dns",
      checks,
      detail: "",
      steps: [],
      certificateReady: previous?.certificateReady ?? false,
      httpsStatus: previous?.httpsStatus ?? null,
      updatedAt: startedAt.toISOString(),
      attempts: previous?.attempts ?? 0,
      nextAttemptAt: null,
    };

    if (!resolvesToCluster && (!zoneHealth?.delegatedToUs || !apply)) {
      const registrarPending = !zoneHealth?.delegatedToUs;
      results.push(
        savePublication(inventory, publications, {
          ...base,
          state: registrarPending ? "waiting-registrar" : "waiting-dns",
          detail: registrarPending
            ? `Falta ação no registrador para ${target.zone}: a delegação NS precisa apontar para ns1.hoda5.com e ns2.hoda5.com (e o DS precisa ser publicado). Depois disso o app publica ${target.hostname} sozinho.`
            : `O hostname ${target.hostname} ainda não aponta para o Ingress; o app tentará de novo automaticamente.`,
          nextAttemptAt: new Date(startedAt.getTime() + publicationIntervalMs).toISOString(),
        }),
      );
      continue;
    }
    // Delegação nossa: a zona é autoritativa e o registro A é criado a partir do
    // Ingress. Esperar a resolução antes de criar o Ingress trava projetos novos
    // (auth.hoda5.com não tem registro pré-criado como net.teintinu.com).

    if (!apply) {
      results.push(savePublication(inventory, publications, {
        ...base,
        state: ingress ? "deploying" : "waiting-dns",
        detail: "Validação concluída; aplicação desativada (modo somente leitura).",
      }));
      continue;
    }

    const secrets = ensureDeploySecrets(inventory, target.projectId, now);
    let oidc: ManagerOidcEnv | null = null;
    if (target.projectId === "net" && keycloakConfig) {
      try {
        const client = await ensureManagerClient(keycloakConfig, {
          clientId: "net-teintinu-manager",
          publicUrl: "https://net.teintinu.com",
        }, fetchImpl);
        let sessionSecret = inventory.getTsigSecret("session-secret:net");
        if (!sessionSecret) {
          sessionSecret = randomSecret();
          inventory.saveTsigSecret("session-secret:net", sessionSecret, now().toISOString());
        }
        oidc = {
          issuer: client.issuer,
          clientId: client.clientId,
          clientSecret: client.clientSecret,
          publicUrl: "https://net.teintinu.com",
          allowedEmails,
          sessionSecret,
        };
        inventory.setSetting("manager-oidc", JSON.stringify({
          issuer: client.issuer,
          clientId: client.clientId,
          publicUrl: "https://net.teintinu.com",
          allowedEmails,
          configuredAt: now().toISOString(),
        }));
      } catch (error) {
        const recovery = error instanceof Error && "recovery" in error
          ? String((error as { recovery?: string }).recovery ?? "")
          : "";
        results.push(savePublication(inventory, publications, {
          ...base,
          state: "failed",
          detail: `${error instanceof Error ? error.message : "Falha ao preparar o login do gerenciador."} ${recovery}`.trim(),
          nextAttemptAt: new Date(now().getTime() + retryBackoffMs).toISOString(),
        }));
        continue;
      }
    }
    const project = inventory.getProject(target.projectId);
    const context = buildDeployContext(target.projectId, secrets, {
      oidc,
      repository: project?.repoUrl ?? "",
      urls: project?.urls ?? [],
    });

    if (previous?.state === "published" && ingress && !keycloakConfig) {
      const verification = await verifyDeployment(controlPlane, context, () => {}, runRemote).catch(() => null);
      if (
        verification?.certificateReady &&
        verification.httpsStatus && verification.httpsStatus !== "000" &&
        verification.healthStatus === "200" && verification.readyStatus === "200"
      ) {
        const authCheck = target.projectId === "net" && oidc
          ? await verifyManagerLogin("https://net.teintinu.com", fetchImpl)
          : null;
        results.push(savePublication(inventory, publications, {
          ...base,
          state: "published",
          checks: authCheck
            ? [...markChecks(checks, verification), authCheck]
            : markChecks(checks, verification),
          certificateReady: true,
          httpsStatus: verification.httpsStatus,
          detail: `${target.hostname} publicado com certificado e HTTPS ${verification.httpsStatus}.`,
        }));
        continue;
      }
    }

    const steps: ProjectPublication["steps"] = [];
    const deploying: ProjectPublication = {
      ...base,
      state: "deploying",
      detail: `Implantando ${target.hostname} automaticamente.`,
      steps,
    };
    savePublication(inventory, publications, deploying);
    const progress = (update: DeployProgress) => {
      const step = {
        stepId: update.stepId ?? "deploy",
        state: update.state ?? "running",
        message: update.message,
      };
      const index = steps.findIndex((candidate) => candidate.stepId === step.stepId);
      if (index < 0) steps.push(step);
      else steps[index] = step;
      savePublication(inventory, publications, {
        ...deploying,
        detail: update.message,
        steps: [...steps],
        updatedAt: now().toISOString(),
      });
    };

    try {
      await certManager(controlPlane, context, progress, runRemote);
      if (target.projectId === "auth") {
        await keycloakApp(controlPlane, context, progress, runRemote);
        if (keycloakConfig) {
          const status = await hardenKeycloak(keycloakConfig, { allowedEmails, now }, fetchImpl).catch(() => null);
          if (status) inventory.setSetting("keycloak-security", JSON.stringify(status));
        }
      } else {
        await managerApp(controlPlane, context, progress, runRemote);
      }
      // Com o Ingress criado, publica/atualiza o registro A do projeto na zona
      // autoritativa antes de conferir certificado e HTTPS.
      await reconcileDns({ inventory, target, runRemote }).catch(() => undefined);
      const verification = await verifyDeployment(controlPlane, context, progress, runRemote);
      const authCheck = target.projectId === "net" && oidc
        ? await verifyManagerLogin("https://net.teintinu.com", fetchImpl)
        : null;
      const httpsReady = Boolean(verification.httpsStatus && verification.httpsStatus !== "000");
      const probesReady = verification.healthStatus === "200" && verification.readyStatus === "200";
      const published = verification.certificateReady && httpsReady && probesReady;
      results.push(savePublication(inventory, publications, {
        ...base,
        steps,
        state: published
          ? "published"
          : verification.certificateReady && httpsReady
            ? "waiting-health"
            : "waiting-certificate",
        checks: authCheck
          ? [...markChecks(checks, verification), authCheck]
          : markChecks(checks, verification),
        certificateReady: verification.certificateReady,
        httpsStatus: verification.httpsStatus,
        detail: published
          ? `${target.hostname} com certificado emitido, HTTPS ${verification.httpsStatus ?? "?"} e sondas /health e /ready em 200.`
          : verification.certificateReady && httpsReady
            ? `Aplicação e certificado de ${target.hostname} prontos, mas /health (${verification.healthStatus ?? "?"}) e /ready (${verification.readyStatus ?? "?"}) ainda não respondem 200. O app continua verificando; a versão anterior segue no ar.`
            : verification.certificateReady
              ? `Aplicação aplicada; o certificado de ${target.hostname} está pronto, mas o HTTPS ainda não respondeu. O app continua verificando.`
              : `Aplicação aplicada; o certificado de ${target.hostname} ainda está pendente e o cert-manager continua tentando automaticamente.`,
        nextAttemptAt: published
          ? null
          : new Date(now().getTime() + publicationIntervalMs).toISOString(),
      }));
    } catch (error) {
      const code = error instanceof Error ? (error as { code?: string }).code : undefined;
      const attempts = (previous?.attempts ?? 0) + 1;
      const backoff = attempts >= maxAttemptsBeforeBackoff ? retryBackoffMs : publicationIntervalMs;
      results.push(savePublication(inventory, publications, {
        ...base,
        steps,
        state: code === "MANAGER_IMAGE_MISSING" ? "waiting-image" : "failed",
        attempts,
        detail: code === "MANAGER_IMAGE_MISSING"
          ? "A imagem kube-node-manager:runtime ainda não está no cluster. Abra Preparar projeto net no app local: ele constrói e importa a imagem automaticamente."
          : `${error instanceof Error ? error.message : "Falha desconhecida"} ${error instanceof Error ? (error as { recovery?: string }).recovery ?? "" : ""}`.trim(),
        nextAttemptAt: new Date(now().getTime() + backoff).toISOString(),
      }));
    }
  }

  writePublications(inventory, publications);
  return results;
}

export function readProjectPublications(inventory: Inventory): ProjectPublication[] {
  return Object.values(readPublications(inventory));
}

export function readDnsHealth(inventory: Inventory): DnsHealth | null {
  const raw = inventory.getSetting("dns-health");
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? parsed as DnsHealth : null;
  } catch {
    return null;
  }
}

/**
 * Garante que o nó marcado como control plane é realmente o que executa o k3s server.
 * Se houver exatamente um nó com `k3s` ativo e o marcado não tiver, corrige o inventário.
 */
export function resolveControlPlane(inventory: Inventory): ManagedNode | null {
  const nodes = inventory.listNodes();
  const marked = nodes.find((node) => node.role === "control-plane");
  return marked ?? (nodes.length > 0 ? nodes[0]! : null);
}

let controlPlaneCache: { at: number; hosts: string; host: string | null } | null = null;

export async function detectAndFixControlPlane(
  inventory: Inventory,
  options: { runRemote?: RemoteRunner; cacheMs?: number } = {},
): Promise<ManagedNode | null> {
  const cacheMs = options.cacheMs ?? 45_000;
  const nodesSnapshot = inventory.listNodes();
  const signature = nodesSnapshot.map((node) => `${node.host}:${node.role}`).join("|");
  if (
    cacheMs > 0 &&
    controlPlaneCache &&
    controlPlaneCache.hosts === signature &&
    Date.now() - controlPlaneCache.at < cacheMs
  ) {
    return nodesSnapshot.find((node) => node.host === controlPlaneCache!.host) ?? null;
  }
  const runRemote = options.runRemote ?? runRemoteScript;
  const nodes = inventory.listNodes();
  if (nodes.length === 0) return null;
  const states = new Map<string, boolean>();
  for (const node of nodes) {
    const output = await runRemote(node, `systemctl is-active --quiet k3s 2>/dev/null && echo K3S_SERVER_ACTIVE || echo K3S_SERVER_INACTIVE`, 20_000).catch(() => "K3S_SERVER_UNKNOWN");
    states.set(node.host, output.includes("K3S_SERVER_ACTIVE"));
  }
  const servers = nodes.filter((node) => states.get(node.host) === true);
  const marked = nodes.find((node) => node.role === "control-plane");
  const remember = (host: string | null): void => {
    controlPlaneCache = { at: Date.now(), hosts: signature, host };
  };
  if (servers.length === 0) {
    remember(marked?.host ?? null);
    return marked ?? null;
  }
  if (marked && states.get(marked.host) === true) {
    remember(marked.host);
    return marked;
  }
  if (servers.length === 1) {
    const corrected = inventory.assignControlPlane(servers[0]!.host);
    controlPlaneCache = null;
    return corrected;
  }
  remember(marked?.host ?? servers[0]!.host);
  return marked ?? servers[0]!;
}

function ensureDeploySecrets(
  inventory: Inventory,
  projectId: DeployProjectId,
  now: () => Date,
): { adminPassword: string; postgresPassword: string } {
  const existingAdmin = inventory.getTsigSecret(`keycloak-admin:${projectId}`);
  const adminPassword = existingAdmin ?? randomSecret();
  if (!existingAdmin) inventory.saveTsigSecret(`keycloak-admin:${projectId}`, adminPassword, now().toISOString());
  const existingDb = inventory.getTsigSecret(`keycloak-db:${projectId}`);
  const postgresPassword = existingDb ?? randomSecret();
  if (!existingDb) inventory.saveTsigSecret(`keycloak-db:${projectId}`, postgresPassword, now().toISOString());
  return { adminPassword, postgresPassword };
}

function randomSecret(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function verifyManagerLogin(publicUrl: string, fetchImpl: FetchLike): Promise<PublicationCheck> {
  try {
    const response = await fetchImpl(`${publicUrl}/api/projects`, { redirect: "manual" });
    const ok = response.status === 401;
    return {
      id: "manager-auth",
      label: "Login obrigatório no gerenciador",
      ok,
      detail: ok
        ? "A API do gerenciador exige sessão do Keycloak (HTTP 401)."
        : `A API do gerenciador respondeu HTTP ${response.status} sem sessão.`,
    };
  } catch {
    return {
      id: "manager-auth",
      label: "Login obrigatório no gerenciador",
      ok: false,
      detail: "Não foi possível consultar a API pública do gerenciador.",
    };
  }
}

function markChecks(
  checks: PublicationCheck[],
  verification: {
    certificateReady: boolean;
    httpsStatus: string | null;
    healthStatus?: string | null;
    readyStatus?: string | null;
  },
): PublicationCheck[] {
  return [
    ...checks,
    {
      id: "certificate",
      label: "Certificado TLS",
      ok: verification.certificateReady,
      detail: verification.certificateReady ? "Certificado emitido pelo Let's Encrypt." : "Aguardando emissão.",
    },
    {
      id: "https",
      label: "Resposta HTTPS",
      ok: Boolean(verification.httpsStatus && verification.httpsStatus !== "000"),
      detail: verification.httpsStatus ? `HTTPS respondeu ${verification.httpsStatus}.` : "Sem resposta HTTPS.",
    },
    {
      id: "health",
      label: "Liveness em /health",
      ok: verification.healthStatus === "200",
      detail: verification.healthStatus
        ? `/health respondeu ${verification.healthStatus}.`
        : "Sem resposta de /health.",
    },
    {
      id: "ready",
      label: "Readiness em /ready",
      ok: verification.readyStatus === "200",
      detail: verification.readyStatus
        ? `/ready respondeu ${verification.readyStatus}.`
        : "Sem resposta de /ready.",
    },
  ];
}

function setAll(
  inventory: Inventory,
  publications: Record<string, ProjectPublication>,
  state: PublicationState,
  detail: string,
  now: () => Date,
  onlyProjectId?: DeployProjectId,
): ProjectPublication[] {
  const projectIds = (["auth", "net"] as const).filter((projectId) => !onlyProjectId || projectId === onlyProjectId);
  for (const projectId of projectIds) {
    publications[projectId] = {
      ...(publications[projectId] ?? {
        projectId,
        hostname: projectId === "auth" ? "auth.hoda5.com" : "net.teintinu.com",
        checks: [],
        steps: [],
        certificateReady: false,
        httpsStatus: null,
        attempts: 0,
        nextAttemptAt: null,
      }),
      state,
      detail,
      updatedAt: now().toISOString(),
    } as ProjectPublication;
  }
  writePublications(inventory, publications);
  return Object.values(publications);
}

function savePublication(
  inventory: Inventory,
  publications: Record<string, ProjectPublication>,
  publication: ProjectPublication,
): ProjectPublication {
  publications[publication.projectId] = publication;
  writePublications(inventory, publications);
  return publication;
}

function readPublications(inventory: Inventory): Record<string, ProjectPublication> {
  const raw = inventory.getSetting(publicationsSettingKey);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, ProjectPublication>
      : {};
  } catch {
    return {};
  }
}

function writePublications(inventory: Inventory, publications: Record<string, ProjectPublication>): void {
  inventory.setSetting(publicationsSettingKey, JSON.stringify(publications));
}

/** Limite duro por rodada: um ciclo travado nunca impede as próximas tentativas. */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Ciclo automático excedeu ${Math.round(timeoutMs / 60000)} minutos.`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export interface PublicationScheduler {
  runNow(): Promise<void>;
  stop(): void;
}

/** Valida e publica tudo automaticamente (DNS, aplicação, certificado e HTTPS). */
export function startPublicationScheduler(
  inventory: Inventory,
  options: { intervalMs?: number; converge?: typeof convergePublications } = {},
): PublicationScheduler {
  const intervalMs = options.intervalMs ?? publicationIntervalMs;
  const converge = options.converge ?? convergePublications;
  if (!Number.isInteger(intervalMs) || intervalMs < 1) {
    throw new Error("O intervalo da publicação automática deve ser um inteiro positivo.");
  }
  let activeRun: Promise<void> | null = null;
  const runNow = (): Promise<void> => {
    if (activeRun) return activeRun;
    activeRun = withTimeout((async () => {
      await detectAndFixControlPlane(inventory).catch(() => null);
      await converge(inventory);
    })(), 20 * 60_000)
      .then(() => {
        const states = readProjectPublications(inventory)
          .map((publication) => `${publication.projectId}=${publication.state}`)
          .join(" ");
        console.log(`Publicação automática: ${states || "sem projetos"}`);
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "erro desconhecido";
        console.error(`Publicação automática falhou: ${message}`);
      })
      .finally(() => {
        activeRun = null;
      });
    return activeRun;
  };
  const timer = setInterval(() => void runNow(), intervalMs);
  void runNow();
  return {
    runNow,
    stop() {
      clearInterval(timer);
    },
  };
}

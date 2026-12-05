import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { Inventory } from "./inventory.ts";
import { validateNodeInput, type NodeInput } from "./node.ts";
import { checkNodesStatus, type NodeStatus } from "./status.ts";
import {
  generateManagedSshKeyPair,
  getManagedSshKeyStatus,
  inspectHostKey,
  trustHostKey,
} from "./ssh.ts";
import { explainSshFailure } from "./errors.ts";
import { clusterApiEndpoint } from "./cluster.ts";
import {
  ProjectInputError,
  defaultBranch,
  defaultManifestPath,
  healthCheckPath,
  projectStatusFromPublicationState,
  type ProjectInput,
} from "./projects.ts";
import {
  ProjectConflictError,
  createProject,
  removeProjectWithBackup,
  updateProject,
} from "./project-catalog.ts";
import {
  defaultManagerAllowedEmails,
  ensureManagerOidcClient,
} from "./keycloak.ts";
import {
  ManagerImageError,
  buildManagerImage,
  managerImageCapability,
  resolveManagerImageConfig,
  managerImageUnavailableRecovery,
  type ManagerImageBuildResult,
  type ManagerImageCapability,
  type ManagerImageConfig,
  type ManagerImageProgress,
} from "./manager-image.ts";
import {
  assessSystemDiscovery,
  discoverSystem,
  resolveNodeIpv4FromPeer,
  SystemDiscoveryError,
} from "./discovery.ts";
import {
  assessProjectReadiness,
  type ProjectReadiness,
} from "./project-readiness.ts";
import {
  dnsRecordTypes,
  managedDnsZones,
  parseDnsZone,
  removeDnsRecord,
  scaffoldManagedZones,
  renderDnsZone,
  upsertDnsRecord,
  type DnsRecordType,
  type DnsZoneRecord,
  type ManagedDnsZoneName,
} from "./dns-zones.ts";
import {
  testDnsFirewallFromPeer,
  type DnsFirewallCheck,
} from "./firewall-check.ts";
import {
  resolveProjectDnsTargets,
  ProjectDnsError,
  reconcileProjectDns,
  type ProjectDnsPolicy,
} from "./project-dns.ts";
import { ensureBaseZones } from "./dns-bootstrap.ts";
import { ClusterWorkloadsError, readClusterWorkloads } from "./cluster-workloads.ts";
import { collectInfrastructure, type InfrastructureSnapshot } from "./infrastructure.ts";
import {
  ensureClusterEndpointRecord,
  readClusterEndpointStatus,
} from "./cluster-endpoint.ts";
import {
  convergePublications,
  detectAndFixControlPlane,
  readDnsHealth,
  readProjectPublications,
} from "./publication-runner.ts";
import {
  DeployError,
  buildDeployContext,
  deployKeycloak,
  deployManager,
  ensureCertManager,
  importContainerImage,
  verifyProjectDeployment,
  type DeployProgress,
  type DeployProjectId,
  type DeployResult,
} from "./project-deploy.ts";
import {
  convergeDnsServices,
  readDnsServiceOperations,
} from "./dns-service-runner.ts";
import {
  DnsServiceError,
  assertDnsPreparationContext,
  checkDnsService,
  chooseDnsContext,
  generateTransferSecret,
  prepareAuthoritativeDns,
  probeDelegation,
  type DnsPreparationResult,
  type DnsServiceStatus,
} from "./dns-service.ts";
import {
  BackupFormatError,
  BackupPasswordError,
  exportEncryptedBackup,
} from "./backup.ts";
import {
  PreparationError,
  prepareKubernetesNode,
  type PreparationProgress,
  type PreparationResult,
} from "./provision.ts";

interface ApiNode {
  host: string;
  user: string;
  port: number;
  role: "worker" | "control-plane";
  dnsRole: "none" | "ns1" | "ns2";
  createdAt: string;
  updatedAt: string;
  status: NodeStatus;
}

interface ApiDependencies {
  checkStatuses?: typeof checkNodesStatus;
  inspectHostKey?: typeof inspectHostKey;
  trustHostKey?: typeof trustHostKey;
  prepareNode?: typeof prepareKubernetesNode;
  getSshKeyStatus?: typeof getManagedSshKeyStatus;
  generateSshKey?: typeof generateManagedSshKeyPair;
  discoverSystem?: typeof discoverSystem;
  resolveNodeIpv4FromPeer?: typeof resolveNodeIpv4FromPeer;
  testDnsFirewall?: typeof testDnsFirewallFromPeer;
  prepareDns?: typeof prepareAuthoritativeDns;
  probeDnsDelegation?: typeof probeDelegation;
  checkDns?: typeof checkDnsService;
  ensureClusterEndpoint?: typeof ensureClusterEndpointRecord;
  readClusterEndpoint?: typeof readClusterEndpointStatus;
  reconcileDns?: typeof reconcileProjectDns;
  exportBackup?: typeof exportEncryptedBackup;
  deployCertManager?: typeof ensureCertManager;
  importImage?: typeof importContainerImage;
  buildManagerImage?: typeof buildManagerImage;
  managerImageConfig?: ManagerImageConfig | null;
  managerImageCapability?: ManagerImageCapability;
  collectInfrastructure?: typeof collectInfrastructure;
}

interface OperationStep {
  stepId?: string;
  state: "pending" | "running" | "completed" | "skipped" | "failed";
  phase: string;
  message: string;
}

interface DeployOperationView {
  projectId: DeployProjectId;
  state: "idle" | "running" | "succeeded" | "failed";
  phase: string;
  message: string;
  steps: Array<{ stepId: string; state: string; message: string }>;
  startedAt: string;
  finishedAt: string | null;
  result: DeployResult | null;
  error: { code: string; message: string; recovery: string } | null;
}

interface ManagerImageOperationView {
  state: "idle" | "running" | "succeeded" | "failed";
  phase: string;
  message: string;
  steps: Array<{ stepId: string; state: string; message: string }>;
  startedAt: string | null;
  finishedAt: string | null;
  result: ManagerImageBuildResult | null;
  error: { code: string; message: string; recovery: string } | null;
}

interface ApiOperation {
  id: string;
  kind: "node-preparation" | "dns-preparation";
  nodeHost: string;
  status: "running" | "succeeded" | "failed";
  phase: string;
  message: string;
  steps: OperationStep[];
  result?: PreparationResult | DnsPreparationResult;
  error?: {
    code: string;
    message: string;
    recovery: string;
  };
}

const transferSecretName = "dns-transfer";
const maximumZoneRecordsReturned = 500;

export function createApiHandler(
  inventory: Inventory,
  dependencies: ApiDependencies = {},
): (request: Request) => Promise<Response> {
  const checkStatuses = dependencies.checkStatuses ?? checkNodesStatus;
  const inspectKey = dependencies.inspectHostKey ?? inspectHostKey;
  const trustKey = dependencies.trustHostKey ?? trustHostKey;
  const prepareNode = dependencies.prepareNode ?? prepareKubernetesNode;
  const getSshKeyStatus = dependencies.getSshKeyStatus ?? getManagedSshKeyStatus;
  const generateSshKey = dependencies.generateSshKey ?? generateManagedSshKeyPair;
  const discoverNode = dependencies.discoverSystem ?? discoverSystem;
  const resolveNodeIpv4 = dependencies.resolveNodeIpv4FromPeer ?? resolveNodeIpv4FromPeer;
  const testDnsFirewall = dependencies.testDnsFirewall ?? testDnsFirewallFromPeer;
  const prepareDns = dependencies.prepareDns ?? prepareAuthoritativeDns;
  const probeDns = dependencies.probeDnsDelegation ?? probeDelegation;
  const inspectDns = dependencies.checkDns ?? checkDnsService;
  const ensureEndpointRecord = dependencies.ensureClusterEndpoint ?? ensureClusterEndpointRecord;
  const readEndpoint = dependencies.readClusterEndpoint ?? readClusterEndpointStatus;
  const reconcileDns = dependencies.reconcileDns ?? reconcileProjectDns;
  const ensureCertManagerRemote = dependencies.deployCertManager ?? ensureCertManager;
  const importImageRemote = dependencies.importImage ?? importContainerImage;
  const buildManagerImageRemote = dependencies.buildManagerImage ?? buildManagerImage;
  const managerImageConfig = dependencies.managerImageConfig !== undefined
    ? dependencies.managerImageConfig
    : resolveManagerImageConfig();
  const managerImageStatus = dependencies.managerImageCapability ?? managerImageCapability(managerImageConfig);
  const readInfrastructure = dependencies.collectInfrastructure ?? collectInfrastructure;
  // A tela atualiza a cada 30 s e cada requisição custa um SSH por nó. Uma
  // janela curta evita repetir a leitura quando duas abas ou um refresh
  // manual chegam quase juntos, sem esconder mudanças por muito tempo.
  let infrastructureCache: { snapshot: InfrastructureSnapshot; expiresAt: number } | null = null;
  let infrastructureInFlight: Promise<InfrastructureSnapshot> | null = null;
  const infrastructureCacheMs = 15_000;
  const infrastructureRepositoryMap = (): Record<string, string> => {
    const raw = inventory.getSetting("infrastructure-repositories");
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const map: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) map[key] = value;
      }
      return map;
    } catch {
      return {};
    }
  };
  const infrastructureHostRepositories = (): Record<string, string> => {
    const map: Record<string, string> = {};
    for (const project of inventory.listProjects()) {
      if (!project.repoUrl) continue;
      const match = project.repoUrl.match(/github\.com[/:]([^/]+)\/([^/#?]+)/i);
      if (!match?.[1] || !match[2]) continue;
      map[project.hostname] = `${match[1]}/${match[2].replace(/\.git$/i, "")}`;
    }
    return map;
  };
  const infrastructureSnapshot = async (refresh = false): Promise<InfrastructureSnapshot> => {
    if (!refresh && infrastructureCache && infrastructureCache.expiresAt > Date.now()) {
      return infrastructureCache.snapshot;
    }
    if (infrastructureInFlight) return infrastructureInFlight;
    const nodes = inventory.listNodes();
    infrastructureInFlight = readInfrastructure(nodes, {
      repositories: infrastructureRepositoryMap(),
      hostRepositories: infrastructureHostRepositories(),
    })
      .then((snapshot) => {
        infrastructureCache = { snapshot, expiresAt: Date.now() + infrastructureCacheMs };
        return snapshot;
      })
      .finally(() => {
        infrastructureInFlight = null;
      });
    return infrastructureInFlight;
  };
  let managerImageRun: Promise<void> | null = null;
  const createBackup = dependencies.exportBackup ?? exportEncryptedBackup;
  const operations = new Map<string, ApiOperation>();
  // Operações sobrevivem ao reinício do app (ficam no SQLite), para o painel não
  // mostrar "operação não existe" quando o container é recriado no meio do fluxo.
  const persistedKey = "operations-history";
  const readPersistedOperations = (): Record<string, ApiOperation> => {
    const raw = inventory.getSetting(persistedKey);
    if (!raw) return {};
    try {
      const parsed: unknown = JSON.parse(raw);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? parsed as Record<string, ApiOperation>
        : {};
    } catch {
      return {};
    }
  };
  const persistOperation = (operation: ApiOperation): void => {
    const all = readPersistedOperations();
    all[operation.id] = operation;
    const entries = Object.entries(all)
      .sort(([, left], [, right]) => Date.parse(right.message ? "" : "") || 0)
      .slice(-40);
    inventory.setSetting(persistedKey, JSON.stringify(Object.fromEntries(entries)));
  };
  // Reinício do app: nenhuma operação antiga pode ficar "em andamento" para sempre.
  for (const [id, operation] of Object.entries(readPersistedOperations())) {
    if (operation.status !== "running") continue;
    operation.status = "failed";
    operation.phase = "interrupted";
    operation.error = {
      code: "OPERATION_INTERRUPTED",
      message: "A operação foi interrompida pelo reinício do app.",
      recovery: "O estado real dos servidores foi preservado. Repita a preparação: o app verifica o que já está feito e continua do ponto correto.",
    };
    operation.message = operation.error.message;
    operations.set(id, operation);
  }
  const activeNodes = new Set<string>();
  const activeDiscoveries = new Set<string>();
  const activeFirewallChecks = new Set<string>();
  const activeDnsPreparations = new Set<string>();
  let publicationRun: Promise<void> | null = null;

  async function projectReadiness(projectId: string): Promise<ProjectReadiness | null> {
    const projects = inventory.listProjects();
    const project = projects.find((candidate) => candidate.id === projectId);
    if (!project) return null;
    // O papel de control plane precisa refletir o cluster real antes de diagnosticar.
    await detectAndFixControlPlane(inventory).catch(() => null);
    const nodes = inventory.listNodes();
    const statuses = await checkStatuses(nodes);
    return assessProjectReadiness(project, nodes, {
      statuses,
      projects,
      firewallChecks: inventory.listDnsFirewallChecks(),
      glueConfirmations: inventory.listNameserverGlueConfirmations(),
      zoneFiles: inventory.listDnsZoneFiles(),
      dnsServiceStatuses: inventory.listDnsServiceStatuses(),
      dnsServiceChecks: inventory.listDnsServiceChecks(),
      delegations: inventory.listDnsDelegations(),
      projectDnsStatus: inventory.getProjectDnsStatus("net"),
      dnsHealth: readDnsHealth(inventory),
      publications: readProjectPublications(inventory),
      keycloakSecurity: readKeycloakSecurity(inventory),
      lastBackupAt: inventory.getSetting("last-backup-at"),
    });
  }

  function readKeycloakSecurity(inventory: Inventory): {
    realm: string;
    displayName?: string;
    smtpIssues?: string[];
    registrationAllowed: boolean;
    bruteForceProtected: boolean;
    passwordPolicy: string | null;
    mfaRequired: boolean;
    smtpConfigured: boolean;
    checkedAt: string;
  } | null {
    const raw = inventory.getSetting("keycloak-security");
    if (!raw) return null;
    try {
      return JSON.parse(raw) as ReturnType<typeof readKeycloakSecurity>;
    } catch {
      return null;
    }
  }

  async function ensureManagedZones(): Promise<{ created: boolean; message: string }> {
    return ensureBaseZones(inventory, {
      refreshNodeIpv4: (target, targetInventory, resolveIpv4) =>
        refreshNodeIpv4(target, targetInventory.listNodes(), targetInventory, resolveIpv4),
      resolveIpv4: resolveNodeIpv4,
    });
  }

  function trackProgress(operation: ApiOperation, progress: PreparationProgress | DnsPreparationProgressLike): void {
    updateProgress(operation, progress);
    persistOperation(operation);
  }

  function readDeployOperations(): Record<string, DeployOperationView> {
    const raw = inventory.getSetting("deploy-operations");
    if (!raw) return {};
    try {
      const parsed: unknown = JSON.parse(raw);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? parsed as Record<string, DeployOperationView>
        : {};
    } catch {
      return {};
    }
  }

  function writeDeployOperation(operation: DeployOperationView): void {
    const all = readDeployOperations();
    all[operation.projectId] = operation;
    inventory.setSetting("deploy-operations", JSON.stringify(all));
  }

  function readManagerImageOperation(): ManagerImageOperationView | null {
    const raw = inventory.getSetting("manager-image-operation");
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return typeof parsed === "object" && parsed !== null ? parsed as ManagerImageOperationView : null;
    } catch {
      return null;
    }
  }

  function writeManagerImageOperation(operation: ManagerImageOperationView): void {
    inventory.setSetting("manager-image-operation", JSON.stringify(operation));
  }

  // Reinício do app: um build antigo não pode ficar "em andamento" para sempre.
  const interruptedImageBuild = readManagerImageOperation();
  if (interruptedImageBuild?.state === "running") {
    interruptedImageBuild.state = "failed";
    interruptedImageBuild.phase = "interrupted";
    interruptedImageBuild.finishedAt = new Date().toISOString();
    interruptedImageBuild.error = {
      code: "OPERATION_INTERRUPTED",
      message: "O build da imagem foi interrompido pelo reinício do app.",
      recovery: "Abra a preparação do projeto net novamente: o app reconstrói e importa a imagem do zero.",
    };
    interruptedImageBuild.message = interruptedImageBuild.error.message;
    writeManagerImageOperation(interruptedImageBuild);
  }

  async function netReadiness(): Promise<ProjectReadiness> {
    const readiness = await projectReadiness("net");
    if (!readiness) {
      throw new Error("O projeto net.teintinu.com não está no catálogo.");
    }
    return readiness;
  }

  return async (request) => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) {
      return json({ error: "Rota não encontrada." }, 404);
    }

    if (!isAllowedHost(request.headers.get("host"))) {
      return json(
        {
          error: "Host não autorizado.",
          recovery: "Acesse o painel por http://127.0.0.1 ou http://localhost. Para outro host, defina KUBE_NODE_MANAGER_ALLOWED_HOSTS com a lista separada por vírgulas.",
        },
        403,
      );
    }

    if (request.method !== "GET") {
      const origin = request.headers.get("origin");
      if (origin && origin !== effectiveOrigin(request, url)) {
        return json(
          {
            error: "Origem não autorizada.",
            recovery: "Recarregue o painel pelo endereço público. O aplicativo compara a origem do navegador com o host da requisição.",
          },
          403,
        );
      }
    }

    try {
      if (url.pathname === "/api/ssh-key" && request.method === "GET") {
        return json(await getSshKeyStatus());
      }

      if (url.pathname === "/api/ssh-key" && request.method === "POST") {
        return json({ generated: true, publicKey: await generateSshKey() });
      }

      if (url.pathname === "/api/nodes" && request.method === "GET") {
        await detectAndFixControlPlane(inventory).catch(() => null);
        const nodes = inventory.listNodes();
        const statuses = await checkStatuses(nodes);
        const apiNodes: ApiNode[] = nodes.map((node) => ({
          ...node,
          status: statuses.get(node.host) ?? {
            ssh: { state: "offline", detail: "status SSH indisponível" },
            kubernetes: "desconhecido",
          },
        }));
        return json({
          nodes: apiNodes,
          dnsFirewallChecks: inventory.listDnsFirewallChecks(),
          network: {
            total: apiNodes.length,
            sshOnline: apiNodes.filter((node) => node.status.ssh.state === "online").length,
            sshOffline: apiNodes.filter((node) => node.status.ssh.state === "offline").length,
            sshNotConfigured: apiNodes.filter((node) => node.status.ssh.state === "not-configured").length,
            kubernetesReady: apiNodes.filter((node) => node.status.kubernetes === "Ready").length,
            kubernetesUnknown: apiNodes.filter((node) => node.status.kubernetes === "desconhecido").length,
          },
        });
      }

      if (url.pathname === "/api/cluster/infrastructure" && request.method === "GET") {
        if (inventory.listNodes().length === 0) {
          return json({
            code: "NO_NODES",
            error: "Nenhum nó cadastrado para medir.",
            recovery: "Adicione o control plane do cluster na tabela de nós; a leitura de CPU, memória, disco e pods é feita por SSH e pelo kubectl nele.",
          }, 409);
        }
        const snapshot = await infrastructureSnapshot(url.searchParams.get("refresh") === "1");
        return json({ snapshot });
      }

      if (url.pathname === "/api/infrastructure/repositories" && request.method === "PUT") {
        const body = await readJson(request);
        const namespace = typeof body.namespace === "string" ? body.namespace.trim() : "";
        const repository = typeof body.repository === "string" ? body.repository.trim() : "";
        if (!namespace || namespace.length > 253) {
          return json({ error: "Informe o namespace do grupo." }, 400);
        }
        if (repository && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
          return json({ error: "Use owner/projeto, por exemplo teintinu/pekwaab." }, 400);
        }
        const map = infrastructureRepositoryMap();
        if (repository) map[namespace] = repository;
        else delete map[namespace];
        inventory.setSetting("infrastructure-repositories", JSON.stringify(map));
        infrastructureCache = null;
        return json({ repositories: map });
      }

      if (url.pathname === "/api/cluster/workloads" && request.method === "GET") {
        const controlPlane = inventory.listNodes().find((node) => node.role === "control-plane");
        if (!controlPlane) {
          return json({ error: "Nenhum control plane cadastrado." }, 409);
        }
        try {
          const workloads = await readClusterWorkloads(controlPlane);
          return json({
            workloads,
            hosts: resolveProjectDnsTargets(inventory).map((target) => {
              const ingress = workloads.ingresses.find((candidate) => candidate.hosts.includes(target.hostname));
              return {
                projectId: target.projectId,
                hostname: target.hostname,
                ingress: ingress
                  ? { namespace: ingress.namespace, name: ingress.name, tls: ingress.tlsHosts.includes(target.hostname) }
                  : null,
                published: Boolean(ingress),
              };
            }),
          });
        } catch (error) {
          if (error instanceof ClusterWorkloadsError) {
            return json({
              code: "CLUSTER_READ_FAILED",
              error: error.message,
              recovery: "Confirme que o control plane está correto no inventário (o nó com o serviço k3s ativo) e que ele responde por SSH.",
            }, 502);
          }
          throw error;
        }
      }

      if (url.pathname === "/api/projects" && request.method === "POST") {
        try {
          const project = createProject(inventory, parseProjectInput(await readJson(request)));
          return json({ project }, 201);
        } catch (error) {
          return projectErrorResponse(error);
        }
      }

      const projectAction = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (projectAction && request.method === "PUT") {
        const projectId = decodeURIComponent(projectAction[1] ?? "");
        try {
          const project = updateProject(inventory, projectId, parseProjectInput(await readJson(request)));
          return json({ project });
        } catch (error) {
          return projectErrorResponse(error);
        }
      }
      if (projectAction && request.method === "DELETE") {
        const projectId = decodeURIComponent(projectAction[1] ?? "");
        try {
          const body = await readJson(request);
          const backup = await removeProjectWithBackup(inventory, projectId, {
            confirmation: typeof body.confirmation === "string" ? body.confirmation : "",
            password: typeof body.backupPassword === "string" ? body.backupPassword : "",
          });
          return json({
            removed: true,
            backup: {
              filename: backup.filename,
              base64: Buffer.from(backup.bytes).toString("base64"),
            },
          });
        } catch (error) {
          return projectErrorResponse(error);
        }
      }

      if (url.pathname === "/api/projects" && request.method === "GET") {
        const publicationStates = new Map<string, string>(
          readProjectPublications(inventory).map((publication) => [String(publication.projectId), publication.state]),
        );
        return json({
          projects: inventory.listProjects().map((project) => ({
            ...project,
            status: projectStatusFromPublicationState(publicationStates.get(project.id)),
          })),
          clusterApiEndpoint,
        });
      }

      const projectReadinessAction = url.pathname.match(/^\/api\/projects\/([^/]+)\/readiness$/);
      if (projectReadinessAction && request.method === "GET") {
        const projectId = decodeURIComponent(projectReadinessAction[1] ?? "");
        if (url.searchParams.get("refresh") === "1") {
          // Endereços observados dos nameservers valem para os dois projetos.
          await refreshNameserverIpv4s(inventory.listNodes(), inventory, resolveNodeIpv4);
          if (projectId === "net") {
            const zoneFiles = inventory.listDnsZoneFiles();
            if (managedDnsZones.every((zone) => zoneFiles.some((file) => file.zone === zone))) {
              await reconcileDns({ inventory }).catch(() => {
                // A falha aparece no estado do registro; a prontidão continua sendo calculada.
              });
            }
          }
        }
        const readiness = await projectReadiness(projectId);
        if (!readiness) {
          return json({ error: `Projeto '${projectId}' não encontrado.` }, 404);
        }
        return json({
          readiness,
          zones: projectId === "net" ? inventory.listDnsZoneFiles() : undefined,
          dnsServiceStatuses: projectId === "net" ? inventory.listDnsServiceStatuses() : undefined,
          dnsServiceChecks: projectId === "net" ? inventory.listDnsServiceChecks() : undefined,
          delegations: projectId === "net" ? inventory.listDnsDelegations() : undefined,
          dnsServiceOperations: projectId === "net" ? readDnsServiceOperations(inventory) : undefined,
          deployOperation: readDeployOperations()[projectId] ?? null,
          publications: projectId === "net" ? readProjectPublications(inventory) : undefined,
          clusterEndpoint: projectId === "net"
            ? await readEndpoint(inventory).catch(() => null)
            : undefined,
          dnsHealth: readDnsHealth(inventory),
          projectDns: projectId === "net"
            ? {
              status: inventory.getProjectDnsStatus("net"),
              policy: inventory.getProjectDnsPolicy("net"),
              history: inventory.listProjectDnsHistory("net"),
            }
            : undefined,
        });
      }

      if (url.pathname === "/api/projects/net/dns-zones" && request.method === "GET") {
        return json({
          zones: inventory.listDnsZoneFiles().map((file) => ({
            ...file,
            records: recordsForDisplay(file.zone, file.contents),
          })),
          recordsLimit: maximumZoneRecordsReturned,
        });
      }

      if (url.pathname === "/api/projects/net/dns-zones" && request.method === "POST") {
        const body = await readJson(request, 600_000);
        const hoda5Contents = requiredString(body, "hoda5ZoneFile");
        const teintinuContents = requiredString(body, "teintinuZoneFile");
        let zones;
        try {
          zones = [
            { zone: "hoda5.com" as const, contents: parseDnsZone("hoda5.com", hoda5Contents).contents },
            { zone: "teintinu.com" as const, contents: parseDnsZone("teintinu.com", teintinuContents).contents },
          ];
        } catch (error) {
          return json({
            error: error instanceof Error ? error.message : "Não foi possível validar os arquivos de zona.",
            hint: "As cópias importadas anteriormente foram mantidas. Corrija o arquivo e importe novamente.",
          }, 400);
        }
        const importedAt = new Date().toISOString();
        const saved = inventory.saveDnsZoneFiles(zones, importedAt);
        return json({
          zones: saved,
          message: "Arquivos importados no inventário local e validados. Revise os registros importados para liberar a instalação do BIND9. Nenhuma alteração foi aplicada aos VPS ou ao DNS público.",
        });
      }

      if (url.pathname === "/api/projects/net/dns-zones/scaffold" && request.method === "POST") {
        const body = await readJson(request);
        const nodes = inventory.listNodes();
        const ns1 = nodes.find((node) => node.dnsRole === "ns1");
        const ns2 = nodes.find((node) => node.dnsRole === "ns2");
        if (!ns1 || !ns2) {
          return json({
            error: "Atribua os VPS como ns1 e ns2 antes de criar as zonas do zero.",
            recovery: "Use a coluna Flags DNS na tabela de nós para marcar os dois VPS.",
          }, 409);
        }
        await Promise.all(
          [ns1, ns2].map((target) => refreshNodeIpv4(target, inventory.listNodes(), inventory, resolveNodeIpv4)),
        );
        const refreshed = inventory.listNodes();
        const ns1Address = refreshed.find((node) => node.dnsRole === "ns1")?.systemInfo?.publicIpv4 ?? "";
        const ns2Address = refreshed.find((node) => node.dnsRole === "ns2")?.systemInfo?.publicIpv4 ?? "";
        const existing = inventory.listDnsZoneFiles();
        if (existing.length > 0 && body.replace !== true) {
          return json({
            error: "Já existem zonas gravadas no inventário.",
            recovery: "Use a importação de arquivo para atualizar as zonas existentes, edite registros individualmente ou envie replace=true para recriá-las do zero (as zonas atuais serão substituídas).",
            zones: existing.map(({ zone, reviewedAt }) => ({ zone, reviewedAt })),
          }, 409);
        }
        let zones;
        try {
          zones = scaffoldManagedZones({
            ns1Address,
            ns2Address,
            hoda5Address: optionalIpv4(body, "hoda5Address"),
            teintinuAddress: optionalIpv4(body, "teintinuAddress"),
            netAddress: optionalIpv4(body, "netAddress"),
            mailAddress: optionalIpv4(body, "mailAddress"),
          });
        } catch (error) {
          return json({
            error: error instanceof Error ? error.message : "Não foi possível criar as zonas do zero.",
          }, 400);
        }
        const now = new Date().toISOString();
        const saved = inventory.saveDnsZoneFiles(zones, now);
        const reviewed = saved.map((file) => inventory.reviewDnsZoneFile(file.zone, now));
        return json({
          zones: reviewed,
          message: "Zonas criadas do zero com SOA, NS do ápice e glue de ns1/ns2, e marcadas como revisadas. Nenhum servidor foi alterado; a instalação do BIND9 pode ser executada agora.",
        }, 201);
      }

      const zoneReviewAction = url.pathname.match(/^\/api\/projects\/net\/dns-zones\/([^/]+)\/review$/);
      if (zoneReviewAction && request.method === "POST") {
        const zone = zoneName(zoneReviewAction[1]);
        if (!zone) {
          return json({ error: "A zona deve ser hoda5.com ou teintinu.com." }, 400);
        }
        if (!inventory.getDnsZoneFile(zone)) {
          return json({ error: `A zona ${zone} ainda não foi importada.` }, 409);
        }
        const reviewedAt = new Date().toISOString();
        const file = inventory.reviewDnsZoneFile(zone, reviewedAt);
        return json({
          zone: file,
          reviewedAt,
          message: `Revisão de ${zone} registrada. A instalação do BIND9 continua bloqueada até as duas zonas serem revisadas.`,
        });
      }

      const zoneRecordAction = url.pathname.match(/^\/api\/projects\/net\/dns-zones\/([^/]+)\/records$/);
      if (zoneRecordAction && (request.method === "PUT" || request.method === "DELETE")) {
        const zone = zoneName(zoneRecordAction[1]);
        if (!zone) {
          return json({ error: "A zona deve ser hoda5.com ou teintinu.com." }, 400);
        }
        const stored = inventory.getDnsZoneFile(zone);
        if (!stored) {
          return json({ error: `A zona ${zone} ainda não foi importada.` }, 409);
        }
        const body = await readJson(request);
        const name = requiredString(body, "name");
        const type = recordType(body.type);
        if (!type) {
          return json({ error: `O tipo de registro deve ser um destes: ${dnsRecordTypes.join(", ")}.` }, 400);
        }
        try {
          const parsed = parseDnsZone(zone, stored.contents);
          const records = request.method === "DELETE"
            ? removeDnsRecord(zone, parsed.records, name, type)
            : upsertDnsRecord(zone, parsed.records, {
              name,
              type,
              data: requiredString(body, "data"),
              ttl: typeof body.ttl === "number" ? body.ttl : null,
            });
          const contents = renderDnsZone(zone, records, { defaultTtl: parsed.defaultTtl });
          parseDnsZone(zone, contents);
          const updated = inventory.saveDnsZoneContents(zone, contents, new Date().toISOString());
          return json({
            zone: updated,
            records: recordsForDisplay(zone, updated.contents),
            message: request.method === "DELETE"
              ? `Registro ${type} de ${name} removido da cópia local da zona ${zone}. Nenhum servidor foi alterado; use o wizard do BIND9 para publicar a zona atualizada.`
              : `Registro ${type} de ${name} gravado na cópia local da zona ${zone}. Nenhum servidor foi alterado; use o wizard do BIND9 para publicar a zona atualizada.`,
          });
        } catch (error) {
          return json({
            error: error instanceof Error ? error.message : "Não foi possível alterar o registro.",
          }, 400);
        }
      }

      if (url.pathname === "/api/projects/net/dns" && request.method === "GET") {
        return json({
          services: inventory.listDnsServiceStatuses(),
          checks: inventory.listDnsServiceChecks(),
          operations: readDnsServiceOperations(inventory),
          delegations: inventory.listDnsDelegations(),
          zones: inventory.listDnsZoneFiles().map((file) => ({
            zone: file.zone,
            importedAt: file.importedAt,
            reviewedAt: file.reviewedAt,
            summary: file.summary,
            warnings: file.warnings,
          })),
          transferSecretConfigured: inventory.getTsigSecret(transferSecretName) !== null,
        });
      }

      if (url.pathname === "/api/backup/export" && request.method === "POST") {
        const body = await readJson(request);
        const password = requiredString(body, "password");
        let backup;
        try {
          backup = await createBackup(password, inventory);
        } catch (error) {
          if (error instanceof BackupPasswordError || error instanceof BackupFormatError) {
            return json({ error: error.message }, 400);
          }
          throw error;
        }
        inventory.setSetting("last-backup-at", backup.manifest.createdAt);
        const stamp = backup.manifest.createdAt.replace(/[:.]/g, "-");
        return new Response(Buffer.from(backup.bytes), {
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Disposition": `attachment; filename="kube-node-manager-${stamp}.knmbackup"`,
            "Cache-Control": "no-store",
            "X-Backup-Created-At": backup.manifest.createdAt,
          },
        });
      }

      if (url.pathname === "/api/projects/net/glue-confirmation" && request.method === "POST") {
        const body = await readJson(request);
        const role = body.role;
        if (role !== "ns1" && role !== "ns2") {
          return json({ error: "O papel deve ser ns1 ou ns2." }, 400);
        }
        const nodes = inventory.listNodes();
        await refreshNameserverIpv4s(nodes, inventory, resolveNodeIpv4);
        const node = inventory.listNodes().find((candidate) => candidate.dnsRole === role);
        if (!node) {
          return json({ error: `Atribua um VPS ao papel ${role.toUpperCase()} antes de confirmar o glue.` }, 409);
        }
        const ipv4 = node.systemInfo?.publicIpv4;
        if (!ipv4 || node.systemInfo?.publicIpv4Error) {
          return json({ error: `O IPv4 atual de ${node.host} não foi confirmado pelo peer. Atualize a detecção antes de confirmar o glue.` }, 409);
        }
        const confirmedAt = new Date().toISOString();
        inventory.confirmNameserverGlue(role, node.host, ipv4, confirmedAt);
        return json({
          confirmation: { role, host: node.host, ipv4, confirmedAt },
          message: "Confirmação manual salva. O app não verifica diretamente o cadastro no Name.com.",
        });
      }

      if (url.pathname === "/api/projects/net/dns-record/sync" && request.method === "POST") {
        if (url.searchParams.get("refresh") === "1") {
          await refreshNameserverIpv4s(inventory.listNodes(), inventory, resolveNodeIpv4);
        }
        const body = await readJson(request).catch(() => ({} as Record<string, unknown>));
        try {
          const result = await reconcileDns({
            inventory,
            publish: body.publish !== false,
          });
          return json({
            status: result.status,
            changed: result.changed,
            history: result.history,
            message: result.status.state === "in-sync"
              ? result.changed
                ? `Registro ${result.status.recordName} publicado automaticamente (${result.status.addresses.join(", ")}).`
                : `Registro ${result.status.recordName} já está sincronizado com o cluster.`
              : result.status.detail,
          });
        } catch (error) {
          if (error instanceof ProjectDnsError) {
            return json({ code: error.code, error: error.message, recovery: error.recovery }, error.status);
          }
          throw error;
        }
      }

      if (url.pathname === "/api/projects/net/dns-policy" && request.method === "PUT") {
        const body = await readJson(request);
        const rawHosts = body.allowedHosts;
        if (!Array.isArray(rawHosts) || rawHosts.some((host) => typeof host !== "string")) {
          return json({ error: "allowedHosts deve ser uma lista de hostnames de nós." }, 400);
        }
        const nodes = inventory.listNodes();
        const unknown = (rawHosts as string[]).filter((host) => !nodes.some((node) => node.host === host));
        if (unknown.length > 0) {
          return json({ error: `Nós não cadastrados: ${unknown.join(", ")}.` }, 400);
        }
        const policy: ProjectDnsPolicy = { projectId: "net", allowedHosts: rawHosts as string[] };
        const saved = inventory.saveProjectDnsPolicy(policy);
        return json({
          policy: saved,
          message: saved.allowedHosts.length === 0
            ? "Sem restrição de nós: o registro acompanha os endereços anunciados pelo Ingress."
            : `O projeto net.teintinu.com só pode ser publicado nos nós: ${saved.allowedHosts.join(", ")}. Endereços de outros nós são descartados e reportados.`,
        });
      }

      if (url.pathname === "/api/projects/net/delegation/validate" && request.method === "POST") {
        const nodes = inventory.listNodes();
        const source = nodes.find((node) => node.dnsRole === "ns1") ?? nodes.find((node) => node.dnsRole === "ns2");
        if (!source) {
          return json({ error: "Atribua NS1 ou NS2 a um VPS antes de validar a delegação pública." }, 409);
        }
        const primary = nodes.find((node) => node.dnsRole === "ns1") ?? source;
        const primaryAddress = primary.systemInfo?.publicIpv4;
        if (!primaryAddress) {
          return json({
            error: "O IPv4 público do NS1 ainda não foi observado.",
            recovery: "Execute o diagnóstico dos nós para detectar o IPv4 pelo peer antes de validar a delegação pública.",
          }, 409);
        }
        let probes;
        try {
          probes = await probeDns(source, {
            primaryAddress,
            expectedSecondaryAddress: nodes.find((node) => node.dnsRole === "ns2")?.systemInfo?.publicIpv4 ?? undefined,
          });
        } catch (error) {
          if (error instanceof DnsServiceError) {
            return json({ code: error.code, error: error.message, recovery: error.recovery }, error.status);
          }
          throw error;
        }
        const checkedAt = new Date().toISOString();
        const services = inventory.listDnsServiceStatuses();
        for (const probe of probes) {
          const existing = inventory.getDnsDelegation(probe.zone);
          const ds = probe.publicDs.length > 0
            ? probe.publicDs
            : services.flatMap((service) => service.dsRecords).filter((record) => record.zone === probe.zone);
          inventory.saveDnsDelegation({
            zone: probe.zone,
            nameservers: probe.publicNameservers,
            ds,
            confirmedAt: existing?.confirmedAt ?? checkedAt,
            lastCheckedAt: checkedAt,
            lastCheckValidated: probe.validated,
            lastCheckDetail: probe.detail,
          });
        }
        return json({
          probes,
          delegations: inventory.listDnsDelegations(),
          message: probes.every((probe) => probe.validated)
            ? "Delegação pública validada para as duas zonas: NS, DS e resolução de net.teintinu.com conferem."
            : "A validação pública encontrou pendências. Corrija no registrador e valide novamente; o app não altera a delegação.",
        });
      }

      const deployAction = url.pathname.match(/^\/api\/projects\/([^/]+)\/deploy$/);
      if (deployAction && request.method === "GET") {
        const projectId = decodeURIComponent(deployAction[1] ?? "") as DeployProjectId;
        if (projectId !== "auth" && projectId !== "net") {
          return json({ error: `Projeto '${projectId}' não pode ser implantado.` }, 404);
        }
        return json({ operation: readDeployOperations()[projectId] ?? null });
      }

      if (deployAction && request.method === "POST") {
        const projectId = decodeURIComponent(deployAction[1] ?? "") as DeployProjectId;
        if (projectId !== "auth" && projectId !== "net") {
          return json({ error: `Projeto '${projectId}' não pode ser implantado.` }, 404);
        }
        const current = readDeployOperations()[projectId];
        if (current?.state === "running") {
          return json({ error: `A implantação de ${projectId} já está em andamento.` }, 409);
        }
        const controlPlane = inventory.listNodes().find((node) => node.role === "control-plane");
        if (!controlPlane) {
          return json({ error: "Nenhum control plane cadastrado para implantar o projeto." }, 409);
        }
        const body = await readJson(request);
        if (body.confirmed !== true) {
          return json({
            error: "A implantação exige confirmação explícita.",
            hint: "Envie {\"confirmed\": true}. O app aplica Namespace, Secrets, workloads e Ingress no cluster.",
          }, 400);
        }
        const adminSecretName = `keycloak-admin:${projectId}`;
        const databaseSecretName = `keycloak-db:${projectId}`;
        const adminPassword = inventory.getTsigSecret(adminSecretName) ?? randomPassword();
        if (!inventory.getTsigSecret(adminSecretName)) {
          inventory.saveTsigSecret(adminSecretName, adminPassword, new Date().toISOString());
        }
        const postgresPassword = inventory.getTsigSecret(databaseSecretName) ?? randomPassword();
        if (!inventory.getTsigSecret(databaseSecretName)) {
          inventory.saveTsigSecret(databaseSecretName, postgresPassword, new Date().toISOString());
        }
        const acmeEmail = typeof body.acmeEmail === "string" && body.acmeEmail.includes("@")
          ? body.acmeEmail
          : "josefernandotolentino@gmail.com";
        const managerImage = typeof body.managerImage === "string" && body.managerImage.trim() !== ""
          ? body.managerImage.trim()
          : process.env.KUBE_NODE_MANAGER_MANAGER_IMAGE?.trim() || "kube-node-manager:runtime";
        let oidc: import("./project-deploy.ts").ManagerOidcEnv | null = null;
        if (projectId === "net") {
          const keycloakPassword = inventory.getTsigSecret("keycloak-admin:auth");
          const automationSecret = inventory.getTsigSecret("keycloak-automation");
          const keycloakConfig = automationSecret
            ? {
              baseUrl: "https://auth.hoda5.com",
              realm: "master",
              clientId: "knm-automation",
              clientSecret: automationSecret,
            }
            : keycloakPassword
              ? {
                baseUrl: "https://auth.hoda5.com",
                realm: "master",
                username: "admin",
                password: keycloakPassword,
              }
              : null;
          if (keycloakConfig) {
            try {
              const client = await ensureManagerOidcClient(keycloakConfig, {
                clientId: "net-teintinu-manager",
                publicUrl: "https://net.teintinu.com",
              });
              let sessionSecret = inventory.getTsigSecret("session-secret:net");
              if (!sessionSecret) {
                sessionSecret = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
                inventory.saveTsigSecret("session-secret:net", sessionSecret, new Date().toISOString());
              }
              const allowedEmails = (inventory.getSetting("manager-allowed-emails") ?? defaultManagerAllowedEmails.join(","))
                .split(",")
                .map((email) => email.trim().toLowerCase())
                .filter(Boolean);
              oidc = {
                issuer: client.issuer,
                clientId: client.clientId,
                clientSecret: client.clientSecret,
                publicUrl: "https://net.teintinu.com",
                allowedEmails,
                sessionSecret,
              };
            } catch (error) {
              return json({
                error: error instanceof Error ? error.message : "Não foi possível preparar o login do gerenciador.",
                recovery: error instanceof Error && "recovery" in error
                  ? String((error as { recovery?: string }).recovery ?? "")
                  : "Confirme que o auth.hoda5.com está publicado e tente novamente.",
              }, 502);
            }
          }
        }
        const context = buildDeployContext(projectId, { adminPassword, postgresPassword }, {
          acmeEmail,
          managerImage,
          oidc,
        });
        const operation: DeployOperationView = {
          projectId,
          state: "running",
          phase: "queued",
          message: "Implantação iniciada.",
          steps: [],
          startedAt: new Date().toISOString(),
          finishedAt: null,
          result: null,
          error: null,
        };
        writeDeployOperation(operation);
        const updateProgress = (progress: DeployProgress) => {
          operation.phase = progress.stepId ?? operation.phase;
          operation.message = progress.message;
          if (progress.stepId) {
            const step = {
              stepId: progress.stepId,
              state: progress.state ?? "running",
              message: progress.message,
            };
            const index = operation.steps.findIndex((candidate) => candidate.stepId === progress.stepId);
            if (index < 0) operation.steps.push(step);
            else operation.steps[index] = step;
          }
          writeDeployOperation(operation);
        };
        void (async () => {
          try {
            await ensureCertManagerRemote(controlPlane, context, updateProgress);
            if (projectId === "auth") {
              await deployKeycloak(controlPlane, context, updateProgress);
            } else {
              await deployManager(controlPlane, context, updateProgress);
            }
            const verification = await verifyProjectDeployment(controlPlane, context, updateProgress);
            operation.result = {
              projectId,
              namespace: context.namespace,
              hostname: context.hostname,
              image: projectId === "net" ? context.managerImage : context.keycloakImage,
              ingressName: context.ingressName,
              tlsSecretName: context.tlsSecretName,
              adminSecret: projectId === "auth" ? adminPassword : null,
              message: verification.certificateReady
                ? `${context.hostname} publicado com certificado válido (HTTPS ${verification.httpsStatus ?? "?"}).`
                : `${context.hostname} aplicado; o certificado ainda está pendente. Confira a delegação DNS do domínio.`,
            };
            operation.state = "succeeded";
            operation.phase = "complete";
            operation.message = operation.result.message;
          } catch (error) {
            operation.state = "failed";
            operation.phase = "failed";
            operation.error = error instanceof DeployError
              ? { code: error.code, message: error.message, recovery: error.recovery }
              : {
                code: "DEPLOY_FAILED",
                message: error instanceof Error ? error.message : "Falha desconhecida na implantação.",
                recovery: "Verifique os eventos do cluster e repita a implantação. Recursos já aplicados são idempotentes.",
              };
            operation.message = operation.error.message;
            operation.steps = operation.steps.map((step) =>
              step.state === "running" ? { ...step, state: "failed" } : step,
            );
          } finally {
            operation.finishedAt = new Date().toISOString();
            writeDeployOperation(operation);
          }
        })();
        return json({ operation }, 202);
      }

      const managerImageAction = url.pathname.match(/^\/api\/projects\/([^/]+)\/image$/);
      if (managerImageAction && request.method === "GET") {
        if (decodeURIComponent(managerImageAction[1] ?? "") !== "net") {
          return json({ error: "Somente o projeto net usa a imagem local do gerenciador." }, 404);
        }
        return json({
          capability: managerImageStatus,
          operation: readManagerImageOperation(),
        });
      }

      const managerImageBuildAction = url.pathname.match(/^\/api\/projects\/([^/]+)\/image\/build$/);
      if (managerImageBuildAction && request.method === "POST") {
        if (decodeURIComponent(managerImageBuildAction[1] ?? "") !== "net") {
          return json({ error: "Somente o projeto net usa a imagem local do gerenciador." }, 404);
        }
        if (!managerImageStatus.available) {
          return json({
            code: "IMAGE_BUILD_UNAVAILABLE",
            error: managerImageStatus.reason || "O build automático da imagem não está disponível.",
            recovery: managerImageUnavailableRecovery,
          }, 409);
        }
        const controlPlane = inventory.listNodes().find((node) => node.role === "control-plane");
        if (!controlPlane) {
          return json({ error: "Nenhum control plane cadastrado para importar a imagem." }, 409);
        }
        const current = readManagerImageOperation();
        if (managerImageRun || current?.state === "running") {
          return json({
            started: false,
            operation: current,
            message: "O build da imagem já está em andamento.",
          }, 202);
        }
        const operation: ManagerImageOperationView = {
          state: "running",
          phase: "queued",
          message: "Build da imagem iniciado.",
          steps: [],
          startedAt: new Date().toISOString(),
          finishedAt: null,
          result: null,
          error: null,
        };
        writeManagerImageOperation(operation);
        const updateImageProgress = (progress: ManagerImageProgress) => {
          operation.phase = progress.stepId;
          operation.message = progress.message;
          const step = { stepId: progress.stepId, state: progress.state, message: progress.message };
          const index = operation.steps.findIndex((candidate) => candidate.stepId === progress.stepId);
          if (index < 0) operation.steps.push(step);
          else operation.steps[index] = step;
          writeManagerImageOperation(operation);
        };
        managerImageRun = (async () => {
          try {
            const result = await buildManagerImageRemote(controlPlane, {
              config: managerImageConfig,
              capability: managerImageStatus,
              lastImportedImageId: inventory.getSetting("manager-image-imported-id"),
              onProgress: updateImageProgress,
            });
            if (result.imported && result.imageId) {
              inventory.setSetting("manager-image-imported-id", result.imageId);
            }
            operation.state = "succeeded";
            operation.phase = "complete";
            operation.message = result.detail;
            operation.result = result;
          } catch (error) {
            operation.state = "failed";
            operation.phase = "failed";
            operation.error = error instanceof ManagerImageError
              ? { code: error.code, message: error.message, recovery: error.recovery }
              : {
                code: "IMAGE_BUILD_FAILED",
                message: error instanceof Error ? error.message : "Falha desconhecida no build da imagem.",
                recovery: "Repita a preparação. Se persistir, confira o Docker do host e os logs do container.",
              };
            operation.message = operation.error.message;
            operation.steps = operation.steps.map((step) =>
              step.state === "running" ? { ...step, state: "failed" } : step,
            );
          } finally {
            operation.finishedAt = new Date().toISOString();
            writeManagerImageOperation(operation);
            managerImageRun = null;
          }
        })();
        return json({ started: true, operation }, 202);
      }

      if (url.pathname === "/api/projects/auth/keycloak-credentials" && request.method === "GET") {
        const password = inventory.getTsigSecret("keycloak-admin:auth");
        if (!password) {
          return json({
            error: "A senha do usuário inicial do Keycloak ainda não foi gerada.",
            recovery: "Abra a preparação do projeto auth e conclua a etapa publicada; o app gera a credencial e a guarda no inventário.",
          }, 404);
        }
        return json({
          username: "admin",
          password,
          realm: "master",
          consoleUrl: "https://auth.hoda5.com/admin/",
          hint: "O e-mail do certificado não é um usuário do Keycloak: o acesso inicial usa o usuário admin.",
        });
      }

      if (url.pathname === "/api/publications" && request.method === "GET") {
        const endpoint = await readEndpoint(inventory).catch(() => null);
        return json({
          publications: readProjectPublications(inventory),
          dnsHealth: readDnsHealth(inventory),
          clusterEndpoint: endpoint,
        });
      }

      if (url.pathname === "/api/publications/converge" && request.method === "POST") {
        const body = await request.json().catch(() => null) as { projectId?: unknown } | null;
        const requested = typeof body?.projectId === "string" ? body.projectId : null;
        const onlyProjectId = requested === "net" || requested === "auth" ? requested : undefined;
        if (requested && !onlyProjectId) {
          return json({ error: `Projeto '${requested}' não participa da publicação.` }, 400);
        }
        if (publicationRun) {
          return json({
            started: false,
            message: "A verificação já está em andamento.",
            publications: readProjectPublications(inventory),
            dnsHealth: readDnsHealth(inventory),
          }, 200);
        }
        publicationRun = (async () => {
          await detectAndFixControlPlane(inventory).catch(() => null);
          await convergePublications(inventory, { onlyProjectId });
        })().finally(() => {
          publicationRun = null;
        });
        return json({
          started: true,
          message: onlyProjectId
            ? `Verificação de ${onlyProjectId} iniciada.`
            : "Verificação iniciada.",
        }, 202);
      }

      if (url.pathname === "/api/cluster/images/import" && request.method === "POST") {
        const controlPlane = inventory.listNodes().find((node) => node.role === "control-plane");
        if (!controlPlane) {
          return json({ error: "Nenhum control plane cadastrado para importar a imagem." }, 409);
        }
        const image = url.searchParams.get("image")?.trim() ?? "";
        const contentType = request.headers.get("content-type") ?? "";
        if (!contentType.includes("application/octet-stream")) {
          return json({ error: "Envie o arquivo .tar como application/octet-stream." }, 415);
        }
        const length = Number(request.headers.get("content-length") ?? 0);
        if (length > 1200 * 1024 * 1024) {
          return json({ error: "A imagem excede o limite de 1,2 GB." }, 413);
        }
        const bytes = new Uint8Array(await request.arrayBuffer());
        if (bytes.byteLength === 0) {
          return json({ error: "O arquivo da imagem está vazio." }, 400);
        }
        const result = await importImageRemote(controlPlane, image, bytes);
        return json({ ...result, host: controlPlane.host });
      }

      if (url.pathname === "/api/nodes" && request.method === "POST") {
        return await addNode(request, inventory, inspectKey, trustKey);
      }

      const operationAction = url.pathname.match(/^\/api\/operations\/([^/]+)$/);
      if (operationAction && request.method === "GET") {
        const operationId = decodeURIComponent(operationAction[1] ?? "");
        const operation = operations.get(operationId) ?? readPersistedOperations()[operationId];
        if (operation) return json({ operation });
        // Sem histórico: devolve o estado atual do alvo para o painel não travar.
        return json({
          error: "Esta operação não está mais no histórico.",
          recovery: "O app preservou o estado real dos servidores. Feche e abra a preparação novamente para retomar do ponto correto.",
        }, 404);
      }

      const nodeStatusAction = url.pathname.match(/^\/api\/nodes\/([^/]+)\/status$/);
      if (nodeStatusAction && request.method === "GET") {
        const nodeHost = decodeURIComponent(nodeStatusAction[1] ?? "");
        const node = inventory.listNodes().find((candidate) => candidate.host === nodeHost);
        if (!node) {
          return json({ error: `Nó '${nodeHost}' não encontrado.` }, 404);
        }
        const statuses = await checkStatuses([node]);
        return json({ host: node.host, status: statuses.get(node.host) });
      }

      const dnsCheckAction = url.pathname.match(/^\/api\/nodes\/([^/]+)\/dns-service\/check$/);
      if (dnsCheckAction && request.method === "POST") {
        const nodeHost = decodeURIComponent(dnsCheckAction[1] ?? "");
        const node = inventory.listNodes().find((candidate) => candidate.host === nodeHost);
        if (!node) {
          return json({ error: `Nó '${nodeHost}' não encontrado.` }, 404);
        }
        if (node.dnsRole !== "ns1" && node.dnsRole !== "ns2") {
          return json({ error: "Atribua NS1 ou NS2 a este nó antes de verificar o BIND9." }, 409);
        }
        const check = await inspectDns(node, node.dnsRole);
        inventory.saveDnsServiceCheck(check);
        return json({
          check,
          message: check.installed
            ? `BIND9 ${check.bindVersion ?? ""} detectado em ${node.host}${check.serviceActive ? " e ativo" : " (serviço parado)"}.`.trim()
            : `Nenhuma instalação do BIND9 foi detectada em ${node.host}.`,
        });
      }

      if (url.pathname === "/api/projects/net/dns-service/converge" && request.method === "POST") {
        const operations = await convergeDnsServices(inventory);
        return json({
          operations,
          services: inventory.listDnsServiceStatuses(),
          checks: inventory.listDnsServiceChecks(),
        });
      }

      const dnsPrepareAction = url.pathname.match(/^\/api\/nodes\/([^/]+)\/dns-service$/);
      if (dnsPrepareAction && request.method === "POST") {
        const nodeHost = decodeURIComponent(dnsPrepareAction[1] ?? "");
        const nodes = inventory.listNodes();
        const node = nodes.find((candidate) => candidate.host === nodeHost);
        if (!node) {
          return json({ error: `Nó '${nodeHost}' não encontrado.` }, 404);
        }
        let autoCreatedZones = "";
        try {
          const ensured = await ensureManagedZones();
          if (ensured.created) autoCreatedZones = ensured.message;
        } catch (error) {
          if (error instanceof DnsServiceError) {
            return json({ code: error.code, error: error.message, recovery: error.recovery }, error.status);
          }
          throw error;
        }
        const zoneFiles = inventory.listDnsZoneFiles();
        const secret = inventory.getTsigSecret(transferSecretName) ?? generateTransferSecret();
        if (!inventory.getTsigSecret(transferSecretName)) {
          inventory.saveTsigSecret(transferSecretName, secret, new Date().toISOString());
        }
        let context;
        try {
          context = chooseDnsContext(node, nodes, zoneFiles, secret);
        } catch (error) {
          if (error instanceof DnsServiceError) {
            return json({ code: error.code, error: error.message, recovery: error.recovery }, error.status);
          }
          throw error;
        }
        await Promise.all(
          [context.primaryNode, context.secondaryNode].map((target) =>
            refreshNodeIpv4(target, inventory.listNodes(), inventory, resolveNodeIpv4),
          ),
        );
        const refreshedNode = inventory.listNodes().find((candidate) => candidate.host === nodeHost)!;
        try {
          context = chooseDnsContext(refreshedNode, inventory.listNodes(), zoneFiles, secret);
        } catch (error) {
          if (error instanceof DnsServiceError) {
            return json({ code: error.code, error: error.message, recovery: error.recovery }, error.status);
          }
          throw error;
        }
        try {
          assertDnsPreparationContext(context);
        } catch (error) {
          if (error instanceof DnsServiceError) {
            return json({ code: error.code, error: error.message, recovery: error.recovery }, error.status);
          }
          throw error;
        }
        if (activeDnsPreparations.has(nodeHost)) {
          return json({ error: `A preparação do serviço DNS de ${nodeHost} já está em andamento.` }, 409);
        }
        pruneOperations(operations);
        const operation: ApiOperation = {
          id: randomUUID(),
          kind: "dns-preparation",
          nodeHost,
          status: "running",
          phase: "queued",
          message: autoCreatedZones || "Preparação do serviço autoritativo iniciada.",
          steps: [],
        };
        operations.set(operation.id, operation);
        persistOperation(operation);
        activeDnsPreparations.add(nodeHost);
        void prepareDns(refreshedNode, context, (progress) => {
          trackProgress(operation, progress);
        })
          .then((result) => {
            inventory.saveDnsServiceStatus(result.status);
            operation.status = "succeeded";
            operation.phase = "complete";
            operation.message = result.message;
            operation.result = result;
            persistOperation(operation);
          })
          .catch((error: unknown) => {
            operation.status = "failed";
            operation.phase = "failed";
            operation.error = dnsApiError(error);
            operation.message = operation.error.message;
            const activeStep = [...operation.steps].reverse().find((step) => step.state === "running");
            if (activeStep) {
              activeStep.state = "failed";
              activeStep.message = operation.error.message;
            }
            inventory.saveDnsServiceStatus({
              host: nodeHost,
              role: context.role,
              status: "failed",
              bindVersion: null,
              zones: context.zoneFiles.map((file) => file.zone),
              dnssec: { signed: false, keys: [] },
              dsRecords: [],
              message: operation.error.message,
              verifiedAt: null,
            });
            persistOperation(operation);
          })
          .finally(() => activeDnsPreparations.delete(nodeHost));
        return json({ operation }, 202);
      }

      const prepareAction = url.pathname.match(/^\/api\/nodes\/([^/]+)\/prepare$/);
      const discoveryAction = url.pathname.match(/^\/api\/nodes\/([^/]+)\/discover$/);
      const firewallCheckAction = url.pathname.match(/^\/api\/nodes\/([^/]+)\/firewall-check$/);
      if (firewallCheckAction && request.method === "POST") {
        const targetHost = decodeURIComponent(firewallCheckAction[1] ?? "");
        const target = inventory.listNodes().find((candidate) => candidate.host === targetHost);
        if (!target) {
          return json({ error: `Nó '${targetHost}' não encontrado.` }, 404);
        }
        if (target.dnsRole !== "ns1" && target.dnsRole !== "ns2") {
          return json({ error: "Atribua ns1 ou ns2 ao nó antes de testar a porta DNS." }, 409);
        }
        const body = await readJson(request);
        const sourceHost = requiredString(body, "sourceHost");
        const source = inventory.listNodes().find((candidate) => candidate.host === sourceHost);
        if (!source) {
          return json({ error: `Nó de origem '${sourceHost}' não encontrado.` }, 404);
        }
        if (source.host === target.host) {
          return json({ error: "O teste precisa ser iniciado por outro nó." }, 400);
        }
        if (source.dnsRole !== (target.dnsRole === "ns1" ? "ns2" : "ns1")) {
          return json({
            error: "O teste de firewall DNS precisa ser iniciado pelo outro nameserver atribuído.",
            recovery: "Atribua as flags NS1 e NS2 aos dois VPS e execute o teste a partir do peer correspondente.",
          }, 409);
        }
        const checkKey = `${source.host}->${target.host}`;
        if (activeFirewallChecks.has(checkKey)) {
          return json({ error: "Já existe um teste de firewall em andamento entre esses nós." }, 409);
        }
        activeFirewallChecks.add(checkKey);
        try {
          const result: DnsFirewallCheck = await testDnsFirewall(source, target);
          inventory.saveDnsFirewallCheck(result);
          return json({ check: result });
        } finally {
          activeFirewallChecks.delete(checkKey);
        }
      }

      const dnsRoleAction = url.pathname.match(/^\/api\/nodes\/([^/]+)\/dns-role$/);
      if (dnsRoleAction && request.method === "PUT") {
        const nodeHost = decodeURIComponent(dnsRoleAction[1] ?? "");
        if (!inventory.listNodes().some((candidate) => candidate.host === nodeHost)) {
          return json({ error: `Nó '${nodeHost}' não encontrado.` }, 404);
        }
        const body = await readJson(request);
        const dnsRole = body.dnsRole;
        if (dnsRole !== "none" && dnsRole !== "ns1" && dnsRole !== "ns2") {
          return json({ error: "A função DNS deve ser 'none', 'ns1' ou 'ns2'." }, 400);
        }
        return json({ node: inventory.setDnsRole(nodeHost, dnsRole) });
      }

      if (discoveryAction && request.method === "POST") {
        const nodeHost = decodeURIComponent(discoveryAction[1] ?? "");
        const node = inventory.listNodes().find((candidate) => candidate.host === nodeHost);
        if (!node) {
          return json({ error: `Nó '${nodeHost}' não encontrado.` }, 404);
        }
        if (activeDiscoveries.has(nodeHost)) {
          return json({ error: `O diagnóstico de ${nodeHost} já está em andamento.` }, 409);
        }
        activeDiscoveries.add(nodeHost);
        try {
          try {
            const discovery = await discoverNode(node);
            const checkedAt = new Date().toISOString();
            inventory.updateNodeSystemInfo(nodeHost, {
              cpuCores: discovery.cpuCores,
              memoryMiB: discovery.memoryMiB,
              diskUsedGiB: discovery.rootDiskUsedGiB,
              diskTotalGiB: discovery.rootDiskTotalGiB,
            }, checkedAt);
            await refreshNodeIpv4(node, inventory.listNodes(), inventory, resolveNodeIpv4);
            return json({
              discovery,
              preflight: assessSystemDiscovery(discovery, node.role),
              node: inventory.listNodes().find((candidate) => candidate.host === nodeHost),
            });
          } catch (error) {
            const message = error instanceof Error ? error.message : "Falha desconhecida no diagnóstico.";
            inventory.recordNodeSystemInfoError(nodeHost, message, new Date().toISOString());
            throw error;
          }
        } catch (error) {
          if (error instanceof SystemDiscoveryError) {
            return json({
              code: "SYSTEM_DISCOVERY_INVALID_RESPONSE",
              error: error.message,
              recovery: "Confirme que o servidor executa Linux e tente novamente. O diagnóstico não altera configurações.",
            }, 502);
          }
          throw error;
        } finally {
          activeDiscoveries.delete(nodeHost);
        }
      }

      if (prepareAction && request.method === "POST") {
        const nodeHost = decodeURIComponent(prepareAction[1] ?? "");
        const nodes = inventory.listNodes();
        const node = nodes.find((candidate) => candidate.host === nodeHost);
        if (!node) {
          return json({ error: `Nó '${nodeHost}' não encontrado.` }, 404);
        }
        if (activeNodes.has(nodeHost)) {
          return json({ error: `A preparação de ${nodeHost} já está em andamento.` }, 409);
        }
        pruneOperations(operations);
        const operation: ApiOperation = {
          id: randomUUID(),
          kind: "node-preparation",
          nodeHost,
          status: "running",
          phase: "queued",
          message: "Preparação iniciada.",
          steps: [],
        };
        operations.set(operation.id, operation);
        persistOperation(operation);
        activeNodes.add(nodeHost);
        void (async () => {
          // Endpoint do cluster: DNS de infraestrutura, sem dependência de projeto.
          let joinUrl: string | undefined;
          if (node.role === "worker") {
            trackProgress(operation, {
              stepId: "dns-endpoint",
              state: "running",
              phase: "dns-endpoint",
              message: "Verificando e atualizando o endpoint público do cluster.",
            });
            let endpointNote = "";
            try {
              endpointNote = (await ensureEndpointRecord(inventory)).detail;
            } catch (error) {
              endpointNote = error instanceof Error
                ? error.message
                : "Não foi possível atualizar o registro do endpoint.";
            }
            const endpointStatus = await readEndpoint(inventory).catch(() => null);
            joinUrl = endpointStatus?.joinUrl;
            trackProgress(operation, {
              stepId: "dns-endpoint",
              state: "completed",
              phase: "dns-endpoint",
              message: [endpointStatus?.detail, endpointNote].filter(Boolean).join(" "),
            });
          }
          return prepareNode(node, nodes, (progress) => {
            trackProgress(operation, progress);
          }, undefined, { joinUrl });
        })()
          .then(async (result) => {
            // Configura o DNS autoritativo deste nameserver junto com a preparação do nó.
            // Isso remove a dependência circular: o projeto net precisa de DNS e o DNS
            // não depende do projeto.
            if (node.dnsRole === "ns1" || node.dnsRole === "ns2") {
              trackProgress(operation, {
                stepId: "dns-zones",
                state: "running",
                phase: "dns",
                message: "Criando/validando as zonas base do inventário.",
              });
              try {
                const ensured = await ensureManagedZones();
                trackProgress(operation, {
                  stepId: "dns-zones",
                  state: "completed",
                  phase: "dns",
                  message: ensured.created ? ensured.message : "Zonas base já existiam no inventário.",
                });
                trackProgress(operation, {
                  stepId: "dns-service",
                  state: "running",
                  phase: "dns",
                  message: "Verificando/instalando o BIND9 nos nameservers.",
                });
                const dnsOperations = await convergeDnsServices(inventory, {
                  check: inspectDns,
                  prepare: prepareDns,
                });
                const own = dnsOperations.find((candidate) => candidate.host === node.host);
                const ownReady = own?.state === "prepared";
                trackProgress(operation, {
                  stepId: "dns-service",
                  state: ownReady ? "completed" : "pending",
                  phase: "dns",
                  message: ownReady
                    ? own!.message
                    : own?.message ?? "O BIND9 continua sendo configurado automaticamente a cada 2 minutos.",
                });
                trackProgress(operation, {
                  stepId: "dns-verify",
                  state: ownReady ? "completed" : "pending",
                  phase: "dns",
                  message: ownReady
                    ? "Zonas respondendo em UDP/53 e TCP/53 e DNSSEC assinado."
                    : "A verificação do serviço autoritativo continua automaticamente; não é preciso repetir a preparação do nó.",
                });
              } catch (error) {
                const message = error instanceof Error ? error.message : "falha desconhecida ao configurar o DNS";
                trackProgress(operation, {
                  stepId: "dns-service",
                  state: "pending",
                  phase: "dns",
                  message: `${message} A configuração do BIND9 continua automaticamente a cada 2 minutos.`,
                });
              }
            }
            operation.status = "succeeded";
            operation.phase = "complete";
            operation.message = result.message;
            operation.result = result;
            persistOperation(operation);
          })
          .catch((error: unknown) => {
            operation.status = "failed";
            operation.phase = "failed";
            operation.error = preparationApiError(error);
            operation.message = operation.error.message;
            const activeStep = operation.steps.find((step) => step.state === "running");
            if (activeStep) {
              activeStep.state = "failed";
              activeStep.message = operation.error.message;
            }
            persistOperation(operation);
          })
          .finally(() => activeNodes.delete(nodeHost));
        return json({ operation }, 202);
      }

      const nodeAction = url.pathname.match(/^\/api\/nodes\/([^/]+)(?:\/(control-plane))?$/);
      if (nodeAction && request.method === "PUT" && nodeAction[2]) {
        const nodeHost = decodeURIComponent(nodeAction[1] ?? "");
        const node = inventory.assignControlPlane(nodeHost);
        return json({ node });
      }

      if (nodeAction && request.method === "DELETE" && !nodeAction[2]) {
        const nodeHost = decodeURIComponent(nodeAction[1] ?? "");
        const body = await readJson(request);
        if (body.confirmed !== true) {
          return json({ error: "A exclusão exige confirmação explícita." }, 400);
        }
        const nodes = inventory.listNodes();
        const node = nodes.find((candidate) => candidate.host === nodeHost);
        if (!node) {
          return json({ error: `Nó '${nodeHost}' não encontrado.` }, 404);
        }
        if (node.dnsRole !== "none") {
          return json(
            { error: `Remova a flag ${node.dnsRole.toUpperCase()} antes de excluir este nó do inventário.` },
            409,
          );
        }
        if (node.role === "control-plane" && nodes.length > 1) {
          return json(
            { error: "Defina outro control plane antes de excluir este nó." },
            409,
          );
        }
        if (!inventory.removeNode(nodeHost)) {
          return json({ error: `Nó '${nodeHost}' não encontrado.` }, 404);
        }
        return json({ removed: nodeHost });
      }

      return json({ error: "Rota não encontrada." }, 404);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Erro inesperado.";
      if (error instanceof PreparationError) {
        return json(
          {
            error: error.message,
            code: error.code,
            recovery: error.recovery,
          },
          error.status,
        );
      }
      if (error instanceof DnsServiceError) {
        return json(
          {
            error: error.message,
            code: error.code,
            recovery: error.recovery,
          },
          error.status,
        );
      }
      const problem = explainSshFailure(message);
      const status = isInternalError(error, message) ? 500 : problem.status;
      if (status === 500) {
        return json(
          {
            error: "O app encontrou um erro interno ao processar a solicitação.",
            code: "INTERNAL_ERROR",
            recovery: "Tente novamente. Se persistir, consulte os logs do container: nenhuma operação remota é iniciada sem validação prévia.",
          },
          500,
        );
      }
      return json(
        {
          error: problem.message,
          code: problem.code,
          recovery: problem.recovery,
        },
        status,
      );
    }
  };
}

function updateProgress(
  operation: ApiOperation,
  progress: PreparationProgress | DnsPreparationProgressLike,
): void {
  operation.phase = progress.phase;
  operation.message = progress.message;
  if (!progress.stepId || !progress.state) return;
  const index = operation.steps.findIndex((step) => step.stepId === progress.stepId);
  const step: OperationStep = {
    stepId: progress.stepId,
    state: progress.state,
    phase: progress.phase,
    message: progress.message,
  };
  if (index < 0) operation.steps.push(step);
  else operation.steps[index] = step;
}

interface DnsPreparationProgressLike {
  stepId?: string;
  state?: "pending" | "running" | "completed" | "skipped" | "failed";
  phase: string;
  message: string;
}

async function refreshNameserverIpv4s(
  nodes: ReturnType<Inventory["listNodes"]>,
  inventory: Inventory,
  resolveIpv4: typeof resolveNodeIpv4FromPeer,
): Promise<void> {
  const targets = nodes.filter((node) => node.dnsRole === "ns1" || node.dnsRole === "ns2");
  await Promise.all(targets.map((target) => refreshNodeIpv4(target, nodes, inventory, resolveIpv4)));
}

async function refreshNodeIpv4(
  target: ReturnType<Inventory["listNodes"]>[number],
  nodes: ReturnType<Inventory["listNodes"]>,
  inventory: Inventory,
  resolveIpv4: typeof resolveNodeIpv4FromPeer,
): Promise<void> {
  const preferredPeerRole = target.dnsRole === "ns1" ? "ns2" : target.dnsRole === "ns2" ? "ns1" : null;
  const peer = nodes.find((node) => node.host !== target.host && node.dnsRole === preferredPeerRole) ??
    nodes.find((node) => node.host !== target.host);
  const checkedAt = new Date().toISOString();
  if (!peer) {
    inventory.recordNodePublicIpv4Error(
      target.host,
      "Cadastre outro nó para detectar o IPv4 deste host a partir de um peer.",
      checkedAt,
    );
    return;
  }
  try {
    const ipv4 = await resolveIpv4(target, peer);
    inventory.updateNodePublicIpv4(target.host, ipv4, peer.host, checkedAt);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Falha desconhecida na consulta DNS do peer.";
    inventory.recordNodePublicIpv4Error(target.host, message, checkedAt);
  }
}

function preparationApiError(error: unknown): NonNullable<ApiOperation["error"]> {
  if (error instanceof PreparationError) {
    return {
      code: error.code,
      message: error.message,
      recovery: error.recovery,
    };
  }
  const problem = explainSshFailure(error instanceof Error ? error.message : "");
  return {
    code: problem.code,
    message: problem.message,
    recovery: problem.recovery,
  };
}

function dnsApiError(error: unknown): NonNullable<ApiOperation["error"]> {
  if (error instanceof DnsServiceError) {
    return {
      code: error.code,
      message: error.message,
      recovery: error.recovery,
    };
  }
  const problem = explainSshFailure(error instanceof Error ? error.message : "");
  return {
    code: problem.code,
    message: problem.message,
    recovery: problem.recovery,
  };
}

function pruneOperations(operations: Map<string, ApiOperation>): void {
  if (operations.size < 50) return;
  for (const [id, operation] of operations) {
    if (operation.status !== "running") operations.delete(id);
    if (operations.size < 40) break;
  }
}

function recordsForDisplay(zone: ManagedDnsZoneName, contents: string): DnsZoneRecord[] {
  try {
    return parseDnsZone(zone, contents).records.slice(0, maximumZoneRecordsReturned);
  } catch {
    return [];
  }
}

function optionalIpv4(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new Error(`O campo ${key} deve ser um texto com IPv4.`);
  }
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if (isIP(trimmed) !== 4) {
    throw new Error(`O campo ${key} deve ser um IPv4 válido.`);
  }
  return trimmed;
}

function zoneName(value: string | undefined): ManagedDnsZoneName | null {
  const normalized = decodeURIComponent(value ?? "").trim().toLowerCase();
  return (managedDnsZones as readonly string[]).includes(normalized)
    ? normalized as ManagedDnsZoneName
    : null;
}

function recordType(value: unknown): DnsRecordType | null {
  if (typeof value !== "string") return null;
  const upper = value.trim().toUpperCase();
  return (dnsRecordTypes as readonly string[]).includes(upper) ? upper as DnsRecordType : null;
}

/**
 * Origem efetiva da requisição.
 *
 * Atrás do Traefik o TLS termina no proxy e o pod recebe HTTP, então
 * `new URL(request.url).origin` daria `http://…` enquanto o navegador envia
 * `Origin: https://…`. O cabeçalho `x-forwarded-proto` corrige a comparação.
 * Sem isso, todo POST/PUT/DELETE pelo hostname público era recusado.
 */
export function effectiveOrigin(request: Request, url: URL): string {
  const forwarded = request.headers.get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  const scheme = forwarded === "https" || forwarded === "http"
    ? forwarded
    : url.protocol.replace(":", "");
  const host = request.headers.get("host") ?? url.host;
  return `${scheme}://${host}`;
}

const defaultAllowedHosts = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function isAllowedHost(header: string | null): boolean {
  if (header === null || header.trim() === "") return true;
  const hostname = header.trim().toLowerCase().replace(/:\d+$/, "");
  const extra = (process.env.KUBE_NODE_MANAGER_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  return defaultAllowedHosts.has(hostname) || extra.includes(hostname);
}

function isInternalError(error: unknown, message: string): boolean {
  if (error instanceof TypeError) return true;
  return /SQLITE|UNIQUE constraint|FOREIGN KEY|database is locked|Cannot read propert/i.test(message);
}

function parseProjectInput(body: Record<string, unknown>): ProjectInput {
  const text = (key: string): string => (typeof body[key] === "string" ? body[key] as string : "");
  const port = typeof body.port === "number" ? body.port : Number(text("port") || 0);
  return {
    id: text("id"),
    hostname: text("hostname"),
    name: text("name"),
    description: text("description"),
    repoUrl: text("repoUrl"),
    branch: text("branch") || defaultBranch,
    manifestPath: text("manifestPath") || defaultManifestPath,
    authMode: (text("authMode") || "none") as ProjectInput["authMode"],
    port,
    healthPath: text("healthPath") || healthCheckPath,
    zone: text("zone") || null,
  };
}

function projectErrorResponse(error: unknown): Response {
  if (error instanceof ProjectInputError) {
    return json({ error: error.message, field: error.field }, 400);
  }
  if (error instanceof ProjectConflictError) {
    return json({ error: error.message }, error.status);
  }
  throw error;
}

async function addNode(
  request: Request,
  inventory: Inventory,
  inspectKey: typeof inspectHostKey,
  trustKey: typeof trustHostKey,
): Promise<Response> {
  const body = await readJson(request);
  const host = requiredString(body, "host");
  const user = requiredString(body, "user");
  const port = body.port === undefined ? 22 : parsePort(body.port);
  const role = inventory.listNodes().some((node) => node.role === "control-plane")
    ? "worker"
    : "control-plane";
  const input: NodeInput = validateNodeInput({
    host,
    user,
    port,
    role,
  });
  if (inventory.listNodes().some((node) => node.host === input.host)) {
    return json({ error: `O nó '${input.host}' já está cadastrado.` }, 409);
  }

  const target = { host: input.host, port: input.port };
  const inspection = await inspectKey(target);
  if (!inspection.trusted) {
    const approvedFingerprint = body.approvedFingerprint;
    if (
      typeof approvedFingerprint !== "string" ||
      !inspection.fingerprints.includes(approvedFingerprint)
    ) {
      return json(
        {
          code: "HOST_KEY_CONFIRMATION_REQUIRED",
          host: input.host,
          fingerprints: inspection.fingerprints,
          message: "Confira o fingerprint por um canal confiável antes de aceitá-lo.",
        },
        428,
      );
    }
    await trustKey(target, approvedFingerprint);
  }

  const node = inventory.addNode(input);
  return json({ node }, 201);
}

async function readJson(
  request: Request,
  maximumBytes = 16_384,
): Promise<Record<string, unknown>> {
  const contentLength = Number(request.headers.get("content-length") ?? 0);
  if (contentLength > maximumBytes) {
    throw new Error("Corpo da requisição excede o limite.");
  }
  const body = request.body;
  let text: string;
  if (body) {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maximumBytes) {
          await reader.cancel().catch(() => {});
          throw new Error("Corpo da requisição excede o limite.");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    text = new TextDecoder().decode(concatChunks(chunks, total));
  } else {
    text = "";
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("JSON inválido.");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("O corpo JSON deve ser um objeto.");
  }
  return value as Record<string, unknown>;
}

function randomPassword(): string {
  return randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "").slice(0, 16);
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function requiredString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Campo obrigatório inválido: ${key}.`);
  }
  return value.trim();
}

function parsePort(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error("A porta SSH deve ser um inteiro entre 1 e 65535.");
  }
  return value;
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

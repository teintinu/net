import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Activity,
  AlertCircle,
  ArrowUpCircle,
  Check,
  CircleHelp,
  Cloud,
  Command,
  Cpu,
  Database,
  HardDrive,
  LoaderCircle,
  MoreVertical,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
  Wrench,
  Copy,
  KeyRound,
} from "lucide-react";
import { InfrastructureSection } from "./infrastructure.tsx";

type Role = "control-plane" | "worker";
type DnsNodeRole = "none" | "ns1" | "ns2";

interface AuthSession {
  authentication: string;
  email: string | null;
  name: string | null;
  runtime?: {
    kind: "local" | "kubernetes";
    schedulersEnabled: boolean;
    label: string;
    webLabel: string;
    description: string;
  };
}
type ProjectStatus = "not-prepared" | "preparing" | "ready" | "failed";
type ProjectKind = "identity" | "cluster-manager";
type SshStatus = { state: "online" | "not-configured" | "offline"; detail?: string };
type KubernetesStatus = "Ready" | "Não Ready" | "Não ingressado" | "Não instalado" | "desconhecido";

interface Project {
  id: string;
  hostname: string;
  name: string;
  kind: ProjectKind;
  description: string;
  status: ProjectStatus;
  repoUrl: string;
  urls: string[];
  branch: string;
  manifestPath: string;
  authMode: ProjectAuthMode;
  port: number;
  healthPath: string;
  zone: string | null;
}

type ProjectAuthMode = "none" | "optional" | "required";

interface ProjectForm {
  id: string;
  hostname: string;
  name: string;
  description: string;
  repoUrl: string;
  urls: string;
  branch: string;
  manifestPath: string;
  authMode: ProjectAuthMode;
  port: string;
  healthPath: string;
  zone: string;
}

interface Node {
  host: string;
  user: string;
  port: number;
  role: Role;
  dnsRole: DnsNodeRole;
  systemInfo: {
    publicIpv4: string | null;
    publicIpv4PeerHost: string | null;
    publicIpv4CheckedAt: string | null;
    publicIpv4Error: string | null;
    cpuCores: number | null;
    memoryMiB: number | null;
    diskUsedGiB: number | null;
    diskTotalGiB: number | null;
    checkedAt: string | null;
    error: string | null;
  };
  createdAt: string;
  updatedAt: string;
  status: {
    ssh: SshStatus;
    kubernetes: KubernetesStatus;
  };
}

interface SystemDiscovery {
  osId: string;
  osVersion: string;
  osName: string;
  kernel: string;
  architecture: string;
  cpuCores: number;
  memoryMiB: number;
  rootDiskGiB: number;
  rootDiskUsedGiB: number;
  rootDiskTotalGiB: number;
  initSystem: "systemd" | "other";
  curlInstalled: boolean;
  adminAccess: "root" | "sudo" | "none";
  k3sState: "server-active" | "agent-active" | "stopped" | "not-installed";
  interfaces: string[];
  routes: string[];
  listeningSockets: string[];
  firewall: {
    ufwInstalled: boolean;
    ufwActive: boolean | "unknown";
    firewalldActive: boolean;
    aptGetAvailable: boolean;
    relevantRules: string[];
  };
  wireguard: {
    installed: boolean;
    queryable: boolean;
    interfaces: string[];
    peers: number;
    peersWithRecentHandshake: number;
  };
}

interface SystemPreflight {
  ready: boolean;
  findings: Array<{
    severity: "blocker" | "warning" | "info";
    code: string;
    message: string;
  }>;
}

interface DashboardResponse {
  nodes: Node[];
  dnsFirewallChecks: DnsFirewallCheck[];
  network: {
    total: number;
    sshOnline: number;
    sshOffline: number;
    sshNotConfigured: number;
    kubernetesReady: number;
    kubernetesUnknown: number;
  };
}

interface ProjectCatalogResponse {
  projects: Project[];
  clusterApiEndpoint: string;
}

interface ProjectPrepStep {
  id: string;
  title: string;
  detail: string;
  state: "validated" | "pending" | "blocked";
  kind: "auto" | "manual" | "info";
  manualInstructions?: string;
  manualData?: Array<{ label: string; value: string }>;
  resolution: string;
}

interface ProjectReadiness {
  project: Project;
  ready: boolean;
  steps: ProjectPrepStep[];
}

interface ZoneSummary {
  zone: ZoneName;
  recordCount: number;
  typeCounts: Partial<Record<string, number>>;
  soa: {
    primary: string;
    responsible: string;
    serial: number;
    refresh: number;
    retry: number;
    expire: number;
    minimum: number;
  };
  nameservers: string[];
  mail: { mxHosts: string[]; spf: boolean; dmarc: boolean; dkimSelectors: string[] };
  apexAddresses: string[];
  netRecord: { name: string; type: string; data: string } | null;
  nameserverAddresses: Record<string, string[]>;
}

interface ZoneWarning {
  code: string;
  message: string;
}

interface StoredZone {
  zone: ZoneName;
  contents: string;
  importedAt: string;
  reviewedAt: string | null;
  summary: ZoneSummary;
  warnings: ZoneWarning[];
}

interface ZoneRecord {
  name: string;
  type: string;
  ttl: number | null;
  data: string;
}

interface DnsServiceStatus {
  host: string;
  role: "ns1" | "ns2";
  status: "pending" | "prepared" | "failed";
  bindVersion: string | null;
  zones: ZoneName[];
  dnssec: { signed: boolean; keys: Array<{ zone: string; type: string; state: string }> };
  dsRecords: Array<{
    zone: string;
    keyTag: number;
    algorithm: number;
    digestType: number;
    digest: string;
  }>;
  message: string | null;
  verifiedAt: string | null;
  updatedAt: string;
}

interface DnsServiceCheck {
  host: string;
  role: "ns1" | "ns2";
  installed: boolean;
  bindVersion: string | null;
  serviceActive: boolean;
  managedConfig: boolean;
  zonesAnswered: string[];
  secondaryConfirmed: boolean;
  dnssecSigned: boolean;
  dsRecords: Array<{ zone: string; keyTag: number; algorithm: number; digestType: number; digest: string }>;
  checkedAt: string;
}

interface DnsServiceOperationView {
  host: string;
  role: "ns1" | "ns2";
  state: "idle" | "checking" | "installing" | "prepared" | "failed";
  phase: string;
  message: string;
  steps: Array<{ stepId: string; state: string; message: string }>;
  updatedAt: string;
  attempts: number;
  nextAttemptAt: string | null;
}

interface PublicationCheck {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

interface ProjectPublication {
  projectId: "auth" | "net";
  hostname: string;
  state: "waiting-dns" | "waiting-registrar" | "waiting-image" | "deploying" | "waiting-certificate" | "waiting-health" | "published" | "failed";
  checks: PublicationCheck[];
  detail: string;
  steps: Array<{ stepId: string; state: string; message: string }>;
  certificateReady: boolean;
  httpsStatus: string | null;
  updatedAt: string;
  attempts: number;
  nextAttemptAt: string | null;
}

interface DeployOperationView {
  projectId: "auth" | "net";
  state: "idle" | "running" | "succeeded" | "failed";
  phase: string;
  message: string;
  steps: Array<{ stepId: string; state: string; message: string }>;
  startedAt: string;
  finishedAt: string | null;
  result: {
    hostname: string;
    namespace: string;
    message: string;
    adminSecret: string | null;
  } | null;
  error: { code: string; message: string; recovery: string } | null;
}

interface ProjectDnsStatus {
  projectId: string;
  zone: string;
  recordName: string;
  state: "in-sync" | "pending" | "orphan" | "error";
  addresses: string[];
  publishedAddresses: string[];
  source: "ingress" | "service" | "nodes" | "none";
  ingress: { namespace: string; name: string; hosts: string[] } | null;
  lastCheckedAt: string | null;
  lastPublishedAt: string | null;
  detail: string;
}

interface ProjectDnsPayload {
  status: ProjectDnsStatus | null;
  policy: { projectId: string; allowedHosts: string[] };
  history: Array<{ projectId: string; at: string; action: string; detail: string }>;
}

interface DelegationProbe {
  zone: string;
  publicNameservers: string[];
  publicDs: Array<{ keyTag: number; algorithm: number; digestType: number; digest: string }>;
  publicAddresses: string[];
  soaSerial: string | null;
  validated: boolean;
  detail: string;
}

interface DnsDelegation {
  zone: ZoneName;
  nameservers: string[];
  ds: Array<{ zone: string; keyTag: number; algorithm: number; digestType: number; digest: string }>;
  confirmedAt: string;
  lastCheckedAt: string | null;
  lastCheckValidated: boolean;
  lastCheckDetail: string | null;
}

type ZoneName = "hoda5.com" | "teintinu.com";

interface ZoneFileSelection {
  fileName: string;
  contents: string;
}

interface DnsFirewallCheck {
  sourceHost: string;
  targetHost: string;
  targetAddress: string;
  udp53: boolean;
  tcp53: boolean;
  validated: boolean;
  checkedAt: string;
}

interface KeycloakCredentials {
  username: string;
  password: string;
  consoleUrl: string;
}

interface ManagerImageCapabilityView {
  available: boolean;
  image: string;
  contextPath: string | null;
  reason: string;
}

interface ManagerImageOperationView {
  state: "idle" | "running" | "succeeded" | "failed";
  phase: string;
  message: string;
  steps: Array<{ stepId: string; state: string; message: string }>;
  startedAt: string | null;
  finishedAt: string | null;
  result: { image: string; builtAt: string; detail: string } | null;
  error: { code: string; message: string; recovery: string } | null;
}

interface ManagerImagePayload {
  capability: ManagerImageCapabilityView;
  operation: ManagerImageOperationView | null;
}

interface ApiError {
  error?: string;
  code?: string;
  fingerprints?: string[];
  host?: string;
  message?: string;
  recovery?: string;
}

interface SshKeyStatus {
  generated: boolean;
  publicKey?: string;
}

interface PreparationOperation {
  id: string;
  kind?: "node-preparation" | "dns-preparation";
  nodeHost: string;
  status: "running" | "succeeded" | "failed";
  phase: string;
  message: string;
  steps: PreparationStep[];
  error?: {
    code: string;
    message: string;
    recovery: string;
  };
}

interface PreparationStep {
  stepId: string;
  state: "pending" | "running" | "completed" | "skipped" | "failed";
  phase: string;
  message: string;
}

interface AddNodeForm {
  host: string;
  user: string;
  port: string;
}

const emptyForm: AddNodeForm = { host: "", user: "", port: "22" };

const systemProjectIds = new Set(["auth", "net"]);

const emptyProjectForm: ProjectForm = {
  id: "",
  hostname: "",
  name: "",
  description: "",
  repoUrl: "",
  urls: "",
  branch: "production",
  manifestPath: "deploy/kubernetes.yaml",
  authMode: "none",
  port: "8080",
  healthPath: "/health",
  zone: "",
};

function downloadBase64(filename: string, base64: string): void {
  const binary = window.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }

    const finish = () => {
      window.clearTimeout(timeout);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timeout = window.setTimeout(finish, milliseconds);
    signal.addEventListener("abort", finish, { once: true });
  });
}

function App() {
  const [dashboard, setDashboard] = useState<DashboardResponse | null>(null);
  const [projectCatalog, setProjectCatalog] = useState<ProjectCatalogResponse | null>(null);
  const [projectPreparationTarget, setProjectPreparationTarget] = useState<Project | null>(null);
  const [projectReadiness, setProjectReadiness] = useState<ProjectReadiness | null>(null);
  const [projectReadinessError, setProjectReadinessError] = useState("");
  const [checkingProjectReadiness, setCheckingProjectReadiness] = useState(false);
  const [projectActionBusy, setProjectActionBusy] = useState("");
  const [projectActionError, setProjectActionError] = useState("");
  const [zoneFileSelections, setZoneFileSelections] = useState<Partial<Record<ZoneName, ZoneFileSelection>>>({});
  const [storedZones, setStoredZones] = useState<StoredZone[]>([]);
  const [dnsServices, setDnsServices] = useState<DnsServiceStatus[]>([]);
  const [dnsChecks, setDnsChecks] = useState<DnsServiceCheck[]>([]);
  const [dnsOperations, setDnsOperations] = useState<DnsServiceOperationView[]>([]);
  const [deployOperation, setDeployOperation] = useState<DeployOperationView | null>(null);
  const [managerImage, setManagerImage] = useState<ManagerImagePayload | null>(null);
  const [authSession, setAuthSession] = useState<AuthSession | null>(null);
  const [keycloakCredentials, setKeycloakCredentials] = useState<KeycloakCredentials | null>(null);
  const [keycloakCredentialsError, setKeycloakCredentialsError] = useState("");
  const [keycloakCredentialsBusy, setKeycloakCredentialsBusy] = useState(false);
  const [keycloakPasswordVisible, setKeycloakPasswordVisible] = useState(false);
  const [publications, setPublications] = useState<ProjectPublication[]>([]);
  const [deployBusy, setDeployBusy] = useState(false);
  const [imageBusy, setImageBusy] = useState(false);
  const [imageNotice, setImageNotice] = useState("");
  const [projectDns, setProjectDns] = useState<ProjectDnsPayload | null>(null);
  const [syncingRecord, setSyncingRecord] = useState(false);
  const [policyBusy, setPolicyBusy] = useState(false);

  const [scaffoldForm, setScaffoldForm] = useState({
    hoda5Address: "",
    teintinuAddress: "",
    netAddress: "",
    mailAddress: "",
  });
  const [dnsDelegations, setDnsDelegations] = useState<DnsDelegation[]>([]);
  const [delegationProbes, setDelegationProbes] = useState<DelegationProbe[]>([]);
  const [dnsOperation, setDnsOperation] = useState<PreparationOperation | null>(null);

  const [zoneRecordForm, setZoneRecordForm] = useState<{
    zone: ZoneName;
    name: string;
    type: string;
    data: string;
    ttl: string;
  }>({ zone: "teintinu.com", name: "net", type: "A", data: "", ttl: "" });
  const [firewallCheckTarget, setFirewallCheckTarget] = useState<{
    sourceHost: string;
    targetHost: string;
    checking: boolean;
    check?: DnsFirewallCheck;
    error?: string;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [filterErrors, setFilterErrors] = useState(false);
  const [query, setQuery] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [form, setForm] = useState<AddNodeForm>(emptyForm);
  const [submitting, setSubmitting] = useState(false);
  const [fingerprints, setFingerprints] = useState<string[]>([]);
  const [fingerprintConfirmed, setFingerprintConfirmed] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Node | null>(null);
  const [prepareTarget, setPrepareTarget] = useState<Node | null>(null);
  const [preparation, setPreparation] = useState<PreparationOperation | null>(null);
  const [preparationError, setPreparationError] = useState("");
  const [preparing, setPreparing] = useState(false);
  const [awaitingSsh, setAwaitingSsh] = useState(false);
  const [discoveryTarget, setDiscoveryTarget] = useState<Node | null>(null);
  const [discovery, setDiscovery] = useState<SystemDiscovery | null>(null);
  const [discoveryPreflight, setDiscoveryPreflight] = useState<SystemPreflight | null>(null);
  const [discoveryError, setDiscoveryError] = useState("");
  const [discoveringHost, setDiscoveringHost] = useState<string | null>(null);
  const refreshSequenceRef = useRef(0);
  const preparationAbortRef = useRef<AbortController | null>(null);
  const automaticPreparationHostRef = useRef<string | null>(null);
  const [sshKeyOpen, setSshKeyOpen] = useState(false);
  const [sshKeyStatus, setSshKeyStatus] = useState<SshKeyStatus>({ generated: false });
  const [sshKeyBusy, setSshKeyBusy] = useState(false);
  const [sshKeyCopied, setSshKeyCopied] = useState(false);
  const [backupOpen, setBackupOpen] = useState(false);
  const [backupPassword, setBackupPassword] = useState("");
  const [backupPasswordConfirm, setBackupPasswordConfirm] = useState("");
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupError, setBackupError] = useState("");
  const [backupNotice, setBackupNotice] = useState("");
  const [projectFormOpen, setProjectFormOpen] = useState(false);
  const [projectFormTarget, setProjectFormTarget] = useState<Project | null>(null);
  const [metadataTarget, setMetadataTarget] = useState<Project | null>(null);
  const [metadataRepo, setMetadataRepo] = useState("");
  const [metadataUrls, setMetadataUrls] = useState("");
  const [metadataBusy, setMetadataBusy] = useState(false);
  const [metadataError, setMetadataError] = useState("");
  const [projectForm, setProjectForm] = useState<ProjectForm>(emptyProjectForm);
  const [projectFormBusy, setProjectFormBusy] = useState(false);
  const [projectFormError, setProjectFormError] = useState("");
  const [deleteProjectTarget, setDeleteProjectTarget] = useState<Project | null>(null);
  const [deleteProjectConfirm, setDeleteProjectConfirm] = useState("");
  const [deleteProjectPassword, setDeleteProjectPassword] = useState("");
  const [deleteProjectError, setDeleteProjectError] = useState("");
  const [deleteProjectBusy, setDeleteProjectBusy] = useState(false);
  const [projectNotice, setProjectNotice] = useState("");

  const refresh = useCallback(async (initial = false) => {
    // Sequência evita que uma resposta atrasada sobrescreva uma mais recente.
    const sequence = refreshSequenceRef.current + 1;
    refreshSequenceRef.current = sequence;
    if (initial) setLoading(true);
    else setRefreshing(true);
    try {
      const response = await fetch("/api/nodes", { cache: "no-store" });
      const body = await response.json() as DashboardResponse | ApiError;
      if (!response.ok) {
        throw new Error(("error" in body && body.error) || "Não foi possível carregar os nós.");
      }
      if (sequence !== refreshSequenceRef.current) return;
      setDashboard(body as DashboardResponse);
      setError("");
    } catch (cause) {
      if (sequence !== refreshSequenceRef.current) return;
      setError(cause instanceof Error ? cause.message : "Erro inesperado ao carregar nós.");
    } finally {
      if (sequence === refreshSequenceRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    void refresh(true);
    void fetch("/api/projects", { cache: "no-store" })
      .then(async (response) => {
        const body = await response.json() as ProjectCatalogResponse | ApiError;
        if (!response.ok || !("projects" in body)) {
          throw new Error(
            "error" in body && body.error
              ? body.error
              : "Não foi possível carregar o catálogo de projetos.",
          );
        }
        setProjectCatalog(body);
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "Não foi possível carregar os projetos.");
      });
    void fetch("/api/ssh-key", { cache: "no-store" })
      .then(async (response) => {
        const body = await response.json() as SshKeyStatus & ApiError;
        if (!response.ok) throw new Error(body.error || "Não foi possível consultar a chave SSH.");
        setSshKeyStatus(body);
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "Não foi possível consultar a chave SSH.");
      });
    const interval = window.setInterval(() => void refresh(), 30_000);
    return () => window.clearInterval(interval);
  }, [refresh]);

  async function generateSshKey() {
    setSshKeyBusy(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/ssh-key", { method: "POST" });
      const body = await response.json() as SshKeyStatus & ApiError;
      if (!response.ok || !body.publicKey) throw new Error(formatApiError(body));
      setSshKeyStatus(body);
      setNotice("Chave SSH própria do app criada. Cadastre a chave pública em cada VPS.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível gerar a chave SSH.");
    } finally {
      setSshKeyBusy(false);
    }
  }

  async function loadManagerImage() {
    try {
      const response = await fetch("/api/projects/net/image", { cache: "no-store" });
      if (!response.ok) return;
      setManagerImage(await response.json() as ManagerImagePayload);
    } catch {
      // A publicação automática continua; o painel reavalia na próxima consulta.
    }
  }

  async function startManagerImageBuild() {
    await loadManagerImage();
    try {
      const response = await fetch("/api/projects/net/image/build", { method: "POST" });
      const body = await response.json() as ApiError & { operation?: ManagerImageOperationView | null };
      if (response.ok && body.operation) {
        const operation = body.operation;
        setManagerImage((current) => current ? { ...current, operation } : current);
      }
    } catch {
      // O motivo do build automático indisponível aparece no próprio wizard.
    }
  }

  async function loadKeycloakCredentials() {
    setKeycloakCredentialsBusy(true);
    setKeycloakCredentialsError("");
    try {
      const response = await fetch("/api/projects/auth/keycloak-credentials", { cache: "no-store" });
      const body = await response.json() as ApiError & { username?: string; password?: string; consoleUrl?: string };
      if (!response.ok || !body.password) throw new Error(formatApiError(body));
      setKeycloakCredentials({
        username: body.username ?? "admin",
        password: body.password,
        consoleUrl: body.consoleUrl ?? "https://auth.hoda5.com/admin/",
      });
    } catch (cause) {
      setKeycloakCredentialsError(
        cause instanceof Error ? cause.message : "Não foi possível carregar as credenciais do Keycloak.",
      );
    } finally {
      setKeycloakCredentialsBusy(false);
    }
  }

  async function openProjectPreparation(project: Project) {
    setProjectPreparationTarget(project);
    setProjectReadiness(null);
    setProjectReadinessError("");
    setProjectActionError("");
    setCheckingProjectReadiness(true);
    setDnsOperation(null);
    setDelegationProbes([]);
    setManagerImage(null);
    setKeycloakCredentials(null);
    setKeycloakCredentialsError("");
    setKeycloakPasswordVisible(false);
    if (project.id === "net") void startManagerImageBuild();
    void fetch("/api/publications/converge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: project.id }),
    }).catch(() => undefined);
    try {
      await reloadProjectReadiness(project, { refresh: true });
    } catch (cause) {
      setProjectReadinessError(
        cause instanceof Error ? cause.message : "Não foi possível validar o projeto.",
      );
    } finally {
      setCheckingProjectReadiness(false);
    }
  }

  async function reloadProjectReadiness(project: Project, options: { refresh?: boolean } = {}) {
    const query = options.refresh && project.id === "net" ? "?refresh=1" : "";
    const response = await fetch(
      `/api/projects/${encodeURIComponent(project.id)}/readiness${query}`,
      { cache: "no-store" },
    );
    const body = await response.json() as ApiError & {
      readiness?: ProjectReadiness;
      zones?: StoredZone[];
      dnsServiceStatuses?: DnsServiceStatus[];
      dnsServiceChecks?: DnsServiceCheck[];
      delegations?: DnsDelegation[];
      projectDns?: ProjectDnsPayload;
      dnsServiceOperations?: DnsServiceOperationView[];
      deployOperation?: DeployOperationView | null;
      publications?: ProjectPublication[];
    };
    if (!response.ok || !body.readiness) throw new Error(formatApiError(body));
    setProjectDns(body.projectDns ?? null);
    setDnsOperations(body.dnsServiceOperations ?? []);
    setDeployOperation(body.deployOperation ?? null);
    setPublications(body.publications ?? []);
    setProjectReadiness(body.readiness);
    setStoredZones(body.zones ?? []);
    setDnsServices(body.dnsServiceStatuses ?? []);
    setDnsChecks(body.dnsServiceChecks ?? []);
    setDnsDelegations(body.delegations ?? []);
    setProjectReadinessError("");
  }

  async function confirmProjectGlue(role: "ns1" | "ns2") {
    if (!projectPreparationTarget) return;
    setProjectActionBusy(`glue-${role}`);
    setProjectActionError("");
    try {
      const response = await fetch("/api/projects/net/glue-confirmation", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role }),
      });
      const body = await response.json() as ApiError;
      if (!response.ok) throw new Error(formatApiError(body));
      await reloadProjectReadiness(projectPreparationTarget);
    } catch (cause) {
      setProjectActionError(cause instanceof Error ? cause.message : "Não foi possível registrar a confirmação do glue.");
    } finally {
      setProjectActionBusy("");
    }
  }

  async function runProjectFirewallChecks() {
    if (!projectPreparationTarget) return;
    const ns1 = nodes.find((node) => node.dnsRole === "ns1");
    const ns2 = nodes.find((node) => node.dnsRole === "ns2");
    if (!ns1 || !ns2) {
      setProjectActionError("Atribua os papéis NS1 e NS2 a dois VPS antes de executar os testes.");
      return;
    }
    setProjectActionBusy("dns-peer-firewall");
    setProjectActionError("");
    try {
      const directions = [[ns1, ns2], [ns2, ns1]] as const;
      const checks = await Promise.all(directions.map(async ([source, target]) => {
        const response = await fetch(
          `/api/nodes/${encodeURIComponent(target.host)}/firewall-check`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sourceHost: source.host }),
          },
        );
        const body = await response.json() as ApiError & { check?: DnsFirewallCheck };
        if (!response.ok || !body.check) throw new Error(formatApiError(body));
        return body.check;
      }));
      await reloadProjectReadiness(projectPreparationTarget);
      if (checks.some((check) => !check.validated)) {
        setProjectActionError("Um ou mais testes não receberam resposta DNS completa. Veja o resultado por direção no próprio passo e corrija o serviço/firewall antes de repetir.");
      }
    } catch (cause) {
      try {
        await reloadProjectReadiness(projectPreparationTarget);
      } catch {
        setProjectReadinessError("Os testes terminaram, mas não foi possível atualizar o estado do wizard.");
      }
      setProjectActionError(cause instanceof Error ? cause.message : "Não foi possível executar os testes DNS.");
    } finally {
      setProjectActionBusy("");
    }
  }

  async function loadZoneFile(
    zone: ZoneName,
    event: React.ChangeEvent<HTMLInputElement>,
  ) {
    const file = event.currentTarget.files?.[0];
    if (!file) return;
    if (file.size > 256 * 1024) {
      setProjectActionError(`O arquivo de ${zone} excede o limite de 256 KiB.`);
      event.currentTarget.value = "";
      return;
    }
    try {
      const contents = await file.text();
      setZoneFileSelections((current) => ({
        ...current,
        [zone]: { fileName: file.name, contents },
      }));
      setProjectActionError("");
    } catch (cause) {
      setProjectActionError(cause instanceof Error
        ? `Não foi possível ler ${file.name}: ${cause.message}`
        : `Não foi possível ler o arquivo de zona ${zone}.`);
    }
  }

  async function importProjectZoneFiles() {
    if (!projectPreparationTarget) return;
    const hoda5 = zoneFileSelections["hoda5.com"];
    const teintinu = zoneFileSelections["teintinu.com"];
    if (!hoda5 || !teintinu) {
      setProjectActionError("Selecione os arquivos de zona de hoda5.com e teintinu.com.");
      return;
    }
    setProjectActionBusy("dns-zone-import");
    setProjectActionError("");
    try {
      const response = await fetch("/api/projects/net/dns-zones", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hoda5ZoneFile: hoda5.contents,
          teintinuZoneFile: teintinu.contents,
        }),
      });
      const body = await response.json() as ApiError;
      if (!response.ok) throw new Error(formatApiError(body));
      await reloadProjectReadiness(projectPreparationTarget);
      setZoneFileSelections({});
    } catch (cause) {
      setProjectActionError(cause instanceof Error ? cause.message : "Não foi possível importar as zonas DNS.");
    } finally {
      setProjectActionBusy("");
    }
  }

  async function reviewProjectZone(zone: ZoneName) {
    if (!projectPreparationTarget) return;
    setProjectActionBusy(`zone-review-${zone}`);
    setProjectActionError("");
    try {
      const response = await fetch(
        `/api/projects/net/dns-zones/${encodeURIComponent(zone)}/review`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
      );
      const body = await response.json() as ApiError;
      if (!response.ok) throw new Error(formatApiError(body));
      await reloadProjectReadiness(projectPreparationTarget);
      setNotice(`Revisão de ${zone} confirmada.`);
    } catch (cause) {
      setProjectActionError(cause instanceof Error ? cause.message : "Não foi possível confirmar a revisão da zona.");
    } finally {
      setProjectActionBusy("");
    }
  }

  async function createZonesFromScratch() {
    if (!projectPreparationTarget) return;
    setProjectActionBusy("zone-scaffold");
    setProjectActionError("");
    try {
      const response = await fetch("/api/projects/net/dns-zones/scaffold", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hoda5Address: scaffoldForm.hoda5Address.trim() || undefined,
          teintinuAddress: scaffoldForm.teintinuAddress.trim() || undefined,
          netAddress: scaffoldForm.netAddress.trim() || undefined,
          mailAddress: scaffoldForm.mailAddress.trim() || undefined,
          replace: storedZones.length > 0,
        }),
      });
      const body = await response.json() as ApiError & { message?: string };
      if (!response.ok) throw new Error(formatApiError(body));
      await reloadProjectReadiness(projectPreparationTarget);
      setNotice(body.message ?? "Zonas criadas do zero e marcadas como revisadas.");
      setProjectActionError("");
    } catch (cause) {
      setProjectActionError(cause instanceof Error ? cause.message : "Não foi possível criar as zonas do zero.");
    } finally {
      setProjectActionBusy("");
    }
  }

  async function saveProjectZoneRecord() {
    if (!projectPreparationTarget) return;
    const form = zoneRecordForm;
    if (form.data.trim() === "") {
      setProjectActionError("Informe o valor do registro antes de salvar.");
      return;
    }
    setProjectActionBusy(`zone-record-${form.zone}`);
    setProjectActionError("");
    try {
      const response = await fetch(
        `/api/projects/net/dns-zones/${encodeURIComponent(form.zone)}/records`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: form.name.trim(),
            type: form.type,
            data: form.data.trim(),
            ...(form.ttl.trim() === "" ? {} : { ttl: Number(form.ttl) }),
          }),
        },
      );
      const body = await response.json() as ApiError;
      if (!response.ok) throw new Error(formatApiError(body));
      await reloadProjectReadiness(projectPreparationTarget);
      setNotice(`Registro gravado na cópia local de ${form.zone}. Use o passo do BIND9 para publicar.`);
    } catch (cause) {
      setProjectActionError(cause instanceof Error ? cause.message : "Não foi possível gravar o registro.");
    } finally {
      setProjectActionBusy("");
    }
  }

  async function syncProjectRecord() {
    if (!projectPreparationTarget) return;
    setSyncingRecord(true);
    setProjectActionError("");
    try {
      const response = await fetch("/api/projects/net/dns-record/sync", { method: "POST" });
      const body = await response.json() as ApiError & { message?: string };
      if (!response.ok) throw new Error(formatApiError(body));
      await reloadProjectReadiness(projectPreparationTarget);
      setNotice(body.message ?? "Registro sincronizado.");
    } catch (cause) {
      setProjectActionError(cause instanceof Error ? cause.message : "Não foi possível sincronizar o registro.");
    } finally {
      setSyncingRecord(false);
    }
  }

  async function saveProjectDnsPolicy(host: string) {
    if (!projectPreparationTarget) return;
    const current = projectDns?.policy.allowedHosts ?? [];
    const next = current.includes(host) ? current.filter((item) => item !== host) : [...current, host];
    setPolicyBusy(true);
    setProjectActionError("");
    try {
      const response = await fetch("/api/projects/net/dns-policy", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ allowedHosts: next }),
      });
      const body = await response.json() as ApiError & { message?: string };
      if (!response.ok) throw new Error(formatApiError(body));
      await reloadProjectReadiness(projectPreparationTarget);
      setNotice(body.message ?? "Política de nós atualizada.");
    } catch (cause) {
      setProjectActionError(cause instanceof Error ? cause.message : "Não foi possível salvar a política de nós.");
    } finally {
      setPolicyBusy(false);
    }
  }

  async function deployProject() {
    if (!projectPreparationTarget) return;
    setDeployBusy(true);
    setProjectActionError("");
    setImageNotice("");
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectPreparationTarget.id)}/deploy`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmed: true }),
      });
      const body = await response.json() as ApiError & { operation?: DeployOperationView };
      if (!response.ok || !body.operation) throw new Error(formatApiError(body));
      let current = body.operation;
      setDeployOperation(current);
      while (current.state === "running") {
        await new Promise((resolve) => window.setTimeout(resolve, 3000));
        const polled = await fetch(`/api/projects/${encodeURIComponent(projectPreparationTarget.id)}/deploy`, { cache: "no-store" });
        const polledBody = await polled.json() as ApiError & { operation?: DeployOperationView | null };
        if (!polledBody.operation) break;
        current = polledBody.operation;
        setDeployOperation(current);
      }
      await reloadProjectReadiness(projectPreparationTarget);
      if (current.state === "succeeded") {
        setNotice(current.result?.message ?? "Projeto implantado.");
      } else {
        setProjectActionError(
          current.error ? `${current.error.message} ${current.error.recovery}` : current.message,
        );
      }
    } catch (cause) {
      setProjectActionError(cause instanceof Error ? cause.message : "Não foi possível implantar o projeto.");
    } finally {
      setDeployBusy(false);
    }
  }

  async function uploadManagerImage(file: File) {
    setImageBusy(true);
    setImageNotice("");
    setProjectActionError("");
    try {
      const response = await fetch("/api/cluster/images/import?image=kube-node-manager:local", {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: file,
      });
      const body = await response.json() as ApiError & { detail?: string; host?: string };
      if (!response.ok) throw new Error(formatApiError(body));
      setImageNotice(`${body.detail ?? "Imagem importada"} (${body.host ?? "control plane"}).`);
    } catch (cause) {
      setProjectActionError(cause instanceof Error ? cause.message : "Não foi possível importar a imagem.");
    } finally {
      setImageBusy(false);
    }
  }

  async function validateProjectDelegation() {
    if (!projectPreparationTarget) return;
    setProjectActionBusy("dns-delegation");
    setProjectActionError("");
    try {
      const response = await fetch("/api/projects/net/delegation/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const body = await response.json() as ApiError & {
        probes?: DelegationProbe[];
        message?: string;
      };
      if (!response.ok || !body.probes) throw new Error(formatApiError(body));
      setDelegationProbes(body.probes);
      await reloadProjectReadiness(projectPreparationTarget);
      if (body.probes.every((probe) => probe.validated)) {
        setNotice(body.message ?? "Delegação pública validada.");
      } else {
        setProjectActionError(body.message ?? "A validação pública encontrou pendências.");
      }
    } catch (cause) {
      setProjectActionError(cause instanceof Error ? cause.message : "Não foi possível validar a delegação pública.");
    } finally {
      setProjectActionBusy("");
    }
  }

  async function exportBackup() {
    setBackupError("");
    setBackupNotice("");
    if (backupPassword.length < 12) {
      setBackupError("A senha precisa ter pelo menos 12 caracteres.");
      return;
    }
    if (backupPassword !== backupPasswordConfirm) {
      setBackupError("As duas senhas não conferem.");
      return;
    }
    setBackupBusy(true);
    try {
      const response = await fetch("/api/backup/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: backupPassword }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as ApiError;
        throw new Error(formatApiError(body));
      }
      const blob = await response.blob();
      const disposition = response.headers.get("content-disposition") ?? "";
      const fileName = disposition.match(/filename="([^"]+)"/)?.[1] ?? "kube-node-manager.knmbackup";
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = fileName;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 4_000);
      setBackupNotice(`Backup criptografado gerado (${(blob.size / 1024).toFixed(1)} KiB). Guarde a senha: sem ela o arquivo não pode ser restaurado.`);
      setBackupPassword("");
      setBackupPasswordConfirm("");
    } catch (cause) {
      setBackupError(cause instanceof Error ? cause.message : "Não foi possível exportar o backup.");
    } finally {
      setBackupBusy(false);
    }
  }

  async function copySshPublicKey() {
    if (!sshKeyStatus.publicKey) return;
    try {
      await navigator.clipboard.writeText(sshKeyStatus.publicKey);
      setSshKeyCopied(true);
      window.setTimeout(() => setSshKeyCopied(false), 1800);
    } catch {
      setError("Não foi possível copiar automaticamente. Selecione e copie a chave pública exibida.");
    }
  }

  const nodes = dashboard?.nodes ?? [];
  const currentPrepareTarget = prepareTarget
    ? nodes.find((node) => node.host === prepareTarget.host) ?? prepareTarget
    : null;
  const visibleNodes = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    return nodes.filter((node) => {
      const matchesQuery =
        normalizedQuery === "" ||
        node.host.toLowerCase().includes(normalizedQuery) ||
        node.user.toLowerCase().includes(normalizedQuery);
      const matchesError = !filterErrors || node.status.ssh.state !== "online";
      return matchesQuery && matchesError;
    });
  }, [filterErrors, nodes, query]);

  async function submitNode(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    setError("");
    setNotice("");
    try {
      const payload: Record<string, unknown> = {
        host: form.host.trim(),
        user: form.user.trim(),
        port: Number(form.port || "22"),
      };
      if (fingerprints.length > 0) {
        if (!fingerprintConfirmed) {
          throw new Error("Confirme que verificou o fingerprint por um canal confiável.");
        }
        payload.approvedFingerprint = fingerprints[0];
      }
      const response = await fetch("/api/nodes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = await response.json() as ApiError & { node?: Node };
      if (response.status === 428 && body.code === "HOST_KEY_CONFIRMATION_REQUIRED") {
        setFingerprints(body.fingerprints ?? []);
        setFingerprintConfirmed(false);
        setError("");
        return;
      }
      if (!response.ok) throw new Error(formatApiError(body));
      setNotice(`Nó ${body.node?.host ?? form.host} adicionado ao inventário.`);
      resetAddForm();
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Erro inesperado ao adicionar nó.");
    } finally {
      setSubmitting(false);
    }
  }

  function resetAddForm() {
    setAddOpen(false);
    setForm(emptyForm);
    setFingerprints([]);
    setFingerprintConfirmed(false);
  }

  async function makeControlPlane(node: Node) {
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/api/nodes/${encodeURIComponent(node.host)}/control-plane`, {
        method: "PUT",
      });
      const body = await response.json() as ApiError;
      if (!response.ok) throw new Error(formatApiError(body));
      setNotice(`${node.host} definido como control plane no inventário local.`);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Erro inesperado.");
    }
  }

  async function setNodeDnsRole(node: Node, dnsRole: DnsNodeRole) {
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/api/nodes/${encodeURIComponent(node.host)}/dns-role`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dnsRole }),
      });
      const body = await response.json() as ApiError;
      if (!response.ok) throw new Error(formatApiError(body));
      setNotice(dnsRole === "none"
        ? `Flags DNS removidas de ${node.host}.`
        : `${node.host} definido como ${dnsRole.toUpperCase()}.`);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível alterar a flag DNS.");
    }
  }

  async function testDnsFirewall(node: Node) {
    const peerRole = node.dnsRole === "ns1" ? "ns2" : "ns1";
    const source = nodes.find((candidate) =>
      candidate.host !== node.host && candidate.dnsRole === peerRole,
    ) ?? nodes.find((candidate) => candidate.host !== node.host);
    if (!source) {
      setError("Cadastre o segundo VPS para validar o firewall a partir de outro nó.");
      return;
    }
    setFirewallCheckTarget({
      sourceHost: source.host,
      targetHost: node.host,
      checking: true,
    });
    try {
      const response = await fetch(
        `/api/nodes/${encodeURIComponent(node.host)}/firewall-check`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sourceHost: source.host }),
        },
      );
      const body = await response.json() as ApiError & { check?: DnsFirewallCheck };
      if (!response.ok || !body.check) throw new Error(formatApiError(body));
      setFirewallCheckTarget({
        sourceHost: source.host,
        targetHost: node.host,
        checking: false,
        check: body.check,
      });
    } catch (cause) {
      setFirewallCheckTarget({
        sourceHost: source.host,
        targetHost: node.host,
        checking: false,
        error: cause instanceof Error ? cause.message : "Falha ao testar o firewall DNS.",
      });
    }
  }

  async function removeNode() {
    if (!deleteTarget) return;
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/api/nodes/${encodeURIComponent(deleteTarget.host)}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmed: true }),
      });
      const body = await response.json() as ApiError;
      if (!response.ok) throw new Error(formatApiError(body));
      setNotice(`Cadastro de ${deleteTarget.host} removido. VPS, cluster e DNS não foram alterados.`);
      setDeleteTarget(null);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Erro inesperado.");
    }
  }

  async function discoverNode(node: Node) {
    setDiscoveryTarget(node);
    setDiscovery(null);
    setDiscoveryPreflight(null);
    setDiscoveryError("");
    setDiscoveringHost(node.host);
    try {
      const response = await fetch(`/api/nodes/${encodeURIComponent(node.host)}/discover`, {
        method: "POST",
      });
      const body = await response.json() as ApiError & {
        discovery?: SystemDiscovery;
        preflight?: SystemPreflight;
      };
      if (!response.ok || !body.discovery || !body.preflight) throw new Error(formatApiError(body));
      setDiscovery(body.discovery);
      setDiscoveryPreflight(body.preflight);
      await refresh();
    } catch (cause) {
      setDiscoveryError(cause instanceof Error ? cause.message : "Não foi possível diagnosticar o sistema.");
    } finally {
      setDiscoveringHost(null);
    }
  }

  async function prepareNode() {
    if (!prepareTarget) return;
    const target = nodes.find((node) => node.host === prepareTarget.host) ?? prepareTarget;
    if (!sshKeyStatus.generated) {
      setPreparationError("Gere a chave SSH do app e cadastre a chave pública no VPS antes de validar o acesso.");
      return;
    }
    const abortController = new AbortController();
    preparationAbortRef.current = abortController;
    setPreparing(true);
    setPreparation(null);
    setPreparationError("");
    setError("");
    setNotice("");
    try {
      while (!abortController.signal.aborted) {
        const startResponse = await fetch(
          `/api/nodes/${encodeURIComponent(target.host)}/prepare`,
          { method: "POST", signal: abortController.signal },
        );
        const startBody = await startResponse.json() as ApiError & {
          operation?: PreparationOperation;
        };
        if (!startResponse.ok || !startBody.operation) {
          throw new Error(formatApiError(startBody));
        }

        let current = startBody.operation;
        setPreparation(current);
        let lostOperation = false;
        while (current.status === "running") {
          await wait(1200, abortController.signal);
          if (abortController.signal.aborted) return;
          const statusResponse = await fetch(
            `/api/operations/${encodeURIComponent(current.id)}`,
            { cache: "no-store", signal: abortController.signal },
          );
          const statusBody = await statusResponse.json() as ApiError & {
            operation?: PreparationOperation;
          };
          if (!statusResponse.ok || !statusBody.operation) {
            // Operação saiu do histórico (reinício do app): reavalia o estado real e
            // recomeça a preparação — ela verifica o que já está feito e continua.
            lostOperation = true;
            break;
          }
          current = statusBody.operation;
          setPreparation(current);
        }
        if (lostOperation) {
          await refresh();
          if (abortController.signal.aborted) return;
          setPreparation(null);
          setPreparationError("");
          continue;
        }

        if (abortController.signal.aborted) return;
        if (
          current.status === "failed" &&
          current.error?.code === "SSH_AUTHENTICATION_FAILED"
        ) {
          setPreparation(current);
          setPreparationError(
            `${current.error.message} ${current.error.recovery} O app verificará o acesso novamente e continuará automaticamente quando a chave estiver autorizada.`,
          );
          setAwaitingSsh(true);
          const sshReady = await waitForSshAccess(
            target.host,
            abortController.signal,
            () => {},
          );
          setAwaitingSsh(false);
          if (!sshReady || abortController.signal.aborted) return;
          setPreparation(null);
          setPreparationError("");
          continue;
        }
        if (current.status === "failed") {
          setPreparationError(
            current.error
              ? `${current.error.message} ${current.error.recovery}`
              : current.message,
          );
          return;
        }
        setPreparationError("");
        await refresh();
        return;
      }
    } catch (cause) {
      if (!abortController.signal.aborted) {
        setPreparationError(cause instanceof Error ? cause.message : "Erro inesperado ao preparar o nó.");
      }
    } finally {
      if (preparationAbortRef.current === abortController) {
        preparationAbortRef.current = null;
      }
      setAwaitingSsh(false);
      setPreparing(false);
    }
  }

  async function waitForSshAccess(
    host: string,
    signal: AbortSignal,
    onDashboard: (nextDashboard: DashboardResponse | null) => void,
  ): Promise<boolean> {
    while (!signal.aborted) {
      await wait(3000, signal);
      if (signal.aborted) return false;
      // Endpoint leve: consulta apenas este nó em vez de disparar SSH em todos.
      const response = await fetch(`/api/nodes/${encodeURIComponent(host)}/status`, {
        cache: "no-store",
        signal,
      });
      const body = await response.json() as ApiError & { status?: { ssh: SshStatus } };
      if (!response.ok || !body.status) {
        throw new Error(formatApiError(body));
      }
      if (body.status.ssh.state === "online") {
        onDashboard(null);
        return true;
      }
    }
    return false;
  }

  function closePreparation() {
    preparationAbortRef.current?.abort();
    preparationAbortRef.current = null;
    automaticPreparationHostRef.current = null;
    setPrepareTarget(null);
    setAwaitingSsh(false);
  }

  useEffect(() => {
    if (
      !prepareTarget ||
      !sshKeyStatus.generated ||
      automaticPreparationHostRef.current === prepareTarget.host
    ) {
      return;
    }
    automaticPreparationHostRef.current = prepareTarget.host;
    void prepareNode();
  }, [prepareTarget?.host, sshKeyStatus.generated]);

  useEffect(() => {
    void fetch("/api/auth/session", { cache: "no-store" })
      .then(async (response) => response.ok ? await response.json() : null)
      .then((body) => { if (body) setAuthSession(body as AuthSession); })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!projectPreparationTarget || projectPreparationTarget.id !== "net") return;
    const timer = window.setInterval(() => { void loadManagerImage(); }, 2500);
    return () => window.clearInterval(timer);
  }, [projectPreparationTarget?.id]);

  const managerImageValidated = managerImage?.operation?.state === "succeeded";
  const managerImageRunning = Boolean(
    managerImage?.capability.available &&
    !managerImageValidated &&
    managerImage.operation?.state !== "failed",
  );
  const managerImageStateLabel = managerImageValidated
    ? "Validado"
    : managerImageRunning ? "Em execução" : "Como resolver";

  const onlineCount = dashboard?.network.sshOnline ?? 0;
  const offlineCount = dashboard?.network.sshOffline ?? 0;
  const sshNotConfiguredCount = dashboard?.network.sshNotConfigured ?? 0;

  const runtime = authSession?.runtime ?? null;
  const runtimeInCluster = runtime?.kind === "kubernetes";

  function openProjectForm(project: Project | null) {
    setProjectFormError("");
    setProjectFormTarget(project);
    setProjectForm(project
      ? {
        id: project.id,
        hostname: project.hostname,
        name: project.name,
        description: project.description,
        repoUrl: project.repoUrl,
        urls: project.urls.join(";"),
        branch: project.branch,
        manifestPath: project.manifestPath,
        authMode: project.authMode,
        port: String(project.port),
        // Contrato fixo do app: liveness em /health e readiness em /ready.
        healthPath: "/health",
        zone: project.zone ?? "",
      }
      : emptyProjectForm);
    setProjectFormOpen(true);
  }

  function openProjectMetadata(project: Project) {
    setMetadataTarget(project);
    setMetadataRepo(project.repoUrl);
    setMetadataUrls(project.urls.join(";"));
    setMetadataError("");
  }

  async function saveProjectMetadata(event: React.FormEvent) {
    event.preventDefault();
    if (!metadataTarget) return;
    setMetadataBusy(true);
    setMetadataError("");
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(metadataTarget.id)}/metadata`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoUrl: metadataRepo, urls: metadataUrls }),
      });
      const body = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) throw new Error(body?.error || "Não foi possível salvar os metadados.");
      setProjectNotice(`Metadados de ${metadataTarget.name} atualizados. O próximo deploy usa o repositório e a URL principal informados.`);
      setMetadataTarget(null);
      await refresh();
    } catch (cause) {
      setMetadataError(cause instanceof Error ? cause.message : "Não foi possível salvar os metadados.");
    } finally {
      setMetadataBusy(false);
    }
  }

  async function submitProjectForm(event: React.FormEvent) {
    event.preventDefault();
    setProjectFormBusy(true);
    setProjectFormError("");
    try {
      const response = await fetch(
        projectFormTarget ? `/api/projects/${encodeURIComponent(projectFormTarget.id)}` : "/api/projects",
        {
          method: projectFormTarget ? "PUT" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...projectForm, port: Number(projectForm.port) }),
        },
      );
      const body = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) throw new Error(body?.error || "Não foi possível salvar o projeto.");
      setProjectFormOpen(false);
      setProjectNotice(projectFormTarget
        ? `Projeto ${projectForm.name} atualizado.`
        : `Projeto ${projectForm.name} adicionado. Abra "Preparar projeto" para concluir a publicação.`);
      await refresh();
    } catch (cause) {
      setProjectFormError(cause instanceof Error ? cause.message : "Não foi possível salvar o projeto.");
    } finally {
      setProjectFormBusy(false);
    }
  }

  async function submitProjectRemoval() {
    if (!deleteProjectTarget) return;
    setDeleteProjectBusy(true);
    setDeleteProjectError("");
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(deleteProjectTarget.id)}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          confirmation: deleteProjectConfirm,
          backupPassword: deleteProjectPassword,
        }),
      });
      const body = await response.json().catch(() => null) as {
        error?: string;
        backup?: { filename: string; base64: string };
      } | null;
      if (!response.ok || !body?.backup) {
        throw new Error(body?.error || "Não foi possível remover o projeto.");
      }
      downloadBase64(body.backup.filename, body.backup.base64);
      setDeleteProjectTarget(null);
      setProjectNotice(`Projeto ${deleteProjectTarget.name} removido. Backup ${body.backup.filename} baixado.`);
      await refresh();
    } catch (cause) {
      setDeleteProjectError(cause instanceof Error ? cause.message : "Não foi possível remover o projeto.");
    } finally {
      setDeleteProjectBusy(false);
    }
  }

  return (
    <main className="min-h-screen px-4 py-6 text-slate-100 sm:px-8 sm:py-10">
      <div className="mx-auto max-w-7xl">
        <header className="mb-9 flex flex-wrap items-center justify-between gap-5">
          <div className="flex items-center gap-3">
            <div className="flex size-11 items-center justify-center rounded-2xl border border-emerald-400/20 bg-emerald-400/10 text-emerald-300">
              <Command size={22} strokeWidth={1.8} />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-lg font-semibold tracking-tight">node<span className="text-emerald-300">craft</span></h1>
                <span
                  title={runtime?.description ?? "Detectando onde o painel executa"}
                  className={`rounded-full border px-2 py-0.5 text-[10px] font-medium uppercase tracking-[0.16em] ${runtimeInCluster ? "border-emerald-700/50 bg-emerald-400/5 text-emerald-200" : "border-slate-700 bg-slate-900 text-slate-400"}`}
                >{runtime?.label ?? "…"}</span>
              </div>
              <p className="mt-0.5 text-xs text-slate-500">Kubernetes infrastructure manager</p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <a
              href="#infraestrutura"
              className="inline-flex items-center gap-2 rounded-xl border border-sky-400/20 bg-sky-400/5 px-3.5 py-2.5 text-sm font-medium text-sky-200 transition hover:border-sky-400/40 hover:bg-sky-400/10"
            >
              <Activity size={15} />
              Infraestrutura
            </a>
            <button
              type="button"
              onClick={() => { setSshKeyOpen(true); setError(""); }}
              className="inline-flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2.5 text-sm font-medium text-slate-200 transition hover:border-slate-600 hover:bg-slate-800"
            >
              <ShieldCheck size={15} />
              Acesso SSH
            </button>
            <div
              title={runtime?.description ?? "Detectando onde o painel executa"}
              className="hidden items-center gap-2 rounded-full border border-slate-800 bg-slate-900/70 px-3 py-2 text-xs text-slate-400 sm:flex"
            >
              <span className="size-1.5 rounded-full bg-emerald-400 shadow-[0_0_10px_#34d399]" />
              {runtime?.webLabel ?? "Verificando execução"}
            </div>
            {authSession?.authentication === "keycloak" && authSession.email ? (
              <div className="hidden items-center gap-2 rounded-full border border-emerald-700/50 bg-emerald-400/5 px-3 py-2 text-xs text-emerald-200 sm:flex">
                <ShieldCheck size={13} />
                {authSession.email}
                <a href="/auth/logout" className="ml-1 text-emerald-300 underline-offset-2 hover:underline">Sair</a>
              </div>
            ) : null}
            <button
              type="button"
              onClick={() => void refresh()}
              disabled={refreshing}
              className="inline-flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2.5 text-sm font-medium text-slate-200 transition hover:border-slate-600 hover:bg-slate-800 disabled:opacity-60"
            >
              <RefreshCw size={15} className={refreshing ? "animate-spin" : ""} />
              Atualizar
            </button>
            <button
              type="button"
              onClick={() => { setAddOpen(true); setError(""); setFingerprints([]); }}
              className="inline-flex items-center gap-2 rounded-xl bg-emerald-400 px-4 py-2.5 text-sm font-semibold text-slate-950 shadow-lg shadow-emerald-950/30 transition hover:bg-emerald-300"
            >
              <Plus size={17} />
              Adicionar nó
            </button>
          </div>
        </header>

        <section className="mb-8 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <StatCard
            icon={<Server size={17} />}
            label="Nós cadastrados"
            value={dashboard?.network.total ?? (loading ? "—" : 0)}
            caption="no inventário local"
            tone="slate"
          />
          <StatCard
            icon={<Activity size={17} />}
            label="SSH acessível"
            value={loading ? "—" : onlineCount}
            caption={dashboard ? `${sshNotConfiguredCount} não configurado · ${offlineCount} offline` : "checando conectividade"}
            tone="emerald"
          />
          <StatCard
            icon={<ShieldCheck size={17} />}
            label="Kubernetes Ready"
            value={loading ? "—" : dashboard?.network.kubernetesReady ?? 0}
            caption="nós Ready no cluster"
            tone="blue"
          />
          <StatCard
            icon={<Cloud size={17} />}
            label="Rede do cluster"
            value={nodes.length === 0 ? "—" : `${onlineCount}/${nodes.length}`}
            caption="nós respondendo por SSH"
            tone="violet"
          />
        </section>

        {(error || notice) && (
          <div className={`mb-5 flex items-start gap-3 rounded-xl border px-4 py-3 text-sm ${error ? "border-rose-400/20 bg-rose-400/5 text-rose-200" : "border-emerald-400/20 bg-emerald-400/5 text-emerald-200"}`}>
            {error ? <AlertCircle size={17} className="mt-0.5 shrink-0" /> : <Check size={17} className="mt-0.5 shrink-0" />}
            <span className="flex-1">{error || notice}</span>
            <button type="button" onClick={() => { setError(""); setNotice(""); }} aria-label="Fechar mensagem" className="text-current/70 hover:text-current">
              <X size={16} />
            </button>
          </div>
        )}

        <section className="overflow-hidden rounded-2xl border border-slate-800/90 bg-slate-900/55 shadow-2xl shadow-black/20">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800/80 px-5 py-5 sm:px-6">
            <div>
              <div className="flex items-center gap-2.5">
                <h2 className="text-base font-semibold text-slate-100">Nós do cluster</h2>
                <span className="rounded-md border border-slate-700/80 bg-slate-800/70 px-2 py-0.5 text-xs tabular-nums text-slate-400">{nodes.length}</span>
              </div>
              <p className="mt-1 text-xs text-slate-500">Conectividade SSH e estado Kubernetes</p>
            </div>
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              <label className="flex min-w-48 flex-1 items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 sm:flex-none">
                <Search size={15} className="text-slate-500" />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Buscar nó..."
                  aria-label="Buscar nó"
                  className="w-full bg-transparent text-xs text-slate-200 outline-none placeholder:text-slate-600 sm:w-36"
                />
              </label>
              <button
                type="button"
                onClick={() => setFilterErrors((value) => !value)}
                aria-pressed={filterErrors}
                className={`inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium transition ${filterErrors ? "border-rose-400/30 bg-rose-400/10 text-rose-200" : "border-slate-800 bg-slate-950/60 text-slate-400 hover:text-slate-200"}`}
              >
                <AlertCircle size={14} />
                Erros SSH
                <span className={`tabular-nums ${offlineCount + sshNotConfiguredCount > 0 ? "text-rose-300" : "text-slate-500"}`}>{offlineCount + sshNotConfiguredCount}</span>
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-240 border-collapse text-left">
              <thead>
                <tr className="border-b border-slate-800/70 bg-slate-950/25 text-[10px] font-semibold uppercase tracking-[0.16em] text-slate-500">
                  <th className="px-6 py-3.5">Nó</th>
                  <th className="px-4 py-3.5">Usuário</th>
                  <th className="px-4 py-3.5">SSH</th>
                  <th className="px-4 py-3.5">K8S</th>
                  <th className="px-4 py-3.5">Flags DNS</th>
                  <th className="px-5 py-3.5 text-right">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {loading && nodes.length === 0 ? (
                  <tr><td colSpan={6} className="py-20 text-center text-sm text-slate-500"><LoaderCircle size={19} className="mx-auto mb-3 animate-spin text-emerald-300" />Verificando os nós cadastrados...</td></tr>
                ) : visibleNodes.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-6 py-20 text-center">
                      <div className="mx-auto flex size-11 items-center justify-center rounded-2xl border border-slate-800 bg-slate-950 text-slate-500">
                        {filterErrors || query ? <Search size={19} /> : <Server size={19} />}
                      </div>
                      <p className="mt-4 text-sm font-medium text-slate-300">{filterErrors || query ? "Nenhum nó corresponde ao filtro" : "Nenhum nó cadastrado ainda"}</p>
                      <p className="mt-1 text-xs text-slate-500">{filterErrors || query ? "Tente outra busca ou limpe o filtro de erros." : "Adicione o primeiro hostname para começar a montar sua rede."}</p>
                      {!filterErrors && !query && <button type="button" onClick={() => setAddOpen(true)} className="mt-5 inline-flex items-center gap-2 rounded-lg bg-emerald-400 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-300"><Plus size={14} />Adicionar primeiro nó</button>}
                    </td>
                  </tr>
                ) : visibleNodes.map((node) => (
                  <NodeRow
                    key={node.host}
                    node={node}
                    latestFirewallCheck={dashboard?.dnsFirewallChecks
                      .filter((check) => check.targetHost === node.host)
                      .sort((left, right) => Date.parse(right.checkedAt) - Date.parse(left.checkedAt))[0]}
                    busy={preparing}
                    onControlPlane={() => void makeControlPlane(node)}
                    onDelete={() => setDeleteTarget(node)}
                    onDiscover={() => void discoverNode(node)}
                    onDnsRoleChange={(dnsRole) => void setNodeDnsRole(node, dnsRole)}
                    onTestFirewall={() => void testDnsFirewall(node)}
                    canTestFirewall={nodes.length > 1}
                    discovering={discoveringHost === node.host}
                    onPrepare={() => {
                      automaticPreparationHostRef.current = null;
                      setPrepareTarget(node);
                      setPreparation(null);
                      setPreparationError("");
                      setError("");
                    }}
                    preparing={preparing && prepareTarget?.host === node.host}
                  />
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/70 bg-slate-950/20 px-5 py-3.5 text-[11px] text-slate-500 sm:px-6">
            <span>Atualização automática a cada 30 segundos</span>
            <span className="inline-flex items-center gap-1.5"><CircleHelp size={13} />{dashboard?.network.kubernetesUnknown ? "Kubernetes parcialmente desconhecido" : "Estado Kubernetes consultado pelo kubectl"}</span>
          </div>
        </section>

        <section className="mb-8 overflow-hidden rounded-2xl border border-slate-800/90 bg-slate-900/55 shadow-lg shadow-black/10">
          <div className="border-b border-slate-800/80 px-5 py-5 sm:px-6">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex items-center gap-2.5">
                <h2 className="text-base font-semibold text-slate-100">Projetos</h2>
                <span className="rounded-md border border-slate-700/80 bg-slate-800/70 px-2 py-0.5 text-xs tabular-nums text-slate-400">
                  {projectCatalog?.projects.length ?? "—"}
                </span>
              </div>
              <button
                type="button"
                onClick={() => openProjectForm(null)}
                className="inline-flex items-center gap-2 rounded-lg bg-emerald-400 px-3 py-2 text-xs font-semibold text-slate-950 transition hover:bg-emerald-300"
              >
                <Plus size={14} />
                Adicionar projeto
              </button>
            </div>
            {projectNotice ? (
              <p role="status" className="mt-2 rounded-lg border border-emerald-400/20 bg-emerald-400/5 px-3 py-2 text-xs leading-relaxed text-emerald-100/90">
                {projectNotice}
              </p>
            ) : null}
            <p className="mt-1 text-xs text-slate-500">
              Prepare os projetos depois dos nós: o DNS autoritativo e o BIND9 dos nameservers são configurados na preparação de cada nó.
            </p>
          </div>
          <div className="grid gap-px bg-slate-800/70 md:grid-cols-3">
            {(projectCatalog?.projects ?? []).map((project) => (
              <article key={project.id} className="flex min-h-48 flex-col bg-slate-900/90 p-5">
                <div className="flex items-start justify-between gap-3">
                  <div className={`flex size-9 shrink-0 items-center justify-center rounded-xl border ${project.kind === "identity" ? "border-sky-400/20 bg-sky-400/5 text-sky-300" : "border-emerald-400/20 bg-emerald-400/5 text-emerald-300"}`}>
                    {project.kind === "identity" ? <ShieldCheck size={16} /> : <Command size={16} />}
                  </div>
                  <span className="rounded-full border border-slate-700 bg-slate-800/50 px-2.5 py-1 text-[10px] font-medium uppercase tracking-wide text-slate-400">
                    {project.status === "ready" ? "Pronto" : project.status === "preparing" ? "Preparando" : project.status === "failed" ? "Falhou" : "Não preparado"}
                  </span>
                </div>
                <h3 className="mt-4 text-sm font-semibold text-slate-100">{project.name}</h3>
                <code className="mt-1 text-xs text-emerald-300">{project.hostname}</code>
                <p className="mt-2 flex-1 text-xs leading-relaxed text-slate-400">{project.description}</p>
                <div className="mt-4 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void openProjectPreparation(project)}
                    className="inline-flex w-fit items-center gap-2 rounded-lg border border-slate-700 px-3 py-2 text-xs font-medium text-slate-200 transition hover:border-emerald-400/40 hover:bg-emerald-400/5 hover:text-emerald-200"
                  >
                    <Wrench size={13} />
                    Preparar projeto
                  </button>
                  {systemProjectIds.has(project.id) ? (
                    <button
                      type="button"
                      onClick={() => openProjectMetadata(project)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 px-2.5 py-2 text-xs font-medium text-slate-300 transition hover:bg-slate-800"
                    >
                      <Pencil size={12} />
                      Metadados
                    </button>
                  ) : null}
                  {!systemProjectIds.has(project.id) ? (
                    <>
                      <button
                        type="button"
                        onClick={() => openProjectForm(project)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 px-2.5 py-2 text-xs font-medium text-slate-300 transition hover:bg-slate-800"
                      >
                        Editar
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setDeleteProjectTarget(project);
                          setDeleteProjectConfirm("");
                          setDeleteProjectPassword("");
                          setDeleteProjectError("");
                        }}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-rose-400/30 px-2.5 py-2 text-xs font-medium text-rose-200 transition hover:bg-rose-400/10"
                      >
                        <Trash2 size={12} />
                        Remover
                      </button>
                    </>
                  ) : null}
                </div>
              </article>
            ))}
            {!projectCatalog && (
              <div className="p-5 text-xs text-slate-500 md:col-span-3">Carregando projetos...</div>
            )}
          </div>
          {projectCatalog && (
            <div className="border-t border-slate-800/70 px-5 py-3.5 text-[11px] text-slate-500 sm:px-6">
              Endpoint planejado para a API Kubernetes: <code className="text-slate-300">{projectCatalog.clusterApiEndpoint}</code>, acessível somente pela VPN.
            </div>
          )}
        </section>

        <InfrastructureSection />

        <footer className="mt-6 flex flex-wrap items-center justify-between gap-3 px-1 text-[11px] text-slate-600">
          <span>kube-node-manager <span className="px-1.5">·</span> inventário persistido localmente</span>
          <span className="inline-flex items-center gap-1.5"><Database size={12} />Seus servidores não são alterados sem ação explícita</span>
        </footer>
      </div>

      {addOpen && (
        <Modal title="Adicionar nó" description="Informe o hostname DNS. O app usa o mesmo valor como nome do nó." onClose={resetAddForm}>
          <form onSubmit={(event) => void submitNode(event)} className="space-y-4">
            <Field label="Hostname DNS" hint="Não informe IP. Ex.: node1.hoda5.com">
              <input autoFocus required value={form.host} onChange={(event) => setForm({ ...form, host: event.target.value })} placeholder="node1.hoda5.com" className="form-input" />
            </Field>
            <div className="grid gap-4 sm:grid-cols-[1fr_130px]">
              <Field label="Usuário SSH">
                <input required value={form.user} onChange={(event) => setForm({ ...form, user: event.target.value })} placeholder="admin" className="form-input" />
              </Field>
              <Field label="Porta">
                <input type="number" min="1" max="65535" value={form.port} onChange={(event) => setForm({ ...form, port: event.target.value })} className="form-input" />
              </Field>
            </div>
            {fingerprints.length > 0 && (
              <div className="rounded-xl border border-amber-400/25 bg-amber-400/5 p-4">
                <div className="flex items-center gap-2 text-sm font-medium text-amber-200"><ShieldCheck size={16} />Confirme a identidade SSH</div>
                <p className="mt-2 text-xs leading-relaxed text-amber-100/70">Compare o fingerprint abaixo com um canal confiável, como o console da Hostinger. Não aceite se não conseguir verificá-lo.</p>
                <div className="mt-3 space-y-2 rounded-lg bg-slate-950/70 p-3 font-mono text-[11px] text-slate-200">
                  {fingerprints.map((fingerprint) => <div key={fingerprint} className="break-all">{fingerprint}</div>)}
                </div>
                <label className="mt-3 flex cursor-pointer items-start gap-2 text-xs text-slate-300">
                  <input type="checkbox" checked={fingerprintConfirmed} onChange={(event) => setFingerprintConfirmed(event.target.checked)} className="mt-0.5 accent-emerald-400" />
                  Verifiquei o fingerprint por um canal confiável e autorizo salvá-lo em `known_hosts`.
                </label>
              </div>
            )}
            {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={resetAddForm} className="rounded-lg border border-slate-700 px-4 py-2.5 text-sm text-slate-300 hover:bg-slate-800">Cancelar</button>
              <button type="submit" disabled={submitting || (fingerprints.length > 0 && !fingerprintConfirmed)} className="inline-flex items-center gap-2 rounded-lg bg-emerald-400 px-4 py-2.5 text-sm font-semibold text-slate-950 hover:bg-emerald-300 disabled:cursor-not-allowed disabled:opacity-50">
                {submitting && <LoaderCircle size={15} className="animate-spin" />}
                {fingerprints.length > 0 ? "Confiar e adicionar" : "Continuar"}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {deleteTarget && (
        <Modal title="Excluir cadastro do nó?" description={`Você está prestes a remover ${deleteTarget.host} do inventário local.`} onClose={() => setDeleteTarget(null)}>
          <div className="rounded-xl border border-rose-400/20 bg-rose-400/5 p-4 text-sm leading-relaxed text-rose-100/80">
            Esta ação não desliga nem formata o VPS, não remove o nó do Kubernetes e não altera DNS.
            {deleteTarget.role === "control-plane" && nodes.length > 1 && <p className="mt-2 font-medium text-rose-200">Defina outro control plane antes de excluir este nó.</p>}
          </div>
          <div className="mt-5 flex justify-end gap-2">
            <button type="button" onClick={() => setDeleteTarget(null)} className="rounded-lg border border-slate-700 px-4 py-2.5 text-sm text-slate-300 hover:bg-slate-800">Cancelar</button>
            <button type="button" disabled={deleteTarget.role === "control-plane" && nodes.length > 1} onClick={() => void removeNode()} className="inline-flex items-center gap-2 rounded-lg bg-rose-400 px-4 py-2.5 text-sm font-semibold text-slate-950 hover:bg-rose-300 disabled:cursor-not-allowed disabled:opacity-40"><Trash2 size={15} />Excluir cadastro</button>
          </div>
        </Modal>
      )}

      {projectFormOpen && (
        <Modal
          title={projectFormTarget ? `Editar ${projectFormTarget.name}` : "Adicionar projeto"}
          description="O projeto é publicado quando o merge chega na branch escolhida; o app aplica o YAML do repositório e verifica o resultado."
          onClose={() => { if (!projectFormBusy) setProjectFormOpen(false); }}
        >
          <form onSubmit={(event) => void submitProjectForm(event)} className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Identificador" hint="Minúsculas, números e hífen">
                <input
                  required
                  autoFocus={!projectFormTarget}
                  disabled={Boolean(projectFormTarget)}
                  value={projectForm.id}
                  onChange={(event) => setProjectForm({ ...projectForm, id: event.target.value })}
                  placeholder="condominio"
                  className="form-input disabled:opacity-60"
                />
              </Field>
              <Field label="Nome">
                <input required value={projectForm.name} onChange={(event) => setProjectForm({ ...projectForm, name: event.target.value })} placeholder="Condomínio" className="form-input" />
              </Field>
            </div>
            <Field label="Hostname público" hint="Sem http://. Subdomínios de hoda5.com e teintinu.com têm DNS automático.">
              <input required value={projectForm.hostname} onChange={(event) => setProjectForm({ ...projectForm, hostname: event.target.value })} placeholder="condominio.hoda5.com" className="form-input" />
            </Field>
            <Field label="Repositório Git" hint="https://… ou git@host:owner/repo. O deploy falha sem ele.">
              <input required value={projectForm.repoUrl} onChange={(event) => setProjectForm({ ...projectForm, repoUrl: event.target.value })} placeholder="https://github.com/teintinu/condominio" className="form-input" />
            </Field>
            <Field label="URLs públicas" hint="A primeira é a principal (mostrada na infraestrutura). As extras são opcionais, separadas por ;">
              <input value={projectForm.urls} onChange={(event) => setProjectForm({ ...projectForm, urls: event.target.value })} placeholder="https://condominio.hoda5.com;https://www.condominio.hoda5.com" className="form-input" />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Branch de publicação">
                <input required value={projectForm.branch} onChange={(event) => setProjectForm({ ...projectForm, branch: event.target.value })} placeholder="production" className="form-input" />
              </Field>
              <Field label="YAML de deploy" hint="Caminho relativo no repositório">
                <input required value={projectForm.manifestPath} onChange={(event) => setProjectForm({ ...projectForm, manifestPath: event.target.value })} placeholder="deploy/kubernetes.yaml" className="form-input" />
              </Field>
            </div>
            <div className="grid gap-4 sm:grid-cols-[1fr_130px_1fr]">
              <Field label="Autenticação">
                <select value={projectForm.authMode} onChange={(event) => setProjectForm({ ...projectForm, authMode: event.target.value as ProjectAuthMode })} className="form-input">
                  <option value="none">Nenhuma</option>
                  <option value="optional">Opcional (login Keycloak)</option>
                  <option value="required">Obrigatória (login Keycloak)</option>
                </select>
              </Field>
              <Field label="Porta">
                <input type="number" min="1" max="65535" required value={projectForm.port} onChange={(event) => setProjectForm({ ...projectForm, port: event.target.value })} className="form-input" />
              </Field>
              <Field label="Sondas obrigatórias">
                <div className="flex h-[42px] items-center gap-2 rounded-lg border border-slate-700 bg-slate-900/60 px-3 text-sm text-slate-200">
                  <span className="font-mono">/health</span>
                  <span className="text-slate-500">+</span>
                  <span className="font-mono">/ready</span>
                </div>
              </Field>
            </div>
            <p className="text-xs text-slate-400">
              Todo projeto precisa responder <span className="font-mono text-slate-200">/health</span> (liveness) e{" "}
              <span className="font-mono text-slate-200">/ready</span> (readiness). O deploy só troca os pods antigos
              depois que a versão nova responder 200 nas duas rotas.
            </p>
            <Field label="Zona DNS" hint="Deixe vazio para detectar automaticamente quando o domínio é gerenciado pelo app.">
              <input value={projectForm.zone} onChange={(event) => setProjectForm({ ...projectForm, zone: event.target.value })} placeholder="hoda5.com" className="form-input" />
            </Field>
            <Field label="Descrição/objetivo" hint="Usada pela LLM para descobrir a arquitetura. Sem segredos.">
              <textarea rows={3} value={projectForm.description} onChange={(event) => setProjectForm({ ...projectForm, description: event.target.value })} placeholder="Site da ecovila: páginas públicas, sem login, banco SQLite." className="form-input" />
            </Field>
            {projectFormError && <p role="alert" className="text-xs text-rose-300">{projectFormError}</p>}
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" disabled={projectFormBusy} onClick={() => setProjectFormOpen(false)} className="rounded-lg border border-slate-700 px-4 py-2.5 text-sm text-slate-300 hover:bg-slate-800 disabled:opacity-50">Cancelar</button>
              <button type="submit" disabled={projectFormBusy} className="inline-flex items-center gap-2 rounded-lg bg-emerald-400 px-4 py-2.5 text-sm font-semibold text-slate-950 hover:bg-emerald-300 disabled:cursor-not-allowed disabled:opacity-50">
                {projectFormBusy && <LoaderCircle size={15} className="animate-spin" />}
                {projectFormTarget ? "Salvar alterações" : "Adicionar projeto"}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {metadataTarget && (
        <Modal
          title={`Metadados de ${metadataTarget.name}`}
          description="Repositório GitHub e URLs públicas do serviço. São gravados no pod a cada deploy e usados para agrupar o consumo na infraestrutura."
          onClose={() => { if (!metadataBusy) setMetadataTarget(null); }}
        >
          <form onSubmit={(event) => void saveProjectMetadata(event)} className="space-y-4">
            <Field label="Repositório GitHub" hint="O deploy falha sem ele.">
              <input
                required
                value={metadataRepo}
                onChange={(event) => setMetadataRepo(event.currentTarget.value)}
                placeholder="https://github.com/teintinu/condominio"
                className="form-input"
              />
            </Field>
            <Field label="URLs públicas" hint="A primeira é a obrigatória (URL principal do serviço). Extras são opcionais, separadas por ;">
              <input
                required
                value={metadataUrls}
                onChange={(event) => setMetadataUrls(event.currentTarget.value)}
                placeholder={`https://${metadataTarget.hostname}`}
                className="form-input"
              />
            </Field>
            <p className="rounded-lg border border-amber-400/20 bg-amber-400/5 p-3 text-xs leading-relaxed text-amber-100/80">
              Sem repositório e pelo menos uma URL o deploy é recusado antes de aplicar qualquer recurso no cluster.
              A primeira URL é a que aparece na página de infraestrutura, com link para o site e para o repositório.
            </p>
            {metadataError && <p role="alert" className="text-xs text-rose-300">{metadataError}</p>}
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" disabled={metadataBusy} onClick={() => setMetadataTarget(null)} className="rounded-lg border border-slate-700 px-4 py-2.5 text-sm text-slate-300 hover:bg-slate-800 disabled:opacity-50">Cancelar</button>
              <button type="submit" disabled={metadataBusy} className="inline-flex items-center gap-2 rounded-lg bg-emerald-400 px-4 py-2.5 text-sm font-semibold text-slate-950 hover:bg-emerald-300 disabled:cursor-not-allowed disabled:opacity-50">
                {metadataBusy && <LoaderCircle size={15} className="animate-spin" />}
                Salvar metadados
              </button>
            </div>
          </form>
        </Modal>
      )}

      {deleteProjectTarget && (
        <Modal
          title={`Remover ${deleteProjectTarget.name}?`}
          description={`${deleteProjectTarget.hostname} sai do catálogo depois de gerar um backup criptografado.`}
          onClose={() => { if (!deleteProjectBusy) setDeleteProjectTarget(null); }}
        >
          <form onSubmit={(event) => { event.preventDefault(); void submitProjectRemoval(); }} className="space-y-4">
            <div className="rounded-xl border border-amber-400/20 bg-amber-400/5 p-4 text-xs leading-relaxed text-amber-100/80">
              O backup inclui o cadastro, o DNS do projeto e os segredos do projeto. A senha não fica salva em lugar nenhum: sem ela o arquivo não pode ser aberto.
            </div>
            <Field label="Confirme o identificador" hint={`Digite ${deleteProjectTarget.id}`}>
              <input required value={deleteProjectConfirm} onChange={(event) => setDeleteProjectConfirm(event.target.value)} placeholder={deleteProjectTarget.id} className="form-input" />
            </Field>
            <Field label="Senha do backup" hint="Mínimo de 12 caracteres">
              <input required type="password" minLength={12} value={deleteProjectPassword} onChange={(event) => setDeleteProjectPassword(event.target.value)} className="form-input" />
            </Field>
            {deleteProjectError && <p role="alert" className="text-xs text-rose-300">{deleteProjectError}</p>}
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" disabled={deleteProjectBusy} onClick={() => setDeleteProjectTarget(null)} className="rounded-lg border border-slate-700 px-4 py-2.5 text-sm text-slate-300 hover:bg-slate-800 disabled:opacity-50">Cancelar</button>
              <button type="submit" disabled={deleteProjectBusy} className="inline-flex items-center gap-2 rounded-lg bg-rose-400 px-4 py-2.5 text-sm font-semibold text-slate-950 hover:bg-rose-300 disabled:cursor-not-allowed disabled:opacity-50">
                {deleteProjectBusy ? <LoaderCircle size={15} className="animate-spin" /> : <Trash2 size={15} />}
                Baixar backup e remover
              </button>
            </div>
          </form>
        </Modal>
      )}

      {firewallCheckTarget && (
        <Modal
          title="Teste de firewall DNS entre VPS"
          description={`${firewallCheckTarget.sourceHost} testa ${firewallCheckTarget.targetHost} por UDP e TCP/53.`}
          onClose={() => setFirewallCheckTarget(null)}
        >
          <div className="space-y-3">
            {firewallCheckTarget.checking ? (
              <div role="status" className="flex items-center gap-3 rounded-xl border border-slate-700 bg-slate-950/50 p-4 text-sm text-slate-300">
                <LoaderCircle size={16} className="animate-spin text-sky-300" />
                Executando consulta SOA remota a partir do VPS peer...
              </div>
            ) : firewallCheckTarget.error ? (
              <p role="alert" className="rounded-xl border border-rose-400/20 bg-rose-400/5 p-4 text-xs leading-relaxed text-rose-200">
                {firewallCheckTarget.error}
              </p>
            ) : firewallCheckTarget.check ? (
              <>
                <section className={`rounded-xl border p-4 ${firewallCheckTarget.check.validated ? "border-emerald-400/20 bg-emerald-400/5" : "border-amber-400/20 bg-amber-400/5"}`}>
                  <h3 className="text-sm font-semibold text-slate-100">
                    {firewallCheckTarget.check.validated ? "Regras e serviço DNS validados" : "Conectividade DNS incompleta"}
                  </h3>
                  <p className="mt-1 text-xs leading-relaxed text-slate-400">
                    Resposta autoritativa SOA de hoda5.com em {firewallCheckTarget.check.targetAddress}; teste executado do outro VPS.
                  </p>
                </section>
                <div className="grid grid-cols-2 gap-3">
                  {([
                    ["UDP/53", firewallCheckTarget.check.udp53],
                    ["TCP/53", firewallCheckTarget.check.tcp53],
                  ] as const).map(([label, passed]) => (
                    <div key={label} className={`flex items-center gap-2 rounded-lg border p-3 text-xs ${passed ? "border-emerald-400/20 text-emerald-200" : "border-rose-400/20 text-rose-200"}`}>
                      {passed ? <Check size={14} /> : <AlertCircle size={14} />}
                      {label} · {passed ? "Validado" : "Falhou"}
                    </div>
                  ))}
                </div>
                <p className="text-[11px] text-slate-500">
                  Verificado em {new Date(firewallCheckTarget.check.checkedAt).toLocaleString("pt-BR")}. O teste não altera as regras do firewall.
                </p>
              </>
            ) : null}
            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={() => setFirewallCheckTarget(null)}
                className="rounded-lg border border-slate-700 px-4 py-2.5 text-sm text-slate-300 hover:bg-slate-800"
              >
                Fechar
              </button>
            </div>
          </div>
        </Modal>
      )}

      {discoveryTarget && (
        <Modal
          title="Diagnóstico do sistema"
          description={`Coleta somente leitura de ${discoveryTarget.host}. Nenhuma configuração será alterada.`}
          onClose={() => {
            if (discoveringHost !== discoveryTarget.host) {
              setDiscoveryTarget(null);
              setDiscovery(null);
              setDiscoveryPreflight(null);
              setDiscoveryError("");
            }
          }}
        >
          {discoveringHost === discoveryTarget.host ? (
            <div role="status" className="flex items-center gap-3 rounded-xl border border-slate-700 bg-slate-950/50 p-5 text-sm text-slate-300">
              <LoaderCircle size={17} className="animate-spin text-emerald-300" />
              Consultando o sistema remoto por SSH...
            </div>
          ) : discoveryError ? (
            <p role="alert" className="rounded-xl border border-rose-400/20 bg-rose-400/5 p-4 text-sm leading-relaxed text-rose-200">{discoveryError}</p>
          ) : discovery ? (
            <div className="space-y-4">
              <div className="rounded-xl border border-emerald-400/20 bg-emerald-400/5 p-4">
                <p className="text-sm font-semibold text-emerald-100">{discovery.osName}</p>
                <p className="mt-1 text-xs text-emerald-100/70">{discovery.osId} {discovery.osVersion} · kernel {discovery.kernel}</p>
              </div>
              <dl className="grid grid-cols-2 gap-2 text-xs">
                <DiscoveryValue label="Arquitetura" value={discovery.architecture} />
                <DiscoveryValue label="CPU" value={`${discovery.cpuCores} vCPU`} />
                <DiscoveryValue label="Memória" value={`${discovery.memoryMiB.toLocaleString("pt-BR")} MiB`} />
                <DiscoveryValue
                  label="Disco raiz"
                  value={`${discovery.rootDiskUsedGiB} / ${discovery.rootDiskTotalGiB} GiB usados / total (${discovery.rootDiskGiB} GiB disponíveis)`}
                />
                <DiscoveryValue label="Init" value={discovery.initSystem} />
                <DiscoveryValue label="Privilégio" value={discovery.adminAccess} />
                <DiscoveryValue label="curl" value={discovery.curlInstalled ? "instalado" : "ausente"} />
                <DiscoveryValue
                  label="K3s"
                  value={{
                    "server-active": "control plane ativo",
                    "agent-active": "worker ativo",
                    stopped: "instalação parada",
                    "not-installed": "não instalado",
                  }[discovery.k3sState]}
                />
              </dl>
              <section className={`rounded-xl border p-4 ${discoveryPreflight?.ready ? "border-emerald-400/20 bg-emerald-400/5" : "border-rose-400/20 bg-rose-400/5"}`}>
                <h3 className={`text-sm font-semibold ${discoveryPreflight?.ready ? "text-emerald-200" : "text-rose-200"}`}>
                  Preflight {discoveryPreflight?.ready ? "sem impedimentos detectados" : "bloqueado"}
                </h3>
                <ul className="mt-3 space-y-2">
                  {discoveryPreflight?.findings.map((finding) => (
                    <li key={finding.code} className={`flex gap-2 text-xs leading-relaxed ${
                      finding.severity === "blocker"
                        ? "text-rose-200"
                        : finding.severity === "warning"
                          ? "text-amber-100"
                          : "text-slate-400"
                    }`}>
                      <span className="shrink-0 font-semibold uppercase">{finding.severity === "blocker" ? "Bloqueio" : finding.severity === "warning" ? "Atenção" : "Info"}</span>
                      <span>{finding.message}</span>
                    </li>
                  ))}
                </ul>
              </section>
              <dl className="grid gap-2 text-xs">
                <DiscoveryList label="Interfaces e endereços" values={discovery.interfaces} />
                <DiscoveryList label="Rotas" values={discovery.routes} />
                <DiscoveryList label="Sockets escutando em portas relevantes" values={discovery.listeningSockets} />
                <DiscoveryValue
                  label="WireGuard"
                  value={!discovery.wireguard.installed
                    ? "não instalado"
                    : !discovery.wireguard.queryable
                      ? "instalado, sem permissão para consultar o estado"
                      : discovery.wireguard.interfaces.length === 0
                        ? "instalado, nenhuma interface ativa"
                        : `${discovery.wireguard.interfaces.join(", ")} · ${discovery.wireguard.peers} peers · ${discovery.wireguard.peersWithRecentHandshake} handshakes recentes`}
                />
                <DiscoveryValue
                  label="Firewall"
                  value={`UFW ${discovery.firewall.ufwInstalled ? "instalado" : "ausente"} · ${
                    discovery.firewall.ufwActive === "unknown"
                      ? "estado desconhecido"
                      : discovery.firewall.ufwActive ? "ativo" : "inativo"
                  } · firewalld ${discovery.firewall.firewalldActive ? "ativo" : "inativo"} · apt-get ${
                    discovery.firewall.aptGetAvailable ? "disponível" : "indisponível"
                  }`}
                />
                <DiscoveryList label="Regras UFW para portas relevantes" values={discovery.firewall.relevantRules} />
              </dl>
              <p className="text-[11px] leading-relaxed text-slate-500">
                O preflight só avalia os critérios implementados; não substitui a matriz de compatibilidade nem aprova mudanças remotas.
              </p>
            </div>
          ) : null}
          <div className="mt-5 flex justify-end">
            <button
              type="button"
              onClick={() => {
                setDiscoveryTarget(null);
                setDiscovery(null);
                setDiscoveryPreflight(null);
                setDiscoveryError("");
              }}
              disabled={discoveringHost === discoveryTarget.host}
              className="rounded-lg border border-slate-700 px-4 py-2.5 text-sm text-slate-300 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Fechar
            </button>
          </div>
        </Modal>
      )}

      {projectPreparationTarget && (
        <Modal
          title={`Preparar ${projectPreparationTarget.name}`}
          description={`${projectPreparationTarget.hostname} · cada etapa mostra se está validada ou o que fazer para resolver.`}
          onClose={() => {
            if (!checkingProjectReadiness && !projectActionBusy) {
              setProjectPreparationTarget(null);
              setProjectReadiness(null);
              setProjectReadinessError("");
            }
          }}
        >
          {checkingProjectReadiness ? (
            <div role="status" className="flex items-center gap-3 rounded-xl border border-slate-700 bg-slate-950/50 p-5 text-sm text-slate-300">
              <LoaderCircle size={17} className="animate-spin text-emerald-300" />
              Verificando o que já está pronto e executando o que falta...
            </div>
          ) : projectReadinessError ? (
            <p role="alert" className="rounded-xl border border-rose-400/20 bg-rose-400/5 p-4 text-sm leading-relaxed text-rose-200">{projectReadinessError}</p>
          ) : projectReadiness ? (
            <div className="space-y-4">
              {projectPreparationTarget.id === "net" && managerImage ? (
                <section className={`rounded-xl border p-4 ${
                  managerImageValidated
                    ? "border-emerald-400/20 bg-emerald-400/5"
                    : managerImageRunning
                      ? "border-sky-400/20 bg-sky-400/5"
                      : "border-amber-400/20 bg-amber-400/5"
                }`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className={`text-sm font-semibold ${
                      managerImageValidated ? "text-emerald-200" : managerImageRunning ? "text-sky-200" : "text-amber-100"
                    }`}>
                      Imagem do gerenciador
                    </h3>
                    <span className={`text-[10px] uppercase tracking-wide ${
                      managerImageValidated ? "text-emerald-300" : managerImageRunning ? "text-sky-300" : "text-amber-200"
                    }`}>
                      {managerImageStateLabel}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] leading-relaxed text-slate-300">
                    {managerImage.operation?.message ?? (managerImage.capability.available
                      ? "O app constrói a imagem com o código atual ao preparar este projeto."
                      : "O build automático da imagem não está disponível neste app.")}
                  </p>
                  {managerImage.operation && managerImage.operation.steps.filter((step) => step.state !== "skipped").length > 0 ? (
                    <ul className="mt-2 space-y-1">
                      {managerImage.operation.steps.filter((step) => step.state !== "skipped").map((step) => (
                        <li key={step.stepId} className="flex gap-2 text-[11px] leading-relaxed text-slate-400">
                          <span className={`shrink-0 text-[10px] uppercase tracking-wide ${
                            step.state === "completed" ? "text-emerald-300" : step.state === "running" ? "text-sky-300" : "text-rose-300"
                          }`}>
                            {step.state === "completed" ? "Validado" : step.state === "running" ? "Em execução" : "Como resolver"}
                          </span>
                          <span>{step.message}</span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {!managerImage.capability.available ? (
                    <div className="mt-2 rounded-lg border border-amber-400/15 bg-slate-950/60 p-3">
                      <p className="text-[10px] font-semibold uppercase tracking-wide text-amber-200">Como resolver</p>
                      <p className="mt-1 text-[11px] leading-relaxed text-slate-300">{managerImage.capability.reason}</p>
                      <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                        Rode o app local pelo docker compose para reconstruir a imagem automaticamente; o app publicado usa a imagem já importada.
                      </p>
                    </div>
                  ) : null}
                  {managerImage.operation?.error ? (
                    <div className="mt-2 rounded-lg border border-rose-400/15 bg-rose-400/5 p-3">
                      <p className="text-[11px] leading-relaxed text-rose-100">{managerImage.operation.error.message}</p>
                      <p className="mt-1 text-[11px] leading-relaxed text-slate-300">{managerImage.operation.error.recovery}</p>
                    </div>
                  ) : null}
                </section>
              ) : null}
              {projectPreparationTarget.id === "auth" ? (
                <section className="rounded-xl border border-slate-800 bg-slate-950/50 p-4">
                  <h3 className="text-sm font-semibold text-slate-200">Acesso ao Keycloak</h3>
                  <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                    O e-mail do certificado não é um usuário do Keycloak. O acesso inicial usa o usuário{" "}
                    <code className="text-emerald-200">admin</code>; crie os demais usuários no console.
                  </p>
                  {keycloakCredentials ? (
                    <div className="mt-2 space-y-1">
                      <div className="flex items-start gap-2 rounded-md border border-slate-800 bg-slate-900/70 px-2 py-1.5">
                        <span className="w-20 shrink-0 text-[10px] uppercase tracking-wide text-slate-500">Usuário</span>
                        <code className="min-w-0 flex-1 break-all font-mono text-[11px] text-emerald-200">{keycloakCredentials.username}</code>
                        <CopyButton value={keycloakCredentials.username} />
                      </div>
                      <div className="flex items-start gap-2 rounded-md border border-slate-800 bg-slate-900/70 px-2 py-1.5">
                        <span className="w-20 shrink-0 text-[10px] uppercase tracking-wide text-slate-500">Senha</span>
                        <code className="min-w-0 flex-1 break-all font-mono text-[11px] text-emerald-200">
                          {keycloakPasswordVisible ? keycloakCredentials.password : "••••••••••••••••"}
                        </code>
                        <button
                          type="button"
                          onClick={() => setKeycloakPasswordVisible((current) => !current)}
                          className="shrink-0 rounded-md border border-slate-700 px-2 py-1 text-[10px] text-slate-300 transition hover:border-emerald-400/40 hover:text-emerald-200"
                        >
                          {keycloakPasswordVisible ? "Ocultar" : "Mostrar"}
                        </button>
                        <CopyButton value={keycloakCredentials.password} />
                      </div>
                      <div className="flex items-start gap-2 rounded-md border border-slate-800 bg-slate-900/70 px-2 py-1.5">
                        <span className="w-20 shrink-0 text-[10px] uppercase tracking-wide text-slate-500">Console</span>
                        <a
                          href={keycloakCredentials.consoleUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="min-w-0 flex-1 break-all text-[11px] text-emerald-300 underline-offset-2 hover:underline"
                        >
                          {keycloakCredentials.consoleUrl}
                        </a>
                        <CopyButton value={keycloakCredentials.consoleUrl} />
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void loadKeycloakCredentials()}
                      disabled={keycloakCredentialsBusy}
                      className="mt-2 inline-flex items-center gap-2 rounded-lg border border-slate-700 px-3 py-2 text-xs font-medium text-slate-200 transition hover:border-emerald-400/40 hover:bg-emerald-400/5 hover:text-emerald-200 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <KeyRound size={13} />
                      {keycloakCredentialsBusy ? "Carregando..." : "Mostrar credenciais"}
                    </button>
                  )}
                  {keycloakCredentialsError ? (
                    <p role="alert" className="mt-2 text-[11px] leading-relaxed text-amber-200">{keycloakCredentialsError}</p>
                  ) : null}
                </section>
              ) : null}
              <section className={`rounded-xl border p-4 ${projectReadiness.ready ? "border-emerald-400/20 bg-emerald-400/5" : "border-amber-400/20 bg-amber-400/5"}`}>
                <h3 className={`text-sm font-semibold ${projectReadiness.ready ? "text-emerald-200" : "text-amber-100"}`}>
                  {projectReadiness.ready ? "Tudo pronto" : "Falta concluir estas etapas"}
                </h3>
                <p className="mt-1 text-xs leading-relaxed text-slate-300">
                  {projectReadiness.ready
                    ? `${projectPreparationTarget.hostname} está validado: publicado com certificado e HTTPS conferidos.`
                    : `${projectReadiness.steps.filter((step) => step.state !== "validated").length} etapa(s) ainda não validada(s). Cada uma abaixo mostra o que fazer para resolver; a verificação é repetida automaticamente.`}
                </p>
              </section>

              <details className="rounded-lg border border-slate-800 bg-slate-950/40 p-3" open={false}>
                <summary className="cursor-pointer text-[11px] font-medium text-slate-300">
                  Como este fluxo funciona (o app faz o resto sozinho)
                </summary>
                <ul className="mt-2 space-y-1 text-[11px] leading-relaxed text-slate-400">
                  <li>• Tudo o que é técnico é executado pelo app: zonas, BIND9, DNSSEC, replicação, certificado, Ingress e publicação.</li>
                  <li>• Cada etapa só é marcada como <strong>Validado</strong> depois que a verificação confirma o estado real; enquanto isso ela mostra <strong>Em execução</strong> ou <strong>Como resolver</strong>.</li>
                  <li>• A única ação externa é a delegação no registrador (Name.com). O app mostra os valores prontos para copiar e confirma sozinho quando estiver feito.</li>
                  <li>• A verificação roda a cada 2 minutos, ao abrir o painel e ao abrir este wizard; falhas entram em nova tentativa automática.</li>
                </ul>
              </details>

              <ol className="space-y-2">
                {projectReadiness.steps.map((step, index) => {
                  const done = step.state === "validated";
                  const blocked = step.state === "blocked";
                  const deploying = projectPreparationTarget.id === "net" || projectPreparationTarget.id === "auth"
                    ? (publications.find((candidate) => candidate.projectId === projectPreparationTarget.id)?.state === "deploying" &&
                      step.id === "published")
                    : false;
                  const dnsWorking = step.id === "authoritative-dns" &&
                    dnsOperations.some((operation) => operation.state === "checking" || operation.state === "installing");
                  const running = deploying || dnsWorking;
                  return (
                    <li key={step.id} className={`rounded-lg border p-3 ${done ? "border-emerald-400/20 bg-emerald-400/[0.04]" : running ? "border-sky-400/20 bg-sky-400/[0.04]" : "border-slate-800 bg-slate-950/50"}`}>
                      <div className="flex items-start gap-3">
                        <span className={`mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ${
                          done ? "bg-emerald-400/15 text-emerald-300" : running ? "bg-sky-400/15 text-sky-300" : blocked ? "bg-slate-800 text-slate-500" : "bg-amber-400/15 text-amber-200"
                        }`}>
                          {done ? <Check size={13} /> : running ? <LoaderCircle size={12} className="animate-spin" /> : blocked ? <AlertCircle size={12} /> : index + 1}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-semibold text-slate-200">{step.title}</span>
                            <span className={`text-[10px] uppercase tracking-wide ${done ? "text-emerald-300" : running ? "text-sky-300" : "text-amber-200"}`}>
                              {done ? "Validado" : running ? "Em execução" : "Como resolver"}
                            </span>
                          </div>
                          <p className="mt-1 whitespace-pre-line text-[11px] leading-relaxed text-slate-400">{step.detail}</p>
                          {!done && !running ? (
                            <div className="mt-2 rounded-lg border border-amber-400/15 bg-slate-950/60 p-3">
                              <p className="text-[10px] font-semibold uppercase tracking-wide text-amber-200">Como resolver</p>
                              {step.manualInstructions ? (
                                <p className="mt-1 whitespace-pre-line font-mono text-[10px] leading-relaxed text-slate-300">{step.manualInstructions}</p>
                              ) : (
                                <p className="mt-1 text-[11px] leading-relaxed text-slate-300">{step.resolution}</p>
                              )}
                              {step.manualData && step.manualData.length > 0 ? (
                                <div className="mt-2 space-y-1">
                                  {step.manualData.map((item) => (
                                    <div key={item.label} className="flex items-start gap-2 rounded-md border border-slate-800 bg-slate-900/70 px-2 py-1.5">
                                      <span className="w-32 shrink-0 text-[10px] uppercase tracking-wide text-slate-500">{item.label}</span>
                                      <code className="min-w-0 flex-1 break-all font-mono text-[10px] text-emerald-200">{item.value}</code>
                                      <CopyButton value={item.value} />
                                    </div>
                                  ))}
                                </div>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ol>


              {projectActionError ? (
                <p role="alert" className="rounded-lg border border-amber-400/20 bg-amber-400/5 p-3 text-xs leading-relaxed text-amber-100">{projectActionError}</p>
              ) : null}
            </div>
          ) : null}
          <div className="mt-5 flex justify-between gap-2">
            <button
              type="button"
              onClick={() => void openProjectPreparation(projectPreparationTarget)}
              disabled={checkingProjectReadiness || Boolean(projectActionBusy)}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-700 px-4 py-2.5 text-sm text-slate-300 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RefreshCw size={14} className={checkingProjectReadiness ? "animate-spin" : ""} />
              Verificar novamente
            </button>
            <button
              type="button"
              onClick={() => {
                setProjectPreparationTarget(null);
                setProjectReadiness(null);
                setProjectReadinessError("");
              }}
              disabled={checkingProjectReadiness || Boolean(projectActionBusy)}
              className="rounded-lg border border-slate-700 px-4 py-2.5 text-sm text-slate-300 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Fechar
            </button>
          </div>
        </Modal>
      )}

      {currentPrepareTarget && (
        <Modal
          title={preparing ? "Preparando nó" : preparation?.status === "succeeded" ? "Wizard concluído" : "Preparar nó"}
          description={`${currentPrepareTarget.host} será configurado como ${currentPrepareTarget.role === "control-plane" ? "control plane" : "worker"} do cluster K3s.`}
          onClose={() => { if (!preparing || awaitingSsh) closePreparation(); }}
        >
          <div className="space-y-4">
            {currentPrepareTarget.status.ssh.state === "online" ? (
              <section className="rounded-xl border border-emerald-400/20 bg-emerald-400/5 p-4 text-xs leading-relaxed text-emerald-100/80">
                <h3 className="font-semibold text-emerald-200">Etapa manual · SSH já validado</h3>
                <p className="mt-1.5">
                  O acesso SSH já está configurado. O app vai revalidá-lo e seguir automaticamente para as próximas etapas.
                </p>
              </section>
            ) : (
              <section className="rounded-xl border border-amber-400/20 bg-amber-400/5 p-4">
                <h3 className="text-sm font-semibold text-amber-100">
                  {awaitingSsh ? "Aguardando ação manual · autorizar SSH" : "Etapa manual · autorizar SSH"}
                </h3>
                <p className="mt-1.5 text-xs leading-relaxed text-amber-100/75">
                  {awaitingSsh
                    ? `Cadastre a chave pública para o usuário ${currentPrepareTarget.user} no VPS. O app verificará o acesso periodicamente e continuará automaticamente assim que a autenticação funcionar.`
                    : sshKeyStatus.generated
                      ? `Cadastre a chave pública abaixo para o usuário ${currentPrepareTarget.user} no VPS. O app validará o acesso e continuará automaticamente quando estiver autorizado.`
                      : "Gere a chave SSH do app e cadastre a chave pública no usuário SSH deste VPS. A preparação começará automaticamente após a geração da chave."}
                </p>
                {sshKeyStatus.publicKey && (
                  <div className="mt-3 space-y-2">
                    <code className="block break-all rounded-lg border border-slate-700 bg-slate-950 p-3 text-[11px] leading-relaxed text-emerald-200">{sshKeyStatus.publicKey}</code>
                    <button type="button" onClick={() => void copySshPublicKey()} className="inline-flex items-center gap-2 rounded-lg border border-slate-700 px-3 py-2 text-xs text-slate-200 hover:bg-slate-800">
                      <Copy size={13} />{sshKeyCopied ? "Copiada" : "Copiar chave pública"}
                    </button>
                  </div>
                )}
                {!sshKeyStatus.generated && (
                  <button type="button" onClick={() => void generateSshKey()} disabled={sshKeyBusy} className="mt-3 inline-flex items-center gap-2 rounded-lg bg-emerald-400 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-300 disabled:opacity-50">
                    {sshKeyBusy ? <LoaderCircle size={14} className="animate-spin" /> : <ShieldCheck size={14} />}
                    Gerar chave SSH do app
                  </button>
                )}
              </section>
            )}

            <ol aria-live="polite" className="space-y-2">
              {([
                ["ssh-access", "Validar acesso SSH"],
                ["system-check", "Validar requisitos do Linux"],
                ["firewall", "Validar e configurar firewall"],
                ...(currentPrepareTarget.role === "worker"
                  ? [["dns-endpoint", "Verificar endpoint do cluster"]] as const
                  : []),
                ["k3s-install", currentPrepareTarget.role === "control-plane" ? "Instalar K3s" : "Ingressar como worker"],
                ["cluster-ready", "Validar estado no Kubernetes"],
                ...(currentPrepareTarget.dnsRole !== "none"
                  ? [
                    ["dns-zones", "Criar/validar zonas DNS"],
                    ["dns-service", `Configurar BIND9 (${currentPrepareTarget.dnsRole.toUpperCase()})`],
                    ["dns-verify", "Validar DNS autoritativo e DNSSEC"],
                  ] as const
                  : []),
              ] as const).map(([stepId, label], nodeStepIndex) => {
                const step = preparation?.steps.find((item) => item.stepId === stepId);
                const stepState = step?.state ?? "pending";
                return (
                  <li key={stepId} className="flex items-start gap-3 rounded-lg border border-slate-800 bg-slate-950/40 p-3">
                    <span className={`mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full ${stepState === "completed" || stepState === "skipped" ? "bg-emerald-400/15 text-emerald-300" : stepState === "failed" ? "bg-rose-400/15 text-rose-300" : stepState === "running" ? "bg-sky-400/15 text-sky-300" : "bg-slate-800 text-slate-500"}`}>
                      {stepState === "failed"
                        ? <AlertCircle size={12} />
                        : stepState === "completed" || stepState === "skipped"
                        ? <Check size={12} />
                        : stepState === "running"
                          ? <LoaderCircle size={12} className="animate-spin" />
                          : <span className="text-[10px]">{nodeStepIndex + 1}</span>}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-medium text-slate-200">{label}</span>
                        <span className={`text-[10px] uppercase tracking-wide ${stepState === "completed" || stepState === "skipped" ? "text-emerald-300" : stepState === "failed" ? "text-rose-300" : stepState === "running" ? "text-sky-300" : "text-slate-600"}`}>
                          {stepState === "completed" || stepState === "skipped"
                            ? "Validado"
                            : stepState === "running"
                              ? "Em execução"
                              : "Como resolver"}
                        </span>
                      </div>
                      {step?.message && <p className="mt-1 text-[11px] leading-relaxed text-slate-400">{step.message}</p>}
                      {stepState !== "completed" && stepState !== "skipped" && stepState !== "running" ? (
                        <p className="mt-1 text-[10px] leading-relaxed text-amber-200/90">
                          {preparationError || (awaitingSsh
                            ? "Autorize a chave pública acima; o app revalida e continua sozinho."
                            : stepState === "failed"
                              ? "Veja a mensagem da etapa acima e tente novamente; o app verifica o estado real antes de repetir."
                              : "Inicie a preparação; o app executa e valida esta etapa automaticamente. Se ela não avançar, veja a mensagem de erro desta operação.")}
                        </p>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ol>

            {preparationError && (
              <div
                role={awaitingSsh ? "status" : "alert"}
                className={`rounded-xl border p-3 text-xs leading-relaxed ${awaitingSsh ? "border-amber-400/20 bg-amber-400/5 text-amber-100" : "border-rose-400/20 bg-rose-400/5 text-rose-200"}`}
              >
                {preparationError}
              </div>
            )}
            {preparation?.status === "succeeded" && (
              <div className="rounded-xl border border-emerald-400/20 bg-emerald-400/5 p-3 text-xs leading-relaxed text-emerald-200">
                {preparation.message}
              </div>
            )}
            <p className="text-[11px] leading-relaxed text-slate-500">
              O app valida cada etapa e avança automaticamente quando está tudo certo; etapas já concluídas são puladas. Só aguarda quando há um problema ou uma ação manual pendente. A preparação pode alterar UFW, instalar serviços e iniciar K3s. Não altera o firewall de rede do provedor nem o DNS.
            </p>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={closePreparation}
                disabled={preparing && !awaitingSsh}
                className="rounded-lg border border-slate-700 px-4 py-2.5 text-sm text-slate-300 hover:bg-slate-800 disabled:opacity-50"
              >
                {awaitingSsh
                  ? "Cancelar espera"
                  : preparation?.status === "succeeded"
                    ? "Fechar"
                    : "Cancelar"}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {backupOpen && (
        <Modal
          title="Backup criptografado do gerenciador"
          description="Exporta o inventário, as zonas importadas, a identidade SSH e o segredo de transferência em um único arquivo AES-256-GCM protegido por senha."
          onClose={() => { if (!backupBusy) { setBackupOpen(false); setBackupPassword(""); setBackupPasswordConfirm(""); } }}
        >
          <div className="space-y-4">
            <div className="rounded-xl border border-sky-400/20 bg-sky-400/5 p-4 text-xs leading-relaxed text-sky-100/80">
              A senha não é armazenada em nenhum lugar. Sem ela o arquivo não pode ser restaurado. Para restaurar, pare o app e execute
              <code className="mx-1 rounded bg-slate-950/60 px-1.5 py-0.5 text-[11px] text-emerald-200">docker compose exec app bun run scripts/restore.ts /data/backup.knmbackup</code>
              com <code className="text-emerald-200">KUBE_NODE_MANAGER_BACKUP_PASSWORD</code> definido.
            </div>
            <Field label="Senha do backup" hint="Mínimo de 12 caracteres. Guarde-a fora do servidor.">
              <input
                type="password"
                autoComplete="new-password"
                value={backupPassword}
                onChange={(event) => setBackupPassword(event.currentTarget.value)}
                className="form-input"
              />
            </Field>
            <Field label="Repita a senha">
              <input
                type="password"
                autoComplete="new-password"
                value={backupPasswordConfirm}
                onChange={(event) => setBackupPasswordConfirm(event.currentTarget.value)}
                className="form-input"
              />
            </Field>
            {backupError ? <p role="alert" className="text-xs text-rose-300">{backupError}</p> : null}
            {backupNotice ? <p role="status" className="rounded-lg border border-emerald-400/20 bg-emerald-400/5 p-3 text-xs text-emerald-200">{backupNotice}</p> : null}
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" disabled={backupBusy} onClick={() => setBackupOpen(false)} className="rounded-lg border border-slate-700 px-4 py-2.5 text-sm text-slate-300 hover:bg-slate-800 disabled:opacity-50">Fechar</button>
              <button
                type="button"
                disabled={backupBusy || backupPassword.length < 12 || backupPassword !== backupPasswordConfirm}
                onClick={() => void exportBackup()}
                className="inline-flex items-center gap-2 rounded-lg bg-emerald-400 px-4 py-2.5 text-sm font-semibold text-slate-950 hover:bg-emerald-300 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {backupBusy ? <LoaderCircle size={15} className="animate-spin" /> : <Database size={15} />}
                Gerar backup criptografado
              </button>
            </div>
          </div>
        </Modal>
      )}

      {sshKeyOpen && (
        <Modal
          title="Configurar acesso SSH"
          description="O app usa uma identidade SSH própria, persistida no volume Docker."
          onClose={() => setSshKeyOpen(false)}
        >
          <div className="space-y-4">
            <p className="text-sm leading-relaxed text-slate-300">
              {sshKeyStatus.generated
                ? "Adicione esta chave pública ao usuário SSH de cada VPS. O app não lê nem usa as chaves deste computador."
                : "Gere uma chave pública e adicione-a ao usuário SSH de cada VPS. O app não lê nem usa as chaves deste computador."}
            </p>
            {sshKeyStatus.generated && sshKeyStatus.publicKey ? (
              <>
                <div className="rounded-xl border border-slate-700 bg-slate-950 p-3">
                  <code className="block break-all text-xs leading-relaxed text-emerald-200">{sshKeyStatus.publicKey}</code>
                </div>
                <div className="flex justify-end">
                  <button type="button" onClick={() => void copySshPublicKey()} className="inline-flex items-center gap-2 rounded-lg border border-slate-700 px-3.5 py-2.5 text-sm text-slate-200 hover:bg-slate-800">
                    <Copy size={14} />{sshKeyCopied ? "Copiada" : "Copiar chave pública"}
                  </button>
                </div>
                <div className="rounded-xl border border-sky-400/20 bg-sky-400/5 p-4 text-xs leading-relaxed text-sky-100/80">
                  No painel do provedor, cole esta chave SSH pública no VPS, para o mesmo usuário informado no cadastro do nó. Depois atualize o painel para testar a conexão. Mantenha a confirmação de fingerprint SSH habilitada.
                </div>
              </>
            ) : (
              <>
                <div className="rounded-xl border border-amber-400/20 bg-amber-400/5 p-4 text-xs leading-relaxed text-amber-100/80">
                  A chave privada será criada dentro do container com permissão restrita e guardada no volume persistente. Somente a chave pública será exibida. Remover o volume Docker apagará a identidade e exigirá cadastrar outra chave pública nos VPS.
                </div>
                <div className="flex justify-end">
                  <button type="button" onClick={() => void generateSshKey()} disabled={sshKeyBusy} className="inline-flex items-center gap-2 rounded-lg bg-emerald-400 px-4 py-2.5 text-sm font-semibold text-slate-950 hover:bg-emerald-300 disabled:opacity-50">
                    {sshKeyBusy ? <LoaderCircle size={15} className="animate-spin" /> : <ShieldCheck size={15} />}
                    Gerar chave SSH do app
                  </button>
                </div>
              </>
            )}
          </div>
        </Modal>
      )}
    </main>
  );
}

function StatCard({
  icon,
  label,
  value,
  caption,
  tone,
}: {
  icon: React.ReactNode;
  label: string;
  value: string | number;
  caption: string;
  tone: "slate" | "emerald" | "blue" | "violet";
}) {
  const tones = {
    slate: "border-slate-700/70 bg-slate-800/60 text-slate-300",
    emerald: "border-emerald-400/15 bg-emerald-400/10 text-emerald-300",
    blue: "border-sky-400/15 bg-sky-400/10 text-sky-300",
    violet: "border-violet-400/15 bg-violet-400/10 text-violet-300",
  };
  return (
    <div className="rounded-2xl border border-slate-800/90 bg-slate-900/55 p-5 shadow-lg shadow-black/10">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-slate-400">{label}</span>
        <span className={`flex size-8 items-center justify-center rounded-xl border ${tones[tone]}`}>{icon}</span>
      </div>
      <div className="mt-4 flex items-end justify-between gap-2">
        <strong className="text-3xl font-semibold tracking-tight text-slate-100">{value}</strong>
        <span className="pb-1 text-right text-[11px] text-slate-500">{caption}</span>
      </div>
    </div>
  );
}

function NodeRow({
  node,
  latestFirewallCheck,
  busy,
  discovering,
  onControlPlane,
  onDiscover,
  onDnsRoleChange,
  onTestFirewall,
  canTestFirewall,
  onDelete,
  onPrepare,
  preparing,
}: {
  node: Node;
  latestFirewallCheck?: DnsFirewallCheck;
  busy: boolean;
  discovering: boolean;
  onControlPlane: () => void;
  onDiscover: () => void;
  onDnsRoleChange: (dnsRole: DnsNodeRole) => void;
  onTestFirewall: () => void;
  canTestFirewall: boolean;
  onDelete: () => void;
  onPrepare: () => void;
  preparing: boolean;
}) {
  const [roleTooltipPosition, setRoleTooltipPosition] = useState<{
    left: number;
    top: number;
    placeBelow: boolean;
    width: number;
  } | null>(null);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [actionsPosition, setActionsPosition] = useState({ left: 0, top: 0 });
  const actionsButtonRef = useRef<HTMLButtonElement>(null);
  const actionsMenuRef = useRef<HTMLDivElement>(null);
  const sshState = node.status.ssh.state;
  const sshLabel = sshState === "online"
    ? "Online"
    : sshState === "not-configured"
      ? "Não configurado"
      : "Offline";

  useEffect(() => {
    if (!actionsOpen) return;
    const closeIfOutside = (event: PointerEvent) => {
      if (
        event.target instanceof Element &&
        !actionsMenuRef.current?.contains(event.target) &&
        !actionsButtonRef.current?.contains(event.target)
      ) {
        setActionsOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setActionsOpen(false);
    };
    const closeOnViewportChange = () => setActionsOpen(false);
    document.addEventListener("pointerdown", closeIfOutside);
    document.addEventListener("keydown", closeOnEscape);
    window.addEventListener("resize", closeOnViewportChange);
    window.addEventListener("scroll", closeOnViewportChange, true);
    return () => {
      document.removeEventListener("pointerdown", closeIfOutside);
      document.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("resize", closeOnViewportChange);
      window.removeEventListener("scroll", closeOnViewportChange, true);
    };
  }, [actionsOpen]);

  function toggleActions() {
    if (actionsOpen) {
      setActionsOpen(false);
      return;
    }
    const rect = actionsButtonRef.current?.getBoundingClientRect();
    if (!rect) return;
    const menuWidth = 232;
    const menuHeight = node.role === "worker" ? 236 : 196;
    const top = rect.bottom + menuHeight + 8 <= window.innerHeight
      ? rect.bottom + 6
      : Math.max(8, rect.top - menuHeight - 6);
    const left = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, rect.right - menuWidth));
    setActionsPosition({ left, top });
    setActionsOpen(true);
  }

  function runAction(action: () => void) {
    setActionsOpen(false);
    action();
  }

  const checkedAt = latestFirewallCheck
    ? new Date(latestFirewallCheck.checkedAt).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    })
    : "";

  function showRoleTooltip(button: HTMLButtonElement) {
    const bounds = button.getBoundingClientRect();
    const margin = 12;
    const width = Math.min(208, window.innerWidth - margin * 2);
    const left = Math.max(
      margin,
      Math.min(
        bounds.left + bounds.width / 2 - width / 2,
        window.innerWidth - width - margin,
      ),
    );
    const estimatedTooltipHeight = 72;
    const placeBelow =
      bounds.top < estimatedTooltipHeight + margin &&
      bounds.bottom + estimatedTooltipHeight + margin < window.innerHeight;
    setRoleTooltipPosition({
      left,
      top: placeBelow ? bounds.bottom + 8 : bounds.top - 8,
      placeBelow,
      width,
    });
  }

  return (
    <tr className="group transition hover:bg-slate-800/25">
      <td className="px-6 py-4">
        <div className="flex items-center gap-3">
          <div
            onMouseLeave={() => setRoleTooltipPosition(null)}
            className={`group/role relative flex size-9 items-center justify-center rounded-xl border ${node.role === "control-plane" ? "border-violet-400/20 bg-violet-400/10 text-violet-300" : "border-slate-700 bg-slate-800/70 text-slate-300"}`}
          >
            <button
              type="button"
              aria-label={node.role === "control-plane" ? "Control plane: coordena o cluster Kubernetes" : "Worker: executa workloads do cluster"}
              onMouseEnter={(event) => showRoleTooltip(event.currentTarget)}
              onFocus={(event) => showRoleTooltip(event.currentTarget)}
              onBlur={() => setRoleTooltipPosition(null)}
              className="flex size-full items-center justify-center rounded-[inherit] outline-none focus-visible:ring-2 focus-visible:ring-emerald-300"
            >
              {node.role === "control-plane" ? <Cpu size={16} /> : <HardDrive size={16} />}
            </button>
            {roleTooltipPosition && (
              <span
                role="tooltip"
                className="fixed z-50 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-center text-[11px] leading-relaxed text-slate-200 shadow-xl"
                style={{
                  left: roleTooltipPosition.left,
                  top: roleTooltipPosition.top,
                  width: roleTooltipPosition.width,
                  transform: roleTooltipPosition.placeBelow ? "none" : "translateY(-100%)",
                }}
              >
                {node.role === "control-plane"
                  ? "Control plane: coordena o cluster Kubernetes e sua API."
                  : "Worker: executa as aplicações e workloads do cluster."}
              </span>
            )}
          </div>
          <div>
            <div className="font-medium text-slate-200">{node.host}</div>
            <div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-[10px] text-slate-500">
              <span>
                IPv4 {node.systemInfo.publicIpv4
                  ? `${node.systemInfo.publicIpv4}`
                  : node.systemInfo.publicIpv4Error ? "não detectado" : "pendente"}
              </span>
              {node.systemInfo.cpuCores !== null && <span>{node.systemInfo.cpuCores} vCPU</span>}
              {node.systemInfo.memoryMiB !== null && <span>{(node.systemInfo.memoryMiB / 1024).toFixed(1)} GiB RAM</span>}
              {node.systemInfo.diskUsedGiB !== null && node.systemInfo.diskTotalGiB !== null && (
                <span>Disco {node.systemInfo.diskUsedGiB}/{node.systemInfo.diskTotalGiB} GiB</span>
              )}
            </div>
            {node.systemInfo.publicIpv4Error && (
              <div className="mt-0.5 text-[10px] text-amber-300" title={node.systemInfo.publicIpv4Error}>
                IPv4: {node.systemInfo.publicIpv4Error}
              </div>
            )}
            {node.systemInfo.error && (
              <div className="mt-0.5 text-[10px] text-amber-300" title={node.systemInfo.error}>
                Inventário: diagnóstico indisponível
              </div>
            )}
          </div>
        </div>
      </td>
      <td className="px-4 py-4">
        <div className="text-sm text-slate-300">{node.user}</div>
        <div className="mt-0.5 text-xs text-slate-500">porta {node.port}</div>
      </td>
      <td className="px-4 py-4">
        <StatusBadge state={sshState} label={sshLabel} detail={node.status.ssh.detail} />
      </td>
      <td className="px-4 py-4">
        <KubernetesBadge status={node.status.kubernetes} />
      </td>
      <td className="px-4 py-4">
        <div className="flex flex-col items-start gap-2">
          <select
            aria-label={`Flags DNS de ${node.host}`}
            value={node.dnsRole}
            onChange={(event) => {
              const value = event.currentTarget.value;
              if (value === "none" || value === "ns1" || value === "ns2") {
                onDnsRoleChange(value);
              }
            }}
            disabled={busy || preparing}
            className="rounded-md border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-200 outline-none focus:border-emerald-400/50 disabled:opacity-50"
          >
            <option value="none">Nenhuma</option>
            <option value="ns1">NS1</option>
            <option value="ns2">NS2</option>
          </select>
          {node.dnsRole !== "none" && latestFirewallCheck && (
            <span
              title={`Último teste de ${latestFirewallCheck.sourceHost}: ${latestFirewallCheck.udp53 ? "UDP/53 OK" : "UDP/53 falhou"}, ${latestFirewallCheck.tcp53 ? "TCP/53 OK" : "TCP/53 falhou"} · ${latestFirewallCheck.checkedAt}`}
              className={`inline-flex items-center gap-1 text-[10px] ${latestFirewallCheck.validated ? "text-emerald-300" : "text-rose-300"}`}
            >
              {latestFirewallCheck.validated ? <ShieldCheck size={12} /> : <ShieldAlert size={12} />}
              {latestFirewallCheck.validated ? "DNS validado" : "Falha DNS"} · {checkedAt}
            </span>
          )}
        </div>
      </td>
      <td className="px-5 py-4">
        <div className="flex justify-end">
          <button
            ref={actionsButtonRef}
            type="button"
            onClick={toggleActions}
            disabled={busy || preparing}
            aria-label={`Ações de ${node.host}`}
            aria-haspopup="menu"
            aria-expanded={actionsOpen}
            className="rounded-lg p-2 text-slate-400 transition hover:bg-slate-700 hover:text-slate-100 disabled:opacity-40"
          >
            <MoreVertical size={17} />
          </button>
          {actionsOpen && (
            <div
              ref={actionsMenuRef}
              role="menu"
              aria-label={`Ações de ${node.host}`}
              className="fixed z-40 w-58 max-h-[calc(100vh-1rem)] overflow-y-auto rounded-xl border border-slate-700 bg-slate-900 p-1.5 shadow-2xl shadow-black/50"
              style={actionsPosition}
            >
              <button type="button" role="menuitem" onClick={() => runAction(onDiscover)} disabled={busy || discovering} className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-40">
                {discovering ? <LoaderCircle size={15} className="animate-spin text-sky-300" /> : <Search size={15} className="text-sky-300" />}
                Diagnosticar sistema
              </button>
              <button type="button" role="menuitem" onClick={() => runAction(onPrepare)} disabled={busy || preparing} className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-40">
                {preparing ? <LoaderCircle size={15} className="animate-spin text-emerald-300" /> : <Wrench size={15} className="text-emerald-300" />}
                Preparar nó
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => runAction(onTestFirewall)}
                disabled={busy || preparing || !canTestFirewall || node.dnsRole === "none"}
                title={node.dnsRole === "none" ? "Atribua NS1 ou NS2 para habilitar o teste." : undefined}
                className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-40"
              >
                <ShieldCheck size={15} className="text-sky-300" />
                Testar firewall DNS agora
              </button>
              {node.role === "worker" && (
                <button type="button" role="menuitem" onClick={() => runAction(onControlPlane)} disabled={busy || preparing} title="Altera a função no inventário; não migra o control plane remoto." className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-40">
                  <ArrowUpCircle size={15} className="text-violet-300" />
                  Tornar control plane
                </button>
              )}
              <button type="button" role="menuitem" onClick={() => runAction(onDelete)} disabled={busy || preparing} className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-xs text-rose-200 hover:bg-rose-400/10 disabled:opacity-40">
                <Trash2 size={15} />
                Excluir do inventário
              </button>
            </div>
          )}
        </div>
      </td>
    </tr>
  );
}

function DiscoveryValue({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-slate-800 bg-slate-950/50 p-3">
      <dt className="text-[10px] uppercase tracking-wide text-slate-500">{label}</dt>
      <dd className="mt-1 wrap-break-word font-medium text-slate-200">{value}</dd>
    </div>
  );
}

function DiscoveryList({ label, values }: { label: string; values: string[] }) {
  return (
    <div className="rounded-lg border border-slate-800 bg-slate-950/50 p-3">
      <dt className="text-[10px] uppercase tracking-wide text-slate-500">{label}</dt>
      <dd className="mt-1">
        {values.length > 0 ? (
          <ul className="space-y-1">
            {values.map((value) => (
              <li key={value} className="wrap-break-word font-mono text-[11px] text-slate-200">{value}</li>
            ))}
          </ul>
        ) : <span className="text-slate-500">nenhum detectado</span>}
      </dd>
    </div>
  );
}

function StatusBadge({ state, label, detail }: { state: SshStatus["state"]; label: string; detail?: string }) {
  const colors = state === "online"
    ? "border-emerald-400/20 bg-emerald-400/5 text-emerald-200"
    : state === "not-configured"
      ? "border-amber-400/20 bg-amber-400/5 text-amber-200"
      : "border-rose-400/20 bg-rose-400/5 text-rose-200";
  return (
    <span
      title={state !== "online" ? detail : undefined}
      aria-label={state !== "online" && detail ? `${label}: ${detail}` : label}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium ${colors}`}
    >
        <span className={`size-1.5 rounded-full ${state === "online" ? "bg-emerald-400" : state === "not-configured" ? "bg-amber-400" : "bg-rose-400"}`} />
        {label}
    </span>
  );
}

function KubernetesBadge({ status }: { status: KubernetesStatus }) {
  const styles: Record<KubernetesStatus, string> = {
    Ready: "border-emerald-400/20 bg-emerald-400/5 text-emerald-200",
    "Não Ready": "border-amber-400/20 bg-amber-400/5 text-amber-200",
    "Não ingressado": "border-amber-400/20 bg-amber-400/5 text-amber-200",
    "Não instalado": "border-slate-700/80 bg-slate-800/40 text-slate-400",
    desconhecido: "border-slate-700/80 bg-slate-800/40 text-slate-500",
  };
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] ${styles[status]}`}>
      {status === "Ready" ? <Check size={12} /> : <CircleHelp size={12} />}
      {status}
    </span>
  );
}

const dnsStepLabels: Record<string, string> = {
  "zone-review": "Zonas revisadas",
  "dns-precheck": "Verificação inicial",
  "dns-packages": "Pacotes do BIND9",
  "dns-config": "Configuração autoritativa",
  "dns-zone-load": "Carga das zonas",
  "dns-dnssec": "Assinatura DNSSEC",
  "dns-verify": "Verificação UDP/TCP 53",
};

const deployStepLabels: Record<string, string> = {
  "cert-manager": "cert-manager e emissor Let's Encrypt",
  ingress: "Namespace, certificado e Ingress",
  keycloak: "Keycloak + Postgres",
  "manager-image": "Imagem local do gerenciador",
  manager: "Gerenciador (Deployment e volume)",
  verify: "Certificado e HTTPS",
};

function deployStepLabel(stepId: string): string {
  return deployStepLabels[stepId] ?? stepId;
}

function stepLabelFor(stepId: string): string {
  return dnsStepLabels[stepId] ?? stepId;
}

function CopyButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard.writeText(value).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1600);
        }).catch(() => setCopied(false));
      }}
      aria-label={`Copiar ${value}`}
      className="shrink-0 rounded p-1 text-slate-400 transition hover:bg-slate-800 hover:text-slate-200"
    >
      {copied ? <Check size={12} className="text-emerald-300" /> : <Copy size={12} />}
    </button>
  );
}

function formatApiError(body: ApiError): string {
  if (!body.error) return body.message ?? "Não foi possível completar a operação.";
  return body.recovery ? `${body.error} ${body.recovery}` : body.error;
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-xs font-medium text-slate-300">{label}</span>
      {children}
      {hint && <span className="mt-1.5 block text-[11px] text-slate-500">{hint}</span>}
    </label>
  );
}

function Modal({
  title,
  description,
  onClose,
  children,
}: {
  title: string;
  description: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-slate-950/75 p-4 backdrop-blur-sm" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section role="dialog" aria-modal="true" aria-labelledby="modal-title" className="my-auto w-full max-w-lg rounded-2xl border border-slate-700/80 bg-slate-900 p-5 shadow-2xl shadow-black/50 sm:p-6">
        <div className="mb-5 flex items-start justify-between gap-4">
          <div>
            <h2 id="modal-title" className="text-lg font-semibold text-slate-100">{title}</h2>
            <p className="mt-1 text-xs leading-relaxed text-slate-400">{description}</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Fechar" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-800 hover:text-slate-200"><X size={17} /></button>
        </div>
        {children}
      </section>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

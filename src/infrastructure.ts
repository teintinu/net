import type { ManagedNode } from "./node.ts";
import { runRemoteScript, type RemoteRunner } from "./remote.ts";

/**
 * Leitura de infraestrutura: médias de uso da VPS (CPU, memória, disco,
 * processos e serviços) e consumo do cluster por nó e por pod.
 *
 * Tudo é somente leitura: nenhum recurso do cluster ou do sistema é criado,
 * alterado ou removido. Quando uma leitura falha, a seção fica explicitamente
 * indisponível (`error`) em vez de virar zero — um zero silencioso seria
 * lido como "tudo tranquilo" na tela.
 */

export type InfrastructureNodeRole = ManagedNode["role"];

export interface NodeCpuMetrics {
  cores: number;
  usagePercent: number;
  load1: number;
  load5: number;
  load15: number;
}

export interface NodeMemoryMetrics {
  totalMiB: number;
  availableMiB: number;
  usedMiB: number;
  usagePercent: number;
  swapTotalMiB: number;
  swapUsedMiB: number;
}

export interface NodeDiskMetrics {
  mount: string;
  filesystem: string;
  totalGiB: number;
  usedGiB: number;
  availableGiB: number;
  usagePercent: number;
}

export interface NodeProcessMetrics {
  pid: number;
  command: string;
  cpuPercent: number;
  memoryMiB: number;
}

export interface PvcUsage {
  namespace: string;
  pvc: string;
  usedMiB: number;
}

export interface NodeInfrastructure {
  host: string;
  role: InfrastructureNodeRole;
  osName: string;
  kernel: string;
  uptimeSeconds: number;
  cpu: NodeCpuMetrics;
  memory: NodeMemoryMetrics;
  disks: NodeDiskMetrics[];
  processes: NodeProcessMetrics[];
  services: string[];
  /** Uso real dos volumes local-path que vivem nesta VPS. */
  pvcUsage: PvcUsage[];
  readAt: string;
  error: string | null;
}

export interface ClusterNodeMetric {
  name: string;
  ready: boolean;
  cpuCores: number | null;
  cpuUsagePercent: number | null;
  memoryTotalMiB: number | null;
  memoryUsedMiB: number | null;
  memoryUsagePercent: number | null;
}

export interface PodConsumption {
  namespace: string;
  name: string;
  node: string | null;
  phase: string;
  image: string;
  restarts: number;
  /** Bytes acumulados desde o início do pod (kubelet summary API). */
  networkRxBytes: number | null;
  networkTxBytes: number | null;
  /** Anotações do deploy: repositório GitHub e URLs públicas (a 1ª é a principal). */
  repositoryUrl: string | null;
  siteUrls: string[];
  cpuMillis: number | null;
  memoryMiB: number | null;
  cpuRequestMillis: number | null;
  memoryRequestMiB: number | null;
  cpuLimitMillis: number | null;
  memoryLimitMiB: number | null;
}

export interface ClusterIngress {
  namespace: string;
  hosts: string[];
}

export interface ClusterInfrastructure {
  nodes: ClusterNodeMetric[];
  pods: PodConsumption[];
  /** Uso real dos volumes persistentes (local-path), medido pelo kubelet. */
  pvcUsage: PvcUsage[];
  ingresses: ClusterIngress[];
  /** O `kubectl top` respondeu: existe metrics-server ativo no cluster. */
  metricsServer: boolean;
  readAt: string;
  error: string | null;
}

export interface RepositoryTotals {
  cpuMillis: number | null;
  memoryMiB: number | null;
  diskMiB: number | null;
  networkRxBytes: number | null;
  networkTxBytes: number | null;
}

export interface RepositoryShares {
  cpu: number | null;
  memory: number | null;
  disk: number | null;
  networkRx: number | null;
  networkTx: number | null;
}

export interface RepositoryConsumption {
  /** Chave estável do grupo (repositório ou namespace sem repositório). */
  key: string;
  /** owner/projeto do GitHub, quando conhecido. */
  repository: string | null;
  /** Link para abrir o repositório. */
  repositoryUrl: string | null;
  /** Primeira URL pública do serviço (abre o site). */
  siteUrl: string | null;
  /** Rótulo exibido: host da URL principal, repositório ou namespace. */
  label: string;
  namespaces: string[];
  pods: PodConsumption[];
  totals: RepositoryTotals;
  /** Fração do recurso em relação ao total de todos os repositórios (%). */
  shares: RepositoryShares;
  podsWithoutMetrics: number;
}

export type OptimizationSeverity = "critical" | "warning" | "info";

export interface Optimization {
  id: string;
  severity: OptimizationSeverity;
  scope: string;
  title: string;
  detail: string;
  action: string;
}

export interface InfrastructureTotals {
  nodes: number;
  cpuCores: number;
  cpuUsagePercent: number | null;
  memoryTotalMiB: number;
  memoryUsedMiB: number;
  memoryUsagePercent: number | null;
  diskTotalGiB: number;
  diskUsedGiB: number;
  diskUsagePercent: number | null;
  pods: number;
  runningPods: number;
}

export interface InfrastructureCoverage {
  nodesTotal: number;
  nodesRead: number;
  nodesFailed: number;
  metricsServer: boolean;
  errors: string[];
}

export interface InfrastructureSnapshot {
  readAt: string;
  nodes: NodeInfrastructure[];
  cluster: ClusterInfrastructure;
  totals: InfrastructureTotals;
  repositories: RepositoryConsumption[];
  /** Soma de todos os repositórios; base dos percentuais. */
  repositoryTotals: RepositoryTotals;
  recommendations: Optimization[];
  coverage: InfrastructureCoverage;
}

const nodeReadTimeoutMs = 45_000;
const clusterReadTimeoutMs = 60_000;

export async function collectInfrastructure(
  nodes: readonly ManagedNode[],
  options: {
    runRemote?: RemoteRunner;
    now?: () => Date;
    /** Intervalo da amostra de CPU em segundos (mínimo aceito pelo script: 0.3). */
    cpuSampleSeconds?: number;
    /** Mapa hostname público → owner/repositório vindo do catálogo de projetos. */
    hostRepositories?: Record<string, string>;
    /** Hostnames cadastrados no catálogo (preferidos como URL principal). */
    knownHosts?: readonly string[];
  } = {},
): Promise<InfrastructureSnapshot> {
  const runRemote = options.runRemote ?? runRemoteScript;
  const now = options.now ?? (() => new Date());
  const readAt = now().toISOString();
  const controlPlane = nodes.find((node) => node.role === "control-plane") ?? null;

  const nodeReads = await Promise.all(nodes.map(async (node): Promise<NodeInfrastructure> => {
    try {
      const output = await runRemote(
        node,
        buildNodeMetricsScript(options.cpuSampleSeconds ?? 0.7),
        nodeReadTimeoutMs,
      );
      return parseNodeMetrics(output, { host: node.host, role: node.role, readAt });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "falha desconhecida";
      return unavailableNode(node.host, readAt, `Não foi possível ler a VPS ${node.host}: ${detail}`, node.role);
    }
  }));

  let cluster: ClusterInfrastructure;
  if (!controlPlane) {
    cluster = {
      nodes: [],
      pods: [],
      pvcUsage: [],
      ingresses: [],
      metricsServer: false,
      readAt,
      error: "Nenhum control plane cadastrado: o consumo do cluster não pode ser lido.",
    };
  } else {
    try {
      const output = await runRemote(controlPlane, buildClusterMetricsScript(), clusterReadTimeoutMs);
      cluster = parseClusterMetrics(output, readAt);
      if (output.includes("K3S_NOT_INSTALLED")) {
        cluster.error = `O control plane ${controlPlane.host} não tem o K3s instalado.`;
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : "falha desconhecida";
      cluster = {
        nodes: [],
        pods: [],
        pvcUsage: [],
        ingresses: [],
        metricsServer: false,
        readAt,
        error: `Não foi possível ler o cluster pelo control plane ${controlPlane.host}: ${detail}`,
      };
    }
  }

  // O disco por projeto vem do `du` dos volumes local-path em cada VPS (o
  // summary do kubelet reporta o filesystem do nó, não o volume). Um mesmo PVC
  // aparece só no nó onde vive; se dois lidos repetirem, fica o maior.
  const pvcByName = new Map<string, PvcUsage>();
  for (const node of nodeReads) {
    for (const pvc of node.pvcUsage) {
      const key = `${pvc.namespace}/${pvc.pvc}`;
      const current = pvcByName.get(key);
      if (!current || pvc.usedMiB > current.usedMiB) pvcByName.set(key, pvc);
    }
  }
  cluster.pvcUsage = [...pvcByName.values()];
  const totals = computeTotals(nodeReads, cluster);
  const { repositories, totals: repositoryTotals } = buildRepositories(cluster.pods, cluster.pvcUsage, {
    hostRepositories: options.hostRepositories ?? {},
    knownHosts: options.knownHosts ?? [],
    ingresses: cluster.ingresses,
  });
  const snapshot: InfrastructureSnapshot = {
    readAt,
    nodes: nodeReads,
    cluster,
    totals,
    repositories,
    repositoryTotals,
    recommendations: [],
    coverage: {
      nodesTotal: nodes.length,
      nodesRead: nodeReads.filter((node) => node.error === null).length,
      nodesFailed: nodeReads.filter((node) => node.error !== null).length,
      metricsServer: cluster.metricsServer,
      errors: [
        ...nodeReads.filter((node) => node.error !== null).map((node) => node.error as string),
        ...(cluster.error ? [cluster.error] : []),
      ],
    },
  };
  snapshot.recommendations = analyzeInfrastructure(snapshot);
  return snapshot;
}

/* ------------------------------------------------------------------ */
/* Leitura remota                                                      */
/* ------------------------------------------------------------------ */

export function buildNodeMetricsScript(cpuSampleSeconds = 0.7): string {
  const sample = Math.min(3, Math.max(0.3, cpuSampleSeconds));
  // Valores vindos do inventário nunca entram no script: o script é fixo e a
  // amostra de CPU usa apenas o intervalo controlado abaixo.
  return `set -eu
LC_ALL=C
export LC_ALL
host="$(hostname 2>/dev/null || uname -n)"
os_name="$(sed -n 's/^PRETTY_NAME="\\{0,1\\}//p' /etc/os-release 2>/dev/null | head -n 1 | sed 's/"$//')"
kernel="$(uname -r)"
uptime_seconds="$(awk '{ printf "%d", $1 }' /proc/uptime 2>/dev/null || printf '0')"
cores="$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null || printf '0')"
load="$(awk '{ printf "%s|%s|%s", $1, $2, $3 }' /proc/loadavg 2>/dev/null || printf '0|0|0')"
cpu_sample() {
  awk '/^cpu / { printf "%d %d", $2 + $3 + $4, $2 + $3 + $4 + $5 + $6 + $7 + $8 }' /proc/stat
}
before="$(cpu_sample)"
sleep ${sample}
after="$(cpu_sample)"
cpu_usage="$(awk -v a="$before" -v b="$after" 'BEGIN {
  split(a, x, " "); split(b, y, " ");
  total = y[2] - x[2];
  if (total <= 0) { print 0; exit }
  value = (y[1] - x[1]) * 100 / total;
  if (value < 0) value = 0;
  if (value > 100) value = 100;
  printf "%d", value;
}')"
memory="$(awk '/^MemTotal:/ { total = $2 } /^MemAvailable:/ { available = $2 } /^SwapTotal:/ { swap_total = $2 } /^SwapFree:/ { swap_free = $2 } END {
  if (total <= 0) { print "0|0|0|0"; exit }
  if (available < 0) available = 0;
  if (swap_total < 0) swap_total = 0;
  printf "%d|%d|%d|%d", total / 1024, available / 1024, swap_total / 1024, (swap_total - swap_free) / 1024;
}' /proc/meminfo)"
printf 'HOST=%s\\n' "$host"
printf 'OS_NAME=%s\\n' "$os_name"
printf 'KERNEL=%s\\n' "$kernel"
printf 'UPTIME_SECONDS=%s\\n' "$uptime_seconds"
printf 'CORES=%s\\n' "$cores"
printf 'LOAD=%s\\n' "$load"
printf 'CPU_USAGE=%s\\n' "$cpu_usage"
printf 'MEMORY=%s\\n' "$memory"
echo "DISK_BEGIN"
df -Pk -x tmpfs -x devtmpfs -x overlay -x squashfs -x iso9660 2>/dev/null | awk 'NR > 1 && $2 >= 1048576 && $6 !~ /^\\/(run|sys|proc|dev)/ { printf "%s|%s|%d|%d|%d\\n", $6, $1, $3 / 1048576, $4 / 1048576, $2 / 1048576 }' | head -n 8 || true
echo "DISK_END"
echo "PROC_BEGIN"
processes="$(ps -eo pid,comm,%cpu,rss --sort=-%cpu 2>/dev/null | tail -n +2 | head -n 6 || true)"
if [ -z "$processes" ]; then
  processes="$(ps -eo pid,comm,%cpu,rss 2>/dev/null | tail -n +2 | sort -k3 -nr | head -n 6 || true)"
fi
printf '%s\\n' "$processes" | awk 'NF >= 4 { pid = $1; cpu = $3; rss = $4; $1 = ""; $2 = ""; $3 = ""; $4 = ""; name = $0; sub(/^ +/, "", name); printf "%s|%s|%s|%d\\n", pid, name, cpu, rss / 1024 }'
echo "PROC_END"
echo "PVCDISK_BEGIN"
if [ -d /var/lib/rancher/k3s/storage ]; then
  du -sk /var/lib/rancher/k3s/storage/pvc-* 2>/dev/null || true
fi
echo "PVCDISK_END"
echo "SERVICES_BEGIN"
systemctl list-units --type=service --state=running --no-legend --no-pager 2>/dev/null | awk '{ print $1 }' | sed 's/\\.service$//' | head -n 24 || true
echo "SERVICES_END"
echo "METRICS_DONE"`;
}

export function buildClusterMetricsScript(): string {
  return `set -eu
if [ ! -x /usr/local/bin/k3s ]; then echo "K3S_NOT_INSTALLED"; exit 0; fi
K() { if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/k3s kubectl "$@"; else sudo -n /usr/local/bin/k3s kubectl "$@"; fi; }
echo "NODES_BEGIN"
K get nodes -o jsonpath='{range .items[*]}{.metadata.name}{"|"}{.status.conditions[?(@.type=="Ready")].status}{"|"}{.status.capacity.cpu}{"|"}{.status.capacity.memory}{"|"}{.status.allocatable.cpu}{"|"}{.status.allocatable.memory}{"\\n"}{end}' 2>/dev/null || true
echo "NODES_END"
echo "TOP_NODES_BEGIN"
K top nodes --no-headers 2>/dev/null || true
echo "TOP_NODES_END"
echo "PODS_BEGIN"
K get pods -A -o jsonpath='{range .items[*]}{.metadata.namespace}{"|"}{.metadata.name}{"|"}{.spec.nodeName}{"|"}{.status.phase}{"|"}{range .status.containerStatuses[*]}{.restartCount}{" "}{end}{"|"}{range .spec.containers[*]}{.resources.requests.cpu}{"/"}{.resources.requests.memory}{" "}{end}{"|"}{range .spec.containers[*]}{.resources.limits.cpu}{"/"}{.resources.limits.memory}{" "}{end}{"|"}{.spec.containers[0].image}{"\\n"}{end}' 2>/dev/null || true
echo "PODS_END"
echo "TOP_PODS_BEGIN"
K top pods -A --containers --no-headers 2>/dev/null || true
echo "TOP_PODS_END"
echo "INGHOST_BEGIN"
K get ingress -A -o jsonpath='{range .items[*]}{.metadata.namespace}{"|"}{.spec.rules[*].host}{"\\n"}{end}' 2>/dev/null || true
echo "INGHOST_END"
echo "ANNOT_BEGIN"
K get pods -A -o json 2>/dev/null | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)
for item in data.get("items") or []:
    meta = item.get("metadata") or {}
    annotations = meta.get("annotations") or {}
    repository = annotations.get("kube-node-manager.io/repository") or ""
    urls = annotations.get("kube-node-manager.io/urls") or ""
    if not repository and not urls:
        continue
    print("ANNOT|%s|%s|%s|%s" % (meta.get("namespace") or "", meta.get("name") or "", repository, urls))
' || true
echo "ANNOT_END"
echo "PODSTATS_BEGIN"
if command -v python3 >/dev/null 2>&1; then
  for node in $(K get nodes -o name 2>/dev/null | cut -d/ -f2); do
    K get --raw "/api/v1/nodes/$node/proxy/stats/summary" 2>/dev/null | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)
for pod in data.get("pods") or []:
    ref = pod.get("podRef") or {}
    net = pod.get("network") or {}
    namespace = ref.get("namespace") or ""
    name = ref.get("name") or ""
    if not namespace or not name:
        continue
    print("PODNET|%s|%s|%d|%d" % (namespace, name, net.get("rxBytes") or 0, net.get("txBytes") or 0))
' || true
  done
fi
echo "PODSTATS_END"
echo "METRICS_DONE"`;
}

/* ------------------------------------------------------------------ */
/* Parsers                                                             */
/* ------------------------------------------------------------------ */

export function parseNodeMetrics(
  output: string,
  context: { host: string; role: InfrastructureNodeRole; readAt: string },
): NodeInfrastructure {
  if (!output.includes("METRICS_DONE")) {
    return unavailableNode(context.host, context.readAt, `A VPS ${context.host} não devolveu as métricas completas.`, context.role);
  }
  const values = readKeyValues(output);
  const disks = readSection(output, "DISK").map(parseDiskLine).filter((disk): disk is NodeDiskMetrics => disk !== null);
  const processes = readSection(output, "PROC")
    .map(parseProcessLine)
    .filter((process): process is NodeProcessMetrics => process !== null)
    .slice(0, 6);
  const pvcUsage = readSection(output, "PVCDISK")
    .map(parsePvcLine)
    .filter((entry): entry is PvcUsage => entry !== null);
  const services = readSection(output, "SERVICES")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && /^[\w.@-]+$/.test(line))
    .slice(0, 24);

  const memory = (values.get("MEMORY") ?? "").split("|").map((value) => toInteger(value));
  const totalMiB = memory[0] ?? 0;
  const availableMiB = memory[1] ?? 0;
  const load = (values.get("LOAD") ?? "").split("|").map((value) => toFloat(value));
  const cores = toInteger(values.get("CORES") ?? "");

  return {
    host: context.host,
    role: context.role,
    osName: values.get("OS_NAME") ?? "",
    kernel: values.get("KERNEL") ?? "",
    uptimeSeconds: toInteger(values.get("UPTIME_SECONDS") ?? ""),
    cpu: {
      cores,
      usagePercent: clampPercent(toFloat(values.get("CPU_USAGE") ?? "")),
      load1: load[0] ?? 0,
      load5: load[1] ?? 0,
      load15: load[2] ?? 0,
    },
    memory: {
      totalMiB,
      availableMiB,
      usedMiB: Math.max(0, totalMiB - availableMiB),
      usagePercent: percent(totalMiB - availableMiB, totalMiB),
      swapTotalMiB: memory[2] ?? 0,
      swapUsedMiB: memory[3] ?? 0,
    },
    disks,
    processes,
    services,
    pvcUsage,
    readAt: context.readAt,
    error: null,
  };
}

export function parseClusterMetrics(output: string, readAt: string): ClusterInfrastructure {
  const completed = output.includes("METRICS_DONE");
  const topNodes = readSection(output, "TOP_NODES");
  const topPods = readSection(output, "TOP_PODS");
  const metricsServer = topNodes.length > 0 || topPods.length > 0;

  const usageByNode = new Map<string, { cpuUsagePercent: number | null; memoryUsedMiB: number | null }>();
  for (const line of topNodes) {
    const fields = line.trim().split(/\s+/);
    const [name, , cpuPercent, memory] = fields;
    if (!name) continue;
    usageByNode.set(name, {
      cpuUsagePercent: percentToken(cpuPercent),
      memoryUsedMiB: quantityToken(memory),
    });
  }

  const usageByPod = new Map<string, { cpuMillis: number; memoryMiB: number }>();
  for (const line of topPods) {
    const fields = line.trim().split(/\s+/);
    const [namespace, pod, , cpu, memory] = fields;
    if (!namespace || !pod) continue;
    const key = `${namespace}/${pod}`;
    const parsedCpu = cpuToken(cpu);
    const parsedMemory = quantityToken(memory);
    if (parsedCpu === null && parsedMemory === null) continue;
    const current = usageByPod.get(key) ?? { cpuMillis: 0, memoryMiB: 0 };
    current.cpuMillis += parsedCpu ?? 0;
    current.memoryMiB += parsedMemory ?? 0;
    usageByPod.set(key, current);
  }

  const nodes = readSection(output, "NODES")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line): ClusterNodeMetric | null => {
      const [name, ready, capacityCpu, capacityMemory] = line.split("|");
      if (!name) return null;
      const usage = usageByNode.get(name);
      return {
        name,
        ready: (ready ?? "").toLowerCase() === "true",
        cpuCores: capacityCpu ? cpuMillis(capacityCpu) / 1000 : null,
        cpuUsagePercent: usage?.cpuUsagePercent ?? null,
        memoryTotalMiB: capacityMemory ? toMiB(capacityMemory) : null,
        memoryUsedMiB: usage?.memoryUsedMiB ?? null,
        memoryUsagePercent: usage?.memoryUsedMiB != null && capacityMemory
          ? percent(usage.memoryUsedMiB, toMiB(capacityMemory))
          : null,
      };
    })
    .filter((node): node is ClusterNodeMetric => node !== null);

  const annotationsByPod = new Map<string, { repositoryUrl: string; siteUrls: string[] }>();
  for (const line of readSection(output, "ANNOT")) {
    const [kind, namespace, name, repository, urls] = line.trim().split("|");
    if (kind !== "ANNOT" || !namespace || !name) continue;
    annotationsByPod.set(`${namespace}/${name}`, {
      repositoryUrl: (repository ?? "").trim(),
      siteUrls: (urls ?? "").split(";").map((value) => value.trim()).filter(Boolean),
    });
  }

  const networkByPod = new Map<string, { rx: number; tx: number }>();
  for (const line of readSection(output, "PODSTATS")) {
    const [kind, namespace, name, rx, tx] = line.trim().split("|");
    if (kind === "PODNET" && namespace && name) {
      networkByPod.set(`${namespace}/${name}`, { rx: toInteger(rx ?? ""), tx: toInteger(tx ?? "") });
    }
  }
  const ingresses: ClusterIngress[] = readSection(output, "INGHOST")
    .map((line) => {
      const [namespace, hosts] = line.trim().split("|");
      return namespace
        ? { namespace, hosts: (hosts ?? "").split(/\s+/).filter(Boolean) }
        : null;
    })
    .filter((entry): entry is ClusterIngress => entry !== null);

  const pods = readSection(output, "PODS")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line): PodConsumption | null => {
      const [namespace, name, node, phase, restarts, requests, limits, image] = line.split("|");
      if (!namespace || !name) return null;
      const usage = usageByPod.get(`${namespace}/${name}`);
      const network = networkByPod.get(`${namespace}/${name}`);
      const annotation = annotationsByPod.get(`${namespace}/${name}`);
      return {
        namespace,
        name,
        node: node?.trim() ? node.trim() : null,
        phase: (phase ?? "").trim() || "Unknown",
        image: (image ?? "").trim(),
        restarts: sumIntegers(restarts ?? ""),
        networkRxBytes: network ? network.rx : null,
        networkTxBytes: network ? network.tx : null,
        repositoryUrl: annotation?.repositoryUrl || null,
        siteUrls: annotation?.siteUrls ?? [],
        cpuMillis: usage ? usage.cpuMillis : null,
        memoryMiB: usage && usage.memoryMiB > 0 ? usage.memoryMiB : null,
        cpuRequestMillis: sumResourceTokens(requests ?? "", "cpu", cpuMillis),
        memoryRequestMiB: sumResourceTokens(requests ?? "", "memory", toMiB),
        cpuLimitMillis: sumResourceTokens(limits ?? "", "cpu", cpuMillis),
        memoryLimitMiB: sumResourceTokens(limits ?? "", "memory", toMiB),
      };
    })
    .filter((pod): pod is PodConsumption => pod !== null);

  return {
    nodes,
    pods,
    pvcUsage: [],
    ingresses,
    metricsServer,
    readAt,
    error: completed ? null : "O control plane não devolveu o inventário completo do cluster.",
  };
}

/* ------------------------------------------------------------------ */
/* Análise                                                             */
/* ------------------------------------------------------------------ */

export function computeTotals(
  nodes: readonly NodeInfrastructure[],
  cluster: ClusterInfrastructure,
): InfrastructureTotals {
  const readable = nodes.filter((node) => node.error === null);
  const cpuCores = readable.reduce((total, node) => total + node.cpu.cores, 0);
  const cpuUsed = readable.reduce((total, node) => total + node.cpu.cores * (node.cpu.usagePercent / 100), 0);
  const memoryTotalMiB = readable.reduce((total, node) => total + node.memory.totalMiB, 0);
  const memoryUsedMiB = readable.reduce((total, node) => total + node.memory.usedMiB, 0);
  const rootDisks = readable.map((node) => node.disks.find((disk) => disk.mount === "/") ?? node.disks[0]);
  const diskTotalGiB = rootDisks.reduce((total, disk) => total + (disk?.totalGiB ?? 0), 0);
  const diskUsedGiB = rootDisks.reduce((total, disk) => total + (disk?.usedGiB ?? 0), 0);
  const runningPods = cluster.pods.filter((pod) => pod.phase === "Running").length;

  return {
    nodes: nodes.length,
    cpuCores,
    cpuUsagePercent: cpuCores > 0 ? percent(cpuUsed, cpuCores) : null,
    memoryTotalMiB,
    memoryUsedMiB,
    memoryUsagePercent: percent(memoryUsedMiB, memoryTotalMiB),
    diskTotalGiB,
    diskUsedGiB,
    diskUsagePercent: percent(diskUsedGiB, diskTotalGiB),
    pods: cluster.pods.length,
    runningPods,
  };
}

/**
 * Agrupa pods pelo **serviço**, cuja identidade é a URL principal (a primeira
 * URL anotada no deploy). Sem anotação, a URL principal vem do Ingress: hosts
 * do mesmo "site" (pekwaab.com e seus subdomínios, por exemplo) formam uma
 * família e são somados sob o domínio principal. O repositório GitHub entra
 * como metadado e link.
 */
export function buildRepositories(
  pods: readonly PodConsumption[],
  pvcUsage: readonly PvcUsage[],
  options: {
    hostRepositories?: Record<string, string>;
    knownHosts?: readonly string[];
    ingresses?: readonly ClusterIngress[];
  } = {},
): { repositories: RepositoryConsumption[]; totals: RepositoryTotals } {
  const hostRepositories = options.hostRepositories ?? {};
  const knownOwners = new Set(
    Object.values(hostRepositories).map((value) => value.split("/")[0]).filter((owner): owner is string => Boolean(owner)),
  );

  const podsByNamespace = new Map<string, PodConsumption[]>();
  for (const pod of pods) {
    const list = podsByNamespace.get(pod.namespace) ?? [];
    list.push(pod);
    podsByNamespace.set(pod.namespace, list);
  }
  const diskByNamespace = new Map<string, number>();
  for (const pvc of pvcUsage) {
    diskByNamespace.set(pvc.namespace, (diskByNamespace.get(pvc.namespace) ?? 0) + pvc.usedMiB);
  }
  const hostsByNamespace = new Map<string, string[]>();
  for (const ingress of options.ingresses ?? []) {
    const list = hostsByNamespace.get(ingress.namespace) ?? [];
    list.push(...ingress.hosts.filter((host) => !list.includes(host)));
    hostsByNamespace.set(ingress.namespace, list);
  }

  const families = siteFamilies(hostsByNamespace, new Set(options.knownHosts ?? []));
  const namespaces = new Set<string>([...podsByNamespace.keys(), ...diskByNamespace.keys()]);

  interface ServiceInfo {
    mainHost: string | null;
    siteUrl: string | null;
    slug: string | null;
    repositoryUrl: string | null;
  }
  const infoByNamespace = new Map<string, ServiceInfo>();
  for (const namespace of namespaces) {
    const namespacePods = podsByNamespace.get(namespace) ?? [];
    const annotated = namespacePods.find((pod) => pod.siteUrls.length > 0);
    const annotatedHost = annotated?.siteUrls[0] ? hostnameOf(annotated.siteUrls[0]) : null;
    const family = families.mainHostByNamespace.get(namespace) ?? null;
    const mainHost = annotatedHost ?? family;
    const hosts = hostsByNamespace.get(namespace) ?? [];
    const catalogSlug = hosts.map((host) => hostRepositories[host]).find((value): value is string => Boolean(value));
    const annotatedSlug = annotated?.repositoryUrl ? repositorySlug(annotated.repositoryUrl) : null;
    const inferredSlug = inferRepository(namespacePods, knownOwners);
    const slug = annotatedSlug ?? catalogSlug ?? inferredSlug ?? null;
    infoByNamespace.set(namespace, {
      mainHost,
      siteUrl: annotated?.siteUrls[0] ?? (family ? `https://${family}` : null),
      slug,
      repositoryUrl: annotated?.repositoryUrl ?? (slug ? `https://github.com/${slug}` : null),
    });
  }

  const groups = new Map<string, RepositoryConsumption>();
  for (const namespace of [...namespaces].sort()) {
    const info = infoByNamespace.get(namespace)!;
    const key = info.mainHost ? `site:${info.mainHost}` : `namespace:${namespace}`;
    const group = groups.get(key) ?? {
      key,
      repository: null,
      repositoryUrl: null,
      siteUrl: null,
      label: "",
      namespaces: [],
      pods: [],
      totals: emptyRepositoryTotals(),
      shares: { cpu: null, memory: null, disk: null, networkRx: null, networkTx: null },
      podsWithoutMetrics: 0,
    };
    if (!group.repository && info.slug) group.repository = info.slug;
    if (!group.repositoryUrl && info.repositoryUrl) group.repositoryUrl = info.repositoryUrl;
    if (!group.siteUrl && info.siteUrl) group.siteUrl = info.siteUrl;
    if (!group.namespaces.includes(namespace)) group.namespaces.push(namespace);
    group.pods.push(...(podsByNamespace.get(namespace) ?? []));
    groups.set(key, group);
  }

  const repositories = [...groups.values()];
  for (const repository of repositories) {
    repository.label = repository.siteUrl
      ? hostnameOf(repository.siteUrl)
      : repository.repository ?? repository.namespaces[0] ?? repository.key;
    repository.pods.sort((left, right) => (right.cpuMillis ?? -1) - (left.cpuMillis ?? -1));
    repository.podsWithoutMetrics = repository.pods.filter(
      (pod) => pod.cpuMillis === null && pod.memoryMiB === null,
    ).length;
    const disk = repository.namespaces
      .map((namespace) => diskByNamespace.get(namespace))
      .filter((value): value is number => value !== undefined);
    repository.totals = {
      cpuMillis: sumKnown(repository.pods.map((pod) => pod.cpuMillis)),
      memoryMiB: sumKnown(repository.pods.map((pod) => pod.memoryMiB)),
      diskMiB: disk.length > 0 ? disk.reduce((total, value) => total + value, 0) : null,
      networkRxBytes: sumKnown(repository.pods.map((pod) => pod.networkRxBytes)),
      networkTxBytes: sumKnown(repository.pods.map((pod) => pod.networkTxBytes)),
    };
  }

  const totals: RepositoryTotals = {
    cpuMillis: sumKnown(repositories.map((repository) => repository.totals.cpuMillis)),
    memoryMiB: sumKnown(repositories.map((repository) => repository.totals.memoryMiB)),
    diskMiB: sumKnown(repositories.map((repository) => repository.totals.diskMiB)),
    networkRxBytes: sumKnown(repositories.map((repository) => repository.totals.networkRxBytes)),
    networkTxBytes: sumKnown(repositories.map((repository) => repository.totals.networkTxBytes)),
  };

  for (const repository of repositories) {
    repository.shares = {
      cpu: shareOf(repository.totals.cpuMillis, totals.cpuMillis),
      memory: shareOf(repository.totals.memoryMiB, totals.memoryMiB),
      disk: shareOf(repository.totals.diskMiB, totals.diskMiB),
      networkRx: shareOf(repository.totals.networkRxBytes, totals.networkRxBytes),
      networkTx: shareOf(repository.totals.networkTxBytes, totals.networkTxBytes),
    };
  }

  repositories.sort((left, right) =>
    (right.totals.cpuMillis ?? -1) - (left.totals.cpuMillis ?? -1) ||
    (right.totals.memoryMiB ?? -1) - (left.totals.memoryMiB ?? -1) ||
    left.label.localeCompare(right.label));
  return { repositories, totals };
}

/** `https://github.com/owner/repo` ou `git@github.com:owner/repo` → "owner/repo". */
export function repositorySlug(value: string): string | null {
  const match = value.trim().match(/github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  if (!match?.[1] || !match[2]) return null;
  return `${match[1]}/${match[2].replace(/\.git$/i, "")}`;
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Junta hosts do mesmo site: `pekwaab.com` com `www.pekwaab.com`,
 * `beta.app.pekwaab.com` etc. O domínio principal da família é o mais curto,
 * com preferência por `.com` (ex.: pekwaab.com entre .com/.org/.net/.info).
 */
function siteFamilies(hostsByNamespace: Map<string, string[]>, knownHosts: ReadonlySet<string>): {
  mainHostByNamespace: Map<string, string>;
} {
  const parent = new Map<string, string>();
  const discovery = new Map<string, number>();
  const find = (host: string): string => {
    let current = host;
    while (parent.get(current) !== current) current = parent.get(current)!;
    return current;
  };
  const union = (left: string, right: string): void => {
    const a = find(left);
    const b = find(right);
    if (a !== b) parent.set(a, b);
  };
  const ensure = (host: string): string => {
    if (!parent.has(host)) {
      parent.set(host, host);
      discovery.set(host, discovery.size);
    }
    return host;
  };
  for (const hosts of hostsByNamespace.values()) {
    if (hosts.length === 0) continue;
    const first = ensure(hosts[0]!);
    for (const host of hosts.slice(1)) union(first, ensure(host));
  }
  const allHosts = [...parent.keys()];
  for (let index = 0; index < allHosts.length; index += 1) {
    for (let other = index + 1; other < allHosts.length; other += 1) {
      if (relatedHosts(allHosts[index]!, allHosts[other]!)) union(allHosts[index]!, allHosts[other]!);
    }
  }
  const familyHosts = new Map<string, string[]>();
  for (const host of parent.keys()) {
    const root = find(host);
    const list = familyHosts.get(root) ?? [];
    list.push(host);
    familyHosts.set(root, list);
  }
  const mainByFamily = new Map<string, string>();
  for (const [root, hosts] of familyHosts) {
    // Preferência: host cadastrado no catálogo, domínio mais curto (apex),
    // .com entre os apex e, por fim, a ordem em que os Ingresses declaram o
    // host (o primeiro tende a ser o endereço principal do serviço).
    const candidates = [...hosts].sort((left, right) =>
      (knownHosts.has(left) ? 0 : 1) - (knownHosts.has(right) ? 0 : 1) ||
      labelsOf(left) - labelsOf(right) ||
      (labelsOf(left) === 2 ? (left.endsWith(".com") ? 0 : 1) - (right.endsWith(".com") ? 0 : 1) : 0) ||
      (discovery.get(left) ?? 0) - (discovery.get(right) ?? 0));
    mainByFamily.set(root, candidates[0]!);
  }
  const mainHostByNamespace = new Map<string, string>();
  for (const [namespace, hosts] of hostsByNamespace) {
    if (hosts.length === 0) continue;
    mainHostByNamespace.set(namespace, mainByFamily.get(find(hosts[0]!))!);
  }
  return { mainHostByNamespace };
}

function relatedHosts(left: string, right: string): boolean {
  if (left === right) return true;
  return left.endsWith(`.${right}`) || right.endsWith(`.${left}`);
}

function labelsOf(host: string): number {
  return host.split(".").length;
}

function emptyRepositoryTotals(): RepositoryTotals {
  return { cpuMillis: null, memoryMiB: null, diskMiB: null, networkRxBytes: null, networkTxBytes: null };
}

function sumKnown(values: ReadonlyArray<number | null>): number | null {
  const known = values.filter((value): value is number => value !== null && Number.isFinite(value));
  return known.length > 0 ? known.reduce((total, value) => total + value, 0) : null;
}

function shareOf(value: number | null, total: number | null): number | null {
  if (value === null || total === null || total <= 0) return null;
  return Math.round((value / total) * 1000) / 10;
}

/**
 * Extrai `owner/projeto` de imagens com registry explícito (ex.:
 * `ghcr.io/teintinu/hazardd:v1`). Só aceita donos já conhecidos pelo catálogo
 * ou por um mapeamento manual: assim `quay.io/jetstack/...` não vira "projeto".
 */
function inferRepository(pods: readonly PodConsumption[], knownOwners: ReadonlySet<string>): string | null {
  if (knownOwners.size === 0) return null;
  const counts = new Map<string, number>();
  for (const pod of pods) {
    const match = pod.image.match(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?::[^/]+)?$/);
    const owner = match?.[1];
    const name = match?.[2];
    if (!owner || !name || !knownOwners.has(owner)) continue;
    const key = `${owner}/${name}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((left, right) => right[1] - left[1]);
  return ranked[0]?.[0] ?? null;
}

export function analyzeInfrastructure(snapshot: InfrastructureSnapshot): Optimization[] {
  const findings: Optimization[] = [];
  const add = (
    id: string,
    severity: OptimizationSeverity,
    scope: string,
    title: string,
    detail: string,
    action: string,
  ) => {
    if (findings.some((entry) => entry.id === id)) return;
    findings.push({ id, severity, scope, title, detail, action });
  };

  for (const node of snapshot.nodes) {
    if (node.error) {
      add(
        `node-unreadable:${node.host}`,
        "critical",
        node.host,
        `Sem leitura da VPS ${node.host}`,
        node.error,
        "Confirme que o nó responde por SSH e que a chave do app continua autorizada. Enquanto isso, os números desta VPS ficam ausentes da tela.",
      );
      continue;
    }

    const rootDisk = node.disks.find((disk) => disk.mount === "/");
    if (rootDisk && rootDisk.usagePercent >= 90) {
      add(
        `disk-critical:${node.host}`,
        "critical",
        node.host,
        `Disco raiz de ${node.host} em ${formatPercent(rootDisk.usagePercent)}`,
        `Sobram ${formatGiB(rootDisk.availableGiB)} de ${formatGiB(rootDisk.totalGiB)} no filesystem raiz. O K3s grava imagens e volumes em /var/lib/rancher; com o disco cheio o nó entra em DiskPressure e os pods são despejados.`,
        "Libere espaço antes de continuar: remova imagens antigas do containerd e volumes órfãos, e reveja a retenção de logs do systemd/journal. O painel volta a acompanhar o uso a cada atualização.",
      );
    } else if (rootDisk && rootDisk.usagePercent >= 80) {
      add(
        `disk-warning:${node.host}`,
        "warning",
        node.host,
        `Disco raiz de ${node.host} em ${formatPercent(rootDisk.usagePercent)}`,
        `Uso de ${formatGiB(rootDisk.usedGiB)} em ${formatGiB(rootDisk.totalGiB)}. Ainda há folga, mas imagens novas e backups podem encostar no limite.`,
        "Acompanhe o crescimento diário e programe a limpeza de imagens não usadas antes de publicar uma versão nova do gerenciador.",
      );
    }

    const dataDisk = node.disks.find((disk) => disk.mount !== "/" && disk.usagePercent >= 85);
    if (dataDisk) {
      add(
        `disk-mount:${node.host}:${dataDisk.mount}`,
        dataDisk.usagePercent >= 92 ? "critical" : "warning",
        node.host,
        `${dataDisk.mount} de ${node.host} em ${formatPercent(dataDisk.usagePercent)}`,
        `O volume ${dataDisk.mount} (${formatGiB(dataDisk.totalGiB)}) está com ${formatGiB(dataDisk.usedGiB)} ocupados.`,
        "Confira o que cresce nesse volume (dados do banco, logs ou volumes persistentes) antes que ele afete os workloads.",
      );
    }

    if (node.memory.usagePercent >= 90) {
      add(
        `memory-critical:${node.host}`,
        "critical",
        node.host,
        `Memória de ${node.host} em ${formatPercent(node.memory.usagePercent)}`,
        `${formatMiB(node.memory.usedMiB)} de ${formatMiB(node.memory.totalMiB)} em uso. Abaixo de 10% livres o OOM killer pode encerrar pods.`,
        "Reduza limites altos demais ou mova workloads para outro nó; o painel mostra quais pods mais consomem memória.",
      );
    } else if (node.memory.usagePercent >= 80) {
      add(
        `memory-warning:${node.host}`,
        "warning",
        node.host,
        `Memória de ${node.host} em ${formatPercent(node.memory.usagePercent)}`,
        `${formatMiB(node.memory.availableMiB)} ainda disponíveis de ${formatMiB(node.memory.totalMiB)}.`,
        "Acompanhe o crescimento; se continuar subindo, revise os limites de memória dos pods que mais consomem.",
      );
    }

    if (node.memory.swapUsedMiB > 64) {
      add(
        `swap:${node.host}`,
        "warning",
        node.host,
        `Swap em uso em ${node.host}`,
        `${formatMiB(node.memory.swapUsedMiB)} de swap ocupados. Isso indica pressão de memória e degrada a latência do cluster.`,
        "Investigue os processos e pods que mais consomem memória e ajuste limites ou adicione memória ao nó.",
      );
    }

    if (node.cpu.cores > 0 && node.cpu.load1 > node.cpu.cores) {
      add(
        `load:${node.host}`,
        "warning",
        node.host,
        `Fila de CPU em ${node.host}`,
        `Carga média de ${node.cpu.load1.toFixed(2)} para ${node.cpu.cores} vCPU. A carga média acima do número de vCPUs significa processos esperando processador.`,
        "Veja os processos e pods no topo do ranking de CPU e distribua os workloads ou reduza réplicas simultâneas.",
      );
    } else if (node.cpu.usagePercent >= 85) {
      add(
        `cpu:${node.host}`,
        "warning",
        node.host,
        `CPU de ${node.host} em ${formatPercent(node.cpu.usagePercent)}`,
        `A amostra de uso ficou em ${formatPercent(node.cpu.usagePercent)} de ${node.cpu.cores} vCPU.`,
        "Avalie limites de CPU dos pods e considere mover um workload para outro nó.",
      );
    }
  }

  if (snapshot.cluster.error) {
    add(
      "cluster-unreadable",
      "critical",
      "cluster",
      "Consumo do cluster indisponível",
      snapshot.cluster.error,
      "Confirme que o control plane está correto no inventário e que responde por SSH; o painel lê o cluster por ele.",
    );
    return sortFindings(findings);
  }

  if (!snapshot.cluster.metricsServer) {
    add(
      "metrics-server",
      "warning",
      "cluster",
      "Sem métricas de uso por pod",
      "O cluster não respondeu ao `kubectl top`; o consumo por pod fica limitado às requisições declaradas no manifesto.",
      "Instale o metrics-server no cluster para o painel mostrar o uso real de CPU e memória por serviço, em vez da requisição declarada.",
    );
  }

  if (snapshot.cluster.metricsServer) {
    const withoutMetrics = snapshot.cluster.nodes.filter(
      (node) => node.cpuUsagePercent === null && node.memoryUsagePercent === null,
    );
    if (withoutMetrics.length > 0) {
      add(
        "node-metrics-missing",
        "warning",
        "cluster",
        `${withoutMetrics.length} nó(s) sem métricas de uso`,
        `O metrics-server respondeu, mas não devolveu uso para ${withoutMetrics.map((node) => node.name).join(", ")}. O ranking desses nós fica incompleto.`,
        "Confira se o kubelet do nó responde ao metrics-server (porta 10250 e certificado válido) e se as métricas aparecem em kubectl top nodes.",
      );
    }
  }

  const notReady = snapshot.cluster.nodes.filter((node) => !node.ready);
  if (notReady.length > 0) {
    add(
      "nodes-not-ready",
      "critical",
      "cluster",
      `${notReady.length} nó(s) não Ready`,
      `Nós fora do cluster: ${notReady.map((node) => node.name).join(", ")}.`,
      "Verifique a conectividade SSH e o serviço do K3s nesses nós; workloads não são reagendados para nós NotReady.",
    );
  }

  for (const node of snapshot.cluster.nodes) {
    if (node.ready && node.memoryUsagePercent !== null && node.memoryUsagePercent >= 90) {
      add(
        `cluster-memory:${node.name}`,
        "warning",
        node.name,
        `Nó ${node.name} com memória em ${formatPercent(node.memoryUsagePercent)}`,
        `O uso medido pelo cluster chegou a ${formatMiB(node.memoryUsedMiB ?? 0)} de ${formatMiB(node.memoryTotalMiB ?? 0)}.`,
        "Revise os pods sem limite de memória nesse nó: sem limite, um pod pode consumir toda a memória do nó.",
      );
    }
  }

  const podsWithoutRequests = snapshot.cluster.pods.filter((pod) => pod.cpuRequestMillis === null && pod.memoryRequestMiB === null && pod.phase !== "Succeeded");
  const podsWithoutLimits = snapshot.cluster.pods.filter((pod) => pod.cpuLimitMillis === null && pod.memoryLimitMiB === null && pod.phase !== "Succeeded");
  if (podsWithoutRequests.length > 0) {
    add(
      "pods-without-requests",
      "warning",
      "cluster",
      `${podsWithoutRequests.length} pod(s) sem requisição de CPU e memória`,
      `Sem requisição o scheduler não reserva capacidade: ${describePods(podsWithoutRequests)}.`,
      "Declare requests nos Deployments. Sem isso o K3s pode agendar pods demais no mesmo nó e gerar disputa por CPU e memória.",
    );
  }
  if (podsWithoutLimits.length > 0) {
    add(
      "pods-without-limits",
      "warning",
      "cluster",
      `${podsWithoutLimits.length} pod(s) sem limite de CPU e memória`,
      `Um pod sem limite pode consumir todo o nó: ${describePods(podsWithoutLimits)}.`,
      "Declare limits nos Deployments para que o kubelet consiga conter um serviço descontrolado antes que ele derrube os vizinhos.",
    );
  }

  const restarting = snapshot.cluster.pods.filter((pod) => pod.restarts >= 5);
  if (restarting.length > 0) {
    add(
      "pods-restarting",
      "warning",
      "cluster",
      `${restarting.length} pod(s) com reinícios`,
      `Reinícios indicam falha repetida de inicialização ou liveness: ${describePods(restarting, (pod) => `${pod.restarts} reinícios`)}.`,
      "Abra os eventos do namespace e os logs do container para identificar se é OOM, probe ou falha de dependência.",
    );
  }

  const stuck = snapshot.cluster.pods.filter((pod) => ["Pending", "Failed", "Unknown"].includes(pod.phase));
  if (stuck.length > 0) {
    add(
      "pods-stuck",
      "warning",
      "cluster",
      `${stuck.length} pod(s) fora de execução`,
      describePods(stuck, (pod) => pod.phase),
      "Um pod Pending costuma indicar falta de recurso ou volume; um Failed precisa de logs para identificar a causa.",
    );
  }

  const allPods = snapshot.repositories.flatMap((repository) => repository.pods);
  const topPod = allPods
    .filter((pod) => pod.cpuMillis !== null)
    .sort((left, right) => (right.cpuMillis ?? 0) - (left.cpuMillis ?? 0))[0];
  const totalCpuMillis = snapshot.totals.cpuCores * 1000;
  if (topPod && topPod.cpuMillis !== null && totalCpuMillis > 0 && topPod.cpuMillis >= totalCpuMillis * 0.5) {
    add(
      `pod-cpu-share:${topPod.namespace}/${topPod.name}`,
      "info",
      `${topPod.namespace}/${topPod.name}`,
      `${topPod.name} concentra o CPU do cluster`,
      `O pod consome ${topPod.cpuMillis}m, metade ou mais de toda a CPU disponível (${Math.round(totalCpuMillis)}m).`,
      "Verifique se esse serviço é o esperado no topo e se cabe dividir carga ou réplica; um único pod no limite derruba a latência dos demais.",
    );
  }

  if (findings.length === 0) {
    add(
      "healthy",
      "info",
      "cluster",
      "Nada crítico no momento",
      "Disco, CPU e memória estão abaixo dos limites de atenção e os pods declaram recursos.",
      "Continue acompanhando; o painel atualiza sozinho a cada atualização.",
    );
  }

  return sortFindings(findings);
}

/* ------------------------------------------------------------------ */
/* Auxiliares                                                          */
/* ------------------------------------------------------------------ */

function unavailableNode(
  host: string,
  readAt: string,
  error: string,
  role: InfrastructureNodeRole = "worker",
): NodeInfrastructure {
  return {
    host,
    role,
    osName: "",
    kernel: "",
    uptimeSeconds: 0,
    cpu: { cores: 0, usagePercent: 0, load1: 0, load5: 0, load15: 0 },
    memory: { totalMiB: 0, availableMiB: 0, usedMiB: 0, usagePercent: 0, swapTotalMiB: 0, swapUsedMiB: 0 },
    disks: [],
    processes: [],
    services: [],
    pvcUsage: [],
    readAt,
    error,
  };
}

function parseDiskLine(line: string): NodeDiskMetrics | null {
  const [mount, filesystem, used, available, total] = line.trim().split("|");
  if (!mount || !filesystem) return null;
  const totalGiB = toInteger(total ?? "");
  if (totalGiB <= 0) return null;
  const usedGiB = toInteger(used ?? "");
  return {
    mount,
    filesystem,
    totalGiB,
    usedGiB,
    availableGiB: toInteger(available ?? ""),
    usagePercent: percent(usedGiB, totalGiB),
  };
}

function parsePvcLine(line: string): PvcUsage | null {
  const separator = line.indexOf("\t");
  if (separator < 0) return null;
  const sizeKiB = toInteger(line.slice(0, separator));
  const path = line.slice(separator + 1).trim();
  const base = path.split("/").pop() ?? "";
  // local-path nomeia o diretório como pvc-<uuid>_<namespace>_<nome-do-pvc>.
  const parts = base.split("_");
  const namespace = parts[1];
  const pvc = parts.slice(2).join("_");
  if (!namespace || !pvc) return null;
  return { namespace, pvc, usedMiB: Math.round(sizeKiB / 1024) };
}

function parseProcessLine(line: string): NodeProcessMetrics | null {
  const [pid, command, cpu, memory] = line.trim().split("|");
  if (!pid || !command) return null;
  return {
    pid: toInteger(pid),
    command: command.slice(0, 80),
    cpuPercent: toFloat(cpu ?? ""),
    memoryMiB: toInteger(memory ?? ""),
  };
}

function readKeyValues(output: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    if (!line || line.includes("_BEGIN") || line.includes("_END")) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    values.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim());
  }
  return values;
}

function readSection(output: string, name: string): string[] {
  const lines: string[] = [];
  let inside = false;
  for (const line of output.split(/\r?\n/)) {
    if (line === `${name}_BEGIN`) {
      inside = true;
      continue;
    }
    if (line === `${name}_END`) {
      inside = false;
      continue;
    }
    if (inside && line.trim().length > 0) lines.push(line);
  }
  return lines;
}

function sumIntegers(value: string): number {
  return value
    .split(/\s+/)
    .map((entry) => toInteger(entry))
    .reduce((total, entry) => total + entry, 0);
}

function sumResourceTokens(
  value: string,
  part: "cpu" | "memory",
  parse: (token: string) => number,
): number | null {
  let total = 0;
  let declared = false;
  for (const token of value.trim().split(/\s+/)) {
    if (!token) continue;
    const [cpu, memory] = token.split("/");
    const raw = part === "cpu" ? cpu : memory;
    if (!raw) continue;
    const parsed = parse(raw);
    if (parsed <= 0) continue;
    total += parsed;
    declared = true;
  }
  return declared ? total : null;
}

/** Converte quantidades do Kubernetes (500m, 2, 128Mi, 1Gi) em milicores. */
export function cpuMillis(value: string): number {
  const text = value.trim();
  if (!text) return 0;
  if (text.endsWith("m")) return Math.round(toFloat(text.slice(0, -1)));
  if (text.endsWith("n")) return Math.round(toFloat(text.slice(0, -1)) / 1_000_000);
  return Math.round(toFloat(text) * 1000);
}

/** Converte quantidades do Kubernetes (Ki, Mi, Gi, K, M, G, bytes) em MiB. */
export function toMiB(value: string): number {
  const text = value.trim();
  if (!text) return 0;
  const match = text.match(/^([\d.]+)([A-Za-z]*)$/);
  if (!match) return 0;
  const amount = toFloat(match[1] ?? "");
  const unit = match[2] ?? "";
  const multipliers: Record<string, number> = {
    "": 1 / (1024 * 1024),
    Ki: 1 / 1024,
    Mi: 1,
    Gi: 1024,
    Ti: 1024 * 1024,
    K: 1000 / (1024 * 1024),
    M: 1_000_000 / (1024 * 1024),
    G: 1_000_000_000 / (1024 * 1024),
    T: 1_000_000_000_000 / (1024 * 1024),
  };
  return Math.round(amount * (multipliers[unit] ?? 0));
}

/** "37%"/"1500m" do `kubectl top nodes`; ausente ou `<unknown>` vira null. */
function percentToken(value: string | undefined): number | null {
  if (!value || !/^\d+(?:\.\d+)?%$/.test(value.trim())) return null;
  return clampPercent(toFloat(value.trim().slice(0, -1)));
}

/** CPU do `kubectl top`: "12m", "1" ou "0"; `<unknown>` vira null. */
function cpuToken(value: string | undefined): number | null {
  if (!value) return null;
  const text = value.trim();
  if (!/^\d+(?:\.\d+)?(?:m|n)?$/.test(text)) return null;
  return cpuMillis(text);
}

/** Memória do `kubectl top`: "128Mi", "1Gi" ou "0"; `<unknown>` vira null. */
function quantityToken(value: string | undefined): number | null {
  if (!value) return null;
  const text = value.trim();
  if (!/^\d+(?:\.\d+)?(?:[KMGTP]i?)?$/.test(text)) return null;
  return toMiB(text);
}

function toInteger(value: string): number {
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function toFloat(value: string): number {
  const parsed = Number.parseFloat(value.trim());
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10));
}

export function percent(used: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((used / total) * 1000) / 10));
}

function formatPercent(value: number): string {
  return `${value.toFixed(1).replace(".0", "")}%`;
}

function formatGiB(value: number): string {
  return `${value.toFixed(value >= 10 ? 0 : 1)} GiB`;
}

function formatMiB(value: number): string {
  if (value >= 1024) return `${(value / 1024).toFixed(1)} GiB`;
  return `${Math.round(value)} MiB`;
}

function describePods(pods: readonly PodConsumption[], extra?: (pod: PodConsumption) => string): string {
  return pods
    .slice(0, 4)
    .map((pod) => `${pod.namespace}/${pod.name}${extra ? ` (${extra(pod)})` : ""}`)
    .join(", ") + (pods.length > 4 ? ` e mais ${pods.length - 4}` : "");
}

function sortFindings(findings: Optimization[]): Optimization[] {
  const weight: Record<OptimizationSeverity, number> = { critical: 0, warning: 1, info: 2 };
  return [...findings].sort((left, right) => weight[left.severity] - weight[right.severity]);
}

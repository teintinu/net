import type { ManagedNode } from "./node.ts";
import { runRemoteScript, type RemoteRunner } from "./remote.ts";

export interface ClusterWorkloads {
  namespaces: string[];
  deployments: Array<{ namespace: string; name: string; ready: string }>;
  statefulSets: Array<{ namespace: string; name: string; ready: string }>;
  services: Array<{ namespace: string; name: string; type: string; addresses: string[] }>;
  ingresses: Array<{ namespace: string; name: string; hosts: string[]; addresses: string[]; tlsHosts: string[] }>;
  podPhases: Array<{ phase: string; count: number }>;
  certManager: {
    present: boolean;
    clusterIssuers: string[];
  };
  readAt: string;
  error: string | null;
}

export class ClusterWorkloadsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClusterWorkloadsError";
  }
}

/** Leitura somente leitura do cluster: nenhum recurso é criado, alterado ou removido. */
export async function readClusterWorkloads(
  controlPlane: ManagedNode,
  options: { runRemote?: RemoteRunner; now?: () => Date } = {},
): Promise<ClusterWorkloads> {
  const runRemote = options.runRemote ?? runRemoteScript;
  const now = options.now ?? (() => new Date());
  let output: string;
  try {
    output = await runRemote(controlPlane, buildWorkloadsScript(), 60_000);
  } catch (error) {
    const message = error instanceof Error ? error.message : "falha desconhecida";
    throw new ClusterWorkloadsError(
      `Não foi possível ler o cluster pelo control plane ${controlPlane.host}: ${message}`,
    );
  }
  if (output.includes("K3S_NOT_INSTALLED")) {
    throw new ClusterWorkloadsError("O control plane não tem o K3s instalado.");
  }
  return { ...parseClusterWorkloads(output), readAt: now().toISOString() };
}

export function parseClusterWorkloads(output: string): Omit<ClusterWorkloads, "readAt"> {
  const sections = splitSections(output);
  const lines = (name: string): string[][] =>
    (sections[name] ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => line.split("|").map((value) => value.trim()));

  const podCounts = new Map<string, number>();
  for (const [phase] of lines("PODS")) {
    if (!phase) continue;
    podCounts.set(phase, (podCounts.get(phase) ?? 0) + 1);
  }
  const clusterIssuers = lines("ISSUERS").map(([name]) => name).filter((name): name is string => Boolean(name));

  return {
    namespaces: lines("NS").map(([name]) => name).filter((name): name is string => Boolean(name)),
    deployments: lines("DEPLOY").map(([namespace, name, ready]) => ({
      namespace: namespace ?? "",
      name: name ?? "",
      ready: ready ?? "",
    })),
    statefulSets: lines("STS").map(([namespace, name, ready]) => ({
      namespace: namespace ?? "",
      name: name ?? "",
      ready: ready ?? "",
    })),
    services: lines("SVC").map(([namespace, name, type, addresses]) => ({
      namespace: namespace ?? "",
      name: name ?? "",
      type: type ?? "",
      addresses: splitValues(addresses),
    })),
    ingresses: lines("ING").map(([namespace, name, hosts, addresses, tls]) => ({
      namespace: namespace ?? "",
      name: name ?? "",
      hosts: splitValues(hosts),
      addresses: splitValues(addresses),
      tlsHosts: splitValues(tls),
    })),
    podPhases: [...podCounts.entries()].map(([phase, count]) => ({ phase, count })),
    certManager: {
      present: lines("CERTMANAGER").length > 0,
      clusterIssuers,
    },
    error: null,
  };
}

function buildWorkloadsScript(): string {
  return `set -eu
if [ ! -x /usr/local/bin/k3s ]; then echo "K3S_NOT_INSTALLED"; exit 0; fi
K() { if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/k3s kubectl "$@"; else sudo -n /usr/local/bin/k3s kubectl "$@"; fi; }
echo "NS_BEGIN"
K get ns -o jsonpath='{range .items[*]}{.metadata.name}{"\\n"}{end}' 2>/dev/null || true
echo "NS_END"
echo "DEPLOY_BEGIN"
K get deploy -A -o jsonpath='{range .items[*]}{.metadata.namespace}{"|"}{.metadata.name}{"|"}{.status.readyReplicas}{"/"}{.spec.replicas}{"\\n"}{end}' 2>/dev/null || true
echo "DEPLOY_END"
echo "STS_BEGIN"
K get statefulset -A -o jsonpath='{range .items[*]}{.metadata.namespace}{"|"}{.metadata.name}{"|"}{.status.readyReplicas}{"/"}{.spec.replicas}{"\\n"}{end}' 2>/dev/null || true
echo "STS_END"
echo "SVC_BEGIN"
K get service -A -o jsonpath='{range .items[*]}{.metadata.namespace}{"|"}{.metadata.name}{"|"}{.spec.type}{"|"}{.status.loadBalancer.ingress[*].ip}{"\\n"}{end}' 2>/dev/null || true
echo "SVC_END"
echo "ING_BEGIN"
K get ingress -A -o jsonpath='{range .items[*]}{.metadata.namespace}{"|"}{.metadata.name}{"|"}{.spec.rules[*].host}{"|"}{.status.loadBalancer.ingress[*].ip}{"|"}{.spec.tls[*].hosts[*]}{"\\n"}{end}' 2>/dev/null || true
echo "ING_END"
echo "PODS_BEGIN"
K get pods -A -o jsonpath='{range .items[*]}{.status.phase}{"\\n"}{end}' 2>/dev/null || true
echo "PODS_END"
echo "CERTMANAGER_BEGIN"
K get ns cert-manager -o jsonpath='{.metadata.name}{"\\n"}' 2>/dev/null || true
echo "CERTMANAGER_END"
echo "ISSUERS_BEGIN"
K get clusterissuer -o jsonpath='{range .items[*]}{.metadata.name}{"\\n"}{end}' 2>/dev/null || true
echo "ISSUERS_END"
echo "WORKLOADS_DONE"`;
}

function splitSections(output: string): Record<string, string> {
  const sections: Record<string, string> = {};
  let current: string | null = null;
  let buffer: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const start = line.match(/^([A-Z]+)_BEGIN$/);
    if (start) {
      current = start[1]!;
      buffer = [];
      continue;
    }
    const end = line.match(/^([A-Z]+)_END$/);
    if (end && current === end[1]) {
      sections[current] = buffer.join("\n");
      current = null;
      continue;
    }
    if (current) buffer.push(line);
  }
  return sections;
}

function splitValues(value: string | undefined): string[] {
  if (!value) return [];
  return value.split(/\s+/).map((entry) => entry.trim()).filter(Boolean);
}

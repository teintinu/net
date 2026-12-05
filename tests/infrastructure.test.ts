import { describe, expect, test } from "bun:test";
import {
  analyzeInfrastructure,
  collectInfrastructure,
  computeTotals,
  cpuMillis,
  parseClusterMetrics,
  parseNodeMetrics,
  buildRepositories,
  percent,
  toMiB,
  type InfrastructureSnapshot,
} from "../src/infrastructure.ts";
import type { ManagedNode } from "../src/node.ts";

const readAt = "2026-12-02T12:00:00.000Z";

const controlPlane: ManagedNode = {
  host: "vps1.example.com",
  user: "root",
  port: 22,
  role: "control-plane",
  dnsRole: "ns1",
  createdAt: "",
  updatedAt: "",
};

const worker: ManagedNode = {
  host: "vps2.example.com",
  user: "root",
  port: 22,
  role: "worker",
  dnsRole: "ns2",
  createdAt: "",
  updatedAt: "",
};

const nodeSample = `HOST=vps1
OS_NAME=Ubuntu 24.04.1 LTS
KERNEL=6.8.0-45-generic
UPTIME_SECONDS=92400
CORES=4
LOAD=1.20|0.90|0.75
CPU_USAGE=37
MEMORY=8000|2000|2048|128
DISK_BEGIN
/|/dev/sda1|45|55|100
/var/lib/rancher|/dev/sdb1|90|2|92
DISK_END
PROC_BEGIN
1234|k3s-server|45.2|1172
77|postgres|12.5|512
PROC_END
PVCDISK_BEGIN
1048576	/var/lib/rancher/k3s/storage/pvc-abc_net_manager-data
PVCDISK_END
SERVICES_BEGIN
k3s
bind9
SERVICES_END
METRICS_DONE`;

const clusterSample = `NODES_BEGIN
vps1|True|4|8000000Ki|4|7800000Ki
vps2|False|2|4000000Ki|2|3900000Ki
NODES_END
TOP_NODES_BEGIN
vps1 1500m 37% 6000Mi 75%
vps2 200m 10% 800Mi 20%
TOP_NODES_END
PODS_BEGIN
net|manager-1|vps1|Running|0 |100m/128Mi |250m/256Mi 
net|crashed|vps2|Running|7 |/ |/ 
PODS_END
TOP_PODS_BEGIN
net manager-1 app 120m 300Mi
net crashed app 0 0
TOP_PODS_END
INGHOST_BEGIN
net|net.teintinu.com
INGHOST_END
PODSTATS_BEGIN
PODNET|net|manager-1|1024|2048
PODDISK|net|manager-data|104857600
PODSTATS_END
ANNOT_BEGIN
ANNOT|net|manager-1|https://github.com/teintinu/knm|https://net.teintinu.com;https://www.net.teintinu.com
ANNOT_END
METRICS_DONE`;

describe("infrastructure node metrics", () => {
  test("parses cpu, memory, disks, processes and services", () => {
    const node = parseNodeMetrics(nodeSample, { host: "vps1", role: "control-plane", readAt });

    expect(node.error).toBeNull();
    expect(node.osName).toBe("Ubuntu 24.04.1 LTS");
    expect(node.cpu).toEqual({ cores: 4, usagePercent: 37, load1: 1.2, load5: 0.9, load15: 0.75 });
    expect(node.memory).toMatchObject({ totalMiB: 8000, availableMiB: 2000, usedMiB: 6000, usagePercent: 75 });
    expect(node.memory.swapUsedMiB).toBe(128);
    expect(node.disks).toEqual([
      { mount: "/", filesystem: "/dev/sda1", totalGiB: 100, usedGiB: 45, availableGiB: 55, usagePercent: 45 },
      {
        mount: "/var/lib/rancher",
        filesystem: "/dev/sdb1",
        totalGiB: 92,
        usedGiB: 90,
        availableGiB: 2,
        usagePercent: 97.8,
      },
    ]);
    expect(node.processes[0]).toEqual({ pid: 1234, command: "k3s-server", cpuPercent: 45.2, memoryMiB: 1172 });
    expect(node.services).toEqual(["k3s", "bind9"]);
    expect(node.pvcUsage).toEqual([{ namespace: "net", pvc: "manager-data", usedMiB: 1024 }]);
  });

  test("keeps a failed read explicit instead of returning zeros", () => {
    const node = parseNodeMetrics("HOST=vps1\n", { host: "vps1", role: "worker", readAt });

    expect(node.error).toContain("não devolveu as métricas completas");
    expect(node.memory.totalMiB).toBe(0);
  });
});

describe("infrastructure cluster metrics", () => {
  test("parses nodes, usage per pod, requests and limits", () => {
    const cluster = parseClusterMetrics(clusterSample, readAt);

    expect(cluster.error).toBeNull();
    expect(cluster.metricsServer).toBe(true);
    expect(cluster.nodes).toEqual([
      {
        name: "vps1",
        ready: true,
        cpuCores: 4,
        cpuUsagePercent: 37,
        memoryTotalMiB: 7813,
        memoryUsedMiB: 6000,
        memoryUsagePercent: 76.8,
      },
      {
        name: "vps2",
        ready: false,
        cpuCores: 2,
        cpuUsagePercent: 10,
        memoryTotalMiB: 3906,
        memoryUsedMiB: 800,
        memoryUsagePercent: 20.5,
      },
    ]);
    expect(cluster.pods[0]).toMatchObject({
      namespace: "net",
      name: "manager-1",
      networkRxBytes: 1024,
      networkTxBytes: 2048,
      repositoryUrl: "https://github.com/teintinu/knm",
      siteUrls: ["https://net.teintinu.com", "https://www.net.teintinu.com"],
      node: "vps1",
      phase: "Running",
      restarts: 0,
      cpuMillis: 120,
      memoryMiB: 300,
      cpuRequestMillis: 100,
      memoryRequestMiB: 128,
      cpuLimitMillis: 250,
      memoryLimitMiB: 256,
    });
    expect(cluster.ingresses).toEqual([{ namespace: "net", hosts: ["net.teintinu.com"] }]);
    expect(cluster.pods[0]?.siteUrls[0]).toBe("https://net.teintinu.com");
    expect(cluster.pods[1]).toMatchObject({
      name: "crashed",
      restarts: 7,
      cpuRequestMillis: null,
      memoryRequestMiB: null,
      cpuLimitMillis: null,
      memoryLimitMiB: null,
    });
  });

  test("flags metrics-server as absent when kubectl top returns nothing", () => {
    const cluster = parseClusterMetrics(
      clusterSample
        .replace(/TOP_NODES_BEGIN[\s\S]*TOP_NODES_END/, "TOP_NODES_BEGIN\nTOP_NODES_END")
        .replace(/TOP_PODS_BEGIN[\s\S]*TOP_PODS_END/, "TOP_PODS_BEGIN\nTOP_PODS_END"),
      readAt,
    );

    expect(cluster.metricsServer).toBe(false);
    expect(cluster.pods.find((pod) => pod.name === "manager-1")).toMatchObject({
      cpuMillis: null,
      memoryMiB: null,
      cpuRequestMillis: 100,
    });
  });
});

describe("infrastructure analysis", () => {
  function snapshot(): InfrastructureSnapshot {
    const nodes = [parseNodeMetrics(nodeSample, { host: "vps1", role: "control-plane", readAt })];
    const cluster = parseClusterMetrics(clusterSample, readAt);
    return {
      readAt,
      nodes,
      cluster,
      totals: computeTotals(nodes, cluster),
      repositories: [],
      repositoryTotals: { cpuMillis: null, memoryMiB: null, diskMiB: null, networkRxBytes: null, networkTxBytes: null },
      recommendations: [],
      coverage: {
        nodesTotal: 1,
        nodesRead: 1,
        nodesFailed: 0,
        metricsServer: cluster.metricsServer,
        errors: [],
      },
    };
  }

  test("recommends requests, limits and review of restarting pods", () => {
    const findings = analyzeInfrastructure(snapshot());
    const ids = findings.map((finding) => finding.id);

    expect(ids).toContain("pods-without-requests");
    expect(ids).toContain("pods-without-limits");
    expect(ids).toContain("pods-restarting");
    expect(ids).toContain("nodes-not-ready");
    expect(ids).toContain("disk-mount:vps1:/var/lib/rancher");
    // 75% de memória e 45% de disco raiz não são achados.
    expect(ids).not.toContain("memory-warning:vps1");
    expect(ids).not.toContain("disk-warning:vps1");
  });

  test("marks a nearly full root disk as critical", () => {
    const full = snapshot();
    full.nodes = [parseNodeMetrics(nodeSample.replace("/|/dev/sda1|45|55|100", "/|/dev/sda1|95|5|100"), {
      host: "vps1",
      role: "control-plane",
      readAt,
    })];

    const finding = analyzeInfrastructure(full).find((entry) => entry.id === "disk-critical:vps1");
    expect(finding?.severity).toBe("critical");
    expect(finding?.detail).toContain("5.0 GiB");
  });

  test("reports a cluster read failure as critical and does not invent pods", () => {
    const broken = snapshot();
    broken.cluster = {
      nodes: [],
      pods: [],
      pvcUsage: [],
      ingresses: [],
      metricsServer: false,
      readAt,
      error: "Não foi possível ler o cluster pelo control plane vps1: timeout",
    };

    const findings = analyzeInfrastructure(broken);
    expect(findings.find((entry) => entry.id === "cluster-unreadable")).toMatchObject({ severity: "critical" });
    expect(findings.map((entry) => entry.id)).not.toContain("pods-without-requests");
  });

  test("explains when no problem was found", () => {
    const clean = snapshot();
    clean.nodes = [parseNodeMetrics(
      nodeSample
        .replace("MEMORY=8000|2000|2048|128", "MEMORY=8000|4000|0|0")
        .replace("/var/lib/rancher|/dev/sdb1|90|2|92", "/var/lib/rancher|/dev/sdb1|10|82|92"),
      { host: "vps1", role: "control-plane", readAt },
    )];
    clean.cluster.pods = [{
      namespace: "net",
      name: "manager-1",
      node: "vps1",
      phase: "Running",
      image: "",
      networkRxBytes: null,
      networkTxBytes: null,
      repositoryUrl: null,
      siteUrls: [],
      restarts: 0,
      cpuMillis: 120,
      memoryMiB: 300,
      cpuRequestMillis: 100,
      memoryRequestMiB: 128,
      cpuLimitMillis: 250,
      memoryLimitMiB: 256,
    }];
    clean.cluster.nodes = [{ ...clean.cluster.nodes[0]!, ready: true }];

    const findings = analyzeInfrastructure(clean);
    expect(findings.map((entry) => entry.id)).toEqual(["healthy"]);
  });
});

describe("infrastructure collection", () => {
  test("collects every node and the cluster through the injected runner", async () => {
    const snapshot = await collectInfrastructure([controlPlane, worker], {
      now: () => new Date(readAt),
      runRemote: async (_node, script) => (script.includes("TOP_NODES_BEGIN") ? clusterSample : nodeSample),
    });

    expect(snapshot.nodes).toHaveLength(2);
    expect(snapshot.nodes.every((node) => node.error === null)).toBe(true);
    expect(snapshot.cluster.pods).toHaveLength(2);
    expect(snapshot.totals.memoryTotalMiB).toBe(16000);
    expect(snapshot.repositories[0]?.namespaces).toEqual(["net"]);
    expect(snapshot.repositoryTotals.cpuMillis).toBe(120);
    expect(snapshot.repositoryTotals.diskMiB).toBe(1024);
    expect(snapshot.coverage.nodesRead).toBe(2);
  });

  test("keeps a node failure visible and still reads the cluster", async () => {
    const snapshot = await collectInfrastructure([controlPlane, worker], {
      now: () => new Date(readAt),
      runRemote: async (node, script) => {
        if (node.host === worker.host) throw new Error("conexão recusada");
        return script.includes("TOP_NODES_BEGIN") ? clusterSample : nodeSample;
      },
    });

    expect(snapshot.nodes.find((node) => node.host === worker.host)?.error).toContain("conexão recusada");
    expect(snapshot.coverage.nodesFailed).toBe(1);
    expect(snapshot.recommendations.some((entry) => entry.id === "node-unreadable:vps2.example.com")).toBe(true);
  });

  test("reports a missing control plane without throwing", async () => {
    const snapshot = await collectInfrastructure([worker], {
      now: () => new Date(readAt),
      runRemote: async () => nodeSample,
    });

    expect(snapshot.cluster.error).toContain("Nenhum control plane");
    expect(snapshot.coverage.metricsServer).toBe(false);
  });
});

describe("infrastructure quantities", () => {
  test("converts Kubernetes quantities", () => {
    expect(cpuMillis("500m")).toBe(500);
    expect(cpuMillis("2")).toBe(2000);
    expect(toMiB("128Mi")).toBe(128);
    expect(toMiB("1Gi")).toBe(1024);
    expect(toMiB("4063240Ki")).toBe(3968);
    expect(percent(45, 100)).toBe(45);
    expect(percent(1, 0)).toBe(0);
  });
});

describe("métricas ausentes", () => {
  test("trata <unknown> do kubectl top como ausente, não como zero", () => {
    const cluster = parseClusterMetrics(`NODES_BEGIN
vps1|True|4|8000000Ki|4|7800000Ki
vps2|True|2|4000000Ki|2|3900000Ki
NODES_END
TOP_NODES_BEGIN
vps1 1500m 37% 6000Mi 75%
vps2 <unknown> <unknown> <unknown> <unknown>
TOP_NODES_END
PODS_BEGIN
net|manager-1|vps1|Running|0 |100m/128Mi |250m/256Mi 
net|idle|vps1|Running|0 |/ |/ 
PODS_END
TOP_PODS_BEGIN
net manager-1 app 120m 300Mi
net idle app <unknown> <unknown>
TOP_PODS_END
METRICS_DONE`, readAt);

    expect(cluster.nodes[1]).toMatchObject({
      name: "vps2",
      cpuUsagePercent: null,
      memoryUsedMiB: null,
      memoryUsagePercent: null,
    });
    expect(cluster.pods.find((pod) => pod.name === "idle")).toMatchObject({
      cpuMillis: null,
      memoryMiB: null,
      cpuRequestMillis: null,
    });
  });

  test("o ranking usa o uso medido e não mistura com requisição declarada", () => {
    const nodes = [parseNodeMetrics(nodeSample, { host: "vps1", role: "control-plane", readAt })];
    const cluster = parseClusterMetrics(`NODES_BEGIN
vps1|True|4|8000000Ki|4|7800000Ki
NODES_END
TOP_NODES_BEGIN
vps1 1500m 37% 6000Mi 75%
TOP_NODES_END
PODS_BEGIN
net|manager-1|vps1|Running|0 |500m/128Mi |250m/256Mi 
net|teste|vps1|Running|0 |900m/1024Mi |/ 
PODS_END
TOP_PODS_BEGIN
net manager-1 app 5m 40Mi
PODS_END
METRICS_DONE`, readAt);

    const snapshot: InfrastructureSnapshot = {
      readAt,
      nodes,
      cluster,
      totals: computeTotals(nodes, cluster),
      repositories: [],
      repositoryTotals: { cpuMillis: null, memoryMiB: null, diskMiB: null, networkRxBytes: null, networkTxBytes: null },
      recommendations: [],
      coverage: { nodesTotal: 1, nodesRead: 1, nodesFailed: 0, metricsServer: true, errors: [] },
    };
    const { repositories, totals } = buildRepositories(snapshot.cluster.pods, snapshot.cluster.pvcUsage);

    expect(repositories).toHaveLength(1);
    expect(repositories[0]?.namespaces).toEqual(["net"]);
    expect(repositories[0]?.totals.cpuMillis).toBe(5);
    expect(repositories[0]?.shares.cpu).toBe(100);
    expect(totals.cpuMillis).toBe(5);
  });

  test("avisa quando o metrics-server não devolve uso para um nó", () => {
    const nodes = [parseNodeMetrics(nodeSample, { host: "vps1", role: "control-plane", readAt })];
    const cluster = parseClusterMetrics(`NODES_BEGIN
vps1|True|4|8000000Ki|4|7800000Ki
vps2|True|2|4000000Ki|2|3900000Ki
NODES_END
TOP_NODES_BEGIN
vps1 1500m 37% 6000Mi 75%
vps2 <unknown> <unknown> <unknown> <unknown>
TOP_NODES_END
PODS_BEGIN
PODS_END
TOP_PODS_BEGIN
TOP_PODS_END
METRICS_DONE`, readAt);

    const snapshot: InfrastructureSnapshot = {
      readAt,
      nodes,
      cluster,
      totals: computeTotals(nodes, cluster),
      repositories: [],
      repositoryTotals: { cpuMillis: null, memoryMiB: null, diskMiB: null, networkRxBytes: null, networkTxBytes: null },
      recommendations: [],
      coverage: { nodesTotal: 1, nodesRead: 1, nodesFailed: 0, metricsServer: true, errors: [] },
    };

    expect(analyzeInfrastructure(snapshot).some((entry) => entry.id === "node-metrics-missing")).toBe(true);
  });
});

describe("consumo por repositório", () => {
  const pod = (overrides: Partial<import("../src/infrastructure.ts").PodConsumption>) => ({
    namespace: "net",
    name: "pod-1",
    node: "vps1",
    phase: "Running",
    image: "",
    restarts: 0,
    networkRxBytes: null as number | null,
    networkTxBytes: null as number | null,
    repositoryUrl: null as string | null,
    siteUrls: [] as string[],
    cpuMillis: null as number | null,
    memoryMiB: null as number | null,
    cpuRequestMillis: null as number | null,
    memoryRequestMiB: null as number | null,
    cpuLimitMillis: null as number | null,
    memoryLimitMiB: null as number | null,
    ...overrides,
  });

  test("sem mapeamento, agrupa pelo namespace e deixa o repositório em branco", () => {
    const { repositories, totals } = buildRepositories([
      pod({ name: "a", cpuMillis: 100, memoryMiB: 50 }),
      pod({ name: "b", cpuMillis: 300, memoryMiB: 150 }),
    ], []);

    expect(repositories).toHaveLength(1);
    expect(repositories[0]).toMatchObject({
      repository: null,
      namespaces: ["net"],
      totals: { cpuMillis: 400, memoryMiB: 200 },
    });
    expect(repositories[0]?.shares.cpu).toBe(100);
    expect(totals.cpuMillis).toBe(400);
  });

  test("usa o repositório do projeto publicado naquele namespace (Ingress)", () => {
    const { repositories } = buildRepositories(
      [pod({ name: "manager-1", cpuMillis: 10 })],
      [],
      {
        hostRepositories: { "net.teintinu.com": "teintinu/knm" },
        ingresses: [{ namespace: "net", hosts: ["net.teintinu.com"] }],
      },
    );

    expect(repositories[0]).toMatchObject({
      repository: "teintinu/knm",
      namespaces: ["net"],
    });
  });

  test("junta namespaces do mesmo repositório e divide os percentuais pelo total", () => {
    const { repositories } = buildRepositories(
      [
        pod({
          namespace: "pekwaab-alpha",
          name: "a",
          cpuMillis: 100,
          memoryMiB: 100,
          repositoryUrl: "https://github.com/teintinu/pekwaab",
          siteUrls: ["https://pekwaab.com", "https://alpha.pekwaab.com"],
        }),
        pod({
          namespace: "pekwaab-beta",
          name: "b",
          cpuMillis: 300,
          memoryMiB: 100,
          repositoryUrl: "https://github.com/teintinu/pekwaab",
          siteUrls: ["https://pekwaab.com", "https://beta.pekwaab.com"],
        }),
        pod({
          namespace: "ecovila",
          name: "c",
          cpuMillis: 400,
          repositoryUrl: "https://github.com/teintinu/ecovila",
          siteUrls: ["https://ecovila.teintinu.com"],
        }),
      ],
      [],
    );

    const pekwaab = repositories.find((entry) => entry.repository === "teintinu/pekwaab")!;
    expect(pekwaab.namespaces).toEqual(["pekwaab-alpha", "pekwaab-beta"]);
    expect(pekwaab.label).toBe("pekwaab.com");
    expect(pekwaab.siteUrl).toBe("https://pekwaab.com");
    expect(pekwaab.repositoryUrl).toBe("https://github.com/teintinu/pekwaab");
    expect(pekwaab.totals.cpuMillis).toBe(400);
    expect(pekwaab.shares.cpu).toBe(50);
    expect(pekwaab.shares.memory).toBe(100);
    expect(repositories.find((entry) => entry.repository === "teintinu/ecovila")?.shares.cpu).toBe(50);
  });

  test("infere o repositório da imagem apenas para donos já conhecidos", () => {
    const { repositories } = buildRepositories(
      [
        pod({ namespace: "gps", name: "hazardd-1", image: "ghcr.io/teintinu/hazardd:v1", cpuMillis: 5 }),
        pod({ namespace: "auth", name: "keycloak-1", image: "quay.io/keycloak/keycloak:26.0.7", cpuMillis: 5 }),
      ],
      [],
      { hostRepositories: { "portal-cvv.teintinu.com": "teintinu/cvv-mgp" } },
    );

    expect(repositories.find((entry) => entry.namespaces.includes("gps"))?.repository).toBe("teintinu/hazardd");
    expect(repositories.find((entry) => entry.namespaces.includes("auth"))?.repository).toBeNull();
  });

  test("soma o uso real dos PVCs por namespace e a rede por repositório", () => {
    const { repositories, totals } = buildRepositories(
      [
        pod({
          namespace: "net",
          name: "manager",
          networkRxBytes: 1000,
          networkTxBytes: 500,
          repositoryUrl: "https://github.com/teintinu/knm",
          siteUrls: ["https://net.teintinu.com"],
        }),
        pod({
          namespace: "auth",
          name: "keycloak",
          networkRxBytes: 3000,
          networkTxBytes: 1500,
          repositoryUrl: "https://github.com/teintinu/auth",
          siteUrls: ["https://auth.hoda5.com"],
        }),
      ],
      [
        { namespace: "net", pvc: "manager-data", usedMiB: 200 },
        { namespace: "auth", pvc: "keycloak-db", usedMiB: 600 },
      ],
    );

    expect(repositories.find((entry) => entry.repository === "teintinu/knm")).toMatchObject({
      totals: { diskMiB: 200, networkRxBytes: 1000, networkTxBytes: 500 },
      shares: { disk: 25, networkRx: 25, networkTx: 25 },
    });
    expect(totals.diskMiB).toBe(800);
    expect(totals.networkRxBytes).toBe(4000);
  });

  test("mantém o grupo visível quando o pod não tem métricas", () => {
    const { repositories } = buildRepositories(
      [pod({ namespace: "net", name: "sem-metricas", image: "kube-node-manager:runtime" })],
      [],
      {},
    );

    expect(repositories[0]?.podsWithoutMetrics).toBe(1);
    expect(repositories[0]?.totals.cpuMillis).toBeNull();
    expect(repositories[0]?.shares.cpu).toBeNull();
  });
});

describe("serviço agrupado pela URL principal inferida", () => {
  const pod = (namespace: string, name: string, cpuMillis: number) => ({
    namespace,
    name,
    node: "vps1",
    phase: "Running",
    image: "",
    restarts: 0,
    networkRxBytes: null as number | null,
    networkTxBytes: null as number | null,
    repositoryUrl: null as string | null,
    siteUrls: [] as string[],
    cpuMillis,
    memoryMiB: null as number | null,
    cpuRequestMillis: null as number | null,
    memoryRequestMiB: null as number | null,
    cpuLimitMillis: null as number | null,
    memoryLimitMiB: null as number | null,
  });

  test("junta pekwaab, alpha, beta e kpi sob pekwaab.com", () => {
    const { repositories } = buildRepositories(
      [pod("pekwaab", "kpi", 10), pod("pekwaab-alpha", "web", 20), pod("pekwaab-beta", "web", 30), pod("net", "manager", 5)],
      [],
      {
        ingresses: [
          { namespace: "pekwaab", hosts: ["kpi.pekwaab.info"] },
          { namespace: "pekwaab", hosts: ["app.pekwaab.com", "pekwaab.com", "www.pekwaab.org", "pekwaab.info"] },
          { namespace: "pekwaab-alpha", hosts: ["alpha.app.pekwaab.com", "www.pekwaab.com"] },
          { namespace: "pekwaab-beta", hosts: ["beta.app.pekwaab.com", "beta.pekwaab.com"] },
          { namespace: "net", hosts: ["net.teintinu.com"] },
        ],
      },
    );

    const pekwaab = repositories.find((entry) => entry.label === "pekwaab.com")!;
    expect(pekwaab.namespaces).toEqual(["pekwaab", "pekwaab-alpha", "pekwaab-beta"]);
    expect(pekwaab.totals.cpuMillis).toBe(60);
    expect(pekwaab.pods).toHaveLength(3);
    expect(repositories.find((entry) => entry.label === "net.teintinu.com")).toBeTruthy();
  });

  test("não junta serviços diferentes do mesmo domínio", () => {
    const { repositories } = buildRepositories(
      [pod("net", "manager", 5), pod("portal", "web", 5), pod("fred", "web", 5)],
      [],
      {
        ingresses: [
          { namespace: "net", hosts: ["net.teintinu.com"] },
          { namespace: "portal", hosts: ["portal-cvv.teintinu.com"] },
          { namespace: "fred", hosts: ["fred.teintinu.com"] },
        ],
      },
    );

    expect(repositories.map((entry) => entry.label).sort()).toEqual([
      "fred.teintinu.com",
      "net.teintinu.com",
      "portal-cvv.teintinu.com",
    ]);
  });
});

describe("URL principal com host do catálogo", () => {
  test("prefere o hostname cadastrado em vez de um alias mais curto", () => {
    const pod = (namespace: string, name: string) => ({
      namespace, name, node: "vps1", phase: "Running", image: "", restarts: 0,
      networkRxBytes: null as number | null, networkTxBytes: null as number | null,
      repositoryUrl: null as string | null, siteUrls: [] as string[],
      cpuMillis: 1 as number | null, memoryMiB: null as number | null,
      cpuRequestMillis: null as number | null, memoryRequestMiB: null as number | null,
      cpuLimitMillis: null as number | null, memoryLimitMiB: null as number | null,
    });
    const { repositories } = buildRepositories([pod("portal", "web")], [], {
      ingresses: [{ namespace: "portal", hosts: ["portal-cvv.teintinu.com", "cvv.teintinu.com"] }],
      knownHosts: ["portal-cvv.teintinu.com"],
    });

    expect(repositories[0]?.label).toBe("portal-cvv.teintinu.com");
  });

  test("sem catálogo, vence o primeiro host declarado pelo Ingress", () => {
    const pod = (namespace: string, name: string) => ({
      namespace, name, node: "vps1", phase: "Running", image: "", restarts: 0,
      networkRxBytes: null as number | null, networkTxBytes: null as number | null,
      repositoryUrl: null as string | null, siteUrls: [] as string[],
      cpuMillis: 1 as number | null, memoryMiB: null as number | null,
      cpuRequestMillis: null as number | null, memoryRequestMiB: null as number | null,
      cpuLimitMillis: null as number | null, memoryLimitMiB: null as number | null,
    });
    const { repositories } = buildRepositories([pod("portal", "web")], [], {
      ingresses: [
        { namespace: "portal", hosts: ["portal-cvv.teintinu.com"] },
        { namespace: "portal", hosts: ["cvv.teintinu.com", "portal.teintinu.com"] },
      ],
    });

    expect(repositories[0]?.label).toBe("portal-cvv.teintinu.com");
  });
});

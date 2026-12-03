import { describe, expect, test } from "bun:test";
import {
  analyzeInfrastructure,
  collectInfrastructure,
  computeTotals,
  cpuMillis,
  parseClusterMetrics,
  parseNodeMetrics,
  percent,
  rankConsumers,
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
      consumers: { cpu: [], memory: [] },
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
    expect(snapshot.consumers.cpu[0]?.label).toBe("k3s-server");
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
      consumers: { cpu: [], memory: [] },
      recommendations: [],
      coverage: { nodesTotal: 1, nodesRead: 1, nodesFailed: 0, metricsServer: true, errors: [] },
    };
    const ranking = rankConsumers(snapshot.nodes, snapshot.cluster);

    expect(ranking.cpu.find((entry) => entry.label === "manager-1")?.source).toBe("usage");
    expect(ranking.cpu.some((entry) => entry.label === "teste")).toBe(false);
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
      consumers: { cpu: [], memory: [] },
      recommendations: [],
      coverage: { nodesTotal: 1, nodesRead: 1, nodesFailed: 0, metricsServer: true, errors: [] },
    };

    expect(analyzeInfrastructure(snapshot).some((entry) => entry.id === "node-metrics-missing")).toBe(true);
  });
});

import { describe, expect, test } from "bun:test";
import {
  convergePublications,
  detectAndFixControlPlane,
  parseDnsHealth,
  readDnsHealth,
  readProjectPublications,
} from "../src/publication-runner.ts";
import { createMockInventory } from "./mock-inventory.ts";
import type { ManagedNode } from "../src/node.ts";

const now = () => new Date("2026-11-01T12:00:00.000Z");

function node(host: string, role: ManagedNode["role"], dnsRole: ManagedNode["dnsRole"], ip: string): ManagedNode {
  return {
    host,
    user: "root",
    port: 22,
    role,
    dnsRole,
    systemInfo: {
      publicIpv4: ip,
      publicIpv4PeerHost: "peer",
      publicIpv4CheckedAt: now().toISOString(),
      publicIpv4Error: null,
      cpuCores: 2,
      memoryMiB: 4096,
      diskUsedGiB: 10,
      diskTotalGiB: 40,
      checkedAt: now().toISOString(),
      error: null,
    },
    createdAt: "",
    updatedAt: "",
  };
}

function inventory() {
  const inv = createMockInventory();
  inv.nodes.set("cp.example.com", node("cp.example.com", "control-plane", "none", "203.0.113.9"));
  inv.nodes.set("ns1.example.com", node("ns1.example.com", "worker", "ns1", "203.0.113.11"));
  inv.nodes.set("ns2.example.com", node("ns2.example.com", "worker", "ns2", "203.0.113.12"));
  return inv;
}

const healthyOutput = `ZONE_NS_hoda5.com=ns1.hoda5.com;ns2.hoda5.com
ZONE_DS_hoda5.com=24144 13 2 ABCD
ZONE_SERIAL1_hoda5.com=2026110107
ZONE_SERIAL2_hoda5.com=2026110107
ZONE_RRSIG_hoda5.com=1
ZONE_NS_teintinu.com=ns1.hoda5.com;ns2.hoda5.com
ZONE_DS_teintinu.com=19375 13 2 EF
ZONE_SERIAL1_teintinu.com=2026110108
ZONE_SERIAL2_teintinu.com=2026110108
ZONE_RRSIG_teintinu.com=1
HOST_A_net.teintinu.com=203.0.113.11
HOST_A_auth.hoda5.com=203.0.113.11
DNS_HEALTH_DONE`;

const nameserverZone = `$ORIGIN teintinu.com.
$TTL 3600
@ IN SOA ns1.hoda5.com. hostmaster.teintinu.com. ( 2026110101 3600 900 1209600 300 )
@ IN NS ns1.hoda5.com.
@ IN NS ns2.hoda5.com.
@ IN A 203.0.113.10
ns1 IN A 203.0.113.11
ns2 IN A 203.0.113.12
`;

describe("DNS health", () => {
  test("classifies a fully delegated, signed and replicated zone", () => {
    const health = parseDnsHealth(healthyOutput, now);
    expect(health.zones.every((zone) => zone.delegatedToUs && zone.dsPublished && zone.serialsInSync && zone.dnssecSigned))
      .toBe(true);
    expect(health.hostnames[0]).toEqual({ hostname: "net.teintinu.com", addresses: ["203.0.113.11"] });
  });

  test("reports registrar gaps without hiding replication problems", () => {
    const health = parseDnsHealth(`ZONE_NS_hoda5.com=ns1hnx.name.com;ns2dky.name.com
ZONE_DS_hoda5.com=none
ZONE_SERIAL1_hoda5.com=2026110107
ZONE_SERIAL2_hoda5.com=none
ZONE_RRSIG_hoda5.com=0
ZONE_NS_teintinu.com=ns1.hoda5.com;ns2.hoda5.com
ZONE_DS_teintinu.com=19375 13 2 EF
ZONE_SERIAL1_teintinu.com=2026110108
ZONE_SERIAL2_teintinu.com=2026110108
ZONE_RRSIG_teintinu.com=1
HOST_A_net.teintinu.com=203.0.113.11
HOST_A_auth.hoda5.com=none
DNS_HEALTH_DONE`, now);

    const hoda5 = health.zones.find((zone) => zone.zone === "hoda5.com")!;
    expect(hoda5.delegatedToUs).toBe(false);
    expect(hoda5.detail).toContain("delegação pública");
    expect(hoda5.detail).toContain("sem DS público");
    expect(hoda5.detail).toContain("seriais do SOA");
    const teintinu = health.zones.find((zone) => zone.zone === "teintinu.com")!;
    expect(teintinu.serialsInSync).toBe(true);
  });
});

describe("control plane detection", () => {
  test("adopts the only node that actually runs the k3s server", async () => {
    const inv = inventory();
    inv.setNodeRole("cp.example.com", "worker");
    inv.setNodeRole("ns2.example.com", "control-plane");
    const fixed = await detectAndFixControlPlane(inv, {
      runRemote: async (target) => target.host === "ns1.example.com"
        ? "K3S_SERVER_ACTIVE"
        : "K3S_SERVER_INACTIVE",
    });
    expect(fixed?.host).toBe("ns1.example.com");
    expect(inv.listNodes().find((candidate) => candidate.host === "ns1.example.com")?.role).toBe("control-plane");
  });

  test("keeps the current control plane when it is the real server", async () => {
    const inv = inventory();
    const fixed = await detectAndFixControlPlane(inv, {
      runRemote: async (target) => target.host === "cp.example.com" ? "K3S_SERVER_ACTIVE" : "K3S_SERVER_INACTIVE",
    });
    expect(fixed?.host).toBe("cp.example.com");
  });
});

describe("convergePublications", () => {
  const workloads = {
    namespaces: ["default", "kube-system"],
    deployments: [{ namespace: "kube-system", name: "traefik", ready: "1/1" }],
    statefulSets: [],
    services: [{ namespace: "kube-system", name: "traefik", type: "LoadBalancer", addresses: ["203.0.113.11"] }],
    ingresses: [{
      namespace: "net",
      name: "manager",
      hosts: ["net.teintinu.com"],
      addresses: ["203.0.113.11"],
      tlsHosts: ["net.teintinu.com"],
    }],
    podPhases: [{ phase: "Running", count: 4 }],
    certManager: { present: true, clusterIssuers: ["letsencrypt-prod"] },
    readAt: now().toISOString(),
    error: null,
  };

  test("keeps a project waiting for the registrar when the public delegation is not ours", async () => {
    const inv = inventory();
    const publications = await convergePublications(inv, {
      now,
      probeHealth: async () => parseDnsHealth(`ZONE_NS_hoda5.com=ns1hnx.name.com;ns2dky.name.com
ZONE_DS_hoda5.com=none
ZONE_SERIAL1_hoda5.com=1
ZONE_SERIAL2_hoda5.com=1
ZONE_RRSIG_hoda5.com=0
ZONE_NS_teintinu.com=ns1.hoda5.com;ns2.hoda5.com
ZONE_DS_teintinu.com=1 13 2 AA
ZONE_SERIAL1_teintinu.com=2
ZONE_SERIAL2_teintinu.com=2
ZONE_RRSIG_teintinu.com=1
HOST_A_net.teintinu.com=none
HOST_A_auth.hoda5.com=none
DNS_HEALTH_DONE`, now),
      readWorkloads: async () => workloads,
      reconcileDns: async () => ({ status: {} as never, changed: false, history: [] }),
      deployCertManager: async () => {
        throw new Error("não deveria implantar sem DNS");
      },
    });

    const auth = publications.find((publication) => publication.projectId === "auth")!;
    expect(auth.state).toBe("waiting-registrar");
    expect(auth.detail).toContain("registrador");
    expect(auth.checks.find((check) => check.id === "dns-delegation")?.ok).toBe(false);
    expect(readProjectPublications(inv)).toHaveLength(2);
  });

  test("implanta o projeto e cria o registro A quando o hostname ainda não resolve", async () => {
    const inv = inventory();
    const deployments: string[] = [];
    const reconciled: string[] = [];
    const publications = await convergePublications(inv, {
      now,
      probeHealth: async () => parseDnsHealth(`ZONE_NS_hoda5.com=ns1.hoda5.com;ns2.hoda5.com
ZONE_DS_hoda5.com=24144 13 2 ABCD
ZONE_SERIAL1_hoda5.com=1
ZONE_SERIAL2_hoda5.com=1
ZONE_RRSIG_hoda5.com=1
ZONE_NS_teintinu.com=ns1.hoda5.com;ns2.hoda5.com
ZONE_DS_teintinu.com=1 13 2 AA
ZONE_SERIAL1_teintinu.com=2
ZONE_SERIAL2_teintinu.com=2
ZONE_RRSIG_teintinu.com=1
HOST_A_net.teintinu.com=none
HOST_A_auth.hoda5.com=none
DNS_HEALTH_DONE`, now),
      readWorkloads: async () => ({ ...workloads, ingresses: [] }),
      reconcileDns: async (options) => {
        reconciled.push(options.target?.projectId ?? "net");
        return { status: {} as never, changed: false, history: [] };
      },
      deployCertManager: async () => { deployments.push("cert-manager"); },
      deployKeycloakApp: async () => { deployments.push("keycloak"); },
      deployManagerApp: async () => { deployments.push("manager"); },
      verifyDeployment: async () => ({ certificateReady: false, httpsStatus: null, ingressAddress: null, healthStatus: "503", readyStatus: "503" }),
    });

    const auth = publications.find((publication) => publication.projectId === "auth")!;
    expect(auth.state).toBe("waiting-certificate");
    expect(auth.detail).toContain("certificado");
    expect(deployments).toContain("keycloak");
    expect(reconciled).toContain("auth");
  });

  test("deploys and publishes automatically when DNS already points to the cluster", async () => {
    const inv = inventory();
    const deployments: string[] = [];
    const publications = await convergePublications(inv, {
      now,
      probeHealth: async () => parseDnsHealth(healthyOutput, now),
      readWorkloads: async () => workloads,
      reconcileDns: async () => ({ status: {} as never, changed: false, history: [] }),
      deployCertManager: async () => { deployments.push("cert-manager"); },
      deployKeycloakApp: async () => { deployments.push("keycloak"); },
      deployManagerApp: async () => { deployments.push("manager"); },
      verifyDeployment: async () => ({ certificateReady: true, httpsStatus: "200", ingressAddress: "203.0.113.11", healthStatus: "200", readyStatus: "200" }),
    });

    expect(deployments).toContain("cert-manager");
    expect(deployments).toContain("keycloak");
    const auth = publications.find((publication) => publication.projectId === "auth")!;
    expect(auth.state).toBe("published");
    expect(auth.httpsStatus).toBe("200");
    expect(auth.checks.filter((check) => check.ok).length).toBeGreaterThan(5);
    expect(readDnsHealth(inv)?.zones).toHaveLength(2);
  });

  test("só publica quando /health e /ready respondem 200", async () => {
    const inv = inventory();
    const publications = await convergePublications(inv, {
      now,
      probeHealth: async () => parseDnsHealth(healthyOutput, now),
      readWorkloads: async () => workloads,
      reconcileDns: async () => ({ status: {} as never, changed: false, history: [] }),
      deployCertManager: async () => {},
      deployKeycloakApp: async () => {},
      deployManagerApp: async () => {},
      verifyDeployment: async () => ({
        certificateReady: true,
        httpsStatus: "200",
        ingressAddress: "203.0.113.11",
        healthStatus: "200",
        readyStatus: "503",
      }),
    });

    const auth = publications.find((publication) => publication.projectId === "auth")!;
    expect(auth.state).toBe("waiting-health");
    expect(auth.detail).toContain("/ready");
    expect(auth.checks.find((check) => check.id === "health")?.ok).toBe(true);
    expect(auth.checks.find((check) => check.id === "ready")?.ok).toBe(false);
    expect(auth.nextAttemptAt).not.toBeNull();
  });

  test("reports waiting-image when the manager image is missing and retries later", async () => {
    const inv = inventory();
    const publications = await convergePublications(inv, {
      now,
      probeHealth: async () => parseDnsHealth(healthyOutput, now),
      readWorkloads: async () => ({ ...workloads, ingresses: [] }),
      reconcileDns: async () => ({ status: {} as never, changed: false, history: [] }),
      deployCertManager: async () => {},
      deployManagerApp: async () => {
        const error = new Error("A imagem kube-node-manager:local não está no nó do control plane.") as Error & { code: string };
        error.code = "MANAGER_IMAGE_MISSING";
        throw error;
      },
      verifyDeployment: async () => ({ certificateReady: false, httpsStatus: null, ingressAddress: null, healthStatus: "503", readyStatus: "503" }),
    });

    const net = publications.find((publication) => publication.projectId === "net")!;
    expect(net.state).toBe("waiting-image");
    expect(net.attempts).toBe(1);
    expect(net.nextAttemptAt).not.toBeNull();
  });

  test("does not apply resources in read-only mode", async () => {
    const inv = inventory();
    const publications = await convergePublications(inv, {
      now,
      apply: false,
      probeHealth: async () => parseDnsHealth(healthyOutput, now),
      readWorkloads: async () => workloads,
      reconcileDns: async () => ({ status: {} as never, changed: false, history: [] }),
      deployCertManager: async () => {
        throw new Error("não deveria aplicar");
      },
    });
    expect(publications.every((publication) => publication.state !== "published")).toBe(true);
  });
});

describe("glue no registro e DS público", () => {
  test("lê o glue devolvido pelo TLD e o DS público detalhado", () => {
    const health = parseDnsHealth(`ZONE_NS_hoda5.com=ns1.hoda5.com;ns2.hoda5.com
ZONE_DS_hoda5.com=24144 13 2 542781998F15CC2119627D650B79665548847D5A6B03FD69D024FB4846C02AD6
ZONE_SERIAL1_hoda5.com=2026110109
ZONE_SERIAL2_hoda5.com=2026110109
ZONE_RRSIG_hoda5.com=1
ZONE_NS_teintinu.com=ns1.hoda5.com;ns2.hoda5.com
ZONE_DS_teintinu.com=none
ZONE_SERIAL1_teintinu.com=2026110110
ZONE_SERIAL2_teintinu.com=2026110110
ZONE_RRSIG_teintinu.com=1
REGISTRY_GLUE=ns1.hoda5.com.=187.41.110.244;ns2.hoda5.com.=187.124.248.88
HOST_A_net.teintinu.com=187.124.248.88
HOST_A_auth.hoda5.com=91.195.240.94
DNS_HEALTH_DONE`, now);

    expect(health.registryGlue).toEqual([
      { host: "ns1.hoda5.com", addresses: ["187.41.110.244"] },
      { host: "ns2.hoda5.com", addresses: ["187.124.248.88"] },
    ]);
    const hoda5 = health.zones.find((zone) => zone.zone === "hoda5.com")!;
    expect(hoda5.publicDs).toEqual([{
      keyTag: 24144,
      digest: "542781998F15CC2119627D650B79665548847D5A6B03FD69D024FB4846C02AD6",
    }]);
    expect(health.zones.find((zone) => zone.zone === "teintinu.com")!.publicDs).toEqual([]);
  });

  test("recompõe o digest do DS que o dig divide em blocos", () => {
    const digest = "542781998F15CC2119627D650B79665548847D5A6B03FD69D024FB4846C02AD6";
    expect(digest).toHaveLength(64);
    const health = parseDnsHealth(`ZONE_NS_hoda5.com=ns1.hoda5.com;ns2.hoda5.com
ZONE_DS_hoda5.com=24144 13 2 ${digest.slice(0, 56)} ${digest.slice(56)}
ZONE_SERIAL1_hoda5.com=2026110109
ZONE_SERIAL2_hoda5.com=2026110109
ZONE_RRSIG_hoda5.com=1
ZONE_NS_teintinu.com=ns1.hoda5.com;ns2.hoda5.com
ZONE_DS_teintinu.com=none
ZONE_SERIAL1_teintinu.com=2026110110
ZONE_SERIAL2_teintinu.com=2026110110
ZONE_RRSIG_teintinu.com=1
HOST_A_net.teintinu.com=203.0.113.11
HOST_A_auth.hoda5.com=203.0.113.11
DNS_HEALTH_DONE`, now);

    const hoda5 = health.zones.find((zone) => zone.zone === "hoda5.com")!;
    expect(hoda5.dsPublished).toBe(true);
    expect(hoda5.publicDs).toEqual([{ keyTag: 24144, digest }]);
  });
});

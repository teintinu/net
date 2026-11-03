import { describe, expect, test } from "bun:test";
import {
  parseClusterEndpoints,
  projectDnsTargets,
  ProjectDnsError,
  publishZoneToNameservers,
  reconcileProjectDns,
  resolveProjectEndpoint,
  type ClusterEndpointSnapshot,
} from "../src/project-dns.ts";
import { createMockInventory } from "./mock-inventory.ts";
import { scaffoldManagedZones } from "../src/dns-zones.ts";
import type { ManagedNode } from "../src/node.ts";
import { parseDnsZone } from "../src/dns-zones.ts";

const target = projectDnsTargets[0]!;
const now = () => new Date("2026-11-01T12:00:00.000Z");

const node = (
  host: string,
  role: ManagedNode["role"],
  dnsRole: ManagedNode["dnsRole"],
  publicIpv4: string,
): ManagedNode => ({
  host,
  user: "root",
  port: 22,
  role,
  dnsRole,
  systemInfo: {
    publicIpv4,
    publicIpv4PeerHost: "peer.example.com",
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
});

const control = node("cp.example.com", "control-plane", "none", "203.0.113.9");
const ns1 = node("ns1.example.com", "worker", "ns1", "203.0.113.11");
const ns2 = node("ns2.example.com", "worker", "ns2", "203.0.113.12");

function inventoryWithZones(options: { withRecord?: boolean } = {}) {
  const inventory = createMockInventory();
  for (const candidate of [control, ns1, ns2]) inventory.nodes.set(candidate.host, candidate);
  const zones = scaffoldManagedZones({
    ns1Address: "203.0.113.11",
    ns2Address: "203.0.113.12",
    teintinuAddress: "203.0.113.20",
    netAddress: options.withRecord === false ? undefined : "203.0.113.99",
    now,
  });
  const saved = inventory.saveDnsZoneFiles(zones, now().toISOString());
  for (const file of saved) inventory.reviewDnsZoneFile(file.zone, now().toISOString());
  for (const [candidate, role] of [[ns1, "ns1"], [ns2, "ns2"]] as const) {
    inventory.saveDnsServiceStatus({
      host: candidate.host,
      role,
      status: "prepared",
      bindVersion: "BIND 9.18.24",
      zones: ["hoda5.com", "teintinu.com"],
      dnssec: { signed: role === "ns1", keys: [] },
      dsRecords: [],
      message: "preparado",
      verifiedAt: now().toISOString(),
    });
  }
  return inventory;
}

const ingressOutput = (addresses: string, hostname = "net.teintinu.com") => `INGRESS_BEGIN
net|net-teintinu|${hostname}|${addresses}|
INGRESS_END
SERVICE_BEGIN
kube-system|traefik|LoadBalancer|${addresses}
SERVICE_END
NODE_BEGIN
cp.example.com||10.0.0.1
ns1.example.com|203.0.113.11|10.0.0.2
NODE_END
CLUSTER_READ_DONE`;

describe("cluster endpoint discovery", () => {
  test("parses ingress, service and node sections from the read-only probe", () => {
    const snapshot = parseClusterEndpoints(ingressOutput("203.0.113.11 203.0.113.12"));

    expect(snapshot.ingresses).toEqual([{
      namespace: "net",
      name: "net-teintinu",
      hosts: ["net.teintinu.com"],
      addresses: ["203.0.113.11", "203.0.113.12"],
    }]);
    expect(snapshot.services).toEqual([{
      namespace: "kube-system",
      name: "traefik",
      type: "LoadBalancer",
      addresses: ["203.0.113.11", "203.0.113.12"],
    }]);
    expect(snapshot.nodes[1]).toEqual({
      name: "ns1.example.com",
      externalAddresses: ["203.0.113.11"],
      internalAddresses: ["10.0.0.2"],
    });
  });

  test("prefers the ingress status and keeps multiple addresses", () => {
    const snapshot = parseClusterEndpoints(ingressOutput("203.0.113.11 203.0.113.12"));
    const resolved = resolveProjectEndpoint(snapshot, target, [control, ns1, ns2], {
      projectId: "net",
      allowedHosts: [],
    });

    expect(resolved.source).toBe("ingress");
    expect(resolved.addresses).toEqual(["203.0.113.11", "203.0.113.12"]);
    expect(resolved.ingress).toEqual({ namespace: "net", name: "net-teintinu", hosts: ["net.teintinu.com"] });
  });

  test("drops addresses outside the project node policy and reports them", () => {
    const snapshot = parseClusterEndpoints(ingressOutput("203.0.113.11 203.0.113.12"));
    const resolved = resolveProjectEndpoint(snapshot, target, [control, ns1, ns2], {
      projectId: "net",
      allowedHosts: [ns1.host],
    });

    expect(resolved.addresses).toEqual(["203.0.113.11"]);
    expect(resolved.detail).toContain("fora por não pertencer aos nós permitidos");
  });

  test("falls back to the LoadBalancer service, then to the allowed nodes", () => {
    const serviceOnly = parseClusterEndpoints(`INGRESS_BEGIN
net|net-teintinu|net.teintinu.com||
INGRESS_END
SERVICE_BEGIN
kube-system|traefik|LoadBalancer|203.0.113.12
SERVICE_END
NODE_BEGIN
NODE_END
CLUSTER_READ_DONE`);
    expect(resolveProjectEndpoint(serviceOnly, target, [control, ns1, ns2], { projectId: "net", allowedHosts: [] }))
      .toMatchObject({ source: "service", addresses: ["203.0.113.12"] });

    // Sem Ingress do projeto, o LoadBalancer do ingress controller não é usado sozinho.
    const onlyService = parseClusterEndpoints(`INGRESS_BEGIN
INGRESS_END
SERVICE_BEGIN
kube-system|traefik|LoadBalancer|203.0.113.12
SERVICE_END
NODE_BEGIN
NODE_END
CLUSTER_READ_DONE`);
    expect(resolveProjectEndpoint(onlyService, target, [control, ns1, ns2], { projectId: "net", allowedHosts: [] }))
      .toMatchObject({ source: "none", addresses: [] });

    const ingressNoAddress = parseClusterEndpoints(`INGRESS_BEGIN
net|net-teintinu|net.teintinu.com||
INGRESS_END
SERVICE_BEGIN
SERVICE_END
NODE_BEGIN
NODE_END
CLUSTER_READ_DONE`);
    expect(resolveProjectEndpoint(ingressNoAddress, target, [control, ns1], { projectId: "net", allowedHosts: [ns1.host] }))
      .toMatchObject({ source: "nodes", addresses: ["203.0.113.11"] });
  });

  test("reports a missing ingress without inventing addresses", () => {
    const resolved = resolveProjectEndpoint(
      parseClusterEndpoints("INGRESS_BEGIN\nINGRESS_END\nSERVICE_BEGIN\nSERVICE_END\nNODE_BEGIN\nNODE_END\nCLUSTER_READ_DONE"),
      target,
      [control, ns1, ns2],
      { projectId: "net", allowedHosts: [] },
    );
    expect(resolved).toMatchObject({ source: "none", addresses: [], ingress: null });
    expect(resolved.detail).toContain("Nenhum Ingress");
    expect(resolved.detail).toContain("será criado automaticamente quando o projeto for publicado");
  });
});

describe("reconcileProjectDns", () => {
  test("publishes the detected ingress addresses, bumps the SOA serial and records history", async () => {
    const inventory = inventoryWithZones({ withRecord: false });
    const scripts: string[] = [];

    const result = await reconcileProjectDns({
      inventory,
      now,
      runRemote: async (node, script) => {
        scripts.push(script);
        if (script.includes("INGRESS_BEGIN")) return ingressOutput("203.0.113.11 203.0.113.12");
        if (script.includes("DNS_VERIFY_DONE")) {
          return `SERIAL=2026110102\nADDRESS=203.0.113.11\nADDRESS=203.0.113.12\nDNS_VERIFY_DONE`;
        }
        return "ZONE_PUBLISHED";
      },
    });

    expect(result.changed).toBe(true);
    expect(result.status).toMatchObject({
      state: "in-sync",
      recordName: "net.teintinu.com",
      addresses: ["203.0.113.11", "203.0.113.12"],
      publishedAddresses: ["203.0.113.11", "203.0.113.12"],
      source: "ingress",
    });
    const zone = inventory.getDnsZoneFile("teintinu.com")!;
    const parsed = parseDnsZone("teintinu.com", zone.contents);
    expect(parsed.records.filter((record) => record.name === "net.teintinu.com").map((record) => record.data))
      .toEqual(["203.0.113.11", "203.0.113.12"]);
    expect(parsed.summary.soa.serial).toBe(2026110102);
    expect(result.history.at(-1)).toMatchObject({ action: "publish" });
    expect(inventory.getDnsZoneFile("teintinu.com")?.reviewedAt).not.toBeNull();
  });

  test("does not republish when the zone already matches the cluster", async () => {
    const inventory = inventoryWithZones();
    await reconcileProjectDns({
      inventory,
      now,
      runRemote: async (_node, script) =>
        script.includes("INGRESS_BEGIN")
          ? ingressOutput("203.0.113.99")
          : `SERIAL=2026110101\nADDRESS=203.0.113.99\nDNS_VERIFY_DONE`,
    });
    let publishCalls = 0;
    const result = await reconcileProjectDns({
      inventory,
      now,
      runRemote: async (_node, script) => {
        if (script.includes("ZONE_PUBLISHED")) publishCalls += 1;
        return script.includes("INGRESS_BEGIN") ? ingressOutput("203.0.113.99") : "DNS_VERIFY_DONE";
      },
    });

    expect(publishCalls).toBe(0);
    expect(result.changed).toBe(false);
    expect(result.status.state).toBe("in-sync");
  });

  test("keeps the record and marks it orphan when the ingress disappears", async () => {
    const inventory = inventoryWithZones();
    const result = await reconcileProjectDns({
      inventory,
      now,
      runRemote: async () => "INGRESS_BEGIN\nINGRESS_END\nSERVICE_BEGIN\nSERVICE_END\nNODE_BEGIN\nNODE_END\nCLUSTER_READ_DONE",
    });

    expect(result.changed).toBe(false);
    expect(result.status.state).toBe("orphan");
    expect(result.status.detail).toContain("foi mantido por segurança");
    expect(inventory.getDnsZoneFile("teintinu.com")?.summary.netRecord).not.toBeNull();
  });

  test("reports pending when neither ingress nor record exist", async () => {
    const inventory = inventoryWithZones({ withRecord: false });
    const result = await reconcileProjectDns({
      inventory,
      now,
      runRemote: async () => "INGRESS_BEGIN\nINGRESS_END\nSERVICE_BEGIN\nSERVICE_END\nNODE_BEGIN\nNODE_END\nCLUSTER_READ_DONE",
    });
    expect(result.status.state).toBe("pending");
    expect(result.status.detail).toContain("Nenhum Ingress");
  });

  test("surfaces cluster read failures without touching the zone", async () => {
    const inventory = inventoryWithZones({ withRecord: false });
    const before = inventory.getDnsZoneFile("teintinu.com")!.contents;
    const result = await reconcileProjectDns({
      inventory,
      now,
      runRemote: async () => {
        throw new Error("Timeout aguardando SSH");
      },
    });

    expect(result.status.state).toBe("error");
    expect(result.status.detail).toContain("Não foi possível ler o cluster");
    expect(inventory.getDnsZoneFile("teintinu.com")!.contents).toBe(before);
  });

  test("waits for BIND9 to be prepared before publishing", async () => {
    const inventory = inventoryWithZones({ withRecord: false });
    inventory.clearDnsServiceStatus(ns1.host);
    inventory.clearDnsServiceStatus(ns2.host);
    const result = await reconcileProjectDns({
      inventory,
      now,
      runRemote: async () => ingressOutput("203.0.113.11"),
    });
    expect(result.changed).toBe(false);
    expect(result.status.state).toBe("pending");
    expect(result.status.detail).toContain("BIND9 ainda não está preparado");
    expect(inventory.getDnsZoneFile("teintinu.com")?.summary.netRecord).toBeNull();
  });

  test("can preview an address change without publishing", async () => {
    const inventory = inventoryWithZones({ withRecord: false });
    const result = await reconcileProjectDns({
      inventory,
      now,
      publish: false,
      runRemote: async () => ingressOutput("203.0.113.11"),
    });
    expect(result.status.state).toBe("pending");
    expect(result.status.detail).toContain("Alteração pendente de publicação");
    expect(inventory.getDnsZoneFile("teintinu.com")?.summary.netRecord).toBeNull();
  });
});

describe("publishZoneToNameservers", () => {
  test("rolls back the primary when the secondary does not confirm the new serial", async () => {
    const pushed: string[] = [];
    const inventory = inventoryWithZones({ withRecord: false });
    const zone = inventory.getDnsZoneFile("teintinu.com")!;
    const previousContents = zone.contents;

    await expect(publishZoneToNameservers({
      primary: ns1,
      secondary: ns2,
      zone: "teintinu.com",
      previousContents,
      nextContents: `${previousContents}www IN A 203.0.113.20\n`,
      expectedSerial: 2026110102,
      recordName: "net.teintinu.com",
      expectedAddresses: ["203.0.113.11"],
      timeoutMs: 50,
      runRemote: async (node, script) => {
        pushed.push(`${node.host}:${script.includes("ZONE_PUBLISHED") ? "publish" : "verify"}`);
        if (script.includes("ZONE_PUBLISHED")) return "ZONE_PUBLISHED";
        // O primário confirma, o secundário nunca confirma o serial novo.
        return node.host === ns2.host
          ? "SERIAL=2026110101\nADDRESS=203.0.113.99\nDNS_VERIFY_DONE"
          : "SERIAL=2026110102\nADDRESS=203.0.113.11\nDNS_VERIFY_DONE";
      },
    })).rejects.toThrow(ProjectDnsError);

    expect(pushed.filter((entry) => entry.endsWith(":publish")).length).toBeGreaterThanOrEqual(2);
    expect(pushed[0]).toBe(`${ns1.host}:publish`);
  });
});

describe("publish script paths", () => {
  test("writes the zone in the same directory the BIND9 service uses", async () => {
    const scripts: string[] = [];
    const inventory = inventoryWithZones({ withRecord: false });
    const zone = inventory.getDnsZoneFile("teintinu.com")!;
    await publishZoneToNameservers({
      primary: ns1,
      secondary: ns2,
      zone: "teintinu.com",
      previousContents: zone.contents,
      nextContents: zone.contents,
      expectedSerial: 2026110101,
      recordName: "net.teintinu.com",
      expectedAddresses: ["203.0.113.11"],
      timeoutMs: 10,
      runRemote: async (node, script) => {
        scripts.push(`${node.host}:${script}`);
        if (script.includes("ZONE_PUBLISHED")) return "ZONE_PUBLISHED";
        return "SERIAL=2026110101\nADDRESS=203.0.113.11\nDNS_VERIFY_DONE";
      },
    }).catch(() => undefined);

    const publishScript = scripts.find((entry) => entry.includes("ZONE_PUBLISHED"))!;
    expect(publishScript).toContain("/var/lib/bind/db.teintinu.com");
    expect(publishScript).not.toContain("/etc/bind/zones");
  });
});

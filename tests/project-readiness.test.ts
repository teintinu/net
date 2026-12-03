import { describe, expect, test } from "bun:test";
import { assessProjectReadiness } from "../src/project-readiness.ts";
import { initialProjects, type ManagedProject } from "../src/projects.ts";
import type { ManagedNode } from "../src/node.ts";
import type { NodeStatus } from "../src/status.ts";
import { parseDnsZone, type DnsZoneFile } from "../src/dns-zones.ts";
import type { DnsDelegation, DnsServiceStatus } from "../src/dns-service.ts";

const projects: ManagedProject[] = initialProjects.map((project) => ({
  ...project,
  status: "not-prepared",
  createdAt: "created",
  updatedAt: "updated",
}));

const netProject = projects.find(({ id }) => id === "net")!;
const authProject = projects.find(({ id }) => id === "auth")!;
const readyStatus: NodeStatus = { ssh: { state: "online" }, kubernetes: "Ready" };
const now = new Date().toISOString();

const zoneContents = (zone: "hoda5.com" | "teintinu.com", extra = "") => `$ORIGIN ${zone}.
$TTL 3600
@ IN SOA ns1.hoda5.com. hostmaster.hoda5.com. (
  2026110101 3600 900 1209600 300
)
@ IN NS ns1.hoda5.com.
  IN NS ns2.hoda5.com.
@ IN A 203.0.113.10
ns1 IN A 203.0.113.11
ns2 IN A 203.0.113.12
@ IN MX 10 mail.hoda5.com.
@ IN TXT "v=spf1 include:_spf.google.com ~all"
_dmarc IN TXT "v=DMARC1; p=quarantine"
google._domainkey IN TXT "v=DKIM1; k=rsa; p=AAA"
${extra}`;

function zoneFile(zone: "hoda5.com" | "teintinu.com", options: { reviewed?: boolean; extra?: string } = {}): DnsZoneFile {
  const parsed = parseDnsZone(zone, zoneContents(zone, options.extra));
  return {
    zone,
    contents: parsed.contents,
    importedAt: now,
    reviewedAt: options.reviewed === false ? null : now,
    summary: parsed.summary,
    warnings: parsed.warnings,
  };
}

function dnsNode(host: string, dnsRole: "ns1" | "ns2", publicIpv4: string, role: ManagedNode["role"] = "worker"): ManagedNode {
  return {
    host,
    user: "root",
    port: 22,
    role,
    dnsRole,
    systemInfo: {
      publicIpv4,
      publicIpv4PeerHost: "peer.example.com",
      publicIpv4CheckedAt: now,
      publicIpv4Error: null,
      cpuCores: 2,
      memoryMiB: 4_096,
      diskUsedGiB: 10,
      diskTotalGiB: 40,
      checkedAt: now,
      error: null,
    },
    createdAt: "created",
    updatedAt: "updated",
  };
}

const ns1 = dnsNode("ns1.example.com", "ns1", "203.0.113.11", "control-plane");
const ns2 = dnsNode("ns2.example.com", "ns2", "203.0.113.12");
const statuses = new Map([[ns1.host, readyStatus], [ns2.host, readyStatus]]);

const serviceStatus = (node: ManagedNode, role: "ns1" | "ns2"): DnsServiceStatus => ({
  host: node.host,
  role,
  status: "prepared",
  bindVersion: "BIND 9.18.24",
  zones: ["hoda5.com", "teintinu.com"],
  dnssec: {
    signed: role === "ns1",
    keys: role === "ns1" ? [{ zone: "hoda5.com", type: "KSK", state: "published" }] : [],
  },
  dsRecords: role === "ns1"
    ? ["hoda5.com", "teintinu.com"].map((zone) => ({
      zone: zone as "hoda5.com" | "teintinu.com",
      keyTag: 12345,
      algorithm: 13,
      digestType: 2,
      digest: "A".repeat(64),
    }))
    : [],
  message: "preparado",
  verifiedAt: now,
  updatedAt: now,
});

const firewallChecks = [
  { sourceHost: ns1.host, targetHost: ns2.host, targetAddress: "203.0.113.12", udp53: true, tcp53: true, validated: true, checkedAt: now },
  { sourceHost: ns2.host, targetHost: ns1.host, targetAddress: "203.0.113.11", udp53: true, tcp53: true, validated: true, checkedAt: now },
];

const delegations: DnsDelegation[] = (["hoda5.com", "teintinu.com"] as const).map((zone) => ({
  zone,
  nameservers: ["ns1.hoda5.com", "ns2.hoda5.com"],
  ds: [{ zone, keyTag: 12345, algorithm: 13, digestType: 2, digest: "A".repeat(64) }],
  confirmedAt: now,
  lastCheckedAt: now,
  lastCheckValidated: true,
  lastCheckDetail: "delegação pública validada",
}));

const syncedRecord: import("../src/project-dns.ts").ProjectDnsStatus = {
  projectId: "net",
  zone: "teintinu.com",
  recordName: "net.teintinu.com",
  state: "in-sync",
  addresses: ["203.0.113.11", "203.0.113.12"],
  publishedAddresses: ["203.0.113.11", "203.0.113.12"],
  source: "ingress",
  ingress: { namespace: "net", name: "net-teintinu", hosts: ["net.teintinu.com"] },
  lastCheckedAt: now,
  lastPublishedAt: now,
  detail: "Ingress net/net-teintinu anuncia 203.0.113.11, 203.0.113.12.",
};

const healthFixture = {
  zones: [
    {
      zone: "hoda5.com" as const,
      publicNameservers: ["ns1.hoda5.com", "ns2.hoda5.com"],
      delegatedToUs: true,
      dsPublished: true,
      soaSerialPrimary: 2026110107,
      soaSerialSecondary: 2026110107,
      serialsInSync: true,
      dnssecSigned: true,
      publicDs: [{ keyTag: 12345, digest: "A".repeat(64) }],
      detail: "ok",
    },
    {
      zone: "teintinu.com" as const,
      publicNameservers: ["ns1.hoda5.com", "ns2.hoda5.com"],
      delegatedToUs: true,
      dsPublished: true,
      soaSerialPrimary: 2026110108,
      soaSerialSecondary: 2026110108,
      serialsInSync: true,
      dnssecSigned: true,
      publicDs: [{ keyTag: 12345, digest: "A".repeat(64) }],
      detail: "ok",
    },
  ],
  hostnames: [
    { hostname: "net.teintinu.com", addresses: ["203.0.113.11"] },
    { hostname: "auth.hoda5.com", addresses: ["203.0.113.11"] },
  ],
  registryGlue: [
    { host: "ns1.hoda5.com", addresses: ["203.0.113.11"] },
    { host: "ns2.hoda5.com", addresses: ["203.0.113.12"] },
  ],
  checkedAt: now,
};

const publishedPublication = (projectId: "auth" | "net") => ({
  projectId,
  hostname: projectId === "auth" ? "auth.hoda5.com" : "net.teintinu.com",
  state: "published" as const,
  checks: [
    ...(projectId === "net"
      ? [{ id: "manager-auth", label: "Login obrigatório no gerenciador", ok: true, detail: "API responde 401." }]
      : []),
    { id: "health", label: "Liveness em /health", ok: true, detail: "/health respondeu 200." },
    { id: "ready", label: "Readiness em /ready", ok: true, detail: "/ready respondeu 200." },
  ],
  steps: [],
  detail: "publicado",
  certificateReady: true,
  httpsStatus: "200",
  updatedAt: now,
  attempts: 0,
  nextAttemptAt: null,
});

const publishedAuth = publishedPublication("auth");
const publishedNet = publishedPublication("net");

function netReadiness(overrides: Partial<import("../src/project-readiness.ts").ReadinessInputs> = {}) {
  return assessProjectReadiness(netProject, [ns1, ns2], {
    statuses,
    projects,
    projectDnsStatus: syncedRecord,
    dnsHealth: healthFixture,
    publications: [publishedNet, publishedAuth],
    zoneFiles: [zoneFile("hoda5.com"), zoneFile("teintinu.com", { extra: "net IN A 203.0.113.50\n" })],
    dnsServiceStatuses: [serviceStatus(ns1, "ns1"), serviceStatus(ns2, "ns2")],
    firewallChecks,
    delegations,
    glueConfirmations: [
      { role: "ns1", host: ns1.host, ipv4: "203.0.113.11", confirmedAt: now },
      { role: "ns2", host: ns2.host, ipv4: "203.0.113.12", confirmedAt: now },
    ],
    ...overrides,
  });
}

function authReadiness(overrides: Partial<import("../src/project-readiness.ts").ReadinessInputs> = {}) {
  return assessProjectReadiness(authProject, [ns1, ns2], {
    ...baseReadinessInputs(),
    ...overrides,
  });
}

function baseReadinessInputs(): import("../src/project-readiness.ts").ReadinessInputs {
  return {
    statuses,
    projects,
    projectDnsStatus: syncedRecord,
    dnsHealth: healthFixture,
    publications: [publishedNet, publishedAuth],
    zoneFiles: [zoneFile("hoda5.com"), zoneFile("teintinu.com", { extra: "net IN A 203.0.113.50\n" })],
    dnsServiceStatuses: [serviceStatus(ns1, "ns1"), serviceStatus(ns2, "ns2")],
    firewallChecks,
    delegations,
    glueConfirmations: [
      { role: "ns1", host: ns1.host, ipv4: "203.0.113.11", confirmedAt: now },
      { role: "ns2", host: ns2.host, ipv4: "203.0.113.12", confirmedAt: now },
    ],
    keycloakSecurity: {
      realm: "master",
      registrationAllowed: false,
      bruteForceProtected: true,
      passwordPolicy: "length(12)",
      mfaRequired: true,
      smtpConfigured: true,
      checkedAt: now,
    },
  };
}

function requirement(readiness: ReturnType<typeof assessProjectReadiness>, id: string) {
  const step = readiness.steps.find((candidate) => candidate.id === id);
  if (!step) throw new Error(`etapa ${id} não encontrada`);
  return step;
}

describe("assessProjectReadiness", () => {
  test("blocks the cluster dependency when no control plane exists", () => {
    const readiness = assessProjectReadiness(authProject, [], { statuses: new Map(), projects });

    expect(readiness.ready).toBe(false);
    expect(requirement(readiness, "nodes-ready")).toMatchObject({
      state: "blocked",
      detail: expect.stringMatching(/control plane/i),
    });
  });

  test("validates the live control plane and reports non-blocking future steps for the auth project", () => {
    const readiness = assessProjectReadiness(authProject, [ns1], {
      statuses: new Map([[ns1.host, readyStatus]]),
      projects,
    });

    expect(requirement(readiness, "nodes-ready").state).toBe("blocked");
    expect(readiness.steps.map(({ id }) => id)).toEqual([
      "nodes-ready",
      "authoritative-dns",
      "dns-replication",
      "glue-records",
      "delegation-ns",
      "dnssec-ds",
      "published",
      "health-ready",
      "keycloak-security",
      "keycloak-smtp",
    ]);
    expect(requirement(readiness, "keycloak-security").state).toBe("pending");
    expect(requirement(readiness, "keycloak-smtp").state).toBe("pending");
    expect(requirement(readiness, "keycloak-security").kind).toBe("auto");
    expect(requirement(readiness, "keycloak-smtp").kind).toBe("manual");
    expect(requirement(readiness, "glue-records").kind).toBe("manual");
    expect(requirement(readiness, "delegation-ns").manualInstructions).toContain("Nameservers");
    expect(requirement(readiness, "delegation-ns").manualInstructions).toContain("ns1.hoda5.com");
    expect(requirement(readiness, "dnssec-ds").manualInstructions).toContain("DNSSEC");
  });

  test("keeps the six linear steps for the net project and explains the manual one", () => {
    const readiness = assessProjectReadiness(netProject, [ns1, ns2], {
      statuses,
      projects,
    });

    expect(readiness.steps.map(({ id }) => id)).toEqual([
      "nodes-ready",
      "authoritative-dns",
      "dns-replication",
      "project-record",
      "delegation-ns",
      "dnssec-ds",
      "published",
      "health-ready",
      "manager-auth",
    ]);
    expect(requirement(readiness, "manager-auth").state).toBe("pending");
    expect(requirement(readiness, "nodes-ready").state).toBe("validated");
    expect(requirement(readiness, "authoritative-dns")).toMatchObject({ state: "pending", kind: "auto" });
    expect(requirement(readiness, "dns-replication").state).toBe("blocked");
    for (const id of ["delegation-ns", "dnssec-ds"]) {
      expect(requirement(readiness, id)).toMatchObject({ state: "blocked", kind: "manual" });
      expect(requirement(readiness, id).manualInstructions).toContain("Name.com");
      expect(requirement(readiness, id).resolution.length).toBeGreaterThan(20);
    }
    expect(requirement(readiness, "delegation-ns").manualData?.map(({ value }) => value))
      .toContain("ns1.hoda5.com");
    expect(readiness.steps.some(({ id }) => id === "glue-records")).toBe(false);
    expect(readiness.ready).toBe(false);
  });

  test("validates every automatic step from service, health and publication evidence", () => {
    const readiness = netReadiness();
    for (const id of [
      "nodes-ready",
      "authoritative-dns",
      "dns-replication",
      "project-record",
      "delegation-ns",
      "dnssec-ds",
      "published",
      "health-ready",
      "manager-auth",
    ]) {
      expect(requirement(readiness, id).state).toBe("validated");
    }
    expect(requirement(readiness, "dnssec-ds").detail).toContain("chave 12345");
    expect(readiness.ready).toBe(true);
  });

  test("valida segurança e SMTP do Keycloak com a evidência do realm", () => {
    const readiness = authReadiness();
    expect(requirement(readiness, "keycloak-security").state).toBe("validated");
    expect(requirement(readiness, "keycloak-smtp").state).toBe("validated");
    expect(readiness.ready).toBe(true);
  });

  test("mantém a etapa de SMTP aberta quando o realm não tem e-mail configurado", () => {
    const readiness = authReadiness({
      keycloakSecurity: {
        realm: "master",
        registrationAllowed: false,
        bruteForceProtected: true,
        passwordPolicy: "length(12)",
        mfaRequired: true,
        smtpConfigured: false,
        checkedAt: now,
      },
    });
    expect(requirement(readiness, "keycloak-security").state).toBe("validated");
    expect(requirement(readiness, "keycloak-smtp").state).toBe("pending");
    expect(requirement(readiness, "keycloak-smtp").resolution).toContain("SMTP");
  });

  test("keeps publication pending while the deployment is not confirmed", () => {
    const readiness = netReadiness({ publications: [] });
    expect(requirement(readiness, "published").state).toBe("pending");
    expect(readiness.ready).toBe(false);
  });

  test("does not accept stale firewall or delegation evidence", () => {
    const staleChecks = firewallChecks.map((check) => ({ ...check, checkedAt: "2020-01-01T00:00:00.000Z" }));
    const staleDelegation = delegations.map((delegation) => ({
      ...delegation,
      lastCheckedAt: "2020-01-01T00:00:00.000Z",
    }));
    const readiness = netReadiness({
      firewallChecks: staleChecks,
      delegations: staleDelegation,
      dnsHealth: null,
    });

    expect(requirement(readiness, "dns-replication").state).toBe("pending");
    expect(requirement(readiness, "delegation-ns").state).toBe("pending");
    expect(requirement(readiness, "dnssec-ds").state).toBe("pending");
  });

  test("requires the project record to be synchronised with the cluster", () => {
    const readiness = netReadiness({ projectDnsStatus: null });
    expect(requirement(readiness, "project-record")).toMatchObject({
      state: "pending",
      detail: expect.stringContaining("publica o registro"),
    });
    expect(requirement(netReadiness({
      projectDnsStatus: { ...syncedRecord, state: "orphan", addresses: [] },
    }), "project-record").state).toBe("pending");
  });
});

describe("etapas manuais separadas", () => {
  test("cada etapa manual tem instruções, valores copiáveis e verificação própria", () => {
    const readiness = authReadiness();
    const glue = requirement(readiness, "glue-records");
    const nameservers = requirement(readiness, "delegation-ns");
    const ds = requirement(readiness, "dnssec-ds");

    for (const step of [glue, nameservers, ds]) {
      expect(step.kind).toBe("manual");
      expect(step.state).toBe("validated");
      expect(step.manualInstructions!.split("\n").length).toBeGreaterThanOrEqual(3);
      expect(step.manualData!.length).toBeGreaterThan(0);
      expect(step.resolution.length).toBeGreaterThan(20);
    }
    expect(glue.manualData!.map(({ label }) => label)).toEqual(["Hostname NS1", "Hostname NS2"]);
    expect(glue.detail).toContain("ns1.hoda5.com");
    expect(nameservers.manualData!.map(({ value }) => value)).toContain("ns2.hoda5.com");
    expect(ds.manualData![0]!.value).toContain("IN DS");
  });

  test("mostra o que falta em cada etapa quando o registrador ainda não foi alterado", () => {
    const readiness = authReadiness({
      dnsHealth: {
        ...healthFixture,
        registryGlue: [],
        zones: healthFixture.zones.map((zone) => ({
          ...zone,
          delegatedToUs: false,
          publicNameservers: ["ns1hnx.name.com"],
          dsPublished: false,
          publicDs: [],
        })),
      },
      publications: [],
    });

    expect(requirement(readiness, "glue-records").detail).toContain("ainda não devolve endereço");
    expect(requirement(readiness, "delegation-ns").detail).toContain("ns1hnx.name.com");
    expect(requirement(readiness, "dnssec-ds").detail).toContain("Ainda não há DS público");
    expect(requirement(readiness, "published").state).toBe("blocked");
  });
});


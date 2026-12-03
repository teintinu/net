import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createInventory } from "../src/inventory.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true }),
  ));
});

async function createTestInventory() {
  const directory = await mkdtemp(join(tmpdir(), "kube-node-manager-"));
  temporaryDirectories.push(directory);
  return createInventory(join(directory, "state", "inventory.sqlite"));
}

const zoneContents = (zone: "hoda5.com" | "teintinu.com") => `$ORIGIN ${zone}.
$TTL 3600
@ IN SOA ns1.hoda5.com. hostmaster.hoda5.com. ( 2026110101 3600 900 1209600 300 )
@ IN NS ns1.hoda5.com.
@ IN NS ns2.hoda5.com.
@ IN A 192.0.2.10
ns1 IN A 192.0.2.11
ns2 IN A 192.0.2.12
`;

describe("inventory", () => {
  test("seeds and persists the initial project catalog", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kube-node-manager-projects-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "inventory.sqlite");
    const first = createInventory(path);
    const seededProjects = first.listProjects();
    first.close();

    const second = createInventory(path);
    try {
      expect(second.listProjects()).toEqual(seededProjects);
      expect(second.listProjects()).toHaveLength(2);
      expect(second.listProjects().map((project) => project.hostname)).toEqual([
        "auth.hoda5.com",
        "net.teintinu.com",
      ]);
      expect(second.listProjects().find((project) => project.id === "net")?.description).toContain(
        "DNS autoritativo",
      );
    } finally {
      second.close();
    }
  });

  test("removes the legacy standalone DNS project from existing inventory", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kube-node-manager-dns-migration-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "inventory.sqlite");
    const legacyDatabase = new Database(path);
    legacyDatabase.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        hostname TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('identity', 'cluster-manager', 'dns-manager')),
        description TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('not-prepared', 'preparing', 'ready', 'failed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    legacyDatabase.prepare(`
      INSERT INTO projects
        (id, hostname, name, kind, description, status, created_at, updated_at)
      VALUES ('dns', 'dns.hoda5.com', 'Gestão DNS', 'dns-manager',
        'Legacy standalone DNS project', 'not-prepared', 'created', 'updated')
    `).run();
    legacyDatabase.close();

    const migrated = createInventory(path);
    try {
      expect(migrated.listProjects().map((project) => project.id)).toEqual(["auth", "net"]);
    } finally {
      migrated.close();
    }
  });

  test("adds, lists, changes role, and removes nodes", async () => {
    const inventory = await createTestInventory();
    try {
      const created = inventory.addNode({
        host: "node-1.example.com",
        user: "ubuntu",
        port: 22,
        role: "worker",
      });

      expect(created.host).toBe("node-1.example.com");
      expect(created).not.toHaveProperty("name");
      expect(inventory.listNodes()).toHaveLength(1);

      expect(inventory.setNodeRole("node-1.example.com", "control-plane").role).toBe("control-plane");
      expect(inventory.removeNode("node-1.example.com")).toBe(true);
      expect(inventory.removeNode("node-1.example.com")).toBe(false);
    } finally {
      inventory.close();
    }
  });

  test("persists detected public IPv4 and system resources for each node", async () => {
    const inventory = await createTestInventory();
    try {
      const node = inventory.addNode({
        host: "node-metrics.example.com",
        user: "ubuntu",
        port: 22,
        role: "worker",
      });
      const checkedAt = "2026-11-01T18:00:00.000Z";
      inventory.updateNodeSystemInfo(node.host, {
        cpuCores: 8,
        memoryMiB: 16_384,
        diskUsedGiB: 120,
        diskTotalGiB: 240,
      }, checkedAt);
      inventory.updateNodePublicIpv4(node.host, "1.0.0.1", "peer.example.com", checkedAt);

      expect(inventory.listNodes()[0]?.systemInfo).toEqual({
        publicIpv4: "1.0.0.1",
        publicIpv4PeerHost: "peer.example.com",
        publicIpv4CheckedAt: checkedAt,
        publicIpv4Error: null,
        cpuCores: 8,
        memoryMiB: 16_384,
        diskUsedGiB: 120,
        diskTotalGiB: 240,
        checkedAt,
        error: null,
      });
    } finally {
      inventory.close();
    }
  });

  test("persists inventory between connections", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kube-node-manager-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "inventory.sqlite");
    const first = createInventory(path);
    first.addNode({
      host: "node1.example.com",
      user: "admin",
      port: 2222,
      role: "worker",
    });

    const checkedAt = "2026-11-01T18:00:00.000Z";
    first.updateNodeSystemInfo("node1.example.com", {
      cpuCores: 4,
      memoryMiB: 8192,
      diskUsedGiB: 50,
      diskTotalGiB: 100,
    }, checkedAt);
    first.updateNodePublicIpv4("node1.example.com", "1.1.1.1", "peer.example.com", checkedAt);

    first.close();

    const second = createInventory(path);
    try {
      expect(second.listNodes()).toHaveLength(1);
      expect(second.listNodes()[0]?.systemInfo).toMatchObject({
        publicIpv4: "1.1.1.1",
        publicIpv4PeerHost: "peer.example.com",
        cpuCores: 4,
        memoryMiB: 8192,
        diskUsedGiB: 50,
        diskTotalGiB: 100,
      });
    } finally {
      second.close();
    }
  });

  test("persists glue confirmations and invalidates them when the IP or NS assignment changes", async () => {
    const inventory = await createTestInventory();
    try {
      const ns1 = inventory.addNode({
        host: "ns1.example.com",
        user: "root",
        port: 22,
        role: "control-plane",
      });
      inventory.setDnsRole(ns1.host, "ns1");
      inventory.updateNodePublicIpv4(ns1.host, "1.1.1.1", "peer.example.com", "2026-11-01T18:00:00.000Z");
      inventory.confirmNameserverGlue("ns1", ns1.host, "1.1.1.1", "2026-11-01T18:01:00.000Z");
      expect(inventory.listNameserverGlueConfirmations()).toEqual([{
        role: "ns1",
        host: ns1.host,
        ipv4: "1.1.1.1",
        confirmedAt: "2026-11-01T18:01:00.000Z",
      }]);

      inventory.updateNodePublicIpv4(ns1.host, "1.1.1.2", "peer.example.com", "2026-11-01T18:02:00.000Z");
      expect(inventory.listNameserverGlueConfirmations()).toEqual([]);

      inventory.confirmNameserverGlue("ns1", ns1.host, "1.1.1.2", "2026-11-01T18:03:00.000Z");
      inventory.setDnsRole(ns1.host, "none");
      expect(inventory.listNameserverGlueConfirmations()).toEqual([]);
    } finally {
      inventory.close();
    }
  });

  test("persists imported DNS zone files across inventory connections", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kube-node-manager-zones-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "inventory.sqlite");
    const first = createInventory(path);
    first.saveDnsZoneFiles([
      { zone: "hoda5.com", contents: zoneContents("hoda5.com") },
      { zone: "teintinu.com", contents: zoneContents("teintinu.com") },
    ], "2026-11-01T18:00:00.000Z");
    first.close();

    const second = createInventory(path);
    try {
      const zones = second.listDnsZoneFiles();
      expect(zones.map(({ zone }) => zone)).toEqual(["hoda5.com", "teintinu.com"]);
      expect(zones[0]).toMatchObject({
        contents: zoneContents("hoda5.com"),
        importedAt: "2026-11-01T18:00:00.000Z",
        reviewedAt: null,
      });
      expect(zones[0]!.summary.soa.serial).toBe(2026110101);
      expect(zones[1]!.summary.nameservers).toContain("ns2.hoda5.com.");
    } finally {
      second.close();
    }
  });

  test("assigns unique NS1 and NS2 flags and persists peer firewall checks", async () => {
    const inventory = await createTestInventory();
    try {
      const ns1 = inventory.addNode({
        host: "ns1.example.com",
        user: "root",
        port: 22,
        role: "control-plane",
      });
      const ns2 = inventory.addNode({
        host: "ns2.example.com",
        user: "root",
        port: 22,
        role: "worker",
      });
      expect(inventory.setDnsRole(ns1.host, "ns1").dnsRole).toBe("ns1");
      expect(inventory.setDnsRole(ns2.host, "ns2").dnsRole).toBe("ns2");
      expect(inventory.listNodes().find((node) => node.host === ns1.host)?.role).toBe("control-plane");
      expect(() => inventory.setDnsRole(ns2.host, "ns1")).toThrow("já está atribuído");

      const check = {
        sourceHost: ns1.host,
        targetHost: ns2.host,
        targetAddress: "203.0.113.11",
        udp53: true,
        tcp53: true,
        validated: true,
        checkedAt: "2026-11-01T12:00:00.000Z",
      };
      inventory.saveDnsFirewallCheck(check);
      expect(inventory.listDnsFirewallChecks()).toEqual([check]);
    } finally {
      inventory.close();
    }
  });

  test("migrates the duplicated name column to hostname as the sole node identity", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kube-node-manager-legacy-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "inventory.sqlite");
    const legacy = new Database(path);
    legacy.exec(`
      CREATE TABLE nodes (
        name TEXT PRIMARY KEY,
        host TEXT NOT NULL,
        user TEXT NOT NULL,
        port INTEGER NOT NULL,
        role TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO nodes VALUES (
        'legacy.example.com',
        'legacy.example.com',
        'root',
        22,
        'control-plane',
        'created',
        'updated'
      );
    `);
    legacy.close();

    const inventory = createInventory(path);
    try {
      expect(inventory.listNodes()).toEqual([{
        host: "legacy.example.com",
        user: "root",
        port: 22,
        role: "control-plane",
        dnsRole: "none",
        systemInfo: {
          publicIpv4: null,
          publicIpv4PeerHost: null,
          publicIpv4CheckedAt: null,
          publicIpv4Error: null,
          cpuCores: null,
          memoryMiB: null,
          diskUsedGiB: null,
          diskTotalGiB: null,
          checkedAt: null,
          error: null,
        },
        createdAt: "created",
        updatedAt: "updated",
      }]);
      const migrated = new Database(path);
      try {
        expect(migrated.query<{ name: string }, []>("PRAGMA table_info(nodes)").all().map(({ name }) => name))
          .not.toContain("name");
      } finally {
        migrated.close();
      }
    } finally {
      inventory.close();
    }
  });

  test("atomically makes the previous control plane a worker", async () => {
    const inventory = await createTestInventory();
    try {
      inventory.addNode({
        host: "node-1.example.com",
        user: "admin",
        port: 22,
        role: "control-plane",
      });
      inventory.addNode({
        host: "node-2.example.com",
        user: "admin",
        port: 22,
        role: "worker",
      });

      expect(() => inventory.setNodeRole("node-2.example.com", "control-plane")).toThrow(
        "Rebaixe-o explicitamente",
      );
      inventory.assignControlPlane("node-2.example.com");
      expect(inventory.listNodes().find((node) => node.host === "node-1.example.com")?.role).toBe("worker");
      expect(inventory.listNodes().find((node) => node.host === "node-2.example.com")?.role).toBe("control-plane");
    } finally {
      inventory.close();
    }
  });

  test("keeps zone review state across reimports and resets it when the file changes", async () => {
    const inventory = await createTestInventory();
    try {
      inventory.saveDnsZoneFiles([
        { zone: "hoda5.com", contents: zoneContents("hoda5.com") },
        { zone: "teintinu.com", contents: zoneContents("teintinu.com") },
      ], "2026-11-01T18:00:00.000Z");
      inventory.reviewDnsZoneFile("hoda5.com", "2026-11-01T18:10:00.000Z");
      expect(inventory.getDnsZoneFile("hoda5.com")?.reviewedAt).toBe("2026-11-01T18:10:00.000Z");

      // Reimporting the same contents keeps the review; a changed serial clears it.
      inventory.saveDnsZoneFiles([
        { zone: "hoda5.com", contents: zoneContents("hoda5.com") },
        { zone: "teintinu.com", contents: zoneContents("teintinu.com") },
      ], "2026-11-01T18:20:00.000Z");
      expect(inventory.getDnsZoneFile("hoda5.com")?.reviewedAt).toBe("2026-11-01T18:10:00.000Z");

      inventory.saveDnsZoneFiles([
        {
          zone: "hoda5.com",
          contents: zoneContents("hoda5.com").replace("2026110101", "2026110102"),
        },
      ], "2026-11-01T18:30:00.000Z");
      expect(inventory.getDnsZoneFile("hoda5.com")?.reviewedAt).toBeNull();
      expect(inventory.getDnsZoneFile("hoda5.com")?.summary.soa.serial).toBe(2026110102);
      expect(() => inventory.reviewDnsZoneFile("teintinu.com", "2026-11-01T18:40:00.000Z")).not.toThrow();
    } finally {
      inventory.close();
    }
  });

  test("editing records keeps the review state and updates the stored summary", async () => {
    const inventory = await createTestInventory();
    try {
      inventory.saveDnsZoneFiles([
        { zone: "teintinu.com", contents: zoneContents("teintinu.com") },
      ], "2026-11-01T18:00:00.000Z");
      inventory.reviewDnsZoneFile("teintinu.com", "2026-11-01T18:10:00.000Z");
      const contents = `${zoneContents("teintinu.com")}net IN A 203.0.113.50\n`;
      const updated = inventory.saveDnsZoneContents("teintinu.com", contents, "2026-11-01T18:20:00.000Z");
      expect(updated.summary.netRecord).toMatchObject({ data: "203.0.113.50" });
      expect(updated.reviewedAt).toBe("2026-11-01T18:10:00.000Z");
    } finally {
      inventory.close();
    }
  });

  test("invalidates firewall evidence when the observed IPv4 changes or the node is removed", async () => {
    const inventory = await createTestInventory();
    try {
      const ns1 = inventory.addNode({ host: "ns1.example.com", user: "root", port: 22, role: "control-plane" });
      const ns2 = inventory.addNode({ host: "ns2.example.com", user: "root", port: 22, role: "worker" });
      inventory.setDnsRole(ns1.host, "ns1");
      inventory.setDnsRole(ns2.host, "ns2");
      inventory.saveDnsFirewallCheck({
        sourceHost: ns1.host,
        targetHost: ns2.host,
        targetAddress: "203.0.113.12",
        udp53: true,
        tcp53: true,
        validated: true,
        checkedAt: "2026-11-01T18:00:00.000Z",
      });
      expect(inventory.listDnsFirewallChecks()).toHaveLength(1);

      // Same address keeps evidence; a new address invalidates it.
      inventory.updateNodePublicIpv4(ns2.host, "203.0.113.12", ns1.host, "2026-11-01T18:05:00.000Z");
      expect(inventory.listDnsFirewallChecks()).toHaveLength(1);
      inventory.updateNodePublicIpv4(ns2.host, "198.51.100.12", ns1.host, "2026-11-01T18:10:00.000Z");
      expect(inventory.listDnsFirewallChecks()).toHaveLength(0);

      inventory.saveDnsFirewallCheck({
        sourceHost: ns1.host,
        targetHost: ns2.host,
        targetAddress: "198.51.100.12",
        udp53: true,
        tcp53: true,
        validated: true,
        checkedAt: "2026-11-01T18:15:00.000Z",
      });
      inventory.removeNode(ns2.host);
      expect(inventory.listDnsFirewallChecks()).toHaveLength(0);
    } finally {
      inventory.close();
    }
  });

  test("persists DNS service status and delegation evidence", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kube-node-manager-dns-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "inventory.sqlite");
    const first = createInventory(path);
    first.addNode({ host: "ns1.example.com", user: "root", port: 22, role: "control-plane" });
    first.setDnsRole("ns1.example.com", "ns1");
    first.saveDnsServiceStatus({
      host: "ns1.example.com",
      role: "ns1",
      status: "prepared",
      bindVersion: "BIND 9.18.24",
      zones: ["hoda5.com", "teintinu.com"],
      dnssec: { signed: true, keys: [{ zone: "hoda5.com", type: "KSK", state: "published" }] },
      dsRecords: [{ zone: "hoda5.com", keyTag: 4242, algorithm: 13, digestType: 2, digest: "C".repeat(64) }],
      message: "primário preparado",
      verifiedAt: "2026-11-01T18:00:00.000Z",
    });
    first.saveDnsDelegation({
      zone: "hoda5.com",
      nameservers: ["ns1.hoda5.com", "ns2.hoda5.com"],
      ds: [{ zone: "hoda5.com", keyTag: 4242, algorithm: 13, digestType: 2, digest: "C".repeat(64) }],
      confirmedAt: "2026-11-01T18:10:00.000Z",
      lastCheckedAt: "2026-11-01T18:20:00.000Z",
      lastCheckValidated: true,
      lastCheckDetail: "delegação validada",
    });
    first.saveTsigSecret("dns-transfer", "c2VncmVkbw==", "2026-11-01T18:00:00.000Z");
    first.close();

    const second = createInventory(path);
    try {
      expect(second.getDnsServiceStatus("ns1.example.com")).toMatchObject({
        status: "prepared",
        zones: ["hoda5.com", "teintinu.com"],
        dsRecords: [expect.objectContaining({ keyTag: 4242 })],
      });
      expect(second.getDnsDelegation("hoda5.com")).toMatchObject({
        lastCheckValidated: true,
        nameservers: ["ns1.hoda5.com", "ns2.hoda5.com"],
      });
      expect(second.getTsigSecret("dns-transfer")).toBe("c2VncmVkbw==");
      // Changing the NS flag clears the stale service status for that host.
      second.setDnsRole("ns1.example.com", "none");
      expect(second.getDnsServiceStatus("ns1.example.com")).toBeNull();
    } finally {
      second.close();
    }
  });
});

describe("readiness do inventário", () => {
  test("ping responde com o banco aberto e falha depois de fechar", async () => {
    const inventory = await createTestInventory();
    expect(() => inventory.ping()).not.toThrow();
    inventory.close();
    expect(() => inventory.ping()).toThrow();
  });
});

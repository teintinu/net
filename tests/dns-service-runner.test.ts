import { describe, expect, test } from "bun:test";
import { convergeDnsServices, readDnsServiceOperations } from "../src/dns-service-runner.ts";
import { ensureBaseZones } from "../src/dns-bootstrap.ts";
import { DnsServiceError, type DnsServiceCheck, type DnsServiceStatus } from "../src/dns-service.ts";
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
  };
}

function inventoryWithNameservers() {
  const inventory = createMockInventory();
  inventory.nodes.set("cp.example.com", node("cp.example.com", "control-plane", "none", "203.0.113.9"));
  inventory.nodes.set("ns1.example.com", node("ns1.example.com", "worker", "ns1", "203.0.113.11"));
  inventory.nodes.set("ns2.example.com", node("ns2.example.com", "worker", "ns2", "203.0.113.12"));
  return inventory;
}

function checkResult(host: string, role: "ns1" | "ns2", overrides: Partial<DnsServiceCheck> = {}): DnsServiceCheck {
  return {
    host,
    role,
    installed: false,
    bindVersion: null,
    serviceActive: false,
    managedConfig: false,
    zonesAnswered: [],
    secondaryConfirmed: false,
    dnssecSigned: false,
    dsRecords: [],
    checkedAt: now().toISOString(),
    ...overrides,
  };
}

const preparedCheck = (host: string, role: "ns1" | "ns2"): DnsServiceCheck => checkResult(host, role, {
  installed: true,
  bindVersion: "BIND 9.20.24",
  serviceActive: true,
  managedConfig: true,
  zonesAnswered: ["hoda5.com", "teintinu.com"],
  secondaryConfirmed: role === "ns2",
  dnssecSigned: role === "ns1",
  dsRecords: role === "ns1"
    ? [{ zone: "hoda5.com", keyTag: 42, algorithm: 13, digestType: 2, digest: "A".repeat(64) }]
    : [],
});

const preparedStatus = (host: string, role: "ns1" | "ns2"): DnsServiceStatus => ({
  host,
  role,
  status: "prepared",
  bindVersion: "BIND 9.20.24",
  zones: ["hoda5.com", "teintinu.com"],
  dnssec: { signed: role === "ns1", keys: [] },
  dsRecords: [],
  message: "preparado",
  verifiedAt: now().toISOString(),
  updatedAt: now().toISOString(),
});

describe("ensureBaseZones", () => {
  test("creates both zones from the observed nameserver addresses", async () => {
    const inventory = inventoryWithNameservers();
    const result = await ensureBaseZones(inventory, { now: now } as never);

    expect(result.created).toBe(true);
    const zones = inventory.listDnsZoneFiles();
    expect(zones).toHaveLength(2);
    expect(zones.every((zone) => zone.reviewedAt !== null)).toBe(true);
    expect(zones.find((zone) => zone.zone === "hoda5.com")?.summary.nameserverAddresses).toEqual({
      "ns1.hoda5.com": ["203.0.113.11"],
      "ns2.hoda5.com": ["203.0.113.12"],
    });
  });

  test("is a no-op when both zones already exist", async () => {
    const inventory = inventoryWithNameservers();
    await ensureBaseZones(inventory);
    const result = await ensureBaseZones(inventory);
    expect(result.created).toBe(false);
  });

  test("refuses to create zones without nameserver roles", async () => {
    const inventory = createMockInventory();
    await expect(ensureBaseZones(inventory)).rejects.toThrow("ns1 e ns2");
  });
});

describe("convergeDnsServices", () => {
  test("verifies automatically and installs only when the server needs it", async () => {
    const inventory = inventoryWithNameservers();
    const installed: string[] = [];
    const operations = await convergeDnsServices(inventory, {
      now,
      ensureZones: async (target) => ensureBaseZones(target),
      check: async (target, role) => role === "ns1" && installed.length === 0
        ? checkResult(target.host, role)
        : preparedCheck(target.host, role),
      prepare: async (target, _context, onProgress) => {
        installed.push(target.host);
        onProgress?.({ stepId: "dns-packages", state: "completed", phase: "dns-packages", message: "instalado" });
        onProgress?.({ stepId: "dns-verify", state: "completed", phase: "dns-verify", message: "validado" });
        return { status: preparedStatus(target.host, target.dnsRole as "ns1" | "ns2"), message: "pronto" };
      },
    });

    expect(installed).toEqual(["ns1.example.com"]);
    expect(operations.find((operation) => operation.role === "ns1")).toMatchObject({ state: "prepared" });
    expect(operations.find((operation) => operation.role === "ns2")).toMatchObject({ state: "prepared" });
    expect(readDnsServiceOperations(inventory)).toHaveLength(2);
    expect(inventory.getDnsServiceStatus("ns1.example.com")?.status).toBe("prepared");
  });

  test("treats a timeout as transient once the remote inspection shows the service is ready", async () => {
    const inventory = inventoryWithNameservers();
    let checks = 0;
    const operations = await convergeDnsServices(inventory, {
      now,
      ensureZones: async (target) => ensureBaseZones(target),
      check: async (target, role) => {
        checks += 1;
        // Primeira inspeção: não instalado. Depois do "falha" por timeout, a instalação
        // já terminou no servidor e a inspeção confirma isso (caso real do usuário).
        return checks <= 1 ? checkResult(target.host, role) : preparedCheck(target.host, role);
      },
      prepare: async () => {
        throw new DnsServiceError(
          "DNS_STEP_TIMEOUT",
          "A etapa de assinatura DNSSEC excedeu o tempo de espera.",
          "A instalação é idempotente: o app verifica o estado real do servidor e repete automaticamente.",
          504,
        );
      },
    });

    const ns1 = operations.find((operation) => operation.role === "ns1")!;
    expect(ns1.state).toBe("prepared");
    expect(inventory.getDnsServiceStatus("ns1.example.com")?.status).toBe("prepared");
    expect(ns1.message).toContain("zonas respondendo");
  });

  test("records a failure with backoff and keeps retrying later", async () => {
    const inventory = inventoryWithNameservers();
    const operations = await convergeDnsServices(inventory, {
      now,
      ensureZones: async (target) => ensureBaseZones(target),
      check: async (target, role) => checkResult(target.host, role),
      prepare: async () => {
        throw new Error("Permission denied (publickey).");
      },
    });

    const ns1 = operations.find((operation) => operation.role === "ns1")!;
    expect(ns1.state).toBe("failed");
    expect(ns1.attempts).toBe(1);
    expect(ns1.nextAttemptAt).not.toBeNull();
    expect(ns1.message).toContain("tenta de novo automaticamente");
    expect(inventory.getDnsServiceStatus("ns1.example.com")?.status).toBe("failed");

    // Dentro da janela de backoff nada é tentado novamente.
    const retried = await convergeDnsServices(inventory, {
      now: () => new Date(Date.parse("2026-11-01T12:00:30.000Z")),
      ensureZones: async (target) => ensureBaseZones(target),
      check: async (target, role) => checkResult(target.host, role),
      prepare: async () => {
        throw new Error("não deveria rodar dentro do backoff");
      },
    });
    expect(retried.find((operation) => operation.role === "ns1")?.attempts).toBe(1);
  });

  test("publishes progress steps while installing so the UI can follow without buttons", async () => {
    const inventory = inventoryWithNameservers();
    const seen: string[] = [];
    await convergeDnsServices(inventory, {
      now,
      ensureZones: async (target) => ensureBaseZones(target),
      check: async (target, role) => preparedCheck(target.host, role),
      prepare: async () => {
        throw new Error("não usado");
      },
    });
    const afterConverged = await convergeDnsServices(inventory, {
      now: () => new Date(Date.parse("2026-11-01T13:00:00.000Z")),
      ensureZones: async (target) => ensureBaseZones(target),
      check: async (target, role) => checkResult(target.host, role),
      prepare: async (target, _context, onProgress) => {
        onProgress?.({ stepId: "dns-config", state: "running", phase: "dns-config", message: "escrevendo" });
        seen.push(readDnsServiceOperations(inventory).find((operation) => operation.host === target.host)?.steps.at(-1)?.state ?? "missing");
        onProgress?.({ stepId: "dns-config", state: "completed", phase: "dns-config", message: "ok" });
        return { status: preparedStatus(target.host, target.dnsRole as "ns1" | "ns2"), message: "pronto" };
      },
    });

    expect(seen).toContain("running");
    expect(afterConverged.every((operation) => operation.state === "prepared")).toBe(true);
  });

  test("does nothing while the nameserver flags are missing", async () => {
    const inventory = createMockInventory();
    inventory.nodes.set("cp.example.com", node("cp.example.com", "control-plane", "none", "203.0.113.9"));
    const operations = await convergeDnsServices(inventory, {
      now,
      ensureZones: async () => ({ created: false, message: "" }),
      check: async () => {
        throw new Error("não deveria consultar");
      },
      prepare: async () => {
        throw new Error("não deveria preparar");
      },
    });
    expect(operations).toHaveLength(0);
  });
});

import { describe, expect, test } from "bun:test";
import type { Inventory } from "../src/inventory.ts";
import { createMockInventory } from "./mock-inventory.ts";
import {
  dnsFirewallCheckIntervalMs,
  startDnsFirewallScheduler,
} from "../src/dns-firewall-scheduler.ts";
import type { ManagedNode } from "../src/node.ts";

const nodes: ManagedNode[] = [
  {
    host: "ns1.example.com",
    user: "root",
    port: 22,
    role: "control-plane",
    dnsRole: "ns1",
    createdAt: "",
    updatedAt: "",
  },
  {
    host: "ns2.example.com",
    user: "root",
    port: 22,
    role: "worker",
    dnsRole: "ns2",
    createdAt: "",
    updatedAt: "",
  },
];

function makeInventory(): {
  inventory: Inventory;
  savedChecks: ReturnType<Inventory["listDnsFirewallChecks"]>;
} {
  const inventory = createMockInventory();
  for (const node of nodes) inventory.nodes.set(node.host, node);
  const savedChecks: ReturnType<Inventory["listDnsFirewallChecks"]> = [];
  const saveCheck = inventory.saveDnsFirewallCheck.bind(inventory);
  inventory.saveDnsFirewallCheck = (check) => {
    savedChecks.push(check);
    saveCheck(check);
  };
  return { inventory, savedChecks };
}

describe("startDnsFirewallScheduler", () => {
  test("runs both NS directions at startup and skips checks still within the 20-minute interval", async () => {
    const { inventory, savedChecks } = makeInventory();
    const calls: string[] = [];
    const scheduler = startDnsFirewallScheduler(inventory, {
      testDnsFirewall: async (source, target) => {
        calls.push(`${source.host}->${target.host}`);
        return {
          sourceHost: source.host,
          targetHost: target.host,
          targetAddress: "192.0.2.1",
          udp53: true,
          tcp53: true,
          validated: true,
          checkedAt: new Date().toISOString(),
        };
      },
    });

    await scheduler.runNow();
    await scheduler.runNow();
    scheduler.stop();

    expect(dnsFirewallCheckIntervalMs).toBe(20 * 60_000);
    expect(calls).toEqual([
      "ns2.example.com->ns1.example.com",
      "ns1.example.com->ns2.example.com",
    ]);
    expect(savedChecks).toHaveLength(2);
    expect(savedChecks.every((check) => check.validated)).toBe(true);
  });

  test("rejects a non-positive check interval", () => {
    const { inventory } = makeInventory();
    expect(() => startDnsFirewallScheduler(inventory, { intervalMs: 0 })).toThrow(
      "O intervalo automático do teste DNS deve ser um inteiro positivo.",
    );
  });
});

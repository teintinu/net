import { describe, expect, test } from "bun:test";
import { testDnsFirewallFromPeer } from "../src/firewall-check.ts";
import type { ManagedNode } from "../src/node.ts";

const source: ManagedNode = {
  host: "ns1.example.com",
  user: "root",
  port: 22,
  role: "control-plane",
  dnsRole: "ns1",
  createdAt: "",
  updatedAt: "",
};

const target: ManagedNode = {
  ...source,
  host: "ns2.example.com",
  role: "worker",
  dnsRole: "ns2",
};

describe("testDnsFirewallFromPeer", () => {
  test("validates authoritative UDP and TCP DNS responses from another node", async () => {
    let remoteCommand = "";
    const result = await testDnsFirewallFromPeer(source, target, {
      hasSshIdentity: async () => true,
      runRemote: async (from, command) => {
        expect(from).toEqual(source);
        remoteCommand = command;
        return "TARGET_ADDRESS=203.0.113.11\nUDP_53=passed\nTCP_53=passed";
      },
    });

    expect(remoteCommand).toContain("ns2.example.com");
    expect(remoteCommand).toContain("hoda5.com");
    expect(result).toMatchObject({
      sourceHost: source.host,
      targetHost: target.host,
      targetAddress: "203.0.113.11",
      udp53: true,
      tcp53: true,
      validated: true,
    });
    expect(Number.isNaN(Date.parse(result.checkedAt))).toBe(false);
  });

  test("preserves partial connectivity failures instead of reporting success", async () => {
    const result = await testDnsFirewallFromPeer(source, target, {
      hasSshIdentity: async () => true,
      runRemote: async () => "TARGET_ADDRESS=203.0.113.11\nUDP_53=passed\nTCP_53=failed",
    });

    expect(result).toMatchObject({ udp53: true, tcp53: false, validated: false });
  });

  test("requires two different nodes and an existing managed SSH identity", async () => {
    await expect(testDnsFirewallFromPeer(source, source, {
      hasSshIdentity: async () => true,
      runRemote: async () => "",
    })).rejects.toThrow("dois nós diferentes");

    await expect(testDnsFirewallFromPeer(source, target, {
      hasSshIdentity: async () => false,
      runRemote: async () => "",
    })).rejects.toThrow("chave SSH própria");
  });

  test("rejects malformed probe output", async () => {
    await expect(testDnsFirewallFromPeer(source, target, {
      hasSshIdentity: async () => true,
      runRemote: async () => "UDP_53=passed\nTCP_53=passed",
    })).rejects.toThrow("resultado válido");
  });
});

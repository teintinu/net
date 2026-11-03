import { describe, expect, test } from "bun:test";
import {
  DnsServiceError,
  assertDnsPreparationContext,
  checkDnsService,
  chooseDnsContext,
  generateTransferSecret,
  prepareAuthoritativeDns,
  probeDelegation,
  type DnsPreparationContext,
  type DnsPreparationProgress,
} from "../src/dns-service.ts";
import { parseDnsZone, type DnsZoneFile } from "../src/dns-zones.ts";
import type { ManagedNode } from "../src/node.ts";

const now = () => new Date("2026-11-01T12:00:00.000Z");

const node = (host: string, dnsRole: "ns1" | "ns2", publicIpv4: string, role: ManagedNode["role"] = "worker"): ManagedNode => ({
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
    memoryMiB: 4_096,
    diskUsedGiB: 10,
    diskTotalGiB: 40,
    checkedAt: now().toISOString(),
    error: null,
  },
  createdAt: "created",
  updatedAt: "updated",
});

const ns1 = node("ns1.example.com", "ns1", "203.0.113.11", "control-plane");
const ns2 = node("ns2.example.com", "ns2", "203.0.113.12");

const zoneContents = (zone: "hoda5.com" | "teintinu.com") => `$ORIGIN ${zone}.
$TTL 3600
@ IN SOA ns1.hoda5.com. hostmaster.hoda5.com. ( 2026110101 3600 900 1209600 300 )
@ IN NS ns1.hoda5.com.
@ IN NS ns2.hoda5.com.
@ IN A 203.0.113.10
ns1 IN A 203.0.113.11
ns2 IN A 203.0.113.12
${zone === "teintinu.com" ? "net IN A 203.0.113.50\n" : ""}`;

const zoneFile = (
  zone: "hoda5.com" | "teintinu.com",
  reviewed = true,
): DnsZoneFile => {
  const parsed = parseDnsZone(zone, zoneContents(zone));
  return {
    zone,
    contents: parsed.contents,
    importedAt: now().toISOString(),
    reviewedAt: reviewed ? now().toISOString() : null,
    summary: parsed.summary,
    warnings: parsed.warnings,
  };
};

const context = (overrides: Partial<DnsPreparationContext> = {}): DnsPreparationContext => ({
  role: "ns1",
  zoneFiles: [zoneFile("hoda5.com"), zoneFile("teintinu.com")],
  primaryNode: ns1,
  secondaryNode: ns2,
  primaryAddress: "203.0.113.11",
  secondaryAddress: "203.0.113.12",
  transferSecret: generateTransferSecret(),
  ...overrides,
});

const dnssecScriptOutput = `ZONE_SIGNED_hoda5.com=yes
ZONE_KEY_hoda5.com=K005+013+12345.key|published
hoda5.com. IN DS 12345 13 2 ${"A".repeat(64)}
ZONE_SIGNED_teintinu.com=yes
ZONE_KEY_teintinu.com=K006+013+23456.key|published
teintinu.com. IN DS 23456 13 2 ${"B".repeat(64)}
DNS_DNSSEC_DONE`;

const verifyScriptOutput = `ZONE_UDP_hoda5.com=yes
ZONE_TCP_hoda5.com=yes
ZONE_UDP_teintinu.com=yes
ZONE_TCP_teintinu.com=yes
DNS_PRIMARY_CONFIRMED
DNS_VERIFY_DONE`;

function runner(
  responder: (script: string) => string,
  scripts: string[] = [],
): (target: ManagedNode, script: string) => Promise<string> {
  return async (_target, script) => {
    scripts.push(script);
    return responder(script);
  };
}

const packageOutput = "BIND 9.18.24-Ubuntu";
const zoneLoadOutput = "ZONES_LOADED";
const checkOutput = "BIND_INSTALLED=no\nBIND_VERSION=\nSERVICE_ACTIVE=no\nMANAGED_CONFIG=no\nSECONDARY_CONFIRMED=no\nDNS_CHECK_DONE";

function dnsRunner(
  overrides: Partial<Record<"precheck" | "packages" | "config" | "zoneLoad" | "dnssec" | "verify", string>> = {},
  scripts: string[] = [],
) {
  return runner((script) => {
    if (script.includes("DNS_CHECK_DONE")) return overrides.precheck ?? checkOutput;
    if (script.includes("named.conf.options")) return overrides.config ?? "DNS_CONFIG_OK";
    if (script.includes("named -v")) return overrides.packages ?? packageOutput;
    if (script.includes("ZONES_LOADED")) return overrides.zoneLoad ?? zoneLoadOutput;
    if (script.includes("DNS_DNSSEC_DONE")) return overrides.dnssec ?? dnssecScriptOutput;
    return overrides.verify ?? verifyScriptOutput;
  }, scripts);
}

describe("DNS preparation guards", () => {
  test("refuses to install BIND9 before both zone files are imported", () => {
    expect(() => assertDnsPreparationContext(context({ zoneFiles: [zoneFile("hoda5.com")] })))
      .toThrow(DnsServiceError);
    try {
      assertDnsPreparationContext(context({ zoneFiles: [zoneFile("hoda5.com")] }));
    } catch (error) {
      expect((error as DnsServiceError).code).toBe("DNS_ZONE_NOT_IMPORTED");
    }
  });

  test("keeps the installation blocked while a zone was imported but not reviewed", () => {
    try {
      assertDnsPreparationContext(context({
        zoneFiles: [zoneFile("hoda5.com", false), zoneFile("teintinu.com")],
      }));
      throw new Error("expected failure");
    } catch (error) {
      expect((error as DnsServiceError).code).toBe("DNS_ZONE_NOT_REVIEWED");
      expect((error as DnsServiceError).message).toContain("hoda5.com");
    }
  });

  test("requires the two nameservers on different hosts with an observed public IPv4", () => {
    expect(() => assertDnsPreparationContext(context({ secondaryNode: ns1 })))
      .toThrow("NS1 e NS2 precisam ser VPS diferentes");
    try {
      assertDnsPreparationContext(context({ secondaryAddress: "" }));
      throw new Error("expected failure");
    } catch (error) {
      expect((error as DnsServiceError).code).toBe("DNS_PUBLIC_IPV4_REQUIRED");
    }
  });

  test("builds the primary/secondary context from inventory roles", () => {
    const built = chooseDnsContext(ns2, [ns1, ns2], [zoneFile("hoda5.com"), zoneFile("teintinu.com")], generateTransferSecret());
    expect(built.role).toBe("ns2");
    expect(built.primaryNode.host).toBe(ns1.host);
    expect(built.secondaryNode.host).toBe(ns2.host);
    expect(built.primaryAddress).toBe("203.0.113.11");
    expect(() => chooseDnsContext({ ...ns2, dnsRole: "none" }, [ns1, ns2], [], "")).toThrow(DnsServiceError);
  });
});

describe("checkDnsService", () => {
  test("parses a read-only inspection with zones, DNSSEC and DS", async () => {
    const check = await checkDnsService(ns1, "ns1", {
      now,
      runRemote: async () => `BIND_INSTALLED=yes
BIND_VERSION=BIND 9.18.39-Ubuntu
SERVICE_ACTIVE=yes
MANAGED_CONFIG=yes
ZONE_ANSWER_hoda5.com=yes
ZONE_SIGNED_hoda5.com=yes
ZONE_ANSWER_teintinu.com=yes
ZONE_SIGNED_teintinu.com=yes
hoda5.com. IN DS 178 13 2 ${"A".repeat(64)}
teintinu.com. IN DS 27731 13 2 ${"B".repeat(64)}
SECONDARY_CONFIRMED=no
DNS_CHECK_DONE`,
    });

    expect(check).toMatchObject({
      host: ns1.host,
      installed: true,
      bindVersion: "BIND 9.18.39",
      serviceActive: true,
      managedConfig: true,
      zonesAnswered: ["hoda5.com", "teintinu.com"],
      dnssecSigned: true,
    });
    expect(check.dsRecords).toHaveLength(2);
  });

  test("reports a server without BIND9 and refuses a mismatched role", async () => {
    const check = await checkDnsService(ns2, "ns2", {
      now,
      runRemote: async () => "BIND_INSTALLED=no\nBIND_VERSION=\nSERVICE_ACTIVE=no\nMANAGED_CONFIG=no\nSECONDARY_CONFIRMED=no\nDNS_CHECK_DONE",
    });
    expect(check).toMatchObject({ installed: false, zonesAnswered: [], dnssecSigned: false });
    await expect(checkDnsService(ns2, "ns1", { now, runRemote: async () => "" })).rejects.toThrow("NS1");
  });

  test("is read-only: the script never installs, writes or reloads", async () => {
    let captured = "";
    await checkDnsService(ns1, "ns1", {
      now,
      runRemote: async (_node, script) => {
        captured = script;
        return checkOutput;
      },
    });
    expect(captured).not.toMatch(/apt-get|systemctl (reload|restart|enable|start)|named-checkconf|install -d|cat >/);
  });
});

describe("prepareAuthoritativeDns", () => {
  test("configures the primary with DNSSEC and returns the DS records in order", async () => {
    const progress: DnsPreparationProgress[] = [];
    const scripts: string[] = [];
    const result = await prepareAuthoritativeDns(
      ns1,
      context(),
      (update) => progress.push(update),
      dnsRunner({}, scripts),
      { now },
    );

    expect(result.status).toMatchObject({
      host: ns1.host,
      role: "ns1",
      status: "prepared",
      bindVersion: "BIND 9.18.24",
      zones: ["hoda5.com", "teintinu.com"],
      dnssec: { signed: true },
    });
    expect(result.status.dsRecords).toEqual([
      { zone: "hoda5.com", keyTag: 12345, algorithm: 13, digestType: 2, digest: "A".repeat(64) },
      { zone: "teintinu.com", keyTag: 23456, algorithm: 13, digestType: 2, digest: "B".repeat(64) },
    ]);
    expect(progress.map(({ stepId, state }) => `${stepId}:${state}`)).toEqual([
      "zone-review:skipped",
      "dns-precheck:running",
      "dns-precheck:completed",
      "dns-packages:running",
      "dns-packages:completed",
      "dns-config:running",
      "dns-config:completed",
      "dns-zone-load:running",
      "dns-zone-load:completed",
      "dns-dnssec:running",
      "dns-dnssec:completed",
      "dns-verify:running",
      "dns-verify:completed",
    ]);

    // The primary writes both zones, disables recursion, restricts transfers and signs with dnssec-policy.
    const configScript = scripts.find((script) => script.includes("/etc/bind/named.conf.options"))!;
    expect(configScript).toContain('recursion no;');
    expect(configScript).toContain('allow-transfer { none; };');
    expect(configScript).toContain('allow-transfer { key "dns-transfer"; };');
    expect(configScript).toContain("dnssec-policy default;");
    expect(configScript).toContain('also-notify { 203.0.113.12; };');
    expect(configScript).toContain("named-checkconf");
    expect(configScript).toContain("ufw allow 53/tcp");
    expect(configScript).toContain("ufw allow 53/udp");
    expect(configScript).toContain("from 203.0.113.12 to any port 53");
    expect(configScript).toContain("DNS_FIREWALL_MANUAL");
    const secret = context().transferSecret;
    expect(configScript).not.toContain(secret);

    const loadScript = scripts.find((script) => script.includes("ZONES_LOADED"))!;
    expect(loadScript).toContain("named-checkzone");
    expect(loadScript).not.toContain("$INCLUDE");
  });

  test("configures the secondary with an authenticated transfer and no local signing", async () => {
    const scripts: string[] = [];
    const primaryContext = context();
    const result = await prepareAuthoritativeDns(
      ns2,
      { ...primaryContext, role: "ns2" },
      () => {},
      dnsRunner({}, scripts),
      { now },
    );

    expect(result.status).toMatchObject({ role: "ns2", status: "prepared", dsRecords: [] });
    expect(result.status.dnssec.signed).toBe(false);
    const configScript = scripts.find((script) => script.includes("named.conf.options"))!;
    expect(configScript).toContain("type secondary;");
    expect(configScript).toContain('primaries { 203.0.113.11 key "dns-transfer"; };');
    expect(configScript).not.toContain("dnssec-policy");
    const verifyScript = scripts.at(-1)!;
    expect(verifyScript).toContain("type: secondary");
  });

  test("skips the package step when the pre-check finds the same BIND already installed", async () => {
    const progress: DnsPreparationProgress[] = [];
    await prepareAuthoritativeDns(
      ns1,
      context(),
      (update) => progress.push(update),
      dnsRunner({
        precheck: `BIND_INSTALLED=yes
BIND_VERSION=BIND 9.18.24-Ubuntu
SERVICE_ACTIVE=yes
MANAGED_CONFIG=no
ZONE_ANSWER_hoda5.com=no
ZONE_SIGNED_hoda5.com=no
ZONE_ANSWER_teintinu.com=no
ZONE_SIGNED_teintinu.com=no
SECONDARY_CONFIRMED=no
DNS_CHECK_DONE`,
      }),
      { now },
    );
    expect(progress).toContainEqual(expect.objectContaining({
      stepId: "dns-precheck",
      state: "completed",
      message: expect.stringContaining("já instalado"),
    }));
    expect(progress).toContainEqual(expect.objectContaining({
      stepId: "dns-packages",
      state: "skipped",
      message: expect.stringContaining("nenhum pacote precisou ser alterado"),
    }));
  });

  test("reports unsupported BIND versions before writing any zone", async () => {
    await expect(prepareAuthoritativeDns(
      ns1,
      context(),
      () => {},
      dnsRunner({ packages: "BIND 9.11.3-Debian" }),
      { now },
    )).rejects.toThrow("antigo demais");
  });

  test("fails clearly when the DNSSEC signature is not ready yet", async () => {
    let failed: unknown;
    try {
      await prepareAuthoritativeDns(
        ns1,
        context(),
        () => {},
        dnsRunner({
          dnssec: "ZONE_SIGNED_hoda5.com=no\nZONE_SIGNED_teintinu.com=no\nDNS_DNSSEC_DONE",
        }),
        { now },
      );
    } catch (error) {
      failed = error;
    }
    expect(failed).toBeInstanceOf(DnsServiceError);
    expect((failed as DnsServiceError).code).toBe("DNS_DNSSEC_PENDING");
    expect((failed as DnsServiceError).recovery).toContain("rndc dnssec -status");
  });

  test("surfaces a configuration rejected by named-checkconf without loading zones", async () => {
    let failed: unknown;
    try {
      await prepareAuthoritativeDns(
        ns1,
        context(),
        () => {},
        dnsRunner({
          config: "DNS_CONFIG_PROBLEM\n/etc/bind/named.conf.local:13: unknown option 'dnssec-policy'",
        }),
        { now },
      );
    } catch (error) {
      failed = error;
    }
    expect(failed).toBeInstanceOf(DnsServiceError);
    expect((failed as DnsServiceError).code).toBe("DNS_CONFIG_REJECTED");
    expect((failed as DnsServiceError).message).toContain("unknown option");
  });

  test("reports a pending secondary transfer with actionable guidance", async () => {
    let failed: unknown;
    try {
      await prepareAuthoritativeDns(
        ns2,
        { ...context(), role: "ns2" },
        () => {},
        dnsRunner({
          zoneLoad: "ZONE_TRANSFER_PENDING_hoda5.com=yes\nZONE_TRANSFER_PENDING_teintinu.com=yes\nDNS_TRANSFER_PENDING",
        }),
        { now },
      );
    } catch (error) {
      failed = error;
    }
    expect(failed).toBeInstanceOf(DnsServiceError);
    expect((failed as DnsServiceError).code).toBe("DNS_TRANSFER_PENDING");
    expect((failed as DnsServiceError).recovery).toContain("TSIG");
  });

  test("does not report success when UDP/TCP verification fails", async () => {
    await expect(prepareAuthoritativeDns(
      ns1,
      context(),
      () => {},
      dnsRunner({
        verify: "ZONE_UDP_hoda5.com=yes\nZONE_TCP_hoda5.com=no\nZONE_UDP_teintinu.com=yes\nZONE_TCP_teintinu.com=yes\nDNS_VERIFY_DONE",
      }),
      { now },
    )).rejects.toThrow("UDP/53 e TCP/53");
  });

  test("maps remote failures to an actionable error without leaking the script", async () => {
    await expect(prepareAuthoritativeDns(
      ns1,
      context(),
      () => {},
      async () => {
        const error = new Error("Permission denied (publickey).");
        error.name = "RemoteCommandError";
        throw error;
      },
      { now },
    )).rejects.toThrow("Permission denied");
  });
});

describe("probeDelegation", () => {
  const probeOutput = `ZONE_NS_PUBLIC_hoda5.com=ns1.hoda5.com.;ns2.hoda5.com.
ZONE_NS_AUTH_hoda5.com=ns1.hoda5.com.;ns2.hoda5.com.
ZONE_DS_PUBLIC_hoda5.com=12345 13 2 ${"A".repeat(64)}
ZONE_SOA_SERIAL_hoda5.com=2026110101
ZONE_A_PUBLIC_hoda5.com=203.0.113.10
ZONE_NET_A_hoda5.com=none
ZONE_NS_PUBLIC_teintinu.com=ns1.hoda5.com.;ns2.hoda5.com.
ZONE_NS_AUTH_teintinu.com=ns1.hoda5.com.;ns2.hoda5.com.
ZONE_DS_PUBLIC_teintinu.com=23456 13 2 ${"B".repeat(64)}
ZONE_SOA_SERIAL_teintinu.com=2026110101
ZONE_A_PUBLIC_teintinu.com=203.0.113.10
ZONE_NET_A_teintinu.com=203.0.113.50`;

  test("validates NS and DS for both zones and reports the manager address", async () => {
    const [hoda5, teintinu] = await probeDelegation(ns1, {
      primaryAddress: "203.0.113.11",
      runRemote: async () => probeOutput,
    });

    expect(hoda5!).toMatchObject({
      zone: "hoda5.com",
      validated: true,
      soaSerial: "2026110101",
    });
    expect(hoda5!.publicDs[0]).toMatchObject({ keyTag: 12345, digestType: 2 });
    expect(teintinu!.detail).toContain("net.teintinu.com resolve publicamente");
    expect(teintinu!.validated).toBe(true);
  });

  test("keeps the delegation unvalidated when the public NS or DS are missing", async () => {
    const [hoda5] = await probeDelegation(ns2, {
      primaryAddress: "203.0.113.11",
      runRemote: async () => probeOutput.replace(
        "ZONE_NS_PUBLIC_hoda5.com=ns1.hoda5.com.;ns2.hoda5.com.",
        "ZONE_NS_PUBLIC_hoda5.com=ns9.example.net.",
      ).replace(`ZONE_DS_PUBLIC_hoda5.com=12345 13 2 ${"A".repeat(64)}`, "ZONE_DS_PUBLIC_hoda5.com=none"),
    });

    expect(hoda5!.validated).toBe(false);
    expect(hoda5!.detail).toContain("não aponta apenas para");
    expect(hoda5!.detail).toContain("Nenhum registro DS público");
  });

  test("recompõe o digest do DS que o dig divide em blocos", async () => {
    const digest = `${"A".repeat(56)}${"B".repeat(8)}`;
    const [hoda5] = await probeDelegation(ns1, {
      primaryAddress: "203.0.113.11",
      runRemote: async () => probeOutput.replace(
        `ZONE_DS_PUBLIC_hoda5.com=12345 13 2 ${"A".repeat(64)}`,
        `ZONE_DS_PUBLIC_hoda5.com=12345 13 2 ${"A".repeat(56)} ${"B".repeat(8)}`,
      ),
    });

    expect(hoda5!.publicDs[0]).toMatchObject({ keyTag: 12345, digestType: 2, digest });
  });

  test("requires an observed primary IPv4 and a valid resolver", async () => {
    await expect(probeDelegation(ns1, { primaryAddress: "" }))
      .rejects.toThrow("IPv4 público do NS1");
    await expect(probeDelegation(ns1, { primaryAddress: "203.0.113.11", resolver: "resolver.example.com" }))
      .rejects.toThrow("resolvedor");
  });
});

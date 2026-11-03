import { describe, expect, test } from "bun:test";
import {
  assessSystemDiscovery,
  discoverSystem,
  resolveNodeIpv4FromPeer,
  type SystemDiscovery,
} from "../src/discovery.ts";
import type { ManagedNode } from "../src/node.ts";

const node: ManagedNode = {
  host: "node.example.com",
  user: "admin",
  port: 2222,
  role: "control-plane",
  dnsRole: "none",
  createdAt: "",
  updatedAt: "",
};

const discoveryOutput = `OS_ID=debian
OS_VERSION=12
OS_NAME=Debian GNU/Linux 12 (bookworm)
KERNEL=6.1.0
ARCHITECTURE=x86_64
CPU_CORES=4
MEMORY_MIB=8192
ROOT_DISK_GIB=80
ROOT_DISK_USED_GIB=20
ROOT_DISK_TOTAL_GIB=100
INIT_SYSTEM=systemd
CURL_INSTALLED=yes
ADMIN_ACCESS=sudo
K3S_STATE=not-installed
INTERFACES=eth0|inet|192.0.2.10/24
ROUTES=default via 192.0.2.1 dev eth0
LISTENING_SOCKETS=0.0.0.0:22;0.0.0.0:53
UFW_INSTALLED=yes
UFW_ACTIVE=no
FIREWALLD_ACTIVE=no
APT_GET_AVAILABLE=yes
UFW_RELEVANT_RULES=53/tcp ALLOW IN Anywhere;53/udp ALLOW IN Anywhere;6443/tcp ALLOW IN Anywhere
WIREGUARD_INSTALLED=yes
WIREGUARD_QUERYABLE=yes
WIREGUARD_INTERFACES=wg0
WIREGUARD_PEERS=2
WIREGUARD_RECENT_HANDSHAKES=1`;

describe("discoverSystem", () => {
  test("returns validated operating system and resource details without changing the host", async () => {
    let remoteScript = "";
    const result = await discoverSystem(node, {
      hasSshIdentity: async () => true,
      runRemote: async (_node, script) => {
        remoteScript = script;
        return discoveryOutput;
      },
    });

    expect(result).toEqual({
      osId: "debian",
      osVersion: "12",
      osName: "Debian GNU/Linux 12 (bookworm)",
      kernel: "6.1.0",
      architecture: "x86_64",
      cpuCores: 4,
      memoryMiB: 8192,
      rootDiskGiB: 80,
      rootDiskUsedGiB: 20,
      rootDiskTotalGiB: 100,
      initSystem: "systemd",
      curlInstalled: true,
      adminAccess: "sudo",
      k3sState: "not-installed",
      interfaces: ["eth0|inet|192.0.2.10/24"],
      routes: ["default via 192.0.2.1 dev eth0"],
      listeningSockets: ["0.0.0.0:22", "0.0.0.0:53"],
      firewall: {
        ufwInstalled: true,
        ufwActive: false,
        firewalldActive: false,
        aptGetAvailable: true,
        relevantRules: [
          "53/tcp ALLOW IN Anywhere",
          "53/udp ALLOW IN Anywhere",
          "6443/tcp ALLOW IN Anywhere",
        ],
      },
      wireguard: {
        installed: true,
        queryable: true,
        interfaces: ["wg0"],
        peers: 2,
        peersWithRecentHandshake: 1,
      },
    });
    expect(remoteScript).toContain("uname -r");
    expect(remoteScript).toContain("df -Pk /");
    expect(remoteScript).toContain("ROOT_DISK_USED_GIB");
    expect(remoteScript).toContain("ROOT_DISK_TOTAL_GIB");
    expect(remoteScript).not.toContain("apt-get install");
    expect(remoteScript).not.toContain("ufw allow");
    expect(remoteScript).not.toContain("get.k3s.io");
  });

  test("requires the app's managed SSH identity", async () => {
    await expect(discoverSystem(node, {
      hasSshIdentity: async () => false,
      runRemote: async () => discoveryOutput,
    })).rejects.toThrow("A chave SSH própria do app ainda não foi gerada.");
  });

  test("rejects malformed or incomplete remote results", async () => {
    await expect(discoverSystem(node, {
      hasSshIdentity: async () => true,
      runRemote: async () => discoveryOutput.replace("CPU_CORES=4", "CPU_CORES=unknown"),
    })).rejects.toMatchObject({
      name: "SystemDiscoveryError",
      message: expect.stringContaining("CPU_CORES"),
    });
  });

  test("resolves the target node IPv4 from a peer and rejects ambiguous results", async () => {
    let remoteNode: ManagedNode | undefined;
    let remoteScript = "";
    const peer: ManagedNode = { ...node, host: "peer.example.com", role: "worker" };
    const ipv4 = await resolveNodeIpv4FromPeer(node, peer, {
      hasSshIdentity: async () => true,
      runRemote: async (target, script) => {
        remoteNode = target;
        remoteScript = script;
        return "1.1.1.1\n1.1.1.1\n";
      },
    });

    expect(ipv4).toBe("1.1.1.1");
    expect(remoteNode).toEqual(peer);
    expect(remoteScript).toContain("getent ahostsv4 'node.example.com'");

    await expect(resolveNodeIpv4FromPeer(node, peer, {
      hasSshIdentity: async () => true,
      runRemote: async () => "1.1.1.1\n8.8.8.8\n",
    })).rejects.toThrow("encontrou mais de um IPv4");
    await expect(resolveNodeIpv4FromPeer(node, peer, {
      hasSshIdentity: async () => true,
      runRemote: async () => "10.0.0.20\n",
    })).rejects.toThrow("não conseguiu resolver um IPv4 público");
  });

  describe("assessSystemDiscovery", () => {
    const baseline: SystemDiscovery = {
      osId: "debian",
      osVersion: "12",
      osName: "Debian GNU/Linux 12",
      kernel: "6.1.0",
      architecture: "x86_64",
      cpuCores: 4,
      memoryMiB: 8192,
      rootDiskGiB: 80,
      rootDiskUsedGiB: 20,
      rootDiskTotalGiB: 100,
      initSystem: "systemd",
      curlInstalled: true,
      adminAccess: "root",
      k3sState: "not-installed",
      interfaces: ["eth0|inet|192.0.2.10/24"],
      routes: ["default via 192.0.2.1 dev eth0"],
      listeningSockets: ["0.0.0.0:22"],
      firewall: {
        ufwInstalled: true,
        ufwActive: true,
        firewalldActive: false,
        aptGetAvailable: true,
        relevantRules: [],
      },
      wireguard: {
        installed: true,
        queryable: true,
        interfaces: ["wg0"],
        peers: 2,
        peersWithRecentHandshake: 1,
      },
    };

    test("reports a passed preflight when requirements are met and no risks are detected", () => {
      const result = assessSystemDiscovery(baseline, "control-plane");

      expect(result.ready).toBe(true);
      expect(result.findings).toContainEqual({
        severity: "info",
        code: "PREFLIGHT_PASSED",
        message: "Pré-requisitos observados passaram nas verificações implementadas.",
      });
    });

    test("blocks unsupported system requirements and K3s role mismatches", () => {
      const result = assessSystemDiscovery({
        ...baseline,
        initSystem: "other",
        architecture: "i686",
        curlInstalled: false,
        adminAccess: "none",
        k3sState: "agent-active",
        firewall: { ...baseline.firewall, firewalldActive: true },
      }, "control-plane");

      expect(result.ready).toBe(false);
      expect(result.findings.map(({ code }) => code)).toEqual(expect.arrayContaining([
        "SYSTEMD_REQUIRED",
        "UNSUPPORTED_ARCHITECTURE",
        "CURL_REQUIRED",
        "ADMIN_ACCESS_REQUIRED",
        "FIREWALLD_ACTIVE",
        "K3S_ROLE_MISMATCH",
      ]));
    });

    test("warns about resource constraints and unsupported firewall installation", () => {
      const result = assessSystemDiscovery({
        ...baseline,
        cpuCores: 1,
        memoryMiB: 1024,
        rootDiskGiB: 8,
        rootDiskUsedGiB: 12,
        rootDiskTotalGiB: 20,
        firewall: {
          ufwInstalled: false,
          ufwActive: false,
          firewalldActive: false,
          aptGetAvailable: false,
          relevantRules: [],
        },
      }, "control-plane");

      expect(result.ready).toBe(false);
      expect(result.findings.map(({ code }) => code)).toEqual(expect.arrayContaining([
        "UFW_INSTALL_UNAVAILABLE",
        "LOW_CONTROL_PLANE_MEMORY",
        "LOW_CPU_RESOURCES",
        "LOW_ROOT_DISK",
      ]));
    });

    test("reports a stopped K3s service as recoverable and does not check control plane memory for a worker", () => {
      const result = assessSystemDiscovery({
        ...baseline,
        memoryMiB: 1024,
        k3sState: "stopped",
      }, "worker");

      expect(result.ready).toBe(true);
      expect(result.findings).toContainEqual({
        severity: "warning",
        code: "K3S_SERVICE_STOPPED",
        message: "O serviço K3s está parado. Preparar nó tentará retomar o serviço correspondente sem reinstalar; se não for possível, apresentará o estado validado.",
      });
      expect(result.findings.map(({ code }) => code)).not.toContain("LOW_CONTROL_PLANE_MEMORY");
    });

    test("warns when the Kubernetes API listens on every interface", () => {
      const result = assessSystemDiscovery({
        ...baseline,
        k3sState: "server-active",
        listeningSockets: ["*:6443", "0.0.0.0:22"],
      }, "control-plane");

      expect(result.ready).toBe(true);
      expect(result.findings).toContainEqual({
        severity: "warning",
        code: "K3S_API_WILDCARD_LISTENER",
        message: "A API K3s escuta em todas as interfaces; confirme que firewall e VPN restringem o acesso. O bind não confirma, sozinho, exposição pública.",
      });
    });

    test("warns when WireGuard has no active interface or recent peer handshake", () => {
      const noInterface = assessSystemDiscovery({
        ...baseline,
        wireguard: {
          installed: true,
          queryable: true,
          interfaces: [],
          peers: 0,
          peersWithRecentHandshake: 0,
        },
      }, "control-plane");
      expect(noInterface.findings.map(({ code }) => code)).toContain("WIREGUARD_NOT_CONNECTED");

      const noHandshake = assessSystemDiscovery({
        ...baseline,
        wireguard: {
          installed: true,
          queryable: true,
          interfaces: ["wg0"],
          peers: 2,
          peersWithRecentHandshake: 0,
        },
      }, "control-plane");
      expect(noHandshake.findings.map(({ code }) => code)).toContain("WIREGUARD_NO_RECENT_HANDSHAKE");
    });

    test("warns when active UFW allows the Kubernetes API from anywhere", () => {
      const result = assessSystemDiscovery({
        ...baseline,
        firewall: {
          ...baseline.firewall,
          ufwActive: true,
          relevantRules: ["6443/tcp ALLOW IN Anywhere", "6443/tcp ALLOW IN Anywhere (v6)"],
        },
      }, "control-plane");

      expect(result.findings.map(({ code }) => code)).toContain("UFW_API_ALLOWED_FROM_ANYWHERE");
    });
  });

  test("preserves remote SSH failures for the API error mapper", async () => {
    await expect(discoverSystem(node, {
      hasSshIdentity: async () => true,
      runRemote: async () => {
        throw new Error("Permission denied (publickey).");
      },
    })).rejects.toThrow("Permission denied");
  });
});

import { spawn } from "node:child_process";
import type { ManagedNode } from "./node.ts";
import {
  hasManagedSshPrivateKey,
  knownHostsPath,
  sshIdentityArguments,
} from "./ssh.ts";
import { explainSshStatus } from "./errors.ts";

export interface NodeStatus {
  ssh: {
    state: "online" | "not-configured" | "offline";
    detail?: string;
  };
  kubernetes: KubernetesNodeStatus;
}

export type KubernetesNodeStatus =
  | "Ready"
  | "Não Ready"
  | "Não ingressado"
  | "Não instalado"
  | "desconhecido";

interface ClusterProbe {
  installed: boolean;
  nodes: Map<string, boolean>;
}

const sshTimeoutMs = 7_000;

export async function checkNodesStatus(
  nodes: ManagedNode[],
  probeSsh: (node: ManagedNode) => Promise<NodeStatus["ssh"]> = checkSsh,
  probeCluster: (node: ManagedNode) => Promise<ClusterProbe | null> = checkKubernetesCluster,
): Promise<Map<string, NodeStatus>> {
  const sshStatuses = new Map(
    await Promise.all(
    nodes.map(async (node) => {
      const ssh = await probeSsh(node);
      return [node.host, ssh] as const;
    }),
    ),
  );
  const controlPlane = nodes.find((node) => node.role === "control-plane");
  let cluster: ClusterProbe | null = null;
  if (controlPlane && sshStatuses.get(controlPlane.host)?.state === "online") {
    cluster = await probeCluster(controlPlane);
  }

  return new Map(nodes.map((node) => {
    const ssh = sshStatuses.get(node.host) ?? {
      state: "offline" as const,
      detail: "status SSH indisponível",
    };
    const kubernetes = !cluster
      ? "desconhecido"
      : !cluster.installed
        ? "Não instalado"
        : cluster.nodes.has(node.host)
          ? cluster.nodes.get(node.host) ? "Ready" : "Não Ready"
          : "Não ingressado";
    return [node.host, { ssh, kubernetes }] as const;
  }));
}

async function checkKubernetesCluster(controlPlane: ManagedNode): Promise<ClusterProbe | null> {
  return new Promise((resolve) => {
    const destination = `${controlPlane.user}@${controlPlane.host}`;
    const command = `if [ ! -x /usr/local/bin/k3s ]; then echo K3S_NOT_INSTALLED; elif [ "$(id -u)" -eq 0 ]; then /usr/local/bin/k3s kubectl get nodes -o json; else sudo -n /usr/local/bin/k3s kubectl get nodes -o json; fi`;
    const process = spawn(
      "ssh",
      [
        "-o", "BatchMode=yes",
        "-o", "StrictHostKeyChecking=yes",
        "-o", `UserKnownHostsFile=${knownHostsPath}`,
        "-o", "GlobalKnownHostsFile=/dev/null",
        ...sshIdentityArguments(),
        "-o", "ConnectTimeout=5",
        "-p", String(controlPlane.port),
        destination,
        command,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    let stdout = "";
    let settled = false;
    const finish = (result: ClusterProbe | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(result);
    };
    const timeout = setTimeout(() => {
      process.kill("SIGTERM");
      finish(null);
    }, sshTimeoutMs);

    process.stdout.setEncoding("utf8");
    process.stdout.on("data", (chunk: string) => {
      stdout = `${stdout}${chunk}`.slice(-128_000);
    });
    process.once("error", () => finish(null));
    process.once("close", (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      if (stdout.trim() === "K3S_NOT_INSTALLED") {
        finish({ installed: false, nodes: new Map() });
        return;
      }
      try {
        const parsed: unknown = JSON.parse(stdout);
        finish(parseClusterNodes(parsed));
      } catch {
        finish(null);
      }
    });
  });
}

function parseClusterNodes(value: unknown): ClusterProbe | null {
  if (typeof value !== "object" || value === null || !("items" in value) || !Array.isArray(value.items)) {
    return null;
  }
  const nodes = new Map<string, boolean>();
  for (const item of value.items as unknown[]) {
    if (typeof item !== "object" || item === null || !("metadata" in item) || !("status" in item)) {
      continue;
    }
    const metadata = item.metadata;
    const status = item.status;
    if (
      typeof metadata !== "object" ||
      metadata === null ||
      !("name" in metadata) ||
      typeof metadata.name !== "string" ||
      typeof status !== "object" ||
      status === null ||
      !("conditions" in status) ||
      !Array.isArray(status.conditions)
    ) {
      continue;
    }
    const ready = status.conditions.some(
      (condition: unknown) =>
        typeof condition === "object" &&
        condition !== null &&
        "type" in condition &&
        condition.type === "Ready" &&
        "status" in condition &&
        condition.status === "True",
    );
    nodes.set(metadata.name, ready);
  }
  return { installed: true, nodes };
}

async function checkSsh(
  node: ManagedNode,
): Promise<NodeStatus["ssh"]> {
  if (!await hasManagedSshPrivateKey()) {
    return {
      state: "not-configured",
      detail: explainSshStatus("SSH_IDENTITY_NOT_GENERATED"),
    };
  }

  return new Promise((resolve) => {
    let stderr = "";
    let settled = false;
    const finish = (status: NodeStatus["ssh"]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(status);
    };

    const destination = `${node.user}@${node.host}`;
    const process = spawn(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        `UserKnownHostsFile=${knownHostsPath}`,
        "-o",
        "GlobalKnownHostsFile=/dev/null",
        ...sshIdentityArguments(),
        "-o",
        "ConnectTimeout=5",
        "-o",
        "ServerAliveInterval=2",
        "-o",
        "ServerAliveCountMax=1",
        "-p",
        String(node.port),
        destination,
        "true",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    const timeout = setTimeout(() => {
      process.kill("SIGTERM");
      finish({ state: "offline", detail: "timeout aguardando SSH" });
    }, sshTimeoutMs);

    process.stderr.setEncoding("utf8");
    process.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-1_000);
    });
    process.once("error", (error) => {
      finish({ state: "offline", detail: explainSshStatus(error.message) });
    });
    process.once("close", (code) => {
      if (code === 0) {
        finish({ state: "online" });
        return;
      }
      const detail = stderr.trim().split("\n")[0]?.slice(0, 180);
      if (/permission denied|authentication failed|no supported authentication methods|host key verification failed/i.test(detail ?? "")) {
        finish({
          state: "not-configured",
          detail: explainSshStatus(detail || "SSH_AUTHENTICATION_FAILED"),
        });
        return;
      }
      finish({
        state: "offline",
        detail: explainSshStatus(detail || `SSH terminou com código ${String(code)}`),
      });
    });
  });
}

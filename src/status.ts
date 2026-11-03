import { spawn } from "node:child_process";
import type { ManagedNode } from "./node.ts";
import {
  hasManagedSshPrivateKey,
  knownHostsPath,
  sshIdentityArguments,
  sshMultiplexingArguments,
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
  diagnosePeer: (source: ManagedNode, target: ManagedNode) => Promise<{ reachable: boolean } | null> = probePortFromPeer,
): Promise<Map<string, NodeStatus>> {
  const sshStatuses = new Map(
    await Promise.all(
      nodes.map(async (node) => {
        const ssh = await probeSsh(node);
        return [node.host, ssh] as const;
      }),
    ),
  );

  // Falha de conexão: descobre automaticamente se outro nó alcança a porta 22 do alvo.
  // O resultado entra no detalhe exibido no app, sem exigir diagnóstico manual.
  // Só diagnostica host inalcançável (não "não configurado", que é falha de chave).
  const failed = nodes.filter((node) => sshStatuses.get(node.host)?.state === "offline");
  const reachablePeer = nodes.find((node) => sshStatuses.get(node.host)?.state === "online");
  if (failed.length > 0 && reachablePeer) {
    await Promise.all(failed.map(async (node) => {
      const current = sshStatuses.get(node.host)!;
      const probe = await diagnosePeer(reachablePeer, node).catch(() => null);
      if (!probe) return;
      sshStatuses.set(node.host, {
        ...current,
        detail: `${current.detail ?? "conexão não completou"} · Porta ${node.port} vista de ${reachablePeer.host}: ${probe.reachable ? "acessível" : "sem resposta"}.`,
      });
    }));
  }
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

const portProbeCache = new Map<string, { at: number; reachable: boolean }>();

async function probePortFromPeer(
  source: ManagedNode,
  target: ManagedNode,
): Promise<{ reachable: boolean } | null> {
  const key = `${source.host}->${target.host}:${target.port}`;
  const cached = portProbeCache.get(key);
  if (cached && Date.now() - cached.at < 60_000) return { reachable: cached.reachable };
  const script = `timeout 5 sh -c "exec 3<>/dev/tcp/${target.host}/${target.port}" 2>/dev/null && echo PORT_OPEN || echo PORT_CLOSED`;
  const output = await new Promise<string | null>((resolve) => {
    const child = spawn(
      "ssh",
      [
        "-o", "BatchMode=yes",
        "-o", "StrictHostKeyChecking=yes",
        "-o", `UserKnownHostsFile=${knownHostsPath}`,
        "-o", "GlobalKnownHostsFile=/dev/null",
        ...sshIdentityArguments(),
        ...sshMultiplexingArguments(),
        "-o", "ConnectTimeout=5",
        "-p", String(source.port),
        `${source.user}@${source.host}`,
        script,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    let stdout = "";
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      resolve(null);
    }, 12_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout = `${stdout}${chunk}`.slice(-200);
    });
    child.once("error", () => {
      clearTimeout(timeout);
      resolve(null);
    });
    child.once("close", () => {
      clearTimeout(timeout);
      resolve(stdout);
    });
  });
  if (output === null) return null;
  const reachable = output.includes("PORT_OPEN");
  portProbeCache.set(key, { at: Date.now(), reachable });
  return { reachable };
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
        ...sshMultiplexingArguments(),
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
        ...sshMultiplexingArguments(),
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

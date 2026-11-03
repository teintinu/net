import { describe, expect, test } from "bun:test";
import {
  PreparationError,
  prepareKubernetesNode,
  type PreparationProgress,
} from "../src/provision.ts";
import type { ManagedNode } from "../src/node.ts";

const controlPlane: ManagedNode = {
  host: "cp.example.com",
  user: "root",
  port: 22,
  role: "control-plane",
  dnsRole: "none",
  createdAt: "",
  updatedAt: "",
};

const worker: ManagedNode = {
  ...controlPlane,
  host: "worker.example.com",
  role: "worker",
};

describe("prepareKubernetesNode", () => {
  test("skips already healthy firewall and K3s steps after validating them", async () => {
    const updates: PreparationProgress[] = [];
    const calls: string[] = [];
    const result = await prepareKubernetesNode(
      controlPlane,
      [controlPlane],
      (update) => updates.push(update),
      async (_node, script) => {
        calls.push(script);
        if (script.includes("K3S_SERVER_ACTIVE")) return "K3S_SERVER_ACTIVE";
        if (script.includes("FIREWALL_CONFIGURED")) return "FIREWALL_CONFIGURED";
        if (script.includes("kubectl wait")) return "READY_FOR_K3S";
        return "";
      },
    );

    expect(result.mode).toBe("already-prepared");
    expect(calls.some((script) => script.includes("get.k3s.io"))).toBe(false);
    expect(updates).toContainEqual({
      stepId: "k3s-install",
      state: "skipped",
      phase: "k3s-install",
      message: "K3s control plane já está instalado e ativo.",
    });
    expect(updates).toContainEqual({
      stepId: "firewall",
      state: "skipped",
      phase: "firewall",
      message: "Firewall de cp.example.com já tem as regras necessárias.",
    });
    expect(updates).toContainEqual({
      stepId: "cluster-ready",
      state: "completed",
      phase: "cluster-ready",
      message: "Control plane respondeu ao kubectl e está Ready.",
    });
  });

  test("installs and verifies the first node as a schedulable control plane", async () => {
    const calls: Array<{ node: ManagedNode; script: string }> = [];
    const progress: PreparationProgress[] = [];
    const result = await prepareKubernetesNode(
      controlPlane,
      [controlPlane],
      (update) => progress.push(update),
      async (node, script) => {
        calls.push({ node, script });
        if (script.includes("ufw --force enable")) return "FIREWALL_CONFIGURED";
        return script.includes("READY_FOR_K3S") ? "READY_FOR_K3S" : "";
      },
    );

    expect(result.mode).toBe("control-plane");
    expect(result.message).toContain("único nó");
    expect(calls).toHaveLength(5);
    expect(calls[2]?.script).toContain("ufw allow 22/tcp");
    expect(calls[2]?.script).toContain("ufw --force enable");
    expect(calls[2]?.script).toContain("10.42.0.0/16");
    expect(calls[2]?.script).not.toContain("port 6443");
    expect(calls[3]?.script).toContain("server --tls-san k8s.hoda5.com --tls-san cp.example.com --node-name cp.example.com");
    expect(calls[3]?.script).toContain("https://get.k3s.io");
    expect(calls[4]?.script).toContain("condition=Ready");
    expect(progress).toContainEqual({ stepId: "ssh-access", state: "skipped", phase: "ssh-access", message: "Acesso SSH já configurado e validado; etapa manual pulada." });
    expect(progress).toContainEqual({ stepId: "firewall", state: "completed", phase: "firewall", message: "Firewall de cp.example.com configurado e validado." });
  });

  test("joins a worker to the existing control plane without exposing its token", async () => {
    const joinToken = "K10example::server:secretvalue";
    const calls: Array<{ node: ManagedNode; script: string }> = [];
    const progress: PreparationProgress[] = [];
    const result = await prepareKubernetesNode(
      worker,
      [controlPlane, worker],
      (update) => progress.push(update),
      async (node, script) => {
        calls.push({ node, script });
        if (script.includes("READY_FOR_K3S")) return "READY_FOR_K3S";
        if (script.includes("ufw --force enable")) return "FIREWALL_CONFIGURED";
        if (script.includes("node-token")) return joinToken;
        return "";
      },
    );

    expect(result.mode).toBe("worker");
    expect(calls).toHaveLength(8);
    expect(calls[2]?.node).toEqual(controlPlane);
    expect(calls[2]?.script).toContain("ufw allow from \"$peer_ip\" to any port 6443 proto tcp");
    expect(calls[2]?.script).toContain("ufw allow from \"$peer_ip\" to any port 8472 proto udp");
    expect(calls[2]?.script).toContain("worker.example.com");
    expect(calls[4]?.node).toEqual(worker);
    expect(calls[4]?.script).toContain("ufw allow from \"$peer_ip\" to any port 8472 proto udp");
    expect(calls[4]?.script).not.toContain("port 6443");
    expect(calls[5]?.node).toEqual(controlPlane);
    expect(calls[6]?.node).toEqual(worker);
    expect(calls[6]?.script).toContain("https://k8s.hoda5.com:6443");
    expect(calls[6]?.script).toContain("agent --node-name worker.example.com");
    expect(calls[6]?.script).not.toContain(joinToken);
    expect(calls[7]?.script).toContain("worker.example.com");
    expect(progress).toContainEqual({
      stepId: "firewall",
      state: "completed",
      phase: "firewall",
      message: "Firewall de worker.example.com configurado e validado.",
    });
  });

  test("does not install a worker when no control plane exists", async () => {
    await expect(
      prepareKubernetesNode(worker, [worker], () => {}, async (_node, script) =>
        script.includes("READY_FOR_K3S") ? "READY_FOR_K3S" : "FIREWALL_CONFIGURED",
      ),
    ).rejects.toMatchObject({
      code: "K3S_CONTROL_PLANE_NOT_FOUND",
      status: 409,
    });
  });

  test("does not modify an existing stopped K3s installation", async () => {
    await expect(
      prepareKubernetesNode(controlPlane, [controlPlane], () => {}, async () => "K3S_STOPPED"),
    ).rejects.toMatchObject({
      code: "K3S_SERVICE_STOPPED",
      status: 409,
    });
  });

  test("restarts a stopped worker service without reinstalling K3s and validates membership", async () => {
    const calls: Array<{ node: ManagedNode; script: string }> = [];
    const progress: PreparationProgress[] = [];
    const result = await prepareKubernetesNode(
      worker,
      [controlPlane, worker],
      (update) => progress.push(update),
      async (node, script) => {
        calls.push({ node, script });
        if (script.includes("K3S_AGENT_STOPPED")) return "K3S_AGENT_STOPPED";
        if (script.includes("systemctl start 'k3s-agent'")) {
          return "K3S_SERVICE_ACTIVE=k3s-agent";
        }
        if (script.includes("FIREWALL_CONFIGURED")) return "FIREWALL_CONFIGURED";
        if (script.includes("kubectl wait")) return "worker Ready";
        return "";
      },
    );

    expect(result).toMatchObject({
      mode: "already-prepared",
      message: expect.stringContaining("foi retomado"),
    });
    expect(calls).toHaveLength(6);
    expect(calls[1]?.script).toContain("K3S_URL");
    expect(calls[2]?.script).toContain("systemctl start 'k3s-agent'");
    expect(calls[2]?.script).not.toContain("apt-get install");
    expect(calls.some(({ script }) => script.includes("get.k3s.io"))).toBe(false);
    expect(calls[5]?.node).toEqual(controlPlane);
    expect(progress).toContainEqual({
      stepId: "k3s-install",
      state: "completed",
      phase: "k3s-install",
      message: "Serviço K3s agent retomado; instalação existente preservada.",
    });
    expect(progress).toContainEqual({
      stepId: "cluster-ready",
      state: "completed",
      phase: "cluster-ready",
      message: "worker.example.com já aparece Ready no cluster.",
    });
  });

  test("repairs an existing agent that points to the wrong join URL", async () => {
    const calls: Array<{ node: ManagedNode; script: string }> = [];
    const progress: PreparationProgress[] = [];
    const result = await prepareKubernetesNode(
      worker,
      [controlPlane, worker],
      (update) => progress.push(update),
      async (node, script) => {
        calls.push({ node, script });
        if (script.includes("K3S_AGENT_STOPPED")) return "K3S_AGENT_STOPPED";
        if (script.includes("systemctl restart k3s-agent")) return "K3S_AGENT_ACTIVE";
        if (script.includes("grep -h '^K3S_URL='")) return "https://k8s.hoda5.com:6443";
        if (script.includes("node-token")) return "K10example::server:secretvalue";
        if (script.includes("FIREWALL_CONFIGURED")) return "FIREWALL_CONFIGURED";
        if (script.includes("kubectl wait")) return "worker Ready";
        return "";
      },
      { joinUrl: "https://cp.example.com:6443" },
    );

    const repairScript = calls.find(({ script }) => script.includes("systemctl restart k3s-agent"))!.script;
    expect(repairScript).toContain("K3S_URL=https://cp.example.com:6443");
    expect(repairScript).toContain("K3S_TOKEN=");
    expect(repairScript).not.toContain("get.k3s.io");
    expect(repairScript).not.toContain("K10example::server:secretvalue");
    expect(result.mode).toBe("already-prepared");
    expect(progress).toContainEqual(expect.objectContaining({
      stepId: "k3s-install",
      state: "completed",
      message: expect.stringContaining("reconfigurado"),
    }));
  });

  test("normalises a quoted K3S_URL from the agent environment file", async () => {
    const calls: Array<{ script: string }> = [];
    await prepareKubernetesNode(
      worker,
      [controlPlane, worker],
      () => {},
      async (node, script) => {
        calls.push({ script });
        if (script.includes("K3S_AGENT_STOPPED")) return "K3S_AGENT_STOPPED";
        if (script.includes("systemctl restart k3s-agent")) return "K3S_AGENT_ACTIVE";
        if (script.includes("K3S_URL=")) return "'https://k8s.hoda5.com:6443'\n";
        if (script.includes("node-token")) return "K10example::server:secretvalue";
        if (script.includes("FIREWALL_CONFIGURED")) return "FIREWALL_CONFIGURED";
        if (script.includes("kubectl wait")) return "worker Ready";
        return "";
      },
      { joinUrl: "https://cp.example.com:6443" },
    );

    const repair = calls.find(({ script }) => script.includes("systemctl restart k3s-agent"));
    expect(repair).toBeDefined();
    expect(repair!.script).toContain("K3S_URL=https://cp.example.com:6443");
  });

  test("fails with actionable guidance when the agent cannot be repaired", async () => {
    await expect(prepareKubernetesNode(
      worker,
      [controlPlane, worker],
      () => {},
      async (node, script) => {
        if (script.includes("K3S_AGENT_STOPPED")) return "K3S_AGENT_STOPPED";
        if (script.includes("systemctl restart k3s-agent")) return "K3S_AGENT_REPAIR_FAILED";
        if (script.includes("grep -h '^K3S_URL='")) return "https://k8s.hoda5.com:6443";
        if (script.includes("node-token")) return "K10example::server:secretvalue";
        return "";
      },
      { joinUrl: "https://cp.example.com:6443" },
    )).rejects.toMatchObject({ code: "K3S_AGENT_REPAIR_FAILED" });
  });

  test("reports a stopped service failure without reinstalling or removing it", async () => {
    const calls: string[] = [];
    await expect(
      prepareKubernetesNode(worker, [controlPlane, worker], () => {}, async (_node, script) => {
        calls.push(script);
        if (script.includes("K3S_AGENT_STOPPED")) return "K3S_AGENT_STOPPED";
        if (script.includes("systemctl start 'k3s-agent'")) {
          return "K3S_SERVICE_START_FAILED=active:failed,sub:failed,result:exit-code,exit:1";
        }
        return "";
      }),
    ).rejects.toMatchObject({
      code: "K3S_SERVICE_RECOVERY_FAILED",
      message: expect.stringContaining("result:exit-code"),
      recovery: expect.stringContaining("não foi reinstalada nem removida"),
    });
    expect(calls.some((script) => script.includes("get.k3s.io"))).toBe(false);
    expect(calls.some((script) => script.includes("rm -"))).toBe(false);
  });

  test("does not restart a stopped service whose role conflicts with the inventory", async () => {
    const calls: string[] = [];
    await expect(
      prepareKubernetesNode(
        controlPlane,
        [controlPlane],
        () => {},
        async (_node, script) => {
          calls.push(script);
          return script.includes("K3S_AGENT_STOPPED") ? "K3S_AGENT_STOPPED" : "";
        },
      ),
    ).rejects.toMatchObject({
      code: "K3S_ROLE_MISMATCH",
    });
    expect(calls).toHaveLength(1);
  });

  test("stops before K3s installation when the Linux firewall is unsupported", async () => {
    const calls: string[] = [];
    await expect(
      prepareKubernetesNode(
        controlPlane,
        [controlPlane],
        () => {},
        async (_node, script) => {
          calls.push(script);
          if (script.includes("READY_FOR_K3S")) return "READY_FOR_K3S";
          return "FIREWALL_UNSUPPORTED";
        },
      ),
    ).rejects.toMatchObject({
      code: "K3S_FIREWALL_UNSUPPORTED",
      status: 422,
    });
    expect(calls).toHaveLength(2);
    expect(calls.some((script) => script.includes("get.k3s.io"))).toBe(false);
  });
});

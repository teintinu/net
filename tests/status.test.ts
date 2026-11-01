import { describe, expect, test } from "bun:test";
import { checkNodesStatus } from "../src/status.ts";

describe("checkNodesStatus", () => {
  test("reports SSH and Kubernetes status separately", async () => {
    const node = {
      host: "node.example.com",
      user: "admin",
      port: 22,
      role: "worker" as const,
      createdAt: "",
      updatedAt: "",
    };
    const status = await checkNodesStatus([node], async () => ({
      state: "offline",
      detail: "host key não confiável",
    }));

    expect(status.get(node.host)).toEqual({
      ssh: { state: "offline", detail: "host key não confiável" },
      kubernetes: "desconhecido",
    });
  });

  test("reports Kubernetes membership and readiness from the control plane", async () => {
    const controlPlane = {
      host: "cp.example.com",
      user: "root",
      port: 22,
      role: "control-plane" as const,
      createdAt: "",
      updatedAt: "",
    };
    const worker = {
      ...controlPlane,
      host: "worker.example.com",
      role: "worker" as const,
    };
    const statuses = await checkNodesStatus(
      [controlPlane, worker],
      async () => ({ state: "online" }),
      async () => ({
        installed: true,
        nodes: new Map([[controlPlane.host, true]]),
      }),
    );

    expect(statuses.get(controlPlane.host)?.kubernetes).toBe("Ready");
    expect(statuses.get(worker.host)?.kubernetes).toBe("Não ingressado");
  });

  test("reports K3s as not installed after SSH preflight succeeds", async () => {
    const node = {
      host: "node.example.com",
      user: "root",
      port: 22,
      role: "control-plane" as const,
      createdAt: "",
      updatedAt: "",
    };
    const statuses = await checkNodesStatus(
      [node],
      async () => ({ state: "online" }),
      async () => ({ installed: false, nodes: new Map() }),
    );
    expect(statuses.get(node.host)?.kubernetes).toBe("Não instalado");
  });

  test("distinguishes unconfigured SSH from an unreachable host", async () => {
    const node = {
      host: "cp.example.com",
      user: "root",
      port: 22,
      role: "control-plane" as const,
      createdAt: "",
      updatedAt: "",
    };
    let clusterProbeCalled = false;
    const statuses = await checkNodesStatus(
      [node],
      async () => ({
        state: "not-configured",
        detail: "A chave pública ainda não foi autorizada no VPS.",
      }),
      async () => {
        clusterProbeCalled = true;
        return null;
      },
    );

    expect(statuses.get(node.host)).toEqual({
      ssh: {
        state: "not-configured",
        detail: "A chave pública ainda não foi autorizada no VPS.",
      },
      kubernetes: "desconhecido",
    });
    expect(clusterProbeCalled).toBe(false);
  });

  test("uses Kubernetes API results even when a worker SSH login is not configured", async () => {
    const controlPlane = {
      host: "cp.example.com",
      user: "root",
      port: 22,
      role: "control-plane" as const,
      createdAt: "",
      updatedAt: "",
    };
    const worker = { ...controlPlane, host: "worker.example.com", role: "worker" as const };
    const statuses = await checkNodesStatus(
      [controlPlane, worker],
      async (node) => ({
        state: node.host === controlPlane.host ? "online" : "not-configured",
      }),
      async () => ({
        installed: true,
        nodes: new Map([[worker.host, true]]),
      }),
    );

    expect(statuses.get(worker.host)).toEqual({
      ssh: { state: "not-configured" },
      kubernetes: "Ready",
    });
  });
});

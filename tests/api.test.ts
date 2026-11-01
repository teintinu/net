import { describe, expect, test } from "bun:test";
import type { Inventory } from "../src/inventory.ts";
import { createApiHandler } from "../src/api.ts";
import type { NodeStatus } from "../src/status.ts";

function makeInventory(): Inventory {
  const nodes = new Map<string, {
    host: string;
    user: string;
    port: number;
    role: "worker" | "control-plane";
    createdAt: string;
    updatedAt: string;
  }>();
  return {
    addNode(input) {
      const now = new Date().toISOString();
      const node = { ...input, createdAt: now, updatedAt: now };
      nodes.set(node.host, node);
      return node;
    },
    listNodes() {
      return [...nodes.values()];
    },
    removeNode(name) {
      return nodes.delete(name);
    },
    setNodeRole(name, role) {
      const node = nodes.get(name);
      if (!node) throw new Error(`Nó '${name}' não encontrado.`);
      const updated = { ...node, role, updatedAt: new Date().toISOString() };
      nodes.set(name, updated);
      return updated;
    },
    assignControlPlane(name) {
      const target = nodes.get(name);
      if (!target) throw new Error(`Nó '${name}' não encontrado.`);
      for (const [nodeHost, node] of nodes) {
        nodes.set(nodeHost, {
          ...node,
          role: nodeHost === name ? "control-plane" : "worker",
        });
      }
      return nodes.get(name)!;
    },
    close() {},
  };
}

const onlineStatus: NodeStatus = {
  ssh: { state: "online" },
  kubernetes: "desconhecido",
};

function makeHandler(inventory: Inventory) {
  return createApiHandler(inventory, {
    checkStatuses: async (nodes) =>
      new Map(nodes.map((node) => [node.host, onlineStatus])),
    inspectHostKey: async () => ({ trusted: true }),
  });
}

describe("createApiHandler", () => {
  test("provides the app's public SSH key without exposing a private key", async () => {
    const handler = createApiHandler(makeInventory(), {
      getSshKeyStatus: async () => ({
        generated: true,
        publicKey: "ssh-ed25519 AQIDBA== kube-node-manager",
      }),
      generateSshKey: async () => "ssh-ed25519 AQIDBA== kube-node-manager",
    });
    const status = await handler(new Request("http://localhost/api/ssh-key"));
    expect(await status.json()).toEqual({
      generated: true,
      publicKey: "ssh-ed25519 AQIDBA== kube-node-manager",
    });

    const generated = await handler(new Request("http://localhost/api/ssh-key", {
      method: "POST",
    }));
    const body = await generated.json() as Record<string, unknown>;
    expect(body).toEqual({
      generated: true,
      publicKey: "ssh-ed25519 AQIDBA== kube-node-manager",
    });
    expect(JSON.stringify(body)).not.toContain("PRIVATE KEY");
  });

  test("returns node list and separate status counts", async () => {
    const inventory = makeInventory();
    inventory.addNode({
      host: "node.example.com",
      user: "admin",
      port: 22,
      role: "control-plane",
    });
    const handler = makeHandler(inventory);
    const response = await handler(new Request("http://localhost/api/nodes"));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      network: {
        total: 1,
        sshOnline: 1,
        sshOffline: 0,
        sshNotConfigured: 0,
        kubernetesUnknown: 1,
      },
      nodes: [{ host: "node.example.com", status: onlineStatus }],
    });
  });

  test("requires a hostname and creates first node as control plane", async () => {
    const inventory = makeInventory();
    const handler = makeHandler(inventory);
    const response = await handler(
      new Request("http://localhost/api/nodes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ host: "node.example.com", user: "admin" }),
      }),
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      node: {
        host: "node.example.com",
        role: "control-plane",
      },
    });
  });

  test("requires explicit key confirmation before accepting an unknown host", async () => {
    const inventory = makeInventory();
    let trustedFingerprint = "";
    const handler = createApiHandler(inventory, {
      checkStatuses: async () => new Map(),
      inspectHostKey: async () => ({
        trusted: false,
        fingerprints: ["SHA256:abc123"],
      }),
      trustHostKey: async (_host, fingerprint) => {
        trustedFingerprint = fingerprint;
      },
    });

    const create = (approvedFingerprint?: string) =>
      handler(
        new Request("http://localhost/api/nodes", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            host: "node.example.com",
            user: "admin",
            approvedFingerprint,
          }),
        }),
      );

    const challenge = await create();
    expect(challenge.status).toBe(428);
    expect(inventory.listNodes()).toHaveLength(0);

    const approved = await create("SHA256:abc123");
    expect(approved.status).toBe(201);
    expect(trustedFingerprint).toBe("SHA256:abc123");
  });

  test("returns clear DNS guidance when a new node hostname does not resolve", async () => {
    const handler = createApiHandler(makeInventory(), {
      checkStatuses: async () => new Map(),
      inspectHostKey: async () => {
        throw new Error("ssh-keyscan: getaddrinfo ENOTFOUND node.example.com");
      },
    });
    const response = await handler(
      new Request("http://localhost/api/nodes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ host: "node.example.com", user: "admin" }),
      }),
    );

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      code: "SSH_DNS_LOOKUP_FAILED",
      error: "O hostname não foi encontrado no DNS.",
      recovery: expect.stringContaining("registros DNS"),
    });
  });

  test("starts node preparation and exposes progress through operation polling", async () => {
    const inventory = makeInventory();
    const node = inventory.addNode({
      host: "node.example.com",
      user: "admin",
      port: 22,
      role: "control-plane",
    });

    const handler = createApiHandler(inventory, {
      checkStatuses: async () => new Map(),
      prepareNode: async (_node, _nodes, onProgress) => {
        onProgress?.({
          stepId: "k3s-install",
          state: "running",
          phase: "installing",
          message: "Instalando K3s.",
        });
        return {
          mode: "control-plane",
          message: "K3s instalado e validado.",
        };
      },
    });
    const started = await handler(
      new Request(`http://localhost/api/nodes/${node.host}/prepare`, {
        method: "POST",
      }),
    );
    expect(started.status).toBe(202);
    const { operation } = await started.json() as {
      operation: { id: string; status: string };
    };
    expect(operation.status).toBe("running");

    await new Promise((resolve) => setTimeout(resolve, 0));
    const polled = await handler(
      new Request(`http://localhost/api/operations/${operation.id}`),
    );
    expect(await polled.json()).toMatchObject({
      operation: {
        status: "succeeded",
        phase: "complete",
        message: "K3s instalado e validado.",
        steps: [{
          stepId: "k3s-install",
          state: "running",
          phase: "installing",
          message: "Instalando K3s.",
        }],
      },
    });
  });

  test("marks the active wizard step failed when its validator rejects access", async () => {
    const inventory = makeInventory();
    const node = inventory.addNode({
      host: "node.example.com",
      user: "admin",
      port: 22,
      role: "control-plane",
    });
    const handler = createApiHandler(inventory, {
      checkStatuses: async () => new Map(),
      prepareNode: async (_node, _nodes, onProgress) => {
        onProgress?.({
          stepId: "ssh-access",
          state: "running",
          phase: "ssh-access",
          message: "Validando SSH.",
        });
        throw new Error("Permission denied (publickey)");
      },
    });
    const started = await handler(
      new Request(`http://localhost/api/nodes/${node.host}/prepare`, {
        method: "POST",
      }),
    );
    const { operation } = await started.json() as { operation: { id: string } };
    await new Promise((resolve) => setTimeout(resolve, 0));
    const polled = await handler(
      new Request(`http://localhost/api/operations/${operation.id}`),
    );

    expect(await polled.json()).toMatchObject({
      operation: {
        status: "failed",
        steps: [{
          stepId: "ssh-access",
          state: "failed",
          message: "A autenticação SSH falhou.",
        }],
        error: {
          code: "SSH_AUTHENTICATION_FAILED",
          recovery: expect.stringContaining("autorizada"),
        },
      },
    });
  });

  test("rejects cross-origin mutations and blocks control plane deletion", async () => {
    const inventory = makeInventory();
    inventory.addNode({
      host: "control.example.com",
      user: "admin",
      port: 22,
      role: "control-plane",
    });
    inventory.addNode({
      host: "worker.example.com",
      user: "admin",
      port: 22,
      role: "worker",
    });
    const handler = makeHandler(inventory);
    const crossOrigin = await handler(
      new Request("http://localhost/api/nodes/worker.example.com/control-plane", {
        method: "PUT",
        headers: { Origin: "http://attacker.example" },
      }),
    );
    expect(crossOrigin.status).toBe(403);

    const deletion = await handler(
      new Request("http://localhost/api/nodes/control.example.com", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmed: true }),
      }),
    );
    expect(deletion.status).toBe(409);
  });

  test("requires confirmation for node deletion and protects a single-node control plane", async () => {
    const inventory = makeInventory();
    inventory.addNode({
      host: "only.example.com",
      user: "admin",
      port: 22,
      role: "control-plane",
    });
    const handler = makeHandler(inventory);
    const response = await handler(
      new Request("http://localhost/api/nodes/only.example.com", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmed: false }),
      }),
    );
    expect(response.status).toBe(400);

    const confirmed = await handler(
      new Request("http://localhost/api/nodes/only.example.com", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmed: true }),
      }),
    );
    expect(confirmed.status).toBe(200);
    expect(inventory.listNodes()).toHaveLength(0);
  });

  test("rejects IP address when adding a node", async () => {
    const handler = makeHandler(makeInventory());
    const response = await handler(
      new Request("http://localhost/api/nodes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ host: "192.0.2.1", user: "admin" }),
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: "Informe um hostname DNS válido, não um endereço IP.",
    });
  });
});

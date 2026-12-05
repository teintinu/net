import { describe, expect, test } from "bun:test";
import type { Inventory } from "../src/inventory.ts";
import { createApiHandler } from "../src/api.ts";
import type { NodeStatus } from "../src/status.ts";
import { createMockInventory } from "./mock-inventory.ts";

const makeInventory = createMockInventory;

async function waitForOperation(
  handler: (request: Request) => Promise<Response>,
  operationId: string,
): Promise<{ status: string; steps: Array<{ stepId: string; state: string; message: string }> }> {
  let last: { status: string; steps: Array<{ stepId: string; state: string; message: string }> } = {
    status: "running",
    steps: [],
  };
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const polled = await handler(new Request(`http://localhost/api/operations/${operationId}`));
    const body = await polled.json() as { operation: typeof last };
    last = body.operation;
    if (last.status !== "running") break;
    await Bun.sleep(20);
  }
  return last;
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

function validZoneFile(zone: string) {
  return `$ORIGIN ${zone}.
$TTL 3600
@ IN SOA ns1.hoda5.com. hostmaster.hoda5.com. (
  2026110101 3600 900 1209600 300
)
@ IN NS ns1.hoda5.com.
  IN NS ns2.hoda5.com.
@ IN A 192.0.2.10
`;
}

describe("catálogo de projetos", () => {
  test("reflete a publicação real no status do card", async () => {
    const inventory = makeInventory();
    const handler = makeHandler(inventory);

    const empty = await handler(new Request("http://localhost/api/projects"));
    expect(await empty.json()).toMatchObject({
      projects: [
        { id: "auth", status: "not-prepared" },
        { id: "net", status: "not-prepared" },
      ],
    });

    inventory.setSetting("project-publications", JSON.stringify({
      auth: { projectId: "auth", hostname: "auth.hoda5.com", state: "published" },
      net: { projectId: "net", hostname: "net.teintinu.com", state: "waiting-certificate" },
    }));

    const published = await handler(new Request("http://localhost/api/projects"));
    expect(await published.json()).toMatchObject({
      projects: [
        { id: "auth", status: "ready" },
        { id: "net", status: "preparing" },
      ],
    });
  });
});

describe("createApiHandler", () => {
  test("returns the persisted project catalog and private cluster endpoint", async () => {
    const handler = makeHandler(makeInventory());
    const response = await handler(new Request("http://localhost/api/projects"));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      clusterApiEndpoint: "https://k8s.hoda5.com:6443",
      projects: [
        { id: "auth", hostname: "auth.hoda5.com", status: "not-prepared" },
        { id: "net", hostname: "net.teintinu.com", status: "not-prepared" },
      ],
    });
  });

  test("returns project readiness with live cluster status and project prerequisites", async () => {
    const inventory = makeInventory();
    inventory.addNode({
      host: "cp.example.com",
      user: "root",
      port: 22,
      role: "control-plane",
    });
    const handler = createApiHandler(inventory, {
      checkStatuses: async () => new Map([[
        "cp.example.com",
        { ssh: { state: "online" }, kubernetes: "Ready" },
      ]]),
    });
    const response = await handler(
      new Request("http://localhost/api/projects/auth/readiness"),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      readiness: {
        ready: false,
        project: { id: "auth", hostname: "auth.hoda5.com" },
        steps: expect.arrayContaining([
          expect.objectContaining({ id: "nodes-ready", state: "blocked" }),
          expect.objectContaining({ id: "delegation-ns", kind: "manual" }),
        ]),
      },
    });
  });

  test("adiciona, altera e remove projeto gerando backup", async () => {
    const inventory = makeInventory();
    const handler = makeHandler(inventory);
    const payload = {
      id: "condominio",
      hostname: "condominio.hoda5.com",
      name: "Condomínio",
      description: "Site da ecovila",
      repoUrl: "https://github.com/teintinu/condominio",
      branch: "production",
      manifestPath: "deploy/kubernetes.yaml",
      authMode: "none",
      port: 8080,
      healthPath: "/health",
    };
    const send = (method: string, path: string, body: unknown) =>
      handler(new Request(`http://localhost${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }));

    const created = await send("POST", "/api/projects", payload);
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      project: { id: "condominio", kind: "application", status: "not-prepared", zone: "hoda5.com" },
    });

    const duplicate = await send("POST", "/api/projects", payload);
    expect(duplicate.status).toBe(409);

    const updated = await send("PUT", "/api/projects/condominio", { ...payload, port: 3000, authMode: "optional" });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ project: { port: 3000, authMode: "optional" } });

    const protectedProject = await send("DELETE", "/api/projects/net", {
      confirmation: "net",
      backupPassword: "senha-bem-longa",
    });
    expect(protectedProject.status).toBe(409);

    const wrongConfirmation = await send("DELETE", "/api/projects/condominio", {
      confirmation: "errado",
      backupPassword: "senha-bem-longa",
    });
    expect(wrongConfirmation.status).toBe(400);

    const removed = await send("DELETE", "/api/projects/condominio", {
      confirmation: "condominio",
      backupPassword: "senha-bem-longa",
    });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({
      removed: true,
      backup: { filename: expect.stringContaining("condominio") },
    });
    expect(inventory.getProject("condominio")).toBeNull();
  });

  test("returns not found for an unknown project readiness request", async () => {
    const handler = makeHandler(makeInventory());
    const response = await handler(
      new Request("http://localhost/api/projects/unknown/readiness"),
    );

    expect(response.status).toBe(404);
  });

  test("does not expose DNS as a separate project readiness target", async () => {
    const handler = makeHandler(makeInventory());
    const response = await handler(
      new Request("http://localhost/api/projects/dns/readiness"),
    );

    expect(response.status).toBe(404);
  });

  test("detects each nameserver IPv4 from the opposite peer and includes it in glue guidance", async () => {
    const inventory = makeInventory();
    const ns1 = inventory.addNode({
      host: "ns1-vps.example.com",
      user: "root",
      port: 22,
      role: "control-plane",
    });
    const ns2 = inventory.addNode({
      host: "ns2-vps.example.com",
      user: "root",
      port: 22,
      role: "worker",
    });
    inventory.setDnsRole(ns1.host, "ns1");
    inventory.setDnsRole(ns2.host, "ns2");
    const lookups: Array<[string, string]> = [];
    const handler = createApiHandler(inventory, {
      checkStatuses: async () => new Map(),
      resolveNodeIpv4FromPeer: async (target, peer) => {
        lookups.push([target.host, peer.host]);
        return target.host === ns1.host ? "8.8.8.8" : "1.1.1.1";
      },
    });
    const response = await handler(
      new Request("http://localhost/api/projects/auth/readiness?refresh=1"),
    );
    const body = await response.json() as {
      readiness: {
        steps: Array<{
          id: string;
          detail: string;
          manualInstructions?: string;
          manualData?: Array<{ label: string; value: string }>;
          kind: string;
        }>;
      };
    };
    const glueStep = body.readiness.steps.find(({ id }) => id === "glue-records")!;
    const ns1Glue = `${glueStep.detail} ${glueStep.manualInstructions ?? ""}`;
    const ns2Glue = ns1Glue;

    expect(response.status).toBe(200);
    expect(lookups).toEqual([
      [ns1.host, ns2.host],
      [ns2.host, ns1.host],
    ]);
    expect(ns1Glue).toContain("8.8.8.8");
    expect(ns2Glue).toContain("1.1.1.1");
    expect(ns1Glue).toContain("ns1.hoda5.com");
    expect(ns2Glue).toContain("ns2.hoda5.com");
    const glueValues = (glueStep.manualData ?? []).map(({ value }) => value).join(" ");
    expect(glueValues).toContain("8.8.8.8");
    expect(glueValues).toContain("1.1.1.1");
    expect(inventory.listNodes().find(({ host }) => host === ns1.host)?.systemInfo?.publicIpv4)
      .toBe("8.8.8.8");
    expect(inventory.listNodes().find(({ host }) => host === ns2.host)?.systemInfo?.publicIpv4)
      .toBe("1.1.1.1");
  });

  test("confirms a glue record inside the wizard using the freshly resolved node address", async () => {
    const inventory = makeInventory();
    const ns1 = inventory.addNode({
      host: "ns1-vps.example.com",
      user: "root",
      port: 22,
      role: "control-plane",
    });
    const ns2 = inventory.addNode({
      host: "ns2-vps.example.com",
      user: "root",
      port: 22,
      role: "worker",
    });
    inventory.setDnsRole(ns1.host, "ns1");
    inventory.setDnsRole(ns2.host, "ns2");
    const handler = createApiHandler(inventory, {
      checkStatuses: async () => new Map(),
      resolveNodeIpv4FromPeer: async (target) => target.host === ns1.host ? "8.8.8.8" : "1.1.1.1",
    });

    const response = await handler(new Request("http://localhost/api/projects/net/glue-confirmation", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "ns1" }),
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      confirmation: { role: "ns1", host: ns1.host, ipv4: "8.8.8.8" },
      message: expect.stringContaining("não verifica diretamente"),
    });
    expect(inventory.listNameserverGlueConfirmations()).toHaveLength(1);

    const readinessResponse = await handler(new Request("http://localhost/api/projects/net/readiness"));
    const readiness = await readinessResponse.json() as {
      readiness: { steps: Array<{ id: string; state: string; manualInstructions?: string }> };
    };
    const glueStep = readiness.readiness.steps.find(({ id }) => id === "glue-records") ?? 
      readiness.readiness.steps.find(({ id }) => id === "delegation-ns")!;
    expect(glueStep.state).not.toBe("validated");
    expect(glueStep.manualInstructions).toContain("Name.com");
    expect(inventory.listNameserverGlueConfirmations()).toHaveLength(1);
  });

  test("imports and validates both current DNS zone files without modifying the VPS", async () => {
    const inventory = makeInventory();
    const handler = makeHandler(inventory);
    const response = await handler(new Request("http://localhost/api/projects/net/dns-zones", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hoda5ZoneFile: validZoneFile("hoda5.com"),
        teintinuZoneFile: validZoneFile("teintinu.com"),
      }),
    }));

    expect(response.status).toBe(200);
    const body = await response.json() as { zones: Array<{ zone: string }>; message: string };
    expect(body.zones.map(({ zone }) => zone).sort()).toEqual(["hoda5.com", "teintinu.com"]);
    expect(body.message).toContain("Nenhuma alteração foi aplicada aos VPS");
    expect(inventory.listDnsZoneFiles().map(({ zone }) => zone).sort()).toEqual([
      "hoda5.com",
      "teintinu.com",
    ]);

    const pendingReview = await handler(new Request("http://localhost/api/projects/net/readiness"));
    const pendingBody = await pendingReview.json() as {
      readiness: { steps: Array<{ id: string; state: string }> };
      zones: Array<{ zone: string; reviewedAt: string | null }>;
    };
    expect(pendingBody.zones.every(({ reviewedAt }) => reviewedAt === null)).toBe(true);
    expect(pendingBody.readiness.steps.find(({ id }) => id === "authoritative-dns")?.state).not.toBe("validated");

    for (const zone of ["hoda5.com", "teintinu.com"]) {
      const review = await handler(new Request(
        `http://localhost/api/projects/net/dns-zones/${zone}/review`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
      ));
      expect(review.status).toBe(200);
    }

    const readinessResponse = await handler(new Request("http://localhost/api/projects/net/readiness"));
    const readiness = await readinessResponse.json() as {
      readiness: { steps: Array<{ id: string; state: string }> };
      zones: Array<{ zone: string; reviewedAt: string | null }>;
    };
    expect(readiness.zones.filter(({ reviewedAt }) => reviewedAt !== null)).toHaveLength(2);
    // As zonas estão prontas; a etapa autoritativa só conclui quando o BIND9 estiver validado.
    expect(readiness.readiness.steps.find(({ id }) => id === "authoritative-dns")?.state).not.toBe("validated");
  });

  test("rejects a bad DNS zone without replacing previously imported files", async () => {
    const inventory = makeInventory();
    const handler = makeHandler(inventory);
    const body = {
      hoda5ZoneFile: validZoneFile("hoda5.com"),
      teintinuZoneFile: validZoneFile("teintinu.com"),
    };
    const successful = await handler(new Request("http://localhost/api/projects/net/dns-zones", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }));
    expect(successful.status).toBe(200);
    const before = inventory.listDnsZoneFiles();

    const invalid = await handler(new Request("http://localhost/api/projects/net/dns-zones", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...body,
        hoda5ZoneFile: body.hoda5ZoneFile.replace("  IN NS ns2.hoda5.com.\n", ""),
      }),
    }));

    expect(invalid.status).toBe(400);
    expect(inventory.listDnsZoneFiles()).toEqual(before);
  });

  test("assigns nameserver flags and tests DNS firewall from the other VPS", async () => {
    const inventory = makeInventory();
    const ns1 = inventory.addNode({
      host: "ns1-vps.example.com",
      user: "root",
      port: 22,
      role: "control-plane",
    });
    const ns2 = inventory.addNode({
      host: "ns2-vps.example.com",
      user: "root",
      port: 22,
      role: "worker",
    });
    const handler = createApiHandler(inventory, {
      checkStatuses: async () => new Map(),
      testDnsFirewall: async (source, target) => {
        expect(source.host).not.toBe(target.host);
        return {
          sourceHost: source.host,
          targetHost: target.host,
          targetAddress: source.host === ns1.host ? "203.0.113.12" : "203.0.113.11",
          udp53: true,
          tcp53: true,
          validated: true,
          checkedAt: new Date().toISOString(),
        };
      },
    });
    for (const [node, dnsRole] of [[ns1, "ns1"], [ns2, "ns2"]] as const) {
      const assignment = await handler(new Request(
        `http://localhost/api/nodes/${encodeURIComponent(node.host)}/dns-role`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ dnsRole }),
        },
      ));
      expect(assignment.status).toBe(200);
      expect(await assignment.json()).toMatchObject({ node: { host: node.host, dnsRole } });
    }

    for (const [source, target] of [[ns1, ns2], [ns2, ns1]] as const) {
      const response = await handler(new Request(
        `http://localhost/api/nodes/${encodeURIComponent(target.host)}/firewall-check`,
        {
        method: "POST",
        headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sourceHost: source.host }),
        },
      ));

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        check: {
          sourceHost: source.host,
          targetHost: target.host,
          udp53: true,
          tcp53: true,
          validated: true,
        },
      });
    }

    const readiness = await handler(new Request("http://localhost/api/projects/net/readiness"));
    expect(await readiness.json()).toMatchObject({
      readiness: {
        steps: expect.arrayContaining([
          expect.objectContaining({ id: "dns-replication", state: "validated" }),
        ]),
      },
    });
  });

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
      dnsFirewallChecks: [],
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

  test("returns read-only system discovery for a registered node", async () => {
    const inventory = makeInventory();
    const node = inventory.addNode({
      host: "node.example.com",
      user: "admin",
      port: 22,
      role: "control-plane",
    });
    const handler = createApiHandler(inventory, {
      checkStatuses: async () => new Map(),
      discoverSystem: async (target) => {
        expect(target).toEqual(node);
        return {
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
          interfaces: [],
          routes: [],
          listeningSockets: [],
          firewall: {
            ufwInstalled: true,
            ufwActive: "unknown",
            firewalldActive: false,
            aptGetAvailable: true,
            relevantRules: [],
          },
          wireguard: {
            installed: false,
            queryable: false,
            interfaces: [],
            peers: 0,
            peersWithRecentHandshake: 0,
          },
        };
      },
    });
    const response = await handler(new Request(
      "http://localhost/api/nodes/node.example.com/discover",
      { method: "POST" },
    ));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      discovery: {
        osId: "debian",
        architecture: "x86_64",
        cpuCores: 4,
        k3sState: "not-installed",
      },
      node: {
        systemInfo: {
          cpuCores: 4,
          memoryMiB: 8192,
          diskUsedGiB: 20,
          diskTotalGiB: 100,
          checkedAt: expect.any(String),
        },
      },
      preflight: {
        ready: true,
        findings: expect.arrayContaining([
          expect.objectContaining({ code: "OS_MATRIX_UNVERIFIED", severity: "info" }),
        ]),
      },
    });
  });

  test("does not run discovery for an unregistered node", async () => {
    const handler = createApiHandler(makeInventory(), {
      discoverSystem: async () => {
        throw new Error("Não deveria executar.");
      },
    });
    const response = await handler(new Request(
      "http://localhost/api/nodes/missing.example.com/discover",
      { method: "POST" },
    ));

    expect(response.status).toBe(404);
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

  test("prepares a worker without depending on project readiness", async () => {
    const inventory = makeInventory();
    inventory.addNode({ host: "control.example.com", user: "root", port: 22, role: "control-plane" });
    const worker = inventory.addNode({ host: "worker.example.com", user: "root", port: 22, role: "worker" });
    let joinUrlUsed: string | undefined;
    let started = false;
    const handler = createApiHandler(inventory, {
      checkStatuses: async () => new Map([["control.example.com", { ssh: { state: "online" }, kubernetes: "Ready" }]]),
      ensureClusterEndpoint: async () => ({
        created: false,
        published: false,
        addresses: [],
        detail: "endpoint verificado",
      }),
      readClusterEndpoint: async () => ({
        hostname: "k8s.hoda5.com",
        addresses: [],
        publiclyResolvable: false,
        joinUrl: "https://control.example.com:6443",
        detail: "usando hostname do control plane",
        checkedAt: new Date().toISOString(),
      }),
      prepareNode: async (_node, _nodes, _progress, _run, options) => {
        started = true;
        joinUrlUsed = options?.joinUrl;
        return { mode: "worker", message: "worker preparado" };
      },
    });

    const response = await handler(
      new Request(`http://localhost/api/nodes/${encodeURIComponent(worker.host)}/prepare`, { method: "POST" }),
    );

    expect(response.status).toBe(202);
    const { operation } = await response.json() as { operation: { id: string } };
    const finished = await waitForOperation(handler, operation.id);
    expect(started).toBe(true);
    expect(joinUrlUsed).toBe("https://control.example.com:6443");
    const endpointStep = finished.steps.find((step) => step.stepId === "dns-endpoint");
    expect(endpointStep?.state).toBe("completed");
    expect(endpointStep?.message).toContain("control plane");
  });

  test("allows an already-Ready worker to run idempotent validation", async () => {
    const inventory = makeInventory();
    inventory.addNode({
      host: "control.example.com",
      user: "root",
      port: 22,
      role: "control-plane",
    });
    const worker = inventory.addNode({
      host: "worker.example.com",
      user: "root",
      port: 22,
      role: "worker",
    });
    let preparationStarted = false;
    const handler = createApiHandler(inventory, {
      checkStatuses: async () => new Map([
        [worker.host, { ssh: { state: "online" }, kubernetes: "Ready" }],
      ]),
      prepareNode: async () => {
        preparationStarted = true;
        return { mode: "already-prepared", message: "Worker validado." };
      },
    });

    const response = await handler(
      new Request(`http://localhost/api/nodes/${encodeURIComponent(worker.host)}/prepare`, {
        method: "POST",
      }),
    );

    expect(response.status).toBe(202);
    const { operation } = await response.json() as { operation: { id: string } };
    await waitForOperation(handler, operation.id);
    expect(preparationStarted).toBe(true);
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

  test("requires clearing the DNS flag before deleting a nameserver node", async () => {
    const inventory = makeInventory();
    const node = inventory.addNode({
      host: "ns1.example.com",
      user: "admin",
      port: 22,
      role: "worker",
    });
    inventory.setDnsRole(node.host, "ns1");
    const handler = makeHandler(inventory);
    const response = await handler(
      new Request(`http://localhost/api/nodes/${encodeURIComponent(node.host)}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmed: true }),
      }),
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: "Remova a flag NS1 antes de excluir este nó do inventário.",
    });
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

const namespaceZone = (zone: "hoda5.com" | "teintinu.com", extra = "") => `$ORIGIN ${zone}.
$TTL 3600
@ IN SOA ns1.hoda5.com. hostmaster.hoda5.com. ( 2026110101 3600 900 1209600 300 )
@ IN NS ns1.hoda5.com.
@ IN NS ns2.hoda5.com.
@ IN A 203.0.113.10
ns1 IN A 203.0.113.11
ns2 IN A 203.0.113.12
@ IN MX 10 mail.hoda5.com.
@ IN TXT "v=spf1 -all"
_dmarc IN TXT "v=DMARC1; p=quarantine"
google._domainkey IN TXT "v=DKIM1; k=rsa; p=AAA"
${extra}`;

async function importAndReviewZones(
  handler: (request: Request) => Promise<Response>,
  teintinuExtra = "net IN A 203.0.113.50\n",
) {
  const imported = await handler(new Request("http://localhost/api/projects/net/dns-zones", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      hoda5ZoneFile: namespaceZone("hoda5.com"),
      teintinuZoneFile: namespaceZone("teintinu.com", teintinuExtra),
    }),
  }));
  expect(imported.status).toBe(200);
  for (const zone of ["hoda5.com", "teintinu.com"]) {
    const reviewed = await handler(new Request(
      `http://localhost/api/projects/net/dns-zones/${zone}/review`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
    ));
    expect(reviewed.status).toBe(200);
  }
}

function preparedDnsInventory() {
  const inventory = makeInventory();
  const control = inventory.addNode({
    host: "control.example.com",
    user: "root",
    port: 22,
    role: "control-plane",
  });
  const worker = inventory.addNode({
    host: "worker.example.com",
    user: "root",
    port: 22,
    role: "worker",
  });
  const ns1Node = inventory.addNode({
    host: "ns1.example.com",
    user: "root",
    port: 22,
    role: "worker",
  });
  const ns2Node = inventory.addNode({
    host: "ns2.example.com",
    user: "root",
    port: 22,
    role: "worker",
  });
  inventory.setDnsRole(ns1Node.host, "ns1");
  inventory.setDnsRole(ns2Node.host, "ns2");
  const now = new Date().toISOString();
  inventory.updateNodePublicIpv4("ns1.example.com", "203.0.113.11", "ns2.example.com", now);
  inventory.updateNodePublicIpv4("ns2.example.com", "203.0.113.12", "ns1.example.com", now);
  inventory.confirmNameserverGlue("ns1", "ns1.example.com", "203.0.113.11", now);
  inventory.confirmNameserverGlue("ns2", "ns2.example.com", "203.0.113.12", now);
  const ds = ["hoda5.com", "teintinu.com"].map((zone) => ({
    zone: zone as "hoda5.com" | "teintinu.com",
    keyTag: 12345,
    algorithm: 13,
    digestType: 2,
    digest: "A".repeat(64),
  }));
  inventory.saveDnsServiceStatus({
    host: "ns1.example.com",
    role: "ns1",
    status: "prepared",
    bindVersion: "BIND 9.18.24",
    zones: ["hoda5.com", "teintinu.com"],
    dnssec: { signed: true, keys: [] },
    dsRecords: ds,
    message: "primário preparado",
    verifiedAt: now,
  });
  inventory.saveDnsServiceStatus({
    host: "ns2.example.com",
    role: "ns2",
    status: "prepared",
    bindVersion: "BIND 9.18.24",
    zones: ["hoda5.com", "teintinu.com"],
    dnssec: { signed: false, keys: [] },
    dsRecords: [],
    message: "secundário preparado",
    verifiedAt: now,
  });
  for (const [source, target, address] of [
    ["ns1.example.com", "ns2.example.com", "203.0.113.12"],
    ["ns2.example.com", "ns1.example.com", "203.0.113.11"],
  ] as const) {
    inventory.saveDnsFirewallCheck({
      sourceHost: source,
      targetHost: target,
      targetAddress: address,
      udp53: true,
      tcp53: true,
      validated: true,
      checkedAt: now,
    });
  }
  inventory.saveProjectDnsStatus({
    projectId: "net",
    zone: "teintinu.com",
    recordName: "net.teintinu.com",
    state: "in-sync",
    addresses: ["203.0.113.11", "203.0.113.12"],
    publishedAddresses: ["203.0.113.11", "203.0.113.12"],
    source: "ingress",
    ingress: { namespace: "net", name: "net-teintinu", hosts: ["net.teintinu.com"] },
    lastCheckedAt: now,
    lastPublishedAt: now,
    detail: "Ingress net/net-teintinu anuncia 203.0.113.11, 203.0.113.12.",
  });
  for (const zone of ["hoda5.com", "teintinu.com"] as const) {
    inventory.saveDnsDelegation({
      zone,
      nameservers: ["ns1.hoda5.com", "ns2.hoda5.com"],
      ds: ds.filter((record) => record.zone === zone),
      confirmedAt: now,
      lastCheckedAt: now,
      lastCheckValidated: true,
      lastCheckDetail: "delegação pública validada",
    });
  }
  return { inventory, control, worker, ns1Node, ns2Node };
}

describe("DNS zone review and record management", () => {
  test("lists imported zones with record summaries and stored warnings", async () => {
    const handler = makeHandler(makeInventory());
    await importAndReviewZones(handler);

    const response = await handler(new Request("http://localhost/api/projects/net/dns-zones"));
    expect(response.status).toBe(200);
    const body = await response.json() as {
      zones: Array<{ zone: string; reviewedAt: string | null; summary: { recordCount: number }; records: unknown[] }>;
    };
    expect(body.zones).toHaveLength(2);
    expect(body.zones[0]!.summary.recordCount).toBeGreaterThan(5);
    expect(body.zones[0]!.records.length).toBe(body.zones[0]!.summary.recordCount);
    expect(body.zones.every(({ reviewedAt }) => reviewedAt !== null)).toBe(true);
  });

  test("rejects reviewing a zone that was not imported", async () => {
    const handler = makeHandler(makeInventory());
    const response = await handler(new Request(
      "http://localhost/api/projects/net/dns-zones/hoda5.com/review",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
    ));
    expect(response.status).toBe(409);
  });

  test("adds, updates and removes records in the local zone copy only", async () => {
    const inventory = makeInventory();
    const handler = makeHandler(inventory);
    await importAndReviewZones(handler, "");

    const added = await handler(new Request(
      "http://localhost/api/projects/net/dns-zones/teintinu.com/records",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "net", type: "A", data: "198.51.100.7", ttl: 300 }),
      },
    ));
    expect(added.status).toBe(200);
    const addedBody = await added.json() as {
      zone: { summary: { netRecord: { data: string } | null } };
      message: string;
    };
    expect(addedBody.zone.summary.netRecord).toMatchObject({
      name: "net.teintinu.com",
      type: "A",
      data: "198.51.100.7",
    });
    expect(addedBody.message).toContain("Nenhum servidor foi alterado");

    const updated = await handler(new Request(
      "http://localhost/api/projects/net/dns-zones/teintinu.com/records",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "net", type: "A", data: "198.51.100.8" }),
      },
    ));
    const updatedBody = await updated.json() as {
      zone: { summary: { netRecord: { data: string } | null } };
      records: Array<{ name: string; data: string }>;
    };
    expect(updatedBody.records.filter((record) => record.name === "net.teintinu.com"))
      .toEqual([expect.objectContaining({ data: "198.51.100.8" })]);
    expect(inventory.getDnsZoneFile("teintinu.com")?.reviewedAt).not.toBeNull();

    const removed = await handler(new Request(
      "http://localhost/api/projects/net/dns-zones/teintinu.com/records",
      {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "net", type: "A" }),
      },
    ));
    expect(removed.status).toBe(200);
    expect(inventory.getDnsZoneFile("teintinu.com")?.summary.netRecord).toBeNull();
  });

  test("rejects editing the apex SOA/NS and out-of-zone names", async () => {
    const handler = makeHandler(makeInventory());
    await importAndReviewZones(handler);
    for (const payload of [
      { name: "@", type: "SOA", data: "ns1.hoda5.com. hostmaster.teintinu.com. 1 2 3 4 5" },
      { name: "@", type: "NS", data: "ns9.example.net." },
      { name: "net.hoda5.com.", type: "A", data: "198.51.100.7" },
      { name: "net", type: "WAT", data: "198.51.100.7" },
    ]) {
      const response = await handler(new Request(
        "http://localhost/api/projects/net/dns-zones/teintinu.com/records",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      ));
      expect(response.status).toBe(400);
    }
  });
});

describe("authoritative DNS service wizard", () => {
  test("is blocked until the two zones are reviewed", async () => {
    const { inventory, ns1Node } = preparedDnsInventory();
    const handler = createApiHandler(inventory, { checkStatuses: async () => new Map() });
    // Import only, no review.
    await handler(new Request("http://localhost/api/projects/net/dns-zones", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hoda5ZoneFile: namespaceZone("hoda5.com"),
        teintinuZoneFile: namespaceZone("teintinu.com", "net IN A 203.0.113.50\n"),
      }),
    }));

    let started = false;
    const response = await createApiHandler(inventory, {
      checkStatuses: async () => new Map(),
      prepareDns: async () => {
        started = true;
        throw new Error("should not start");
      },
    })(new Request(`http://localhost/api/nodes/${encodeURIComponent(ns1Node.host)}/dns-service`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "DNS_ZONE_NOT_REVIEWED" });
    expect(started).toBe(false);
    void handler;
  });

  test("runs the primary preparation, stores the status and exposes DS records", async () => {
    const { inventory, ns1Node } = preparedDnsInventory();
    const handler = createApiHandler(inventory, {
      checkStatuses: async () => new Map(),
      resolveNodeIpv4FromPeer: async () => "203.0.113.11",
      prepareDns: async (node, context, onProgress) => {
        expect(node.host).toBe(ns1Node.host);
        expect(context.role).toBe("ns1");
        expect(context.primaryAddress).toBe("203.0.113.11");
        onProgress?.({ stepId: "dns-packages", state: "completed", phase: "dns-packages", message: "instalado" });
        return {
          status: {
            host: node.host,
            role: "ns1",
            status: "prepared",
            bindVersion: "BIND 9.18.24",
            zones: ["hoda5.com", "teintinu.com"],
            dnssec: { signed: true, keys: [{ zone: "hoda5.com", type: "KSK", state: "published" }] },
            dsRecords: [{
              zone: "hoda5.com",
              keyTag: 4242,
              algorithm: 13,
              digestType: 2,
              digest: "C".repeat(64),
            }],
            message: "preparado",
            verifiedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          message: "NS1 preparado.",
        };
      },
    });

    await importAndReviewZones(handler);
    const started = await handler(new Request(
      `http://localhost/api/nodes/${encodeURIComponent(ns1Node.host)}/dns-service`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
    ));
    expect(started.status).toBe(202);
    const { operation } = await started.json() as { operation: { id: string } };

    let operationBody: { status: string; steps: Array<{ stepId: string }> } | undefined;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const polled = await handler(new Request(`http://localhost/api/operations/${operation.id}`));
      const polledBody = await polled.json() as { operation: { status: string; steps: Array<{ stepId: string }> } };
      operationBody = polledBody.operation;
      if (operationBody?.status !== "running") break;
      await Bun.sleep(10);
    }
    expect(operationBody?.status).toBe("succeeded");
    expect(operationBody?.steps).toContainEqual(expect.objectContaining({ stepId: "dns-packages" }));
    expect(inventory.getDnsServiceStatus(ns1Node.host)).toMatchObject({
      status: "prepared",
      dsRecords: [expect.objectContaining({ keyTag: 4242 })],
    });

    const dns = await handler(new Request("http://localhost/api/projects/net/dns"));
    expect(await dns.json()).toMatchObject({
      services: expect.arrayContaining([
        expect.objectContaining({ host: ns1Node.host, status: "prepared" }),
      ]),
      transferSecretConfigured: true,
    });
    expect(JSON.stringify(await (await handler(new Request("http://localhost/api/projects/net/dns"))).json()))
      .not.toContain(inventory.getTsigSecret("dns-transfer")!);
  });

  test("records a failed status when the remote preparation fails", async () => {
    const { inventory, ns2Node } = preparedDnsInventory();
    const handler = createApiHandler(inventory, {
      checkStatuses: async () => new Map(),
      resolveNodeIpv4FromPeer: async () => "203.0.113.12",
      prepareDns: async () => {
        throw new Error("Timeout aguardando SSH.");
      },
    });
    await importAndReviewZones(handler);
    const started = await handler(new Request(
      `http://localhost/api/nodes/${encodeURIComponent(ns2Node.host)}/dns-service`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
    ));
    const { operation } = await started.json() as { operation: { id: string } };
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const polled = await handler(new Request(`http://localhost/api/operations/${operation.id}`));
      const body = await polled.json() as { operation: { status: string } };
      if (body.operation.status !== "running") break;
      await Bun.sleep(10);
    }
    expect(inventory.getDnsServiceStatus(ns2Node.host)?.status).toBe("failed");
  });
});

describe("public delegation validation", () => {
  test("persists validated public delegation evidence for both zones", async () => {
    const { inventory } = preparedDnsInventory();
    const probe = (zone: "hoda5.com" | "teintinu.com") => ({
      zone,
      authoritativeNameservers: ["ns1.hoda5.com", "ns2.hoda5.com"],
      publicNameservers: ["ns1.hoda5.com", "ns2.hoda5.com"],
      publicDs: [{ zone, keyTag: 12345, algorithm: 13, digestType: 2, digest: "A".repeat(64) }],
      publicAddresses: ["203.0.113.10"],
      soaSerial: "2026110101",
      validated: true,
      detail: `${zone}: delegação validada`,
    });
    const handler = createApiHandler(inventory, {
      checkStatuses: async () => new Map(),
      probeDnsDelegation: async () => [probe("hoda5.com"), probe("teintinu.com")],
    });

    const response = await handler(new Request("http://localhost/api/projects/net/delegation/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      probes: [{ zone: "hoda5.com", validated: true }, { zone: "teintinu.com", validated: true }],
      message: expect.stringContaining("Delegação pública validada"),
    });
    expect(inventory.listDnsDelegations().every(({ lastCheckValidated }) => lastCheckValidated)).toBe(true);
  });

  test("refuses to probe without an observed NS1 IPv4", async () => {
    const inventory = makeInventory();
    inventory.addNode({ host: "ns1.example.com", user: "root", port: 22, role: "control-plane" });
    inventory.setDnsRole("ns1.example.com", "ns1");
    const handler = createApiHandler(inventory, { checkStatuses: async () => new Map() });
    const response = await handler(new Request("http://localhost/api/projects/net/delegation/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }));
    expect(response.status).toBe(409);
  });
});

describe("worker ingress gate with a validated DNS chain", () => {
  test("allows the worker preparation once every DNS prerequisite is validated", async () => {
    const { inventory, worker } = preparedDnsInventory();
    let started = false;
    const handler = createApiHandler(inventory, {
      checkStatuses: async () => new Map([["control.example.com", {
        ssh: { state: "online" },
        kubernetes: "Ready",
      }]]),
      prepareNode: async () => {
        started = true;
        return { mode: "worker", message: "worker preparado" };
      },
    });
    await importAndReviewZones(handler);

    const response = await handler(new Request(
      `http://localhost/api/nodes/${encodeURIComponent(worker.host)}/prepare`,
      { method: "POST" },
    ));

    expect(response.status).toBe(202);
    const { operation } = await response.json() as { operation: { id: string } };
    await waitForOperation(handler, operation.id);
    expect(started).toBe(true);
  });
});

describe("request hardening", () => {
  test("rejects an unexpected Host header and accepts loopback or configured hosts", async () => {
    const handler = makeHandler(makeInventory());
    const bad = await handler(new Request("http://evil.example/api/nodes", {
      headers: { host: "evil.example" },
    }));
    expect(bad.status).toBe(403);

    const loopback = await handler(new Request("http://127.0.0.1/api/nodes", {
      headers: { host: "127.0.0.1:17777" },
    }));
    expect(loopback.status).toBe(200);

    process.env.KUBE_NODE_MANAGER_ALLOWED_HOSTS = "net.lan";
    try {
      const configured = await handler(new Request("http://net.lan/api/nodes", {
        headers: { host: "net.lan" },
      }));
      expect(configured.status).toBe(200);
    } finally {
      delete process.env.KUBE_NODE_MANAGER_ALLOWED_HOSTS;
    }
  });

  test("rejects an oversized body sent without a content-length header", async () => {
    const handler = makeHandler(makeInventory());
    const response = await handler(new Request("http://localhost/api/nodes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ host: "x".repeat(20_000), user: "root", port: 22 }),
    }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining("excede o limite"),
    });
  });

  test("maps validation errors to 400 and internal failures to 500 without leaking details", async () => {
    const inventory = makeInventory();
    inventory.listNodes = () => { throw new TypeError("Cannot read properties of undefined"); };
    const handler = makeHandler(inventory);
    const response = await handler(new Request("http://localhost/api/nodes"));
    expect(response.status).toBe(500);
    const body = await response.json() as Record<string, unknown>;
    expect(body).toMatchObject({ code: "INTERNAL_ERROR" });
    expect(JSON.stringify(body)).not.toContain("Cannot read properties");
  });
});

describe("encrypted backup export", () => {
  test("returns a downloadable encrypted bundle and never echoes the password", async () => {
    let receivedPassword = "";
    const handler = createApiHandler(makeInventory(), {
      checkStatuses: async () => new Map(),
      inspectHostKey: async () => ({ trusted: true }),
      exportBackup: async (password) => {
        receivedPassword = password;
        return {
          bytes: new Uint8Array([0x4b, 0x4e, 0x4d, 0x42, 1, 2, 3, 4, 5, 6, 7, 8]),
          manifest: {
            version: 1 as const,
            createdAt: "2026-11-01T12:00:00.000Z",
            files: [{ slot: "database" as const, path: "/data/inventory.sqlite", bytes: 10, sha256: "abc" }],
            secrets: { zones: ["hoda5.com"], dnsServiceStatuses: 2, tsigSecretIncluded: true },
          },
        };
      },
    });
    const response = await handler(new Request("http://localhost/api/backup/export", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "senha-muito-segura-123" }),
    }));
    expect(receivedPassword).toBe("senha-muito-segura-123");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-disposition")).toContain(".knmbackup");
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(bytes.byteLength).toBe(12);
    expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe("KNMB");
  });

  test("rejects a short password with 400", async () => {
    const handler = makeHandler(makeInventory());
    const response = await handler(new Request("http://localhost/api/backup/export", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "curta" }),
    }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining("12 caracteres"),
    });
  });
});

describe("start from scratch and BIND9 inspection", () => {
  function inventoryWithNameservers() {
    const inventory = makeInventory();
    inventory.addNode({ host: "cp.example.com", user: "root", port: 22, role: "control-plane" });
    inventory.addNode({ host: "ns1.example.com", user: "root", port: 22, role: "worker" });
    inventory.addNode({ host: "ns2.example.com", user: "root", port: 22, role: "worker" });
    inventory.setDnsRole("ns1.example.com", "ns1");
    inventory.setDnsRole("ns2.example.com", "ns2");
    const stamp = new Date().toISOString();
    inventory.updateNodePublicIpv4("ns1.example.com", "203.0.113.11", "ns2.example.com", stamp);
    inventory.updateNodePublicIpv4("ns2.example.com", "203.0.113.12", "ns1.example.com", stamp);
    return inventory;
  }

  test("creates both zones from scratch with SOA, apex NS, glue and the manager record", async () => {
    const inventory = inventoryWithNameservers();
    const handler = createApiHandler(inventory, { checkStatuses: async () => new Map() });

    const response = await handler(new Request("http://localhost/api/projects/net/dns-zones/scaffold", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hoda5Address: "203.0.113.10",
        teintinuAddress: "203.0.113.20",
        netAddress: "203.0.113.50",
      }),
    }));

    expect(response.status).toBe(201);
    const body = await response.json() as {
      zones: Array<{
        zone: string;
        reviewedAt: string | null;
        summary: {
          nameserverAddresses: Record<string, string[]>;
          netRecord: { data: string } | null;
          apexAddresses: string[];
          typeCounts: Record<string, number>;
        };
      }>;
      message: string;
    };
    expect(body.zones).toHaveLength(2);
    expect(body.zones.every(({ reviewedAt }) => reviewedAt !== null)).toBe(true);
    expect(body.message).toContain("marcadas como revisadas");
    const hoda5 = body.zones.find(({ zone }) => zone === "hoda5.com")!;
    const teintinu = body.zones.find(({ zone }) => zone === "teintinu.com")!;
    expect(hoda5.summary.nameserverAddresses).toEqual({
      "ns1.hoda5.com": ["203.0.113.11"],
      "ns2.hoda5.com": ["203.0.113.12"],
    });
    expect(hoda5.summary.apexAddresses).toEqual(["203.0.113.10"]);
    expect(teintinu.summary.netRecord).toMatchObject({ data: "203.0.113.50" });

    const readiness = await handler(new Request("http://localhost/api/projects/net/readiness"));
    const readinessBody = await readiness.json() as {
      readiness: { steps: Array<{ id: string; state: string }> };
    };
    // Sem status de cluster/BIND9 a etapa autoritativa fica bloqueada (e não "concluída").
    expect(readinessBody.readiness.steps.find(({ id }) => id === "authoritative-dns")?.state).toBe("blocked");
  });

  test("refuses to scaffold over existing zones unless replace is explicit", async () => {
    const inventory = inventoryWithNameservers();
    const handler = createApiHandler(inventory, { checkStatuses: async () => new Map() });
    const payload = JSON.stringify({ netAddress: "203.0.113.50" });
    const first = await handler(new Request("http://localhost/api/projects/net/dns-zones/scaffold", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
    }));
    expect(first.status).toBe(201);

    const again = await handler(new Request("http://localhost/api/projects/net/dns-zones/scaffold", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
    }));
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: expect.stringContaining("Já existem zonas") });

    const replaced = await handler(new Request("http://localhost/api/projects/net/dns-zones/scaffold", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ netAddress: "203.0.113.50", replace: true }),
    }));
    expect(replaced.status).toBe(201);
  });

  test("validates addresses and nameserver assignment before scaffolding", async () => {
    const inventory = makeInventory();
    inventory.addNode({ host: "cp.example.com", user: "root", port: 22, role: "control-plane" });
    const handler = createApiHandler(inventory, { checkStatuses: async () => new Map() });
    const missingRoles = await handler(new Request("http://localhost/api/projects/net/dns-zones/scaffold", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }));
    expect(missingRoles.status).toBe(409);

    const withNameservers = inventoryWithNameservers();
    const invalid = await createApiHandler(withNameservers, { checkStatuses: async () => new Map() })(
      new Request("http://localhost/api/projects/net/dns-zones/scaffold", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ netAddress: "nao-e-ip" }),
      }),
    );
    expect(invalid.status).toBe(400);
  });

  test("checks a server read-only and persists the detection", async () => {
    const inventory = inventoryWithNameservers();
    const handler = createApiHandler(inventory, {
      checkStatuses: async () => new Map(),
      checkDns: async (node, role) => {
        expect(node.dnsRole).toBe(role);
        return {
          host: node.host,
          role,
          installed: true,
          bindVersion: "BIND 9.18.39",
          serviceActive: true,
          managedConfig: false,
          zonesAnswered: [],
          secondaryConfirmed: false,
          dnssecSigned: false,
          dsRecords: [],
          checkedAt: new Date().toISOString(),
        };
      },
    });

    const response = await handler(new Request(
      "http://localhost/api/nodes/ns1.example.com/dns-service/check",
      { method: "POST" },
    ));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      check: { host: "ns1.example.com", installed: true, serviceActive: true, managedConfig: false },
      message: expect.stringContaining("detectado"),
    });
    expect(inventory.getDnsServiceCheck("ns1.example.com")?.bindVersion).toBe("BIND 9.18.39");

    const dns = await handler(new Request("http://localhost/api/projects/net/dns"));
    expect(await dns.json()).toMatchObject({
      checks: [expect.objectContaining({ host: "ns1.example.com", installed: true })],
    });
  });

  test("rejects checking a node without a nameserver flag", async () => {
    const inventory = inventoryWithNameservers();
    const handler = createApiHandler(inventory, { checkStatuses: async () => new Map() });
    const response = await handler(new Request(
      "http://localhost/api/nodes/cp.example.com/dns-service/check",
      { method: "POST" },
    ));
    expect(response.status).toBe(409);
  });
});

describe("automatic project DNS record", () => {
  const detectedStatus = {
    projectId: "net",
    zone: "teintinu.com" as const,
    recordName: "net.teintinu.com",
    state: "in-sync" as const,
    addresses: ["203.0.113.11", "203.0.113.12"],
    publishedAddresses: ["203.0.113.11", "203.0.113.12"],
    source: "ingress" as const,
    ingress: { namespace: "net", name: "net-teintinu", hosts: ["net.teintinu.com"] },
    lastCheckedAt: "2026-11-01T12:00:00.000Z",
    lastPublishedAt: "2026-11-01T12:00:00.000Z",
    detail: "Ingress net/net-teintinu anuncia 203.0.113.11, 203.0.113.12.",
  };

  test("publishes the record automatically and validates the requirement", async () => {
    const { inventory } = preparedDnsInventory();
    const handler = createApiHandler(inventory, {
      checkStatuses: async () => new Map(),
      reconcileDns: async ({ inventory: target }) => {
        const status = target.saveProjectDnsStatus(detectedStatus);
        const history = [{ projectId: "net", at: detectedStatus.lastCheckedAt, action: "publish", detail: "net.teintinu.com A 203.0.113.11, 203.0.113.12" }];
        target.saveProjectDnsHistory("net", history);
        return { status, changed: true, history };
      },
    });
    await importAndReviewZones(handler);

    const response = await handler(new Request("http://localhost/api/projects/net/dns-record/sync", {
      method: "POST",
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      changed: true,
      status: { state: "in-sync", recordName: "net.teintinu.com", publishedAddresses: ["203.0.113.11", "203.0.113.12"] },
      message: expect.stringContaining("publicado automaticamente"),
    });

    const readiness = await handler(new Request("http://localhost/api/projects/net/readiness"));
    const body = await readiness.json() as {
      readiness: { steps: Array<{ id: string; state: string; detail: string }> };
      projectDns: { status: { state: string }; history: unknown[] };
    };
    const requirement = body.readiness.steps.find(({ id }) => id === "project-record")!;
    expect(requirement.state).toBe("validated");
    expect(requirement.detail).toContain("net.teintinu.com");
    expect(body.projectDns.status.state).toBe("in-sync");
    expect(body.projectDns.history).toHaveLength(1);
  });

  test("exposes orphan and error states without removing the record", async () => {
    const { inventory } = preparedDnsInventory();
    await importAndReviewZones(createApiHandler(inventory, { checkStatuses: async () => new Map() }));
    inventory.saveProjectDnsStatus({
      ...detectedStatus,
      state: "orphan",
      addresses: [],
      detail: "Ingress removido; registro mantido por segurança.",
    });
    const handler = createApiHandler(inventory, { checkStatuses: async () => new Map() });
    const readiness = await handler(new Request("http://localhost/api/projects/net/readiness"));
    const body = await readiness.json() as { readiness: { steps: Array<{ id: string; state: string; detail: string }> } };
    const requirement = body.readiness.steps.find(({ id }) => id === "project-record")!;
    expect(["pending", "blocked"]).toContain(requirement.state);
  });

  test("stores a per-project node policy and rejects unknown nodes", async () => {
    const { inventory } = preparedDnsInventory();
    const handler = createApiHandler(inventory, { checkStatuses: async () => new Map() });

    const saved = await handler(new Request("http://localhost/api/projects/net/dns-policy", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allowedHosts: ["ns1.example.com"] }),
    }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
      policy: { projectId: "net", allowedHosts: ["ns1.example.com"] },
      message: expect.stringContaining("só pode ser publicado"),
    });

    const invalid = await handler(new Request("http://localhost/api/projects/net/dns-policy", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allowedHosts: ["nao-existe.example.com"] }),
    }));
    expect(invalid.status).toBe(400);

    const cleared = await handler(new Request("http://localhost/api/projects/net/dns-policy", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allowedHosts: [] }),
    }));
    expect(await cleared.json()).toMatchObject({
      message: expect.stringContaining("Sem restrição de nós"),
    });
  });

  test("creates the base zones automatically when preparing the DNS service", async () => {
    const { inventory, ns1Node } = preparedDnsInventory();
    expect(inventory.listDnsZoneFiles()).toHaveLength(0);
    const handler = createApiHandler(inventory, {
      checkStatuses: async () => new Map(),
      resolveNodeIpv4FromPeer: async (target) =>
        target.host === "ns1.example.com" ? "203.0.113.11" : "203.0.113.12",
      prepareDns: async (node) => ({
        status: {
          host: node.host,
          role: "ns1",
          status: "prepared",
          bindVersion: "BIND 9.18.24",
          zones: ["hoda5.com", "teintinu.com"],
          dnssec: { signed: true, keys: [] },
          dsRecords: [],
          message: "preparado",
          verifiedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        message: "NS1 preparado.",
      }),
    });

    const started = await handler(new Request(
      `http://localhost/api/nodes/${encodeURIComponent(ns1Node.host)}/dns-service`,
      { method: "POST" },
    ));
    expect(started.status).toBe(202);
    const zones = inventory.listDnsZoneFiles();
    expect(zones).toHaveLength(2);
    expect(zones.every((zone) => zone.reviewedAt !== null)).toBe(true);
    const hoda5 = zones.find((zone) => zone.zone === "hoda5.com")!;
    expect(hoda5.summary.nameserverAddresses).toEqual({
      "ns1.hoda5.com": ["203.0.113.11"],
      "ns2.hoda5.com": ["203.0.113.12"],
    });
  });
});

describe("node preparation configures the authoritative DNS", () => {
  test("adds the DNS steps and marks them done when the nameserver is prepared", async () => {
    const inventory = makeInventory();
    const ns1 = inventory.addNode({ host: "ns1.example.com", user: "root", port: 22, role: "control-plane" });
    const ns2 = inventory.addNode({ host: "ns2.example.com", user: "root", port: 22, role: "worker" });
    inventory.setDnsRole(ns1.host, "ns1");
    inventory.setDnsRole(ns2.host, "ns2");
    const stamp = new Date().toISOString();
    inventory.updateNodePublicIpv4(ns1.host, "203.0.113.11", ns2.host, stamp);
    inventory.updateNodePublicIpv4(ns2.host, "203.0.113.12", ns1.host, stamp);

    const handler = createApiHandler(inventory, {
      checkStatuses: async (nodes) => new Map(nodes.map((node) => [node.host, { ssh: { state: "online" }, kubernetes: "Ready" }])),
      prepareNode: async () => ({ mode: "already-prepared", message: "nó validado" }),
      resolveNodeIpv4FromPeer: async (target) => target.host === ns1.host ? "203.0.113.11" : "203.0.113.12",
      prepareDns: async (node, _context, onProgress) => {
        onProgress?.({ stepId: "dns-precheck", state: "completed", phase: "dns-precheck", message: "verificado" });
        return {
          status: {
            host: node.host,
            role: node.dnsRole as "ns1" | "ns2",
            status: "prepared",
            bindVersion: "BIND 9.20.24",
            zones: ["hoda5.com", "teintinu.com"],
            dnssec: { signed: true, keys: [] },
            dsRecords: [],
            message: "preparado",
            verifiedAt: stamp,
            updatedAt: stamp,
          },
          message: "BIND9 preparado.",
        };
      },
      checkDns: async (node, role) => ({
        host: node.host,
        role,
        installed: true,
        bindVersion: "BIND 9.20.24",
        serviceActive: true,
        managedConfig: true,
        zonesAnswered: ["hoda5.com", "teintinu.com"],
        secondaryConfirmed: role === "ns2",
        dnssecSigned: true,
        dsRecords: [{ zone: "hoda5.com", keyTag: 1, algorithm: 13, digestType: 2, digest: "A".repeat(64) }],
        checkedAt: stamp,
      }),
    });

    const started = await handler(new Request(`http://localhost/api/nodes/${encodeURIComponent(ns1.host)}/prepare`, { method: "POST" }));
    expect(started.status).toBe(202);
    const { operation } = await started.json() as { operation: { id: string } };

    let final: { status: string; steps: Array<{ stepId: string; state: string; message: string }> } | undefined;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const polled = await handler(new Request(`http://localhost/api/operations/${operation.id}`));
      const body = await polled.json() as { operation: typeof final };
      final = body.operation;
      if (final?.status !== "running") break;
      await Bun.sleep(25);
    }

    expect(final?.status).toBe("succeeded");
    const dnsSteps = final!.steps.filter((step) => step.stepId.startsWith("dns-"));
    expect(dnsSteps.map((step) => step.stepId)).toEqual(["dns-zones", "dns-service", "dns-verify"]);
    expect(dnsSteps.every((step) => step.state === "completed")).toBe(true);
    expect(inventory.listDnsZoneFiles()).toHaveLength(2);
  });

  test("does not add DNS steps for a node without a nameserver flag", async () => {
    const inventory = makeInventory();
    const node = inventory.addNode({ host: "cp.example.com", user: "root", port: 22, role: "control-plane" });
    const handler = createApiHandler(inventory, {
      checkStatuses: async () => new Map(),
      prepareNode: async () => ({ mode: "control-plane", message: "ok" }),
    });
    const started = await handler(new Request(`http://localhost/api/nodes/${encodeURIComponent(node.host)}/prepare`, { method: "POST" }));
    const { operation } = await started.json() as { operation: { id: string } };
    let steps: Array<{ stepId: string }> = [];
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const polled = await handler(new Request(`http://localhost/api/operations/${operation.id}`));
      const body = await polled.json() as { operation: { status: string; steps: Array<{ stepId: string }> } };
      steps = body.operation.steps;
      if (body.operation.status !== "running") break;
      await Bun.sleep(20);
    }
    expect(steps.some((step) => step.stepId.startsWith("dns-"))).toBe(false);
  });
});

describe("manager image build", () => {
  test("informa no painel quando o app não tem Docker nem código-fonte", async () => {
    const handler = createApiHandler(makeInventory(), { managerImageConfig: null });

    const status = await handler(new Request("http://localhost/api/projects/net/image"));
    const statusBody = await status.json() as {
      capability: { available: boolean; reason: string };
      operation: unknown;
    };
    expect(status.status).toBe(200);
    expect(statusBody.capability.available).toBe(false);
    expect(statusBody.capability.reason).toContain("pasta do projeto");
    expect(statusBody.operation).toBeNull();

    const build = await handler(new Request("http://localhost/api/projects/net/image/build", { method: "POST" }));
    const buildBody = await build.json() as { code: string; recovery: string };
    expect(build.status).toBe(409);
    expect(buildBody.code).toBe("IMAGE_BUILD_UNAVAILABLE");
    expect(buildBody.recovery).toContain("docker compose");
  });

  test("executa o build e expõe o progresso até concluir", async () => {
    const inventory = makeInventory();
    inventory.addNode({ host: "cp.example.com", user: "root", port: 22, role: "control-plane" });
    const handler = createApiHandler(inventory, {
      managerImageConfig: {
        contextPath: "/workspace",
        socketPath: "/var/run/docker.sock",
        image: "kube-node-manager:local",
      },
      managerImageCapability: {
        available: true,
        image: "kube-node-manager:local",
        contextPath: "/workspace",
        reason: "",
      },
      buildManagerImage: async (_node, options) => {
        options?.onProgress?.({ stepId: "image-build", state: "completed", message: "Imagem construída com o código atual." });
        options?.onProgress?.({ stepId: "image-import", state: "completed", message: "Imagem importada." });
        return {
          image: "kube-node-manager:local",
          imageId: "sha256:abc",
          builtAt: "2026-11-03T12:00:00.000Z",
          imported: true,
          restarted: false,
          detail: "Imagem reconstruída e importada.",
        };
      },
    });

    const started = await handler(new Request("http://localhost/api/projects/net/image/build", { method: "POST" }));
    expect(started.status).toBe(202);

    let last: {
      state: string;
      steps: Array<{ stepId: string; state: string }>;
      result: { image: string } | null;
    } | null = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const polled = await handler(new Request("http://localhost/api/projects/net/image"));
      const body = await polled.json() as {
        operation: { state: string; steps: Array<{ stepId: string; state: string }>; result: { image: string } | null } | null;
      };
      last = body.operation;
      if (last?.state !== "running") break;
      await Bun.sleep(10);
    }

    expect(last?.state).toBe("succeeded");
    expect(last?.steps.map((step) => step.stepId)).toEqual(["image-build", "image-import"]);
    expect(last?.result?.image).toBe("kube-node-manager:local");

    const duplicate = await handler(new Request("http://localhost/api/projects/net/image/build", { method: "POST" }));
    expect(duplicate.status).toBe(202);
  });
});

describe("keycloak credentials", () => {
  test("devolve o usuário inicial e a senha guardada no inventário", async () => {
    const inventory = makeInventory();
    inventory.saveTsigSecret("keycloak-admin:auth", "segredo-123", new Date().toISOString());
    const handler = makeHandler(inventory);

    const response = await handler(new Request("http://localhost/api/projects/auth/keycloak-credentials"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      username: "admin",
      password: "segredo-123",
      consoleUrl: "https://auth.hoda5.com/admin/",
    });
  });

  test("explica como resolver quando a credencial ainda não existe", async () => {
    const handler = makeHandler(makeInventory());
    const response = await handler(new Request("http://localhost/api/projects/auth/keycloak-credentials"));
    const body = await response.json() as { error: string; recovery: string };
    expect(response.status).toBe(404);
    expect(body.recovery).toContain("preparação");
  });
});

describe("infraestrutura da VPS e do cluster", () => {
  const nodeSample = `HOST=vps1
OS_NAME=Ubuntu 24.04.1 LTS
KERNEL=6.8.0
UPTIME_SECONDS=3600
CORES=4
LOAD=0.40|0.30|0.20
CPU_USAGE=22
MEMORY=8000|6000|0|0
DISK_BEGIN
/|/dev/sda1|40|60|100
DISK_END
PROC_BEGIN
10|k3s-server|20.0|1024
PROC_END
SERVICES_BEGIN
k3s
SERVICES_END
METRICS_DONE`;

  const clusterSample = `NODES_BEGIN
vps1|True|4|8000000Ki|4|7800000Ki
NODES_END
TOP_NODES_BEGIN
vps1 500m 22% 2000Mi 25%
TOP_NODES_END
PODS_BEGIN
net|manager-1|vps1|Running|0 |100m/128Mi |250m/256Mi 
PODS_END
TOP_PODS_BEGIN
net manager-1 app 120m 300Mi
TOP_PODS_END
METRICS_DONE`;

  async function fakeSnapshot() {
    const { collectInfrastructure } = await import("../src/infrastructure.ts");
    return collectInfrastructure([
      { host: "vps1", user: "root", port: 22, role: "control-plane", dnsRole: "ns1", createdAt: "", updatedAt: "" },
    ], {
      now: () => new Date("2026-12-02T12:00:00.000Z"),
      runRemote: async (_node, script) => (script.includes("TOP_NODES_BEGIN") ? clusterSample : nodeSample),
    });
  }

  test("responde 409 com instrução quando não há nó cadastrado", async () => {
    const handler = makeHandler(makeInventory());
    const response = await handler(new Request("http://localhost/api/cluster/infrastructure"));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "NO_NODES",
      recovery: expect.stringContaining("control plane"),
    });
  });

  test("devolve o retrato da infraestrutura e reaproveita a leitura recente", async () => {
    const inventory = makeInventory();
    inventory.addNode({ host: "vps1", user: "root", port: 22, role: "control-plane" });
    let calls = 0;
    const snapshot = await fakeSnapshot();
    const handler = createApiHandler(inventory, {
      checkStatuses: async (nodes) => new Map(nodes.map((node) => [node.host, onlineStatus])),
      inspectHostKey: async () => ({ trusted: true }),
      collectInfrastructure: async () => {
        calls += 1;
        return snapshot;
      },
    });

    const first = await handler(new Request("http://localhost/api/cluster/infrastructure"));
    const second = await handler(new Request("http://localhost/api/cluster/infrastructure"));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(calls).toBe(1);
    expect(await first.json()).toMatchObject({
      snapshot: {
        totals: { nodes: 1, pods: 1, runningPods: 1, cpuCores: 4 },
        coverage: { nodesRead: 1, metricsServer: true },
      },
    });
  });
});

describe("metadados de deploy do projeto", () => {
  test("grava repositório e a URL principal, com extras opcionais", async () => {
    const inventory = makeInventory();
    const handler = makeHandler(inventory);

    const response = await handler(new Request("http://localhost/api/projects/net/metadata", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        repoUrl: "https://github.com/teintinu/teintinu-net",
        urls: "https://net.teintinu.com; https://www.net.teintinu.com",
      }),
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      project: {
        id: "net",
        repoUrl: "https://github.com/teintinu/teintinu-net",
        urls: ["https://net.teintinu.com", "https://www.net.teintinu.com"],
      },
    });
  });

  test("recusa sem repositório e não aceita URL sem https", async () => {
    const inventory = makeInventory();
    const handler = makeHandler(inventory);

    const withoutRepo = await handler(new Request("http://localhost/api/projects/net/metadata", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repoUrl: "", urls: "https://net.teintinu.com" }),
    }));
    expect(withoutRepo.status).toBe(400);
    expect(await withoutRepo.json()).toMatchObject({ field: "repoUrl" });

    const insecure = await handler(new Request("http://localhost/api/projects/net/metadata", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repoUrl: "https://github.com/teintinu/teintinu-net", urls: "http://net.teintinu.com" }),
    }));
    expect(insecure.status).toBe(400);
    expect(await insecure.json()).toMatchObject({ field: "urls" });

    const withoutUrl = await handler(new Request("http://localhost/api/projects/net/metadata", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repoUrl: "https://github.com/teintinu/teintinu-net", urls: "" }),
    }));
    expect(withoutUrl.status).toBe(400);
    expect(await withoutUrl.json()).toMatchObject({ field: "urls" });
  });

  test("projeto do sistema aceita somente os metadados de deploy", async () => {
    const inventory = makeInventory();
    const handler = makeHandler(inventory);

    const response = await handler(new Request("http://localhost/api/projects/net/metadata", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repoUrl: "https://github.com/teintinu/teintinu-net", urls: "https://net.teintinu.com" }),
    }));

    expect(response.status).toBe(200);
    const body = await response.json() as { project: { hostname: string; urls: string[] } };
    expect(body.project.hostname).toBe("net.teintinu.com");
    expect(body.project.urls).toEqual(["https://net.teintinu.com"]);
  });
});

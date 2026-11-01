import { randomUUID } from "node:crypto";
import type { Inventory } from "./inventory.ts";
import { validateNodeInput, type NodeInput } from "./node.ts";
import { checkNodesStatus, type NodeStatus } from "./status.ts";
import {
  generateManagedSshKeyPair,
  getManagedSshKeyStatus,
  inspectHostKey,
  trustHostKey,
} from "./ssh.ts";
import { explainSshFailure } from "./errors.ts";
import {
  PreparationError,
  prepareKubernetesNode,
  type PreparationProgress,
  type PreparationResult,
} from "./provision.ts";

interface ApiNode {
  host: string;
  user: string;
  port: number;
  role: "worker" | "control-plane";
  createdAt: string;
  updatedAt: string;
  status: NodeStatus;
}

interface ApiDependencies {
  checkStatuses?: typeof checkNodesStatus;
  inspectHostKey?: typeof inspectHostKey;
  trustHostKey?: typeof trustHostKey;
  prepareNode?: typeof prepareKubernetesNode;
  getSshKeyStatus?: typeof getManagedSshKeyStatus;
  generateSshKey?: typeof generateManagedSshKeyPair;
}

interface PreparationOperation {
  id: string;
  nodeHost: string;
  status: "running" | "succeeded" | "failed";
  phase: string;
  message: string;
  steps: Array<PreparationProgress & { state: "running" | "completed" | "skipped" | "failed" }>;
  result?: PreparationResult;
  error?: {
    code: string;
    message: string;
    recovery: string;
  };
}

export function createApiHandler(
  inventory: Inventory,
  dependencies: ApiDependencies = {},
): (request: Request) => Promise<Response> {
  const checkStatuses = dependencies.checkStatuses ?? checkNodesStatus;
  const inspectKey = dependencies.inspectHostKey ?? inspectHostKey;
  const trustKey = dependencies.trustHostKey ?? trustHostKey;
  const prepareNode = dependencies.prepareNode ?? prepareKubernetesNode;
  const getSshKeyStatus = dependencies.getSshKeyStatus ?? getManagedSshKeyStatus;
  const generateSshKey = dependencies.generateSshKey ?? generateManagedSshKeyPair;
  const operations = new Map<string, PreparationOperation>();
  const activeNodes = new Set<string>();

  return async (request) => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) {
      return json({ error: "Rota não encontrada." }, 404);
    }

    if (request.method !== "GET") {
      const origin = request.headers.get("origin");
      if (origin && origin !== url.origin) {
        return json({ error: "Origem não autorizada." }, 403);
      }
    }

    try {
      if (url.pathname === "/api/ssh-key" && request.method === "GET") {
        return json(await getSshKeyStatus());
      }

      if (url.pathname === "/api/ssh-key" && request.method === "POST") {
        return json({ generated: true, publicKey: await generateSshKey() });
      }

      if (url.pathname === "/api/nodes" && request.method === "GET") {
        const nodes = inventory.listNodes();
        const statuses = await checkStatuses(nodes);
        const apiNodes: ApiNode[] = nodes.map((node) => ({
          ...node,
          status: statuses.get(node.host) ?? {
            ssh: { state: "offline", detail: "status SSH indisponível" },
            kubernetes: "desconhecido",
          },
        }));
        return json({
          nodes: apiNodes,
          network: {
            total: apiNodes.length,
            sshOnline: apiNodes.filter((node) => node.status.ssh.state === "online").length,
            sshOffline: apiNodes.filter((node) => node.status.ssh.state === "offline").length,
            sshNotConfigured: apiNodes.filter((node) => node.status.ssh.state === "not-configured").length,
            kubernetesReady: apiNodes.filter((node) => node.status.kubernetes === "Ready").length,
            kubernetesUnknown: apiNodes.filter((node) => node.status.kubernetes === "desconhecido").length,
          },
        });
      }

      if (url.pathname === "/api/nodes" && request.method === "POST") {
        return await addNode(request, inventory, inspectKey, trustKey);
      }

      const operationAction = url.pathname.match(/^\/api\/operations\/([^/]+)$/);
      if (operationAction && request.method === "GET") {
        const operation = operations.get(decodeURIComponent(operationAction[1] ?? ""));
        return operation
          ? json({ operation })
          : json({ error: "A operação não existe ou expirou." }, 404);
      }

      const prepareAction = url.pathname.match(/^\/api\/nodes\/([^/]+)\/prepare$/);
      if (prepareAction && request.method === "POST") {
        const nodeHost = decodeURIComponent(prepareAction[1] ?? "");
        const nodes = inventory.listNodes();
        const node = nodes.find((candidate) => candidate.host === nodeHost);
        if (!node) {
          return json({ error: `Nó '${nodeHost}' não encontrado.` }, 404);
        }
        if (activeNodes.has(nodeHost)) {
          return json({ error: `A preparação de ${nodeHost} já está em andamento.` }, 409);
        }
        pruneOperations(operations);
        const operation: PreparationOperation = {
          id: randomUUID(),
          nodeHost,
          status: "running",
          phase: "queued",
          message: "Preparação iniciada.",
          steps: [],
        };
        operations.set(operation.id, operation);
        activeNodes.add(nodeHost);
        void prepareNode(node, nodes, (progress) => {
          updateProgress(operation, progress);
        })
          .then((result) => {
            operation.status = "succeeded";
            operation.phase = "complete";
            operation.message = result.message;
            operation.result = result;
          })
          .catch((error: unknown) => {
            operation.status = "failed";
            operation.phase = "failed";
            operation.error = preparationApiError(error);
            operation.message = operation.error.message;
            const activeStep = operation.steps.find((step) => step.state === "running");
            if (activeStep) {
              activeStep.state = "failed";
              activeStep.message = operation.error.message;
            }
          })
          .finally(() => activeNodes.delete(nodeHost));
        return json({ operation }, 202);
      }

      const nodeAction = url.pathname.match(/^\/api\/nodes\/([^/]+)(?:\/(control-plane))?$/);
      if (nodeAction && request.method === "PUT" && nodeAction[2]) {
        const nodeHost = decodeURIComponent(nodeAction[1] ?? "");
        const node = inventory.assignControlPlane(nodeHost);
        return json({ node });
      }

      if (nodeAction && request.method === "DELETE" && !nodeAction[2]) {
        const nodeHost = decodeURIComponent(nodeAction[1] ?? "");
        const body = await readJson(request);
        if (body.confirmed !== true) {
          return json({ error: "A exclusão exige confirmação explícita." }, 400);
        }
        const nodes = inventory.listNodes();
        const node = nodes.find((candidate) => candidate.host === nodeHost);
        if (!node) {
          return json({ error: `Nó '${nodeHost}' não encontrado.` }, 404);
        }
        if (node.role === "control-plane" && nodes.length > 1) {
          return json(
            { error: "Defina outro control plane antes de excluir este nó." },
            409,
          );
        }
        if (!inventory.removeNode(nodeHost)) {
          return json({ error: `Nó '${nodeHost}' não encontrado.` }, 404);
        }
        return json({ removed: nodeHost });
      }

      return json({ error: "Rota não encontrada." }, 404);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Erro inesperado.";
      if (error instanceof PreparationError) {
        return json(
          {
            error: error.message,
            code: error.code,
            recovery: error.recovery,
          },
          error.status,
        );
      }
      const problem = explainSshFailure(message);
      return json(
        {
          error: problem.message,
          code: problem.code,
          recovery: problem.recovery,
        },
        problem.status,
      );
    }
  };
}

function updateProgress(
  operation: PreparationOperation,
  progress: PreparationProgress,
): void {
  operation.phase = progress.phase;
  operation.message = progress.message;
  if (!progress.stepId || !progress.state) return;
  const index = operation.steps.findIndex((step) => step.stepId === progress.stepId);
  const step = { ...progress, state: progress.state };
  if (index < 0) operation.steps.push(step);
  else operation.steps[index] = step;
}

function preparationApiError(error: unknown): NonNullable<PreparationOperation["error"]> {
  if (error instanceof PreparationError) {
    return {
      code: error.code,
      message: error.message,
      recovery: error.recovery,
    };
  }
  const problem = explainSshFailure(error instanceof Error ? error.message : "");
  return {
    code: problem.code,
    message: problem.message,
    recovery: problem.recovery,
  };
}

function pruneOperations(operations: Map<string, PreparationOperation>): void {
  if (operations.size < 50) return;
  for (const [id, operation] of operations) {
    if (operation.status !== "running") operations.delete(id);
    if (operations.size < 40) break;
  }
}

async function addNode(
  request: Request,
  inventory: Inventory,
  inspectKey: typeof inspectHostKey,
  trustKey: typeof trustHostKey,
): Promise<Response> {
  const body = await readJson(request);
  const host = requiredString(body, "host");
  const user = requiredString(body, "user");
  const port = body.port === undefined ? 22 : parsePort(body.port);
  const role = inventory.listNodes().some((node) => node.role === "control-plane")
    ? "worker"
    : "control-plane";
  const input: NodeInput = validateNodeInput({
    host,
    user,
    port,
    role,
  });
  if (inventory.listNodes().some((node) => node.host === input.host)) {
    return json({ error: `O nó '${input.host}' já está cadastrado.` }, 409);
  }

  const target = { host: input.host, port: input.port };
  const inspection = await inspectKey(target);
  if (!inspection.trusted) {
    const approvedFingerprint = body.approvedFingerprint;
    if (
      typeof approvedFingerprint !== "string" ||
      !inspection.fingerprints.includes(approvedFingerprint)
    ) {
      return json(
        {
          code: "HOST_KEY_CONFIRMATION_REQUIRED",
          host: input.host,
          fingerprints: inspection.fingerprints,
          message: "Confira o fingerprint por um canal confiável antes de aceitá-lo.",
        },
        428,
      );
    }
    await trustKey(target, approvedFingerprint);
  }

  const node = inventory.addNode(input);
  return json({ node }, 201);
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const contentLength = Number(request.headers.get("content-length") ?? 0);
  if (contentLength > 16_384) {
    throw new Error("Corpo da requisição excede o limite.");
  }
  const text = await request.text();
  if (text.length > 16_384) {
    throw new Error("Corpo da requisição excede o limite.");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("JSON inválido.");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("O corpo JSON deve ser um objeto.");
  }
  return value as Record<string, unknown>;
}

function requiredString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Campo obrigatório inválido: ${key}.`);
  }
  return value.trim();
}

function parsePort(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error("A porta SSH deve ser um inteiro entre 1 e 65535.");
  }
  return value;
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

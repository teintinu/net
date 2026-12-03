import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Inventory } from "./inventory.ts";

/**
 * Contrato de saúde de todo projeto publicado: `/health` é a sonda de
 * liveness (o processo está vivo) e `/ready` é a de readiness (o processo
 * consegue atender: banco acessível e página presente). O Kubernetes só
 * envia tráfego para pods com `/ready` em 200, o que mantém a versão antiga
 * no ar durante o deploy até a nova ficar pronta.
 */
export const livenessPath = "/health";
export const readinessPath = "/ready";

/** Caminho absoluto da página, independente do diretório de execução. */
const pagePath = fileURLToPath(new URL("../public/index.html", import.meta.url));

export interface HealthState {
  startedAt: number;
  /** Marcado no SIGTERM: a sonda de readiness passa a responder 503. */
  draining: boolean;
}

export interface HealthCheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

export function createHealthState(now: () => number = Date.now): HealthState {
  return { startedAt: now(), draining: false };
}

export function isHealthPath(pathname: string): boolean {
  return pathname === livenessPath || pathname === readinessPath;
}

/** Checagens de readiness: baratas, somente leitura e sem dependências externas. */
export function readinessChecks(
  inventory: Inventory,
  fileExists: (path: string) => boolean = existsSync,
): HealthCheckResult[] {
  const checks: HealthCheckResult[] = [];
  try {
    inventory.ping();
    checks.push({
      name: "database",
      ok: true,
      detail: "Inventário SQLite acessível.",
    });
  } catch (error) {
    // O endpoint é público: registra o detalhe no log e devolve texto genérico.
    console.error(`Readiness: inventário indisponível (${error instanceof Error ? error.message : String(error)}).`);
    checks.push({
      name: "database",
      ok: false,
      detail: "Falha ao consultar o inventário.",
    });
  }
  const page = fileExists(pagePath);
  checks.push({
    name: "web",
    ok: page,
    detail: page ? "Página inicial disponível." : "A página inicial não está no container.",
  });
  return checks;
}

/**
 * Resposta HTTP das sondas. Nunca exige login: o kubelet acessa o pod direto
 * e o monitor externo também precisa consultar as duas rotas.
 */
export function healthResponse(
  state: HealthState,
  inventory: Inventory,
  pathname: string,
  now: () => number = Date.now,
  fileExists: (path: string) => boolean = existsSync,
): Response {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  };
  if (pathname === livenessPath) {
    return new Response(JSON.stringify({
      status: "ok",
      uptimeSeconds: Math.max(0, Math.round((now() - state.startedAt) / 1000)),
    }), { status: 200, headers });
  }
  if (state.draining) {
    return new Response(JSON.stringify({
      status: "draining",
      checks: [],
    }), { status: 503, headers });
  }
  const checks = readinessChecks(inventory, fileExists);
  const ready = checks.every((check) => check.ok);
  return new Response(JSON.stringify({
    status: ready ? "ready" : "not-ready",
    checks,
  }), { status: ready ? 200 : 503, headers });
}

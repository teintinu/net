import type { Inventory } from "./inventory.ts";
import {
  reconcileProjectDns,
  resolveProjectDnsTargets,
  type ProjectDnsReconcileResult,
} from "./project-dns.ts";

export const projectDnsReconcileIntervalMs = 5 * 60_000;

interface SchedulerOptions {
  intervalMs?: number;
  reconcile?: (options: { inventory: Inventory }) => Promise<ProjectDnsReconcileResult>;
}

export interface ProjectDnsScheduler {
  runNow(): Promise<void>;
  stop(): void;
}

/**
 * Reconcilia os registros DNS dos projetos com o cluster a cada 5 minutos e ao iniciar.
 * Falhas ficam registradas no estado do projeto e nunca removem DNS.
 */
export function startProjectDnsScheduler(
  inventory: Inventory,
  options: SchedulerOptions = {},
): ProjectDnsScheduler {
  const intervalMs = options.intervalMs ?? projectDnsReconcileIntervalMs;
  const reconcile = options.reconcile ?? reconcileProjectDns;
  if (!Number.isInteger(intervalMs) || intervalMs < 1) {
    throw new Error("O intervalo da reconciliação DNS deve ser um inteiro positivo.");
  }

  let activeRun: Promise<void> | null = null;
  const runNow = (): Promise<void> => {
    if (activeRun) return activeRun;
    activeRun = (async () => {
      for (const target of resolveProjectDnsTargets(inventory)) {
        try {
          await reconcile({ inventory, target });
        } catch (error) {
          const message = error instanceof Error ? error.message : "erro desconhecido";
          console.error(`Reconciliação DNS de ${target.hostname} falhou: ${message}`);
        }
      }
    })().finally(() => {
      activeRun = null;
    });
    return activeRun;
  };

  const timer = setInterval(() => void runNow(), intervalMs);
  void runNow();

  return {
    runNow,
    stop() {
      clearInterval(timer);
    },
  };
}

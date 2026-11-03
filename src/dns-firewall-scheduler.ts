import type { Inventory } from "./inventory.ts";
import type { ManagedNode } from "./node.ts";
import {
  testDnsFirewallFromPeer,
  type DnsFirewallCheck,
} from "./firewall-check.ts";

export const dnsFirewallCheckIntervalMs = 20 * 60_000;

interface SchedulerOptions {
  intervalMs?: number;
  testDnsFirewall?: typeof testDnsFirewallFromPeer;
}

export interface DnsFirewallScheduler {
  runNow(): Promise<void>;
  stop(): void;
}

export function startDnsFirewallScheduler(
  inventory: Inventory,
  options: SchedulerOptions = {},
): DnsFirewallScheduler {
  const intervalMs = options.intervalMs ?? dnsFirewallCheckIntervalMs;
  const testDnsFirewall = options.testDnsFirewall ?? testDnsFirewallFromPeer;
  if (!Number.isInteger(intervalMs) || intervalMs < 1) {
    throw new Error("O intervalo automático do teste DNS deve ser um inteiro positivo.");
  }

  let activeRun: Promise<void> | null = null;
  const runNow = (): Promise<void> => {
    if (activeRun) return activeRun;
    activeRun = runDueChecks(inventory, testDnsFirewall, intervalMs)
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "Erro desconhecido.";
        console.error(`Não foi possível executar a rotina automática de firewall DNS: ${message}`);
      })
      .finally(() => {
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

async function runDueChecks(
  inventory: Inventory,
  testDnsFirewall: typeof testDnsFirewallFromPeer,
  intervalMs: number,
): Promise<void> {
  const nodes = inventory.listNodes();
  const checks = inventory.listDnsFirewallChecks();
  for (const target of nodes.filter((node) => node.dnsRole === "ns1" || node.dnsRole === "ns2")) {
    const source = findSourceNode(target, nodes);
    if (!source) continue;

    const previousCheck = checks.find(
      (check) => check.sourceHost === source.host && check.targetHost === target.host,
    );
    if (previousCheck && Date.now() - Date.parse(previousCheck.checkedAt) < intervalMs) {
      continue;
    }

    try {
      const check: DnsFirewallCheck = await testDnsFirewall(source, target);
      inventory.saveDnsFirewallCheck(check);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Erro desconhecido.";
      console.error(
        `Teste automático de firewall DNS falhou (${source.host} -> ${target.host}): ${message}`,
      );
    }
  }
}

function findSourceNode(target: ManagedNode, nodes: ManagedNode[]): ManagedNode | undefined {
  // O teste só é válido entre os dois nameservers atribuídos: outro nó não prova o caminho NS1 ↔ NS2.
  const peerRole = target.dnsRole === "ns1" ? "ns2" : "ns1";
  return nodes.find((node) => node.host !== target.host && node.dnsRole === peerRole);
}

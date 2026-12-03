import { createInventory } from "./src/inventory.ts";
import { createHealthState } from "./src/health.ts";
import { startServer } from "./src/server.ts";
import { startDnsFirewallScheduler, type DnsFirewallScheduler } from "./src/dns-firewall-scheduler.ts";
import { startProjectDnsScheduler, type ProjectDnsScheduler } from "./src/project-dns-scheduler.ts";
import { startDnsServiceScheduler, type DnsServiceScheduler } from "./src/dns-service-runner.ts";
import { startPublicationScheduler, type PublicationScheduler } from "./src/publication-runner.ts";
import { detectRuntimeContext } from "./src/runtime-context.ts";

const inventory = createInventory();
const health = createHealthState();
let server: ReturnType<typeof startServer> | undefined;
let firewallScheduler: DnsFirewallScheduler | undefined;
let projectDnsScheduler: ProjectDnsScheduler | undefined;
let dnsServiceScheduler: DnsServiceScheduler | undefined;
let publicationScheduler: PublicationScheduler | undefined;

try {
  server = startServer(inventory, health);
  // Quando o inventário é operado pelo manager publicado no cluster, o app local
  // fica apenas como console/build e não disputa SSH com o outro scheduler.
  const runtime = detectRuntimeContext();
  const schedulersEnabled = runtime.schedulersEnabled;
  if (schedulersEnabled) {
    firewallScheduler = startDnsFirewallScheduler(inventory);
    projectDnsScheduler = startProjectDnsScheduler(inventory);
    dnsServiceScheduler = startDnsServiceScheduler(inventory);
    publicationScheduler = startPublicationScheduler(inventory);
  } else {
    console.log("Schedulers locais desativados (KUBE_NODE_MANAGER_DISABLE_SCHEDULERS=1).");
  }
  console.log(`kube-node-manager (${runtime.kind}) disponível em http://127.0.0.1:${server.port}`);
} catch (error) {
  firewallScheduler?.stop();
  projectDnsScheduler?.stop();
  dnsServiceScheduler?.stop();
  publicationScheduler?.stop();
  inventory.close();
  const message = error instanceof Error ? error.message : "Erro inesperado.";
  console.error(`Não foi possível iniciar o servidor: ${message}`);
  process.exitCode = 1;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    // Primeiro sai do balanceamento (/ready = 503), depois encerra o servidor:
    // o pod antigo só deixa de atender quando nenhum tráfego novo chega nele.
    health.draining = true;
    firewallScheduler?.stop();
    projectDnsScheduler?.stop();
    dnsServiceScheduler?.stop();
    publicationScheduler?.stop();
    server?.stop();
    inventory.close();
  });
}

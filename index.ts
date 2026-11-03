import { createInventory } from "./src/inventory.ts";
import { startServer } from "./src/server.ts";
import { startDnsFirewallScheduler, type DnsFirewallScheduler } from "./src/dns-firewall-scheduler.ts";
import { startProjectDnsScheduler, type ProjectDnsScheduler } from "./src/project-dns-scheduler.ts";
import { startDnsServiceScheduler, type DnsServiceScheduler } from "./src/dns-service-runner.ts";
import { startPublicationScheduler, type PublicationScheduler } from "./src/publication-runner.ts";

const inventory = createInventory();
let server: ReturnType<typeof startServer> | undefined;
let firewallScheduler: DnsFirewallScheduler | undefined;
let projectDnsScheduler: ProjectDnsScheduler | undefined;
let dnsServiceScheduler: DnsServiceScheduler | undefined;
let publicationScheduler: PublicationScheduler | undefined;

try {
  server = startServer(inventory);
  firewallScheduler = startDnsFirewallScheduler(inventory);
  projectDnsScheduler = startProjectDnsScheduler(inventory);
  dnsServiceScheduler = startDnsServiceScheduler(inventory);
  publicationScheduler = startPublicationScheduler(inventory);
  console.log(`kube-node-manager disponível em http://127.0.0.1:${server.port}`);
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
    firewallScheduler?.stop();
    projectDnsScheduler?.stop();
    dnsServiceScheduler?.stop();
    publicationScheduler?.stop();
    server?.stop();
    inventory.close();
  });
}

import { createInventory } from "./src/inventory.ts";
import { startServer } from "./src/server.ts";

const inventory = createInventory();
let server: ReturnType<typeof startServer> | undefined;

try {
  server = startServer(inventory);
  console.log(`kube-node-manager disponível em http://127.0.0.1:${server.port}`);
} catch (error) {
  inventory.close();
  const message = error instanceof Error ? error.message : "Erro inesperado.";
  console.error(`Não foi possível iniciar o servidor: ${message}`);
  process.exitCode = 1;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server?.stop();
    inventory.close();
  });
}

/**
 * Restauração offline do inventário do kube-node-manager a partir de um backup
 * criptografado (.knmbackup). Deve ser executada com o app parado.
 *
 * Uso:
 *   KUBE_NODE_MANAGER_BACKUP_PASSWORD='...' bun run scripts/restore.ts /caminho/arquivo.knmbackup
 *
 * A senha vem de variável de ambiente para não ficar no histórico do shell.
 * Nenhum conteúdo do backup é impresso: o comando apenas valida, restaura e informa
 * quantos arquivos foram gravados.
 */
import { readFile } from "node:fs/promises";
import { readEncryptedBackup, restoreEncryptedBackup, BackupFormatError, BackupPasswordError } from "../src/backup.ts";

const backupPath = process.argv[2];
const password = process.env.KUBE_NODE_MANAGER_BACKUP_PASSWORD;

if (!backupPath) {
  console.error("Informe o caminho do arquivo .knmbackup: bun run scripts/restore.ts <arquivo>");
  process.exit(2);
}
if (!password) {
  console.error("Defina KUBE_NODE_MANAGER_BACKUP_PASSWORD com a senha usada na exportação.");
  process.exit(2);
}

try {
  const bytes = new Uint8Array(await readFile(backupPath));
  const payload = await readEncryptedBackup(bytes, password);
  const restored = await restoreEncryptedBackup(payload);
  console.log(`Backup de ${payload.manifest.createdAt} restaurado.`);
  console.log(`Arquivos: ${restored.map(({ slot }) => slot).join(", ")}.`);
  console.log(`Zonas no backup: ${payload.manifest.secrets.zones.join(", ") || "nenhuma"}.`);
  console.log("Reinicie o app para carregar o inventário restaurado. As confirmações manuais de glue e o estado do BIND9 voltam como estavam na exportação.");
} catch (error) {
  if (error instanceof BackupPasswordError || error instanceof BackupFormatError) {
    console.error(`Não foi possível restaurar: ${error.message}`);
    process.exit(1);
  }
  const message = error instanceof Error ? error.message : "erro desconhecido";
  console.error(`Falha ao restaurar o backup: ${message}`);
  process.exit(1);
}

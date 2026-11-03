import type { Inventory } from "./inventory.ts";
import type { ManagedNode } from "./node.ts";
import {
  DnsServiceError,
  checkDnsService,
  chooseDnsContext,
  generateTransferSecret,
  prepareAuthoritativeDns,
  type DnsServiceCheck,
  type DnsServiceStatus,
  type DnsPreparationProgress,
} from "./dns-service.ts";
import type { ManagedDnsZoneName } from "./dns-zones.ts";
import { ensureBaseZones } from "./dns-bootstrap.ts";
import { getDefaultDatabasePath } from "./inventory.ts";

export const dnsServiceReconcileIntervalMs = 2 * 60_000;
const retryBackoffMs = 10 * 60_000;
const maximumAttemptsBeforeBackoff = 3;
const transferSecretName = "dns-transfer";
const operationsSettingKey = "dns-service-operations";

export interface DnsStepView {
  stepId: string;
  state: "running" | "completed" | "skipped" | "failed";
  message: string;
}

export interface DnsServiceOperationView {
  host: string;
  role: "ns1" | "ns2";
  state: "idle" | "checking" | "installing" | "prepared" | "failed";
  phase: string;
  message: string;
  steps: DnsStepView[];
  updatedAt: string;
  attempts: number;
  nextAttemptAt: string | null;
}

type OperationMap = Record<string, DnsServiceOperationView>;

export interface ConvergeDependencies {
  check?: typeof checkDnsService;
  prepare?: typeof prepareAuthoritativeDns;
  ensureZones?: typeof ensureBaseZones;
  now?: () => Date;
}

/**
 * Converge o serviço autoritativo sem intervenção: verifica cada nameserver, instala
 * quando necessário, valida o resultado e registra o progresso. Falhas não deixam o
 * serviço "esquecido": a próxima rodada tenta de novo (com backoff progressivo) e,
 * se a inspeção remota mostrar que a instalação terminou, o estado é corrigido.
 */
export async function convergeDnsServices(
  inventory: Inventory,
  dependencies: ConvergeDependencies = {},
): Promise<DnsServiceOperationView[]> {
  const check = dependencies.check ?? checkDnsService;
  const prepare = dependencies.prepare ?? prepareAuthoritativeDns;
  const ensureZones = dependencies.ensureZones ?? ensureBaseZones;
  const now = dependencies.now ?? (() => new Date());
  const operations = readOperations(inventory);
  const nodes = inventory.listNodes();
  const ns1 = nodes.find((node) => node.dnsRole === "ns1");
  const ns2 = nodes.find((node) => node.dnsRole === "ns2");

  if (!ns1 || !ns2) {
    for (const [host, operation] of Object.entries(operations)) {
      if (!nodes.some((node) => node.host === host)) delete operations[host];
    }
    writeOperations(inventory, operations);
    return Object.values(operations);
  }

  let zoneNames: ManagedDnsZoneName[] = inventory.listDnsZoneFiles().map((file) => file.zone);
  if (zoneNames.length < 2) {
    try {
      await ensureZones(inventory);
      zoneNames = inventory.listDnsZoneFiles().map((file) => file.zone);
    } catch (error) {
      for (const node of [ns1, ns2]) {
        operations[node.host] = {
          ...(operations[node.host] ?? emptyOperation(node)),
          state: "failed",
          phase: "zones",
          message: error instanceof Error ? error.message : "Não foi possível criar as zonas base.",
          updatedAt: now().toISOString(),
          nextAttemptAt: new Date(now().getTime() + dnsServiceReconcileIntervalMs).toISOString(),
        };
      }
      writeOperations(inventory, operations);
      return Object.values(operations);
    }
  }
  if (zoneNames.length < 2) {
    writeOperations(inventory, operations);
    return Object.values(operations);
  }

  // O primário precisa estar ativo antes do secundário conseguir transferir as zonas.
  for (const node of [ns1, ns2]) {
    const role = node.dnsRole as "ns1" | "ns2";
    const previous = operations[node.host];
    const startedAt = now();
    if (previous?.nextAttemptAt && Date.parse(previous.nextAttemptAt) > startedAt.getTime()) {
      continue;
    }
    const running: DnsServiceOperationView = {
      ...(previous ?? emptyOperation(node)),
      host: node.host,
      role,
      state: "checking",
      phase: "checking",
      message: "Verificando automaticamente o estado do BIND9.",
      steps: [],
      updatedAt: startedAt.toISOString(),
    };
    operations[node.host] = running;
    writeOperations(inventory, operations);

    let inspection: DnsServiceCheck;
    try {
      inspection = await check(node, role);
      inventory.saveDnsServiceCheck(inspection);
    } catch (error) {
      operations[node.host] = failedOperation(running, error, now);
      writeOperations(inventory, operations);
      continue;
    }

    if (isServiceReady(inspection, role)) {
      operations[node.host] = preparedOperation(running, inspection, now);
      saveStatusFromCheck(inventory, inspection, now);
      writeOperations(inventory, operations);
      continue;
    }

    const installing: DnsServiceOperationView = {
      ...running,
      state: "installing",
      phase: "installing",
      message: inspection.installed
        ? "BIND9 detectado; aplicando a configuração e publicando as zonas."
        : "BIND9 não encontrado; instalando e configurando automaticamente.",
      steps: [],
      updatedAt: now().toISOString(),
    };
    operations[node.host] = installing;
    writeOperations(inventory, operations);

    const secret = inventory.getTsigSecret(transferSecretName) ?? generateTransferSecret();
    if (!inventory.getTsigSecret(transferSecretName)) {
      inventory.saveTsigSecret(transferSecretName, secret, now().toISOString());
    }
    try {
      const context = chooseDnsContext(node, inventory.listNodes(), inventory.listDnsZoneFiles(), secret);
      const result = await prepare(node, context, (progress: DnsPreparationProgress) => {
        const current = operations[node.host] ?? installing;
        operations[node.host] = {
          ...current,
          phase: progress.phase,
          message: progress.message,
          steps: mergeStep(current.steps, progress),
          updatedAt: now().toISOString(),
        };
        writeOperations(inventory, operations);
      });
      const fresh = await check(node, role).catch(() => null);
      if (fresh) {
        inventory.saveDnsServiceCheck(fresh);
        if (fresh.dnssecSigned || role === "ns2") {
          inventory.saveDnsServiceStatus({
            ...result.status,
            bindVersion: fresh.bindVersion ?? result.status.bindVersion,
            zones: fresh.zonesAnswered.length > 0 ? fresh.zonesAnswered : result.status.zones,
            dnssec: fresh.dnssecSigned ? { signed: true, keys: result.status.dnssec.keys } : result.status.dnssec,
            dsRecords: fresh.dsRecords.length > 0 ? fresh.dsRecords : result.status.dsRecords,
            verifiedAt: fresh.checkedAt,
          });
        } else {
          inventory.saveDnsServiceStatus(result.status);
        }
      } else {
        inventory.saveDnsServiceStatus(result.status);
      }
      operations[node.host] = {
        ...(operations[node.host] ?? installing),
        state: "prepared",
        phase: "complete",
        message: fresh && !fresh.dnssecSigned && role === "ns1"
          ? "BIND9 instalado e servindo as zonas, mas o DNSSEC ainda não está assinado. A verificação automática vai reaplicar a configuração até a assinatura aparecer."
          : result.message,
        updatedAt: now().toISOString(),
        attempts: 0,
        nextAttemptAt: null,
      };
    } catch (error) {
      // Antes de registrar falha, confirma o estado real: um timeout pode acontecer
      // depois de a instalação já ter sido aplicada.
      const converged = await recoverFromFailure(inventory, node, role, check, now);
      if (converged) {
        operations[node.host] = preparedOperation(operations[node.host] ?? installing, converged, now);
        saveStatusFromCheck(inventory, converged, now);
      } else {
        operations[node.host] = failedOperation(operations[node.host] ?? installing, error, now);
        inventory.saveDnsServiceStatus({
          host: node.host,
          role,
          status: "failed",
          bindVersion: null,
          zones: zoneNames,
          dnssec: { signed: false, keys: [] },
          dsRecords: [],
          message: operations[node.host]!.message,
          verifiedAt: null,
        });
      }
    }
    writeOperations(inventory, operations);
  }

  return Object.values(operations);
}

export function readDnsServiceOperations(inventory: Inventory): DnsServiceOperationView[] {
  const nodes = inventory.listNodes();
  return Object.values(readOperations(inventory))
    .filter((operation) => nodes.some((node) => node.host === operation.host))
    .sort((left, right) => left.role.localeCompare(right.role));
}

async function recoverFromFailure(
  inventory: Inventory,
  node: ManagedNode,
  role: "ns1" | "ns2",
  check: typeof checkDnsService,
  now: () => Date,
): Promise<DnsServiceCheck | null> {
  try {
    const inspection = await check(node, role);
    inventory.saveDnsServiceCheck(inspection);
    return isServiceReady(inspection, role) ? inspection : null;
  } catch {
    return null;
  }
}

function isServiceReady(inspection: DnsServiceCheck, role: "ns1" | "ns2"): boolean {
  const zonesAnswered = inspection.zonesAnswered.length >= 2;
  const secondaryOk = role === "ns1" || inspection.secondaryConfirmed;
  // O primário só é considerado pronto quando as zonas estão assinadas (DNSSEC), porque
  // o DS publicado no registrador depende disso. Sem assinatura a automação reconfigura.
  const dnssecOk = role === "ns2" || (inspection.dnssecSigned && inspection.dsRecords.length > 0);
  return inspection.installed &&
    inspection.serviceActive &&
    inspection.managedConfig &&
    zonesAnswered &&
    secondaryOk &&
    dnssecOk;
}

function saveStatusFromCheck(
  inventory: Inventory,
  inspection: DnsServiceCheck,
  now: () => Date,
): void {
  const status: DnsServiceStatus = {
    host: inspection.host,
    role: inspection.role,
    status: "prepared",
    bindVersion: inspection.bindVersion,
    zones: inspection.zonesAnswered.length > 0
      ? inspection.zonesAnswered
      : (["hoda5.com", "teintinu.com"] as ManagedDnsZoneName[]),
    dnssec: { signed: inspection.dnssecSigned, keys: [] },
    dsRecords: inspection.dsRecords,
    message: "Serviço autoritativo validado por inspeção automática.",
    verifiedAt: inspection.checkedAt,
    updatedAt: now().toISOString(),
  };
  inventory.saveDnsServiceStatus(status);
}

function preparedOperation(
  operation: DnsServiceOperationView,
  inspection: DnsServiceCheck,
  now: () => Date,
): DnsServiceOperationView {
  return {
    ...operation,
    state: "prepared",
    phase: "complete",
    message: `${inspection.bindVersion ?? "BIND9"} ativo em ${inspection.host} · ${inspection.zonesAnswered.length}/2 zonas respondendo${inspection.dnssecSigned ? (inspection.role === "ns2" ? " · zonas assinadas replicadas" : " · DNSSEC assinado") : ""}${inspection.secondaryConfirmed ? " · secundário confirmado" : ""}.`,
    updatedAt: now().toISOString(),
    attempts: 0,
    nextAttemptAt: null,
  };
}

function failedOperation(
  operation: DnsServiceOperationView,
  error: unknown,
  now: () => Date,
): DnsServiceOperationView {
  const attempts = operation.attempts + 1;
  const backoff = attempts >= maximumAttemptsBeforeBackoff ? retryBackoffMs : dnsServiceReconcileIntervalMs;
  const serviceError = error instanceof DnsServiceError ? error : null;
  const stepLabel = operation.phase && operation.phase !== "failed" ? ` (etapa ${operation.phase})` : "";
  const message = serviceError
    ? `${serviceError.message}${stepLabel} ${serviceError.recovery}`
    : error instanceof Error
      ? `Falha${stepLabel}: ${error.message} O app confere o estado real e tenta de novo automaticamente.`
      : `Falha desconhecida${stepLabel} na preparação do BIND9; nova tentativa automática em instantes.`;
  return {
    ...operation,
    state: "failed",
    phase: "failed",
    message,
    updatedAt: now().toISOString(),
    attempts,
    nextAttemptAt: new Date(now().getTime() + backoff).toISOString(),
    steps: operation.steps.map((step) =>
      step.state === "running" ? { ...step, state: "failed", message } : step,
    ),
  };
}

function mergeStep(steps: DnsStepView[], progress: DnsPreparationProgress): DnsStepView[] {
  if (!progress.stepId || !progress.state) return steps;
  const next: DnsStepView = {
    stepId: progress.stepId,
    state: progress.state,
    message: progress.message,
  };
  const index = steps.findIndex((step) => step.stepId === progress.stepId);
  if (index < 0) return [...steps, next];
  return steps.map((step, position) => (position === index ? next : step));
}

function emptyOperation(node: ManagedNode): DnsServiceOperationView {
  return {
    host: node.host,
    role: node.dnsRole === "ns2" ? "ns2" : "ns1",
    state: "idle",
    phase: "idle",
    message: "Aguardando a verificação automática.",
    steps: [],
    updatedAt: new Date().toISOString(),
    attempts: 0,
    nextAttemptAt: null,
  };
}

function readOperations(inventory: Inventory): OperationMap {
  const raw = inventory.getSetting(operationsSettingKey);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return parsed as OperationMap;
  } catch {
    return {};
  }
}

function writeOperations(inventory: Inventory, operations: OperationMap): void {
  inventory.setSetting(operationsSettingKey, JSON.stringify(operations));
}

export interface DnsServiceScheduler {
  runNow(): Promise<void>;
  stop(): void;
}

/** Verifica e instala automaticamente o BIND9 conforme o estado real de cada nameserver. */
export function startDnsServiceScheduler(
  inventory: Inventory,
  options: { intervalMs?: number; converge?: typeof convergeDnsServices } = {},
): DnsServiceScheduler {
  const intervalMs = options.intervalMs ?? dnsServiceReconcileIntervalMs;
  const converge = options.converge ?? convergeDnsServices;
  if (!Number.isInteger(intervalMs) || intervalMs < 1) {
    throw new Error("O intervalo da verificação automática do BIND9 deve ser um inteiro positivo.");
  }
  let activeRun: Promise<void> | null = null;
  const runNow = (): Promise<void> => {
    if (activeRun) return activeRun;
    activeRun = converge(inventory)
      .then(() => undefined)
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "erro desconhecido";
        console.error(`Verificação automática do BIND9 falhou: ${message}`);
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

export const dnsServiceStatePath = getDefaultDatabasePath;

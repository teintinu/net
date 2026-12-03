import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertCircle,
  Check,
  Cpu,
  Database,
  HardDrive,
  LoaderCircle,
  MemoryStick,
  RefreshCw,
  Server,
  ShieldAlert,
  Wrench,
} from "lucide-react";
import type {
  ClusterNodeMetric,
  ConsumptionEntry,
  InfrastructureSnapshot,
  NodeInfrastructure,
  Optimization,
  PodConsumption,
} from "../src/infrastructure.ts";

interface InfrastructureResponse {
  snapshot?: InfrastructureSnapshot;
  error?: string;
  recovery?: string;
}

const refreshIntervalMs = 30_000;

/**
 * Seção de infraestrutura (VPS + cluster) dentro do painel. Toda a leitura é
 * feita pela API do app (somente leitura por SSH e kubectl).
 */
export function InfrastructureSection() {
  const [snapshot, setSnapshot] = useState<InfrastructureSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [recovery, setRecovery] = useState("");
  const [lastAttemptAt, setLastAttemptAt] = useState<string | null>(null);
  const busyRef = useRef(false);

  const load = useCallback(async (mode: "initial" | "manual" | "auto" = "manual") => {
    if (busyRef.current) return;
    busyRef.current = true;
    if (mode === "manual") setRefreshing(true);
    try {
      const response = await fetch("/api/cluster/infrastructure", { cache: "no-store" });
      const body = await response.json().catch(() => ({})) as InfrastructureResponse;
      setLastAttemptAt(new Date().toISOString());
      if (!response.ok || !body.snapshot) {
        setError(body.error ?? "Não foi possível ler a infraestrutura agora.");
        setRecovery(body.recovery ?? "");
        return;
      }
      setSnapshot(body.snapshot);
      setError("");
      setRecovery("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Falha ao consultar a infraestrutura.");
      setRecovery("Confirme se o app está respondendo; a leitura é feita pelo próprio painel.");
    } finally {
      busyRef.current = false;
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load("initial");
    const timer = window.setInterval(() => void load("auto"), refreshIntervalMs);
    return () => window.clearInterval(timer);
  }, [load]);

  const findings = snapshot?.recommendations ?? [];
  const critical = findings.filter((finding) => finding.severity === "critical").length;
  const warnings = findings.filter((finding) => finding.severity === "warning").length;
  return (
    <section id="infraestrutura" className="mb-8">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex items-center gap-2.5">
            <span className="flex size-9 items-center justify-center rounded-xl border border-sky-400/20 bg-sky-400/10 text-sky-300">
              <Activity size={18} strokeWidth={1.9} />
            </span>
            <div>
              <h2 className="text-base font-semibold text-slate-100">Infraestrutura</h2>
              <p className="mt-0.5 text-xs text-slate-500">
                CPU, memória, disco e consumo dos serviços — leitura somente, direto das VPS e do cluster
              </p>
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[11px] text-slate-500">
            {snapshot?.readAt ? `lido às ${formatTime(snapshot.readAt)} · atualiza a cada 30 s` : "atualiza a cada 30 s"}
          </span>
          <button
            type="button"
            onClick={() => void load("manual")}
            disabled={refreshing}
            className="inline-flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2.5 text-sm font-medium text-slate-200 transition hover:border-slate-600 hover:bg-slate-800 disabled:opacity-60"
          >
            <RefreshCw size={15} className={refreshing ? "animate-spin" : ""} />
            Atualizar
          </button>
        </div>
      </div>

        {(error || recovery) && (
          <div className="mb-6 flex items-start gap-3 rounded-xl border border-rose-400/20 bg-rose-400/5 px-4 py-3 text-sm text-rose-200">
            <AlertCircle size={17} className="mt-0.5 shrink-0" />
            <div className="flex-1">
              <p>{error}</p>
              {recovery && <p className="mt-1 text-xs text-rose-200/70">{recovery}</p>}
            </div>
          </div>
        )}

        {loading && !snapshot ? (
          <div className="rounded-2xl border border-slate-800 bg-slate-900/55 px-6 py-20 text-center text-sm text-slate-400">
            <LoaderCircle size={20} className="mx-auto mb-3 animate-spin text-emerald-300" />
            Lendo CPU, memória, disco e pods...
          </div>
        ) : snapshot ? (
          <div className="space-y-6">
            <Summary snapshot={snapshot} critical={critical} warnings={warnings} />

            <section className="rounded-2xl border border-slate-800/90 bg-slate-900/55 shadow-lg shadow-black/10">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 px-5 py-4 sm:px-6">
                <div className="flex items-center gap-2.5">
                  <Wrench size={17} className="text-amber-300" />
                  <h2 className="text-base font-semibold">O que precisa ser otimizado</h2>
                  <span className="rounded-md border border-slate-700/80 bg-slate-800/70 px-2 py-0.5 text-xs tabular-nums text-slate-400">
                    {findings.length}
                  </span>
                </div>
                <span className="text-[11px] text-slate-500">
                  {snapshot.readAt ? `lido às ${formatTime(snapshot.readAt)}` : "aguardando leitura"}
                </span>
              </div>
              <div className="divide-y divide-slate-800/60">
                {findings.length === 0 ? (
                  <p className="px-5 py-8 text-center text-sm text-slate-400">Nenhum achado nesta leitura.</p>
                ) : findings.map((finding) => (
                  <Finding key={finding.id} finding={finding} />
                ))}
              </div>
            </section>

            <section>
              <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
                <h2 className="text-base font-semibold">VPS</h2>
                <p className="text-[11px] text-slate-500">
                  {snapshot.coverage.nodesRead}/{snapshot.coverage.nodesTotal} nós lidos
                  {snapshot.coverage.nodesFailed > 0 ? ` · ${snapshot.coverage.nodesFailed} sem leitura` : ""}
                </p>
              </div>
              <div className="grid gap-4 lg:grid-cols-2">
                {snapshot.nodes.map((node) => <NodeCard key={node.host} node={node} />)}
              </div>
            </section>

            <section className="grid gap-4 lg:grid-cols-2">
              <Consumers
                title="Serviços que mais usam CPU"
                icon={<Cpu size={16} className="text-sky-300" />}
                entries={snapshot.consumers.cpu}
                metric="cpu"
                metricsServer={snapshot.coverage.metricsServer}
              />
              <Consumers
                title="Serviços que mais usam memória"
                icon={<MemoryStick size={16} className="text-violet-300" />}
                entries={snapshot.consumers.memory}
                metric="memory"
                metricsServer={snapshot.coverage.metricsServer}
              />
            </section>

            <ClusterNodes
              nodes={snapshot.cluster.nodes}
              error={snapshot.cluster.error}
              metricsServer={snapshot.cluster.metricsServer}
              pods={snapshot.cluster.pods}
            />

            <p className="pb-2 text-center text-[11px] leading-relaxed text-slate-600">
              Leitura somente: nada é instalado, reiniciado ou alterado. Atualiza a cada 30 segundos
              {lastAttemptAt ? ` · última tentativa ${formatTime(lastAttemptAt)}` : ""}.
            </p>
          </div>
        ) : null}
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Blocos                                                              */
/* ------------------------------------------------------------------ */

function Summary({
  snapshot,
  critical,
  warnings,
}: {
  snapshot: InfrastructureSnapshot;
  critical: number;
  warnings: number;
}) {
  const totals = snapshot.totals;
  return (
    <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
      <MetricCard
        icon={<Cpu size={17} />}
        label="Processador"
        value={totals.cpuUsagePercent === null ? "—" : formatPercent(totals.cpuUsagePercent)}
        caption={`${formatNumber(totals.cpuCores)} vCPU no total`}
        percent={totals.cpuUsagePercent}
        tone="sky"
      />
      <MetricCard
        icon={<MemoryStick size={17} />}
        label="Memória"
        value={formatMiB(totals.memoryUsedMiB)}
        caption={`de ${formatMiB(totals.memoryTotalMiB)} (${formatPercent(totals.memoryUsagePercent ?? 0)})`}
        percent={totals.memoryUsagePercent}
        tone="violet"
      />
      <MetricCard
        icon={<HardDrive size={17} />}
        label="Disco raiz"
        value={formatGiB(totals.diskUsedGiB)}
        caption={`de ${formatGiB(totals.diskTotalGiB)} (${formatPercent(totals.diskUsagePercent ?? 0)})`}
        percent={totals.diskUsagePercent}
        tone="amber"
      />
      <MetricCard
        icon={<Server size={17} />}
        label="Pods"
        value={String(totals.runningPods)}
        caption={`${totals.pods} no total · ${plural(critical, "crítico", "críticos")}, ${plural(warnings, "alerta", "alertas")}`}
        percent={null}
        tone="emerald"
      />
    </section>
  );
}

function MetricCard({
  icon,
  label,
  value,
  caption,
  percent,
  tone,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  caption: string;
  percent: number | null;
  tone: "sky" | "violet" | "amber" | "emerald";
}) {
  const tones = {
    sky: "border-sky-400/20 bg-sky-400/5 text-sky-300",
    violet: "border-violet-400/20 bg-violet-400/5 text-violet-300",
    amber: "border-amber-400/20 bg-amber-400/5 text-amber-300",
    emerald: "border-emerald-400/20 bg-emerald-400/5 text-emerald-300",
  } as const;
  return (
    <div className="rounded-2xl border border-slate-800/90 bg-slate-900/55 p-5 shadow-lg shadow-black/10">
      <div className="flex items-center gap-2">
        <span className={`flex size-8 items-center justify-center rounded-lg border ${tones[tone]}`}>{icon}</span>
        <p className="text-[11px] font-medium uppercase tracking-[0.14em] text-slate-500">{label}</p>
      </div>
      <p className="mt-3 text-2xl font-semibold tabular-nums text-slate-100">{value}</p>
      <p className="mt-1 text-[11px] text-slate-500">{caption}</p>
      {percent !== null && <Meter percent={percent} className="mt-3" />}
    </div>
  );
}

function NodeCard({ node }: { node: NodeInfrastructure }) {
  const rootDisk = node.disks.find((disk) => disk.mount === "/") ?? node.disks[0];
  return (
    <article className="rounded-2xl border border-slate-800/90 bg-slate-900/55 p-5 shadow-lg shadow-black/10">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <Server size={16} className="text-slate-400" />
          <div>
            <h3 className="text-sm font-semibold text-slate-100">{node.host}</h3>
            <p className="text-[11px] text-slate-500">
              {node.role === "control-plane" ? "Control plane" : "Worker"}
              {node.osName ? ` · ${node.osName}` : ""}
              {node.uptimeSeconds > 0 ? ` · no ar há ${formatUptime(node.uptimeSeconds)}` : ""}
            </p>
          </div>
        </div>
        {node.error && (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-400/20 bg-rose-400/5 px-2.5 py-1 text-[11px] text-rose-200">
            <AlertCircle size={12} /> sem leitura
          </span>
        )}
      </div>

      {node.error ? (
        <p className="mt-4 rounded-xl border border-rose-400/20 bg-rose-400/5 px-3 py-2.5 text-xs leading-relaxed text-rose-200/90">
          {node.error}
        </p>
      ) : (
        <>
          <div className="mt-4 space-y-3">
            <Bar
              label="CPU"
              value={formatPercent(node.cpu.usagePercent)}
              percent={node.cpu.usagePercent}
              detail={`${node.cpu.cores} vCPU · carga ${node.cpu.load1.toFixed(2)} / ${node.cpu.load5.toFixed(2)} / ${node.cpu.load15.toFixed(2)}`}
            />
            <Bar
              label="Memória"
              value={`${formatMiB(node.memory.usedMiB)} / ${formatMiB(node.memory.totalMiB)}`}
              percent={node.memory.usagePercent}
              detail={
                node.memory.swapTotalMiB > 0
                  ? `swap ${formatMiB(node.memory.swapUsedMiB)} de ${formatMiB(node.memory.swapTotalMiB)}`
                  : "sem swap configurado"
              }
            />
            {rootDisk && (
              <Bar
                label={`Disco ${rootDisk.mount}`}
                value={`${formatGiB(rootDisk.usedGiB)} / ${formatGiB(rootDisk.totalGiB)}`}
                percent={rootDisk.usagePercent}
                detail={`${formatGiB(rootDisk.availableGiB)} livres`}
              />
            )}
          </div>

          {node.disks.length > 1 && (
            <ul className="mt-4 space-y-1 border-t border-slate-800/70 pt-3 text-[11px] text-slate-400">
              {node.disks
                .filter((disk) => disk.mount !== rootDisk?.mount)
                .slice(0, 3)
                .map((disk) => (
                  <li key={disk.mount} className="flex items-center justify-between gap-3">
                    <span className="truncate font-mono text-[11px] text-slate-500">{disk.mount}</span>
                    <span className={disk.usagePercent >= 85 ? "text-amber-300" : "text-slate-400"}>
                      {formatGiB(disk.usedGiB)} / {formatGiB(disk.totalGiB)} ({formatPercent(disk.usagePercent)})
                    </span>
                  </li>
                ))}
            </ul>
          )}

          {node.services.length > 0 && (
            <div className="mt-4 flex flex-wrap gap-1.5 border-t border-slate-800/70 pt-3">
              {node.services.slice(0, 8).map((service) => (
                <span key={service} className="rounded-md border border-slate-800 bg-slate-950/60 px-2 py-0.5 font-mono text-[10px] text-slate-400">
                  {service}
                </span>
              ))}
              {node.services.length > 8 && (
                <span className="px-1 py-0.5 text-[10px] text-slate-600">+{node.services.length - 8} serviços</span>
              )}
            </div>
          )}
        </>
      )}
    </article>
  );
}

function Bar({
  label,
  value,
  percent,
  detail,
}: {
  label: string;
  value: string;
  percent: number;
  detail: string;
}) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-slate-300">{label}</span>
        <span className="tabular-nums text-slate-400">{value}</span>
      </div>
      <Meter percent={percent} className="mt-1.5" />
      <p className="mt-1 text-[10px] text-slate-600">{detail}</p>
    </div>
  );
}

function Meter({ percent, className = "" }: { percent: number; className?: string }) {
  const tone = percent >= 90 ? "bg-rose-400" : percent >= 75 ? "bg-amber-400" : percent >= 50 ? "bg-sky-400" : "bg-emerald-400";
  return (
    <div
      role="meter"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(percent)}
      className={`h-1.5 w-full overflow-hidden rounded-full bg-slate-800 ${className}`}
    >
      <div className={`h-full rounded-full ${tone}`} style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} />
    </div>
  );
}

function Consumers({
  title,
  icon,
  entries,
  metric,
  metricsServer,
}: {
  title: string;
  icon: React.ReactNode;
  entries: ConsumptionEntry[];
  metric: "cpu" | "memory";
  metricsServer: boolean;
}) {
  const max = Math.max(1, ...entries.map((entry) => (metric === "cpu" ? entry.cpuMillis ?? 0 : entry.memoryMiB ?? 0)));
  return (
    <section className="rounded-2xl border border-slate-800/90 bg-slate-900/55 shadow-lg shadow-black/10">
      <div className="flex items-center justify-between gap-2 border-b border-slate-800/80 px-5 py-4">
        <div className="flex items-center gap-2">
          {icon}
          <h2 className="text-sm font-semibold">{title}</h2>
        </div>
        <span className="text-[10px] uppercase tracking-[0.12em] text-slate-600">
          {metricsServer ? "uso medido" : "requisição declarada"}
        </span>
      </div>
      {entries.length === 0 ? (
        <p className="px-5 py-8 text-center text-xs text-slate-500">
          {metricsServer ? "Nenhum consumo medido acima de zero." : "Sem metrics-server e sem requisições declaradas."}
        </p>
      ) : (
        <ol className="divide-y divide-slate-800/60">
          {entries.map((entry, index) => {
            const amount = metric === "cpu" ? entry.cpuMillis ?? 0 : entry.memoryMiB ?? 0;
            return (
              <li key={`${entry.kind}-${entry.scope}-${entry.label}-${index}`} className="px-5 py-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-xs font-medium text-slate-200">
                      <span className="mr-1.5 tabular-nums text-slate-600">{index + 1}.</span>
                      {entry.label}
                    </p>
                    <p className="mt-0.5 truncate text-[10px] text-slate-500">
                      {entry.kind === "pod" ? `pod em ${entry.scope}` : `processo em ${entry.scope}`}
                      {entry.node && entry.kind === "pod" ? ` · ${entry.node}` : ""}
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <p className="text-xs font-medium tabular-nums text-slate-200">
                      {metric === "cpu" ? `${Math.round(amount)} m` : formatMiB(amount)}
                    </p>
                    <p className="text-[10px] text-slate-600">
                      {entry.source === "usage" ? "uso" : entry.source === "request" ? "requisição" : "processo"}
                    </p>
                  </div>
                </div>
                <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-slate-800">
                  <div className="h-full rounded-full bg-sky-400/70" style={{ width: `${Math.max(2, (amount / max) * 100)}%` }} />
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

function ClusterNodes({
  nodes,
  error,
  metricsServer,
  pods,
}: {
  nodes: ClusterNodeMetric[];
  error: string | null;
  metricsServer: boolean;
  pods: PodConsumption[];
}) {
  const restarts = pods.filter((pod) => pod.restarts > 0).length;
  return (
    <section className="overflow-hidden rounded-2xl border border-slate-800/90 bg-slate-900/55 shadow-lg shadow-black/10">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 px-5 py-4 sm:px-6">
        <div className="flex items-center gap-2">
          <Database size={16} className="text-emerald-300" />
          <h2 className="text-sm font-semibold">Nós do cluster</h2>
        </div>
        <p className="text-[11px] text-slate-500">
          {pods.length} pods · {restarts} com reinícios · {metricsServer ? "metrics-server ativo" : "sem metrics-server"}
        </p>
      </div>
      {error ? (
        <p className="px-5 py-6 text-xs leading-relaxed text-amber-200/90">{error}</p>
      ) : nodes.length === 0 ? (
        <p className="px-5 py-6 text-xs text-slate-500">O control plane não devolveu nós.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-160 border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-slate-800/70 bg-slate-950/25 text-[10px] uppercase tracking-[0.14em] text-slate-500">
                <th className="px-5 py-3">Nó</th>
                <th className="px-4 py-3">Estado</th>
                <th className="px-4 py-3">CPU</th>
                <th className="px-4 py-3">Memória</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {nodes.map((node) => (
                <tr key={node.name}>
                  <td className="px-5 py-3 font-medium text-slate-200">{node.name}</td>
                  <td className="px-4 py-3">
                    <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] ${node.ready ? "border-emerald-400/20 bg-emerald-400/5 text-emerald-200" : "border-rose-400/20 bg-rose-400/5 text-rose-200"}`}>
                      {node.ready ? <Check size={10} /> : <AlertCircle size={10} />}
                      {node.ready ? "Ready" : "NotReady"}
                    </span>
                  </td>
                  <td className="px-4 py-3 tabular-nums text-slate-300">
                    {node.cpuUsagePercent === null ? "—" : formatPercent(node.cpuUsagePercent)}
                    <span className="ml-1 text-[10px] text-slate-600">{node.cpuCores ? `${formatNumber(node.cpuCores)} vCPU` : ""}</span>
                  </td>
                  <td className="px-4 py-3 tabular-nums text-slate-300">
                    {node.memoryUsagePercent === null
                      ? "—"
                      : `${formatPercent(node.memoryUsagePercent)} de ${formatMiB(node.memoryTotalMiB ?? 0)}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Finding({ finding }: { finding: Optimization }) {
  const styles = {
    critical: {
      border: "border-rose-400/20 bg-rose-400/5",
      text: "text-rose-200",
      icon: <ShieldAlert size={15} />,
      label: "crítico",
    },
    warning: {
      border: "border-amber-400/20 bg-amber-400/5",
      text: "text-amber-200",
      icon: <AlertCircle size={15} />,
      label: "alerta",
    },
    info: {
      border: "border-sky-400/20 bg-sky-400/5",
      text: "text-sky-200",
      icon: <Check size={15} />,
      label: "informativo",
    },
  } as const;
  const style = styles[finding.severity];
  return (
    <div className="px-5 py-4 sm:px-6">
      <div className="flex flex-wrap items-start gap-3">
        <span className={`mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg border ${style.border} ${style.text}`}>
          {style.icon}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className={`text-sm font-medium ${style.text}`}>{finding.title}</p>
            <span className="rounded-md border border-slate-700/80 bg-slate-800/70 px-1.5 py-0.5 text-[10px] uppercase tracking-[0.1em] text-slate-400">
              {style.label}
            </span>
            <span className="font-mono text-[10px] text-slate-600">{finding.scope}</span>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-slate-400">{finding.detail}</p>
          <p className="mt-2 rounded-lg border border-slate-800 bg-slate-950/50 px-3 py-2 text-[11px] leading-relaxed text-slate-300">
            <span className="mr-1.5 font-medium text-slate-200">Como resolver:</span>
            {finding.action}
          </p>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Formatação                                                          */
/* ------------------------------------------------------------------ */

function formatPercent(value: number): string {
  return `${value.toFixed(1).replace(".0", "")}%`;
}

function formatGiB(value: number): string {
  return `${value.toFixed(value >= 100 ? 0 : 1)} GiB`;
}

function formatMiB(value: number): string {
  if (value >= 1024) return `${(value / 1024).toFixed(1)} GiB`;
  return `${Math.round(value)} MiB`;
}

function plural(value: number, singular: string, pluralForm: string): string {
  return `${value} ${value === 1 ? singular : pluralForm}`;
}

function formatNumber(value: number): string {
  return value.toLocaleString("pt-BR", { maximumFractionDigits: 1 });
}

function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  if (days > 0) return `${days}d ${hours}h`;
  const minutes = Math.floor((seconds % 3_600) / 60);
  return hours > 0 ? `${hours}h ${minutes}min` : `${minutes}min`;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

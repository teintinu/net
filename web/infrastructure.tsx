import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertCircle,
  Check,
  ChevronRight,
  Cpu,
  Database,
  HardDrive,
  LoaderCircle,
  MemoryStick,
  Pencil,
  RefreshCw,
  Server,
  ShieldAlert,
  Wrench,
} from "lucide-react";
import type {
  ClusterNodeMetric,
  InfrastructureSnapshot,
  NodeInfrastructure,
  Optimization,
  PodConsumption,
  RepositoryConsumption,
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
      const endpoint = mode === "manual"
        ? "/api/cluster/infrastructure?refresh=1"
        : "/api/cluster/infrastructure";
      const response = await fetch(endpoint, { cache: "no-store" });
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

            <Repositories snapshot={snapshot} onMapped={() => void load("manual")} />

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

function Repositories({
  snapshot,
  onMapped,
}: {
  snapshot: InfrastructureSnapshot;
  onMapped: () => void;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const totals = snapshot.repositoryTotals;
  const repositories = snapshot.repositories;

  const save = async (namespaces: string[]) => {
    const value = draft.trim();
    if (!value) {
      setError("Informe owner/projeto, por exemplo teintinu/pekwaab.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      for (const namespace of namespaces) {
        const response = await fetch("/api/infrastructure/repositories", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ namespace, repository: value }),
        });
        if (!response.ok) {
          const body = await response.json().catch(() => ({})) as { error?: string };
          throw new Error(body.error ?? "Não foi possível salvar o repositório.");
        }
      }
      setEditing(null);
      setDraft("");
      onMapped();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível salvar o repositório.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="rounded-2xl border border-slate-800/90 bg-slate-900/55 shadow-lg shadow-black/10">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 px-5 py-4 sm:px-6">
        <div className="flex items-center gap-2">
          <Database size={16} className="text-emerald-300" />
          <h2 className="text-sm font-semibold">Consumo por repositório</h2>
          <span className="rounded-md border border-slate-700/80 bg-slate-800/70 px-2 py-0.5 text-xs tabular-nums text-slate-400">
            {repositories.length}
          </span>
        </div>
        <p className="text-[10px] uppercase tracking-[0.12em] text-slate-600">
          rede ↓ download ↑ upload (desde o start) · {snapshot.coverage.metricsServer ? "uso medido" : "requisição declarada"}
        </p>
      </div>

      {error ? (
        <p className="border-b border-rose-400/20 bg-rose-400/5 px-5 py-2 text-xs text-rose-200">{error}</p>
      ) : null}

      {repositories.length === 0 ? (
        <p className="px-5 py-8 text-center text-xs text-slate-500">
          Nenhum pod com consumo identificado nesta leitura.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-240 border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-slate-800/70 bg-slate-950/25 text-[10px] uppercase tracking-[0.14em] text-slate-500">
                <th className="px-5 py-3">Repositório</th>
                <th className="px-4 py-3">CPU</th>
                <th className="px-4 py-3">Memória</th>
                <th className="px-4 py-3">Disco (PVC)</th>
                <th className="px-4 py-3">Rede (desde o start)</th>
                <th className="px-4 py-3 text-right">Pods</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {repositories.map((repository) => {
                const open = expanded === repository.key;
                const mapping = editing === repository.key;
                return (
                  <React.Fragment key={repository.key}>
                    <tr
                      className={`cursor-pointer transition hover:bg-slate-900/70 ${open ? "bg-slate-900/60" : ""}`}
                      onClick={() => setExpanded(open ? null : repository.key)}
                      aria-expanded={open}
                    >
                      <td className="px-5 py-3">
                        <div className="flex items-start gap-2">
                          <ChevronRight
                            size={14}
                            className={`mt-0.5 shrink-0 text-slate-500 transition ${open ? "rotate-90" : ""}`}
                          />
                          <div className="min-w-0">
                            {mapping ? (
                              <div className="flex flex-wrap items-center gap-2" onClick={(event) => event.stopPropagation()}>
                                <input
                                  autoFocus
                                  value={draft}
                                  onChange={(event) => setDraft(event.currentTarget.value)}
                                  onKeyDown={(event) => {
                                    if (event.key === "Enter") void save(repository.namespaces);
                                    if (event.key === "Escape") { setEditing(null); setDraft(""); }
                                  }}
                                  placeholder="owner/projeto"
                                  aria-label="Repositório do grupo"
                                  className="w-52 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100 outline-none focus:border-emerald-400/60"
                                />
                                <button
                                  type="button"
                                  disabled={saving}
                                  onClick={() => void save(repository.namespaces)}
                                  className="rounded-md bg-emerald-400 px-2 py-1 text-[11px] font-semibold text-slate-950 disabled:opacity-60"
                                >
                                  {saving ? "Salvando..." : "Salvar"}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => { setEditing(null); setDraft(""); }}
                                  className="rounded-md border border-slate-700 px-2 py-1 text-[11px] text-slate-300"
                                >
                                  Cancelar
                                </button>
                              </div>
                            ) : (
                              <>
                                <p className="truncate font-medium text-slate-200">
                                  {repository.repository ?? repository.namespaces.join(", ")}
                                </p>
                                <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-slate-500">
                                  <span className="truncate">
                                    {repository.repository
                                      ? `namespace ${repository.namespaces.join(", ")}`
                                      : "repositório não identificado"}
                                    {repository.podsWithoutMetrics > 0
                                      ? ` · ${repository.podsWithoutMetrics} pod(s) sem métricas`
                                      : ""}
                                  </span>
                                  {!repository.repository ? (
                                    <button
                                      type="button"
                                      onClick={(event) => {
                                        event.stopPropagation();
                                        setEditing(repository.key);
                                        setDraft("");
                                        setError("");
                                      }}
                                      className="inline-flex items-center gap-1 rounded border border-slate-700 px-1.5 py-0.5 text-[10px] text-slate-300 hover:bg-slate-800"
                                    >
                                      <Pencil size={10} /> definir
                                    </button>
                                  ) : null}
                                </p>
                              </>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <MetricCell value={repository.totals.cpuMillis} share={repository.shares.cpu} format={formatCpuMillis} />
                      </td>
                      <td className="px-4 py-3">
                        <MetricCell value={repository.totals.memoryMiB} share={repository.shares.memory} format={formatMiB} />
                      </td>
                      <td className="px-4 py-3">
                        <MetricCell value={repository.totals.diskMiB} share={repository.shares.disk} format={formatDisk} />
                      </td>
                      <td className="px-4 py-3">
                        <div className="space-y-0.5 tabular-nums">
                          <p className="text-slate-300">↓ {formatBytes(repository.totals.networkRxBytes)} <ShareText value={repository.shares.networkRx} /></p>
                          <p className="text-slate-400">↑ {formatBytes(repository.totals.networkTxBytes)} <ShareText value={repository.shares.networkTx} /></p>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums text-slate-300">{repository.pods.length}</td>
                    </tr>
                    {open ? (
                      <tr>
                        <td colSpan={6} className="bg-slate-950/40 px-5 py-4">
                          {!repository.repository ? (
                            <div className="mb-3 flex flex-wrap items-center gap-2 text-[11px] text-slate-400" onClick={(event) => event.stopPropagation()}>
                              <span>Sem repositório conhecido para este grupo.</span>
                              <button
                                type="button"
                                onClick={() => { setEditing(repository.key); setDraft(""); setError(""); }}
                                className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-800"
                              >
                                <Pencil size={11} /> Definir repositório
                              </button>
                            </div>
                          ) : (
                            <div className="mb-3 flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                              <span>{repository.repository}</span>
                              <button
                                type="button"
                                onClick={() => { setEditing(repository.key); setDraft(repository.repository ?? ""); setError(""); }}
                                className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
                              >
                                <Pencil size={11} /> Alterar
                              </button>
                            </div>
                          )}
                          <table className="w-full border-collapse text-left text-[11px]">
                            <thead>
                              <tr className="text-[10px] uppercase tracking-[0.12em] text-slate-600">
                                <th className="py-1.5 pr-4">Pod</th>
                                <th className="py-1.5 pr-4">CPU</th>
                                <th className="py-1.5 pr-4">Memória</th>
                                <th className="py-1.5 pr-4">Rede</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-800/50">
                              {repository.pods.map((pod) => (
                                <tr key={`${pod.namespace}/${pod.name}`}>
                                  <td className="py-1.5 pr-4">
                                    <p className="text-slate-300">{pod.name}</p>
                                    <p className="text-[10px] text-slate-600">{pod.namespace}{pod.node ? ` · ${pod.node}` : ""}</p>
                                  </td>
                                  <td className="py-1.5 pr-4 tabular-nums text-slate-300">
                                    {formatCpuMillis(pod.cpuMillis)} <ShareText value={share(pod.cpuMillis, totals.cpuMillis)} />
                                  </td>
                                  <td className="py-1.5 pr-4 tabular-nums text-slate-300">
                                    {formatMiB(pod.memoryMiB)} <ShareText value={share(pod.memoryMiB, totals.memoryMiB)} />
                                  </td>
                                  <td className="py-1.5 pr-4 tabular-nums text-slate-400">
                                    ↓ {formatBytes(pod.networkRxBytes)} <ShareText value={share(pod.networkRxBytes, totals.networkRxBytes)} />
                                    <span className="mx-1 text-slate-700">·</span>
                                    ↑ {formatBytes(pod.networkTxBytes)} <ShareText value={share(pod.networkTxBytes, totals.networkTxBytes)} />
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                          <p className="mt-3 text-[10px] leading-relaxed text-slate-600">
                            Percentuais em relação ao total de todos os repositórios. Disco é o uso real dos volumes
                            persistentes (local-path); rede é o acumulado desde o início de cada pod.
                          </p>
                        </td>
                      </tr>
                    ) : null}
                  </React.Fragment>
                );
              })}
            </tbody>
            <tfoot>
              <tr className="border-t border-slate-700/80 bg-slate-950/40 text-[11px]">
                <td className="px-5 py-3 font-medium text-slate-300">Total dos repositórios</td>
                <td className="px-4 py-3 tabular-nums text-slate-200">{formatCpuMillis(totals.cpuMillis)}</td>
                <td className="px-4 py-3 tabular-nums text-slate-200">{formatMiB(totals.memoryMiB)}</td>
                <td className="px-4 py-3 tabular-nums text-slate-200">{formatDisk(totals.diskMiB)}</td>
                <td className="px-4 py-3 tabular-nums text-slate-200">
                  <p>↓ {formatBytes(totals.networkRxBytes)}</p>
                  <p className="text-slate-400">↑ {formatBytes(totals.networkTxBytes)}</p>
                </td>
                <td className="px-4 py-3 text-right tabular-nums text-slate-200">
                  {repositories.reduce((total, repository) => total + repository.pods.length, 0)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </section>
  );
}

function MetricCell({
  value,
  share,
  format,
}: {
  value: number | null;
  share: number | null;
  format: (value: number | null) => string;
}) {
  return (
    <div className="tabular-nums">
      <p className="text-slate-300">{format(value)}</p>
      <p className="text-[10px] text-slate-600">{share === null ? "—" : `${formatPercent(share)} do total`}</p>
    </div>
  );
}

function ShareText({ value }: { value: number | null }) {
  return <span className="text-[10px] text-slate-600">{value === null ? "" : `${formatPercent(value)}`}</span>;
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

function formatMiB(value: number | null): string {
  if (value === null) return "—";
  if (value >= 1024) return `${(value / 1024).toFixed(1)} GiB`;
  return `${Math.round(value)} MiB`;
}

function plural(value: number, singular: string, pluralForm: string): string {
  return `${value} ${value === 1 ? singular : pluralForm}`;
}

function formatCpuMillis(value: number | null): string {
  if (value === null) return "—";
  return value >= 1000 ? `${(value / 1000).toFixed(1)} cores` : `${Math.round(value)} m`;
}

function formatDisk(value: number | null): string {
  if (value === null) return "—";
  if (value > 0 && value < 1) return "< 1 MiB";
  return formatMiB(value);
}

function formatBytes(value: number | null): string {
  if (value === null) return "—";
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GiB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${Math.round(value)} B`;
}

function share(value: number | null, total: number | null): number | null {
  if (value === null || total === null || total <= 0) return null;
  return Math.round((value / total) * 1000) / 10;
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

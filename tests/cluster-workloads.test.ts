import { describe, expect, test } from "bun:test";
import {
  ClusterWorkloadsError,
  parseClusterWorkloads,
  readClusterWorkloads,
} from "../src/cluster-workloads.ts";
import type { ManagedNode } from "../src/node.ts";

const controlPlane: ManagedNode = {
  host: "cp.example.com",
  user: "root",
  port: 22,
  role: "control-plane",
  dnsRole: "ns2",
  createdAt: "",
  updatedAt: "",
};

const sample = `NS_BEGIN
default
kube-system
NS_END
DEPLOY_BEGIN
kube-system|traefik|1/1
kube-system|coredns|1/1
DEPLOY_END
STS_BEGIN
STS_END
SVC_BEGIN
kube-system|traefik|LoadBalancer|187.124.248.88
SVC_END
ING_BEGIN
net|net-teintinu|net.teintinu.com|187.124.248.88|net.teintinu.com
ING_END
PODS_BEGIN
Running
Running
Completed
PODS_END
CERTMANAGER_BEGIN
CERTMANAGER_END
ISSUERS_BEGIN
letsencrypt-prod
ISSUERS_END
WORKLOADS_DONE`;

describe("cluster workloads", () => {
  test("parses deployments, services, ingresses, pods and cert-manager state", () => {
    const workloads = parseClusterWorkloads(sample);

    expect(workloads.namespaces).toEqual(["default", "kube-system"]);
    expect(workloads.deployments).toEqual([
      { namespace: "kube-system", name: "traefik", ready: "1/1" },
      { namespace: "kube-system", name: "coredns", ready: "1/1" },
    ]);
    expect(workloads.services[0]).toMatchObject({ name: "traefik", type: "LoadBalancer", addresses: ["187.124.248.88"] });
    expect(workloads.ingresses[0]).toMatchObject({
      namespace: "net",
      name: "net-teintinu",
      hosts: ["net.teintinu.com"],
      tlsHosts: ["net.teintinu.com"],
    });
    expect(workloads.podPhases).toEqual([
      { phase: "Running", count: 2 },
      { phase: "Completed", count: 1 },
    ]);
    expect(workloads.certManager).toEqual({ present: false, clusterIssuers: ["letsencrypt-prod"] });
  });

  test("detects a cluster without cert-manager and without ingresses", () => {
    const workloads = parseClusterWorkloads(`NS_BEGIN
default
NS_END
DEPLOY_BEGIN
DEPLOY_END
STS_BEGIN
STS_END
SVC_BEGIN
SVC_END
ING_BEGIN
ING_END
PODS_BEGIN
PODS_END
CERTMANAGER_BEGIN
CERTMANAGER_END
ISSUERS_BEGIN
ISSUERS_END
WORKLOADS_DONE`);

    expect(workloads.ingresses).toEqual([]);
    expect(workloads.certManager).toEqual({ present: false, clusterIssuers: [] });
  });

  test("is read-only and reports an actionable error when the node has no K3s", async () => {
    let captured = "";
    const workloads = await readClusterWorkloads(controlPlane, {
      now: () => new Date("2026-11-01T12:00:00.000Z"),
      runRemote: async (_node, script) => {
        captured = script;
        return sample;
      },
    });
    expect(workloads.readAt).toBe("2026-11-01T12:00:00.000Z");
    expect(captured).not.toMatch(/kubectl (apply|create|delete|patch|scale|edit|rollout)/);

    await expect(readClusterWorkloads(controlPlane, {
      runRemote: async () => "K3S_NOT_INSTALLED",
    })).rejects.toThrow(ClusterWorkloadsError);
  });
});

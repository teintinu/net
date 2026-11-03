export type ProjectKind = "identity" | "cluster-manager";
export type ProjectStatus = "not-prepared" | "preparing" | "ready" | "failed";

export interface ManagedProject {
  id: string;
  hostname: string;
  name: string;
  kind: ProjectKind;
  description: string;
  status: ProjectStatus;
  createdAt: string;
  updatedAt: string;
}

export const initialProjects: ReadonlyArray<
  Omit<ManagedProject, "status" | "createdAt" | "updatedAt">
> = [
  {
    id: "auth",
    hostname: "auth.hoda5.com",
    name: "Autenticação central",
    kind: "identity",
    description: "Keycloak para autenticação compartilhada entre os projetos.",
  },
  {
    id: "net",
    hostname: "net.teintinu.com",
    name: "Gerenciador do cluster",
    kind: "cluster-manager",
    description: "Gerenciador Kubernetes e DNS autoritativo com login obrigatório e controle administrativo.",
  },
];

import { describe, expect, test } from "bun:test";
import { projectStatusFromPublicationState } from "../src/projects.ts";

describe("projectStatusFromPublicationState", () => {
  test("marca pronto somente quando a publicação foi confirmada", () => {
    expect(projectStatusFromPublicationState("published")).toBe("ready");
  });

  test("mostra em andamento enquanto a publicação converge", () => {
    for (const state of ["waiting-dns", "waiting-registrar", "waiting-image", "deploying", "waiting-certificate"]) {
      expect(projectStatusFromPublicationState(state)).toBe("preparing");
    }
  });

  test("distingue falha de projeto nunca preparado", () => {
    expect(projectStatusFromPublicationState("failed")).toBe("failed");
    expect(projectStatusFromPublicationState(undefined)).toBe("not-prepared");
    expect(projectStatusFromPublicationState(null)).toBe("not-prepared");
  });
});

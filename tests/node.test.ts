import { describe, expect, test } from "bun:test";
import { validateNodeInput } from "../src/node.ts";

describe("validateNodeInput", () => {
  test("normalizes the hostname as the node identity", () => {
    expect(
      validateNodeInput({
        host: " node-1.hoda5.com ",
        user: " ubuntu ",
        port: 22,
        role: "worker",
      }),
    ).toEqual({
      host: "node-1.hoda5.com",
      user: "ubuntu",
      port: 22,
      role: "worker",
    });
  });

  test("rejects invalid hostnames and ports", () => {
    expect(() =>
      validateNodeInput({
        host: "node;rm",
        user: "ubuntu",
        port: 22,
        role: "worker",
      }),
    ).toThrow("hostname");
    expect(() =>
      validateNodeInput({
        host: "192.0.2.1",
        user: "ubuntu",
        port: 22,
        role: "worker",
      }),
    ).toThrow("não um endereço IP");
  });
});

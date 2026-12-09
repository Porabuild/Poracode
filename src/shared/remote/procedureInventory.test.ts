// @vitest-environment node

import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ATTACH_DEVICE_PROCEDURES } from "../ipc/attachProcedureAllowlist";
import {
  groupedIpcProcedures,
  IPC_PROCEDURE_MAP_VERSION,
  ipcProcedureMap,
} from "../ipc/procedureMap";
import {
  NON_ROUTER_PROJECT_PROCEDURES,
  REMOTE_PROCEDURE_ROUTES,
  type RemoteProcedureRouteSpec,
} from "../../renderer/remoteProcedureRoutes";
import { REMOTE_IPC_ADAPTER_SPECS } from "./ipcAdapter";
import { REMOTE_PROCEDURE_SPECS } from "./procedures";
import { REMOTE_HTTP_ROUTES } from "./contract/routes";

const categories = [
  "client-local",
  "electron-only",
  "host-domain-local",
  "internal-legacy",
  "remote-passthrough",
  "remote-routed",
] as const;
const evidence = z.array(z.string().min(1)).min(1);
const procedure = z.strictObject({
  name: z.string().min(1),
  category: z.enum(categories),
  surfaces: z
    .array(
      z.enum([
        "desktop-ipc",
        "standalone-attach-device-ipc",
        "supervisor-internal",
        "renderer-router",
        "remote-procedure",
        "remote-http-adapter",
        "remote-special-route",
        "related-remote-http",
        "browser-bridge",
        "app-controls",
      ]),
    )
    .min(1),
  owner: z.string().min(1),
  group: z.string().min(1),
  transport: z.enum(["main-local", "supervisor"]),
  routeHandler: z.string().optional(),
  routeOwner: z.string().optional(),
  relatedHttpRoutes: z.array(z.string().min(1)).min(1).optional(),
  evidence,
});
const httpRoute = z.strictObject({
  name: z.string().min(1),
  category: z.literal("remote-http"),
  surfaces: z.tuple([z.literal("remote-http")]),
  owner: z.string().min(1),
  method: z.string().min(1),
  path: z.string().startsWith("/"),
  auth: z.string().min(1),
  scopes: z.array(z.string().min(1)),
  evidence,
});
const snapshotSchema = z.strictObject({
  snapshotDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
  ipcMapVersion: z.number().int().positive(),
  counts: z.strictObject({
    ipc: z.number().int().nonnegative(),
    byCategory: z.record(z.enum(categories), z.number().int().nonnegative()),
    router: z.number().int().nonnegative(),
    passthrough: z.number().int().nonnegative(),
    nonRouter: z.number().int().nonnegative(),
    httpRoutes: z.number().int().nonnegative(),
  }),
  procedures: z.array(procedure),
  httpRoutes: z.array(httpRoute),
});

const readJson = (relativePath: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../${relativePath}`, import.meta.url), "utf8"));
const snapshot = snapshotSchema.parse(readJson("tests/fixtures/host-procedure-inventory.json"));
const manifest = z
  .object({
    procedures: z.array(z.object({ name: z.string() })),
    httpRoutes: z.array(
      z.object({
        id: z.string(),
        method: z.string(),
        path: z.string(),
        auth: z.string(),
        scopes: z.array(z.string()),
      }),
    ),
  })
  .parse(readJson("protocol/remote/v3/generated/manifest.json"));
const sorted = (names: readonly string[]): string[] => [...names].sort();
const routes: Readonly<Record<string, RemoteProcedureRouteSpec>> = REMOTE_PROCEDURE_ROUTES;
const ipc: Readonly<Record<string, { readonly transport: string }>> = ipcProcedureMap;

describe("host procedure inventory", () => {
  it("covers each IPC name exactly once and retains its source group and transport", () => {
    const groups = Object.entries(groupedIpcProcedures).flatMap(([group, entries]) =>
      Object.keys(entries).map((name) => ({ name, group })),
    );
    const names = snapshot.procedures.map((entry) => entry.name);
    expect(new Set(groups.map((entry) => entry.name)).size).toBe(groups.length);
    expect(new Set(names).size).toBe(names.length);
    expect(sorted(names)).toEqual(sorted(Object.keys(ipcProcedureMap)));
    expect(snapshot.ipcMapVersion).toBe(IPC_PROCEDURE_MAP_VERSION);

    for (const entry of snapshot.procedures) {
      expect(entry.group).toBe(groups.find((item) => item.name === entry.name)?.group);
      expect(entry.transport).toBe(ipc[entry.name]?.transport);
      expect(entry.evidence).toContain(`src/shared/ipc/procedures/${entry.group}.ts`);
      expect(new Set(entry.surfaces).size).toBe(entry.surfaces.length);
      expect(entry.surfaces.includes("standalone-attach-device-ipc")).toBe(
        (ATTACH_DEVICE_PROCEDURES as ReadonlySet<string>).has(entry.name),
      );
    }
  });

  it("matches the router, passthrough allowlist, adapters, and generated procedure names", () => {
    const namesIn = (category: (typeof categories)[number]) =>
      snapshot.procedures.filter((entry) => entry.category === category).map((entry) => entry.name);
    const passthrough = namesIn("remote-passthrough");
    const routed = namesIn("remote-routed");
    expect(sorted(passthrough)).toEqual(sorted(Object.keys(REMOTE_PROCEDURE_SPECS)));
    expect(sorted(passthrough)).toEqual(sorted(manifest.procedures.map((item) => item.name)));
    expect(sorted([...passthrough, ...routed])).toEqual(sorted(Object.keys(routes)));
    expect(
      sorted(
        snapshot.procedures
          .filter((entry) => entry.routeHandler === "adapter")
          .map((entry) => entry.name),
      ),
    ).toEqual(sorted(Object.keys(REMOTE_IPC_ADAPTER_SPECS)));
    expect(
      sorted(snapshot.procedures.filter((entry) => !routes[entry.name]).map((entry) => entry.name)),
    ).toEqual(sorted(Object.keys(NON_ROUTER_PROJECT_PROCEDURES)));

    for (const entry of snapshot.procedures) {
      const route = routes[entry.name];
      expect(entry.routeHandler).toBe(route?.handler);
      expect(entry.routeOwner).toBe(route?.owner);
      expect(entry.surfaces.includes("renderer-router")).toBe(Boolean(route));
      expect(entry.surfaces.includes("remote-procedure")).toBe(route?.handler === "passthrough");
      expect(entry.surfaces.includes("remote-http-adapter")).toBe(route?.handler === "adapter");
      expect(entry.surfaces.includes("remote-special-route")).toBe(
        Boolean(route && route.handler !== "passthrough" && route.handler !== "adapter"),
      );
      expect(entry.surfaces.includes("desktop-ipc")).toBe(!route);
      expect(entry.surfaces.includes("related-remote-http")).toBe(Boolean(entry.relatedHttpRoutes));
      expect(route?.handler !== "passthrough" || entry.transport === "supervisor").toBe(true);
    }
  });

  it("covers generated HTTP route contracts independently of IPC procedures", () => {
    const simplify = (route: {
      name: string;
      method: string;
      path: string;
      auth: string;
      scopes: readonly string[];
    }) => ({
      name: route.name,
      method: route.method,
      path: route.path,
      auth: route.auth,
      scopes: [...route.scopes],
    });
    const expected = REMOTE_HTTP_ROUTES.map((route) => simplify({ ...route, name: route.id }));
    const generated = manifest.httpRoutes.map((route) => simplify({ ...route, name: route.id }));
    expect(new Set(snapshot.httpRoutes.map((route) => route.name)).size).toBe(
      snapshot.httpRoutes.length,
    );
    expect(snapshot.httpRoutes.map(simplify)).toEqual(expected);
    expect(generated).toEqual(expected);

    const routeNames = new Map(snapshot.httpRoutes.map((route) => [route.name, route]));
    for (const entry of snapshot.procedures) {
      for (const name of entry.relatedHttpRoutes ?? []) {
        const route = routeNames.get(name);
        expect(route).toBeDefined();
        expect(entry.evidence).toContain(route?.evidence[0]);
      }
    }
  });

  it("keeps counts and evidence consistent", () => {
    const byCategory = Object.fromEntries(
      categories.map((category) => [
        category,
        snapshot.procedures.filter((entry) => entry.category === category).length,
      ]),
    );
    expect(snapshot.counts).toEqual({
      ipc: snapshot.procedures.length,
      byCategory,
      router: Object.keys(routes).length,
      passthrough: Object.keys(REMOTE_PROCEDURE_SPECS).length,
      nonRouter: Object.keys(NON_ROUTER_PROJECT_PROCEDURES).length,
      httpRoutes: snapshot.httpRoutes.length,
    });
    for (const entry of [...snapshot.procedures, ...snapshot.httpRoutes]) {
      expect(new Set(entry.evidence).size).toBe(entry.evidence.length);
      for (const path of entry.evidence) {
        expect(path).not.toContain("..");
        expect({ path, exists: existsSync(new URL(`../../../${path}`, import.meta.url)) }).toEqual({
          path,
          exists: true,
        });
      }
      const source = readFileSync(
        new URL(`../../../${entry.evidence[0]}`, import.meta.url),
        "utf8",
      );
      expect({ name: entry.name, found: source.includes(entry.name) }).toEqual({
        name: entry.name,
        found: true,
      });
    }
  });
});

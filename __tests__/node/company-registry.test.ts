import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { isId } from "../../lib/index";
import { createCompanyRegistry, PRIVATE_FILE } from "../../lib/node";

const POSIX = process.platform !== "win32";
const ID_A = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const ID_B = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";

describe("createCompanyRegistry", () => {
  let root: string;
  let clock: number;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "data-companies-"));
    clock = Date.UTC(2026, 10, 12, 9);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const registry = () =>
    createCompanyRegistry({
      root,
      now: () => new Date((clock += 1000)).toISOString(),
    });
  const file = () => join(root, "companies.json");
  const stored = () =>
    JSON.parse(readFileSync(file(), "utf8")) as {
      format: number;
      companies: Record<string, unknown>[];
      grants?: Record<string, string[]>;
    };

  test("should refuse a root that is not a folder path", () => {
    for (const root of ["", undefined, 7])
      expect(() => createCompanyRegistry({ root: root as never })).toThrow(
        "createCompanyRegistry: root must be a folder"
      );
  });

  test("should register a company with its folders and keep it in companies.json", () => {
    const companies = registry();
    expect(companies.list()).toEqual([]);
    const entry = companies.create({ name: "  Merkez Ltd.  " });
    expect(entry).toEqual({
      id: entry.id,
      name: "Merkez Ltd.",
      createdAt: "2026-11-12T09:00:01.000Z",
      lastOpenedAt: null,
      archivedAt: null,
    });
    const paths = companies.paths(entry.id);
    expect(paths).toEqual({
      folder: join(root, "companies", entry.id),
      database: join(root, "companies", entry.id, "data.sqlite"),
      attachments: join(root, "companies", entry.id, "attachments"),
      backups: join(root, "companies", entry.id, "backups"),
    });
    for (const folder of [paths.folder, paths.attachments, paths.backups])
      expect(statSync(folder).isDirectory()).toBe(true);
    expect(stored()).toEqual({
      format: 1,
      companies: [
        {
          id: entry.id,
          name: "Merkez Ltd.",
          created_at: "2026-11-12T09:00:01.000Z",
          last_opened_at: null,
          archived_at: null,
        },
      ],
    });
    expect(readFileSync(file(), "utf8").endsWith("}\n")).toBe(true);
    if (POSIX) expect(statSync(file()).mode & 0o777).toBe(PRIVATE_FILE);
    expect(existsSync(`${file()}.tmp`)).toBe(false);
    // A second registry over the same root reads the same.
    expect(registry().get(entry.id)).toEqual(entry);
    expect(companies.get(ID_A)).toBeUndefined();
  });

  test("should list the most recently opened first, then by Turkish name, archived ones on request", () => {
    const companies = registry();
    const dede = companies.create({ name: "Dede" });
    const cicek = companies.create({ name: "Çiçek" });
    const cam = companies.create({ name: "Cam" });
    expect(companies.list().map((entry) => entry.name)).toEqual([
      "Cam",
      "Çiçek",
      "Dede",
    ]);
    companies.markOpened(dede.id);
    companies.markOpened(cicek.id);
    expect(companies.list().map((entry) => entry.name)).toEqual([
      "Çiçek",
      "Dede",
      "Cam",
    ]);
    const archived = companies.archive(cam.id);
    expect(archived.archivedAt).toMatch(/^2026-11-12T09:00:\d{2}\.000Z$/);
    // Archiving again keeps the first time.
    expect(companies.archive(cam.id).archivedAt).toBe(archived.archivedAt);
    expect(companies.list().map((entry) => entry.name)).toEqual([
      "Çiçek",
      "Dede",
    ]);
    expect(
      companies.list({ archived: true }).map((entry) => entry.name)
    ).toEqual(["Çiçek", "Dede", "Cam"]);
    expect(companies.unarchive(cam.id).archivedAt).toBeNull();
    expect(companies.rename(cam.id, " Cam Evi ").name).toBe("Cam Evi");
    expect(companies.get(cam.id)?.name).toBe("Cam Evi");
  });

  test("should refuse a missing company, an empty name and an id that is not a company id", () => {
    const companies = registry();
    expect(() => companies.create({ name: "  " })).toThrow(
      "createCompanyRegistry: name the company"
    );
    expect(() => companies.create({ name: 7 as never })).toThrow(
      "createCompanyRegistry: name the company"
    );
    expect(() => companies.rename(ID_A, "X")).toThrow(
      `createCompanyRegistry: no company ${ID_A}`
    );
    expect(() => companies.markOpened(ID_A)).toThrow(TypeError);
    expect(() => companies.paths("../x")).toThrow(
      'createCompanyRegistry: "../x" is not a company id'
    );
  });

  test("should keep the previous registry as .bak and read it when the registry is damaged", () => {
    const companies = registry();
    const first = companies.create({ name: "Birinci" });
    expect(existsSync(`${file()}.bak`)).toBe(false);
    const second = companies.create({ name: "İkinci" });
    expect(
      (
        JSON.parse(readFileSync(`${file()}.bak`, "utf8")) as {
          companies: unknown[];
        }
      ).companies
    ).toHaveLength(1);
    writeFileSync(file(), "{ damaged");
    expect(companies.list().map((entry) => entry.id)).toEqual([first.id]);
    // The damaged registry is not kept as the backup copy on the next write.
    companies.markOpened(first.id);
    expect(
      (
        JSON.parse(readFileSync(`${file()}.bak`, "utf8")) as {
          companies: unknown[];
        }
      ).companies
    ).toHaveLength(1);
    expect(companies.get(second.id)).toBeUndefined();
  });

  test("should rebuild the list from the folders when no copy reads, with no grants", () => {
    const companies = registry();
    const kept = companies.create({ name: "Merkez" });
    companies.grant("ayşe", kept.id);
    writeFileSync(file(), "[]");
    writeFileSync(`${file()}.bak`, "null");
    mkdirSync(join(root, "companies", "not-an-id"));
    writeFileSync(join(root, "companies", ID_B), "a file, not a folder");
    expect(companies.list()).toEqual([
      {
        id: kept.id,
        name: `Firma ${kept.id.slice(-6)}`,
        createdAt: expect.any(String),
        lastOpenedAt: null,
        archivedAt: null,
      },
    ]);
    expect(companies.grants()).toEqual({});
    // No registry at all, and no companies folder: nothing.
    rmSync(root, { recursive: true });
    expect(companies.list()).toEqual([]);
  });

  test("should rebuild from the folders when the registry is gone or its copy is not one", () => {
    const companies = registry();
    const kept = companies.create({ name: "Merkez" });
    rmSync(file());
    expect(existsSync(`${file()}.bak`)).toBe(false);
    expect(companies.list().map((entry) => entry.id)).toEqual([kept.id]);
    writeFileSync(`${file()}.bak`, "{}");
    expect(companies.list().map((entry) => entry.name)).toEqual([
      `Firma ${kept.id.slice(-6)}`,
    ]);
  });

  test("should refuse registry contents that are not a registry", () => {
    const company = {
      id: ID_A,
      name: "A",
      created_at: "2026-11-12T09:00:00.000Z",
    };
    const unreadable = [
      { format: 2, companies: [] },
      { format: 1, companies: {} },
      { format: 1, companies: [{ ...company, id: "x" }] },
      { format: 1, companies: [{ ...company, name: null }] },
      { format: 1, companies: [company], grants: [] },
      { format: 1, companies: [company], grants: null },
      { format: 1, companies: [company], grants: "x" },
      { format: 1, companies: [company], grants: { ayse: "x" } },
      { format: 1, companies: [company], grants: { ayse: ["x"] } },
    ];
    const companies = registry();
    for (const contents of unreadable) {
      writeFileSync(file(), JSON.stringify(contents));
      // No backup and no folders: the list is empty.
      expect(companies.list()).toEqual([]);
    }
    // Missing times read as null; empty and repeated grants are dropped.
    writeFileSync(
      file(),
      JSON.stringify({
        format: 1,
        companies: [company],
        grants: { AYSE: [ID_A, ID_A], BOS: [] },
      })
    );
    expect(companies.list()).toEqual([
      {
        id: ID_A,
        name: "A",
        createdAt: "2026-11-12T09:00:00.000Z",
        lastOpenedAt: null,
        archivedAt: null,
      },
    ]);
    expect(companies.grants()).toEqual({ AYSE: [ID_A] });
  });

  test("should grant, list and revoke company files per folded sign-in name", () => {
    const companies = registry();
    const merkez = companies.create({ name: "Merkez" });
    const sube = companies.create({ name: "Şube" });
    expect(companies.listFor("Ayşe")).toEqual([]);
    expect(companies.grant("Ayşe", merkez.id)).toEqual([merkez.id]);
    expect(companies.grant("AYŞE", sube.id)).toEqual([merkez.id, sube.id]);
    // Granting again changes nothing and writes nothing.
    const before = readFileSync(file(), "utf8");
    expect(companies.grant("ayse", merkez.id)).toEqual([merkez.id, sube.id]);
    expect(readFileSync(file(), "utf8")).toBe(before);
    expect(stored().grants).toEqual({ AYSE: [merkez.id, sube.id] });
    expect(companies.grants()).toEqual({ AYSE: [merkez.id, sube.id] });
    // A copy: changing it changes nothing.
    companies.grants().AYSE?.pop();
    expect(companies.grants().AYSE).toHaveLength(2);

    companies.markOpened(sube.id);
    companies.archive(merkez.id);
    expect(companies.listFor("ayşe").map((entry) => entry.name)).toEqual([
      "Şube",
    ]);
    expect(
      companies.listFor("ayşe", { archived: true }).map((entry) => entry.name)
    ).toEqual(["Şube", "Merkez"]);
    expect(companies.listFor("Mehmet")).toEqual([]);

    expect(companies.revoke("Ayşe", merkez.id)).toEqual([sube.id]);
    // Revoking what was never granted is a no-op, a company that is gone included.
    expect(companies.revoke("Ayşe", ID_A)).toEqual([sube.id]);
    expect(companies.revoke("Mehmet", sube.id)).toEqual([]);
    expect(companies.revoke("Ayşe", sube.id)).toEqual([]);
    expect(stored().grants).toBeUndefined();
    expect(companies.grants()).toEqual({});
  });

  test("should refuse a grant without a user or to a company that does not exist", () => {
    const companies = registry();
    const merkez = companies.create({ name: "Merkez" });
    for (const user of ["", "   ", 7])
      expect(() => companies.grant(user as never, merkez.id)).toThrow(
        "createCompanyRegistry: name the user (sign-in name)"
      );
    expect(() => companies.listFor("")).toThrow(TypeError);
    expect(() => companies.grant("Ayşe", ID_A)).toThrow(
      `createCompanyRegistry: no company ${ID_A}`
    );
    expect(() => companies.grant("Ayşe", "x")).toThrow(
      'createCompanyRegistry: "x" is not a company id'
    );
  });

  test("should stamp times with the UTC clock by default", () => {
    const before = new Date().toISOString();
    const entry = createCompanyRegistry({ root }).create({ name: "A" });
    expect(isId(entry.id)).toBe(true);
    expect(entry.createdAt >= before).toBe(true);
    expect(entry.createdAt).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
    );
  });
});

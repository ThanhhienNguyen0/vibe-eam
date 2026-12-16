import { describe, expect, it } from "vitest";
import { MAX_FOLDER_DEPTH, parseFolderTree, storedFolderTree, type ExistingItems } from "./folderTree.js";

const existing: ExistingItems = {
  components: new Set(["erp", "crm"]),
  connections: new Set(["erp-crm"]),
  diagrams: new Set(["d1"]),
  catalogs: new Set(["c1"])
};

const folder = (id: string, section: string, name: string, parentId: string | null = null) => ({ id, section, name, parentId });

describe("folder tree", () => {
  it("accepts nested folders per section and element placements", () => {
    const parsed = parseFolderTree({
      folders: [
        folder("f-business", "components", "  Geschäftsarchitektur "),
        folder("f-sales", "components", "Vertrieb", "f-business"),
        folder("f-gov", "catalogs", "Governance"),
        folder("f-tech", "catalogs", "Technologieeinschränkungen", "f-gov")
      ],
      placements: { "components:erp": "f-sales", "catalogs:c1": "f-tech" }
    }, existing);
    expect(parsed).toEqual({
      tree: {
        folders: [
          folder("f-business", "components", "Geschäftsarchitektur"),
          folder("f-sales", "components", "Vertrieb", "f-business"),
          folder("f-gov", "catalogs", "Governance"),
          folder("f-tech", "catalogs", "Technologieeinschränkungen", "f-gov")
        ],
        placements: { "components:erp": "f-sales", "catalogs:c1": "f-tech" }
      }
    });
  });

  it("supports folders for connections, kept apart from component folders", () => {
    const parsed = parseFolderTree({
      folders: [folder("k", "connections", "Schnittstellen"), folder("f", "components", "Kern")],
      placements: { "connections:erp-crm": "k", "connections:gone": "k" }
    }, existing);
    expect(parsed).toEqual({ tree: { folders: [folder("k", "connections", "Schnittstellen"), folder("f", "components", "Kern")], placements: { "connections:erp-crm": "k" } } });
    expect("error" in parseFolderTree({ folders: [folder("f", "components", "Kern")], placements: { "connections:erp-crm": "f" } }, existing)).toBe(true);
  });

  it("rejects folders inside themselves, across sections or too deep", () => {
    expect(parseFolderTree({ folders: [folder("a", "diagrams", "A", "b"), folder("b", "diagrams", "B", "a")] }, existing))
      .toEqual({ error: "„A“ kann nicht in sich selbst liegen." });
    expect(parseFolderTree({ folders: [folder("a", "diagrams", "A"), folder("b", "catalogs", "B", "a")] }, existing))
      .toEqual({ error: "„B“ kann nicht in einem Ordner eines anderen Bereichs liegen." });
    const chain = Array.from({ length: MAX_FOLDER_DEPTH + 1 }, (_, index) => folder(`f${index}`, "diagrams", `Ebene ${index}`, index === 0 ? null : `f${index - 1}`));
    expect(parseFolderTree({ folders: chain }, existing)).toEqual({ error: `Ordner können höchstens ${MAX_FOLDER_DEPTH} Ebenen tief verschachtelt werden.` });
  });

  it("rejects empty and duplicate sibling names, but allows the same name elsewhere", () => {
    expect(parseFolderTree({ folders: [folder("a", "diagrams", "  ")] }, existing)).toEqual({ error: "Bitte einen Ordnernamen eingeben." });
    expect(parseFolderTree({ folders: [folder("a", "diagrams", "Vertrieb"), folder("b", "diagrams", "vertrieb")] }, existing))
      .toEqual({ error: "Es gibt bereits einen Ordner „vertrieb“ an dieser Stelle." });
    expect("tree" in parseFolderTree({ folders: [folder("a", "diagrams", "Vertrieb"), folder("b", "catalogs", "Vertrieb")] }, existing)).toBe(true);
  });

  it("only places elements in existing folders of their own section", () => {
    expect(parseFolderTree({ folders: [], placements: { "components:erp": "missing" } }, existing))
      .toEqual({ error: "Ein Element ist einem Ordner zugeordnet, den es nicht gibt." });
    expect(parseFolderTree({ folders: [folder("d", "diagrams", "D")], placements: { "components:erp": "d" } }, existing))
      .toEqual({ error: "Ein Element kann nicht im Ordner „D“ eines anderen Bereichs liegen." });
    expect(parseFolderTree({ folders: [], placements: { "users:x": "d" } }, existing)).toEqual({ error: "Ungültige Zuordnung eines Elements." });
  });

  it("drops placements of elements that were deleted meanwhile", () => {
    const parsed = parseFolderTree({ folders: [folder("f", "components", "F")], placements: { "components:erp": "f", "components:gone": "f" } }, existing);
    expect(parsed).toEqual({ tree: { folders: [folder("f", "components", "F")], placements: { "components:erp": "f" } } });
  });

  it("reads a missing or broken stored tree as empty instead of failing", () => {
    expect(storedFolderTree(null, 3)).toEqual({ version: 3, folders: [], placements: {} });
    expect(storedFolderTree({ folders: "kaputt" }, 1)).toEqual({ version: 1, folders: [], placements: {} });
  });
});

describe("folder tree input hardening", () => {
  it("rejects unusual element keys instead of writing them into an object", () => {
    expect(parseFolderTree({ folders: [folder("f", "components", "F")], placements: { "components:__proto__ x": "f" } }, null))
      .toEqual({ error: "Ungültige Zuordnung eines Elements." });
    const parsed = parseFolderTree(JSON.parse('{"folders":[{"id":"f","section":"components","name":"F","parentId":null}],"placements":{"__proto__":"f"}}'), null);
    expect(parsed).toEqual({ error: "Ungültige Zuordnung eines Elements." });
    expect(({} as Record<string, unknown>).f).toBeUndefined();
  });
});

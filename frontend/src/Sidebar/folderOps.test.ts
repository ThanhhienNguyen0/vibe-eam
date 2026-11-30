import { describe, expect, it } from "vitest";
import {
  addFolder,
  childFolders,
  countItemsIn,
  deleteFolder,
  folderOf,
  folderPath,
  moveFolder,
  newFolderName,
  placeItem,
  renameFolder,
  type FolderContent
} from "./folderOps";
import type { TreeFolder } from "./sidebarTypes";

const folder = (id: string, name: string, parentId: string | null = null, section: TreeFolder["section"] = "components"): TreeFolder =>
  ({ id, name, parentId, section });

const tree: FolderContent = {
  folders: [
    folder("business", "Geschäftsarchitektur"),
    folder("sales", "Vertrieb", "business"),
    folder("apps", "Applikationsarchitektur"),
    folder("gov", "Governance", null, "catalogs")
  ],
  placements: { "components:o2c": "sales", "components:erp": "apps", "catalogs:c1": "gov" }
};

describe("folder operations", () => {
  it("lists subfolders sorted by name and counts elements including subfolders", () => {
    expect(childFolders(tree, "components", null).map((item) => item.name)).toEqual(["Applikationsarchitektur", "Geschäftsarchitektur"]);
    expect(countItemsIn(tree, "components", "business", new Set(["o2c", "erp"]))).toBe(1);
    // Deleted elements are not counted.
    expect(countItemsIn(tree, "components", "business", new Set(["erp"]))).toBe(0);
    expect(folderPath(tree, "sales")).toBe("Geschäftsarchitektur / Vertrieb");
  });

  it("moves elements into a folder and back to the section", () => {
    const moved = placeItem(tree, "components", "erp", "sales")!;
    expect(folderOf(moved, "components", "erp")).toBe("sales");
    expect(folderOf(placeItem(moved, "components", "erp", null)!, "components", "erp")).toBeNull();
    // Nothing changes → no save, no undo step.
    expect(placeItem(tree, "components", "erp", "apps")).toBeNull();
    // Not into a folder of another section.
    expect(placeItem(tree, "components", "erp", "gov")).toBeNull();
  });

  it("moves folders, but never into themselves or their subfolders", () => {
    expect(moveFolder(tree, "sales", "apps")!.folders.find((item) => item.id === "sales")?.parentId).toBe("apps");
    expect(moveFolder(tree, "business", "sales")).toBeNull();
    expect(moveFolder(tree, "business", "business")).toBeNull();
    expect(moveFolder(tree, "sales", "gov")).toBeNull();
  });

  it("creates and renames folders with unique sibling names", () => {
    expect(newFolderName(tree, "components", null)).toBe("Neuer Ordner");
    const added = addFolder(tree, folder("new", "Neuer Ordner"))!;
    expect(newFolderName(added, "components", null)).toBe("Neuer Ordner 2");
    expect(addFolder(tree, folder("dup", "vertrieb", "business"))).toBeNull();
    expect(addFolder(tree, folder("empty", "  "))).toBeNull();
    expect(renameFolder(tree, "sales", "Marketing")!.folders.find((item) => item.id === "sales")?.name).toBe("Marketing");
    expect(renameFolder(tree, "sales", "Vertrieb")).toBeNull();
  });

  it("deletes a folder without losing its content: everything moves one level up", () => {
    const withSub = addFolder(tree, folder("emea", "EMEA", "sales"))!;
    const placed = placeItem(withSub, "components", "crm", "emea")!;
    const result = deleteFolder(placed, "sales")!;
    expect(result.folders.map((item) => item.id)).not.toContain("sales");
    expect(result.folders.find((item) => item.id === "emea")?.parentId).toBe("business");
    expect(folderOf(result, "components", "o2c")).toBe("business");
    expect(folderOf(result, "components", "crm")).toBe("emea");
    // Top-level folder: its elements lie directly below the section afterwards.
    expect(folderOf(deleteFolder(tree, "apps")!, "components", "erp")).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import { SYSTEM_ROLE_GRANTS, can, grantSet } from "../../backend/src/auth/policy";
import { grantState, matrixGroups, summarizeGrants, toggleGrant, toggleRow } from "./roleMatrix";

const componentTypes = [{ id: "c:app", name: "Application" }, { id: "c:srv", name: "Server" }];
const connectionTypes = [{ id: "c:uses", name: "uses" }];

describe("#152 rights matrix", () => {
  it("builds rows per component and connection type plus content, metamodel and special rights", () => {
    const groups = matrixGroups(componentTypes, connectionTypes);
    expect(groups.map((group) => group.title)).toEqual(["Komponenten", "Verbindungen", "Inhalte", "Metamodell", "Sonderrechte"]);
    expect(groups[0].rows.map((row) => row.label)).toEqual(["Alle Komponententypen", "Application", "Server"]);
    expect(groups[2].rows.find((row) => row.resource === "folder")?.actions).toEqual(["update"]);
  });

  it("grants a single type and recognises rights inherited from „alle Typen“", () => {
    const one = toggleGrant([], "component", "create", "c:app", true);
    expect(one).toEqual(["component:create:c:app"]);
    expect(grantState(one, "component", "create", "c:app")).toEqual({ checked: true, viaAll: false, implied: false });
    expect(grantState(one, "component", "create", "c:srv").checked).toBe(false);
    const all = toggleGrant(one, "component", "create", "*", true);
    // Das einzelne Typ-Recht ist im „alle“-Recht enthalten und wird zusammengefasst.
    expect(all).toEqual(["component:create:*"]);
    expect(grantState(all, "component", "create", "c:srv")).toEqual({ checked: true, viaAll: true, implied: false });
    expect(toggleGrant(all, "component", "create", "*", false)).toEqual([]);
  });

  it("switches a whole row and matches the server check", () => {
    const groups = matrixGroups(componentTypes, connectionTypes);
    const appRow = groups[0].rows[1];
    const grants = toggleRow([], appRow, true);
    // „Löschen“ schließt „Eigene löschen“ ein – es wird nicht zusätzlich gespeichert.
    expect(grants).toEqual(["component:create:c:app", "component:delete:c:app", "component:update:c:app"]);
    const set = grantSet(grants);
    expect(can(set, "component", "delete", "c:app")).toBe(true);
    expect(can(set, "component", "delete", "c:srv")).toBe(false);
    expect(toggleRow(grants, appRow, false)).toEqual([]);
  });

  it("summarises a role in plain German, in the order create, edit, delete", () => {
    expect(summarizeGrants(["component:delete:c:app", "component:create:c:app", "component:update:c:app"])).toEqual(["Komponenten: anlegen (1 Typ), bearbeiten (1 Typ), löschen (1 Typ)"]);
    expect(summarizeGrants(["component:create:c:app", "component:create:c:srv", "component:update:*", "diagram:update", "audit:read"])).toEqual([
      "Komponenten: anlegen (2 Typen), bearbeiten (alle Typen)",
      "Diagramme: bearbeiten",
      "Protokoll: lesen"
    ]);
    expect(summarizeGrants(SYSTEM_ROLE_GRANTS.Viewer)).toEqual([]);
  });
});

describe("#152 „Eigene löschen“ in the matrix", () => {
  it("offers „Eigene löschen“ for contents, not for the metamodel", () => {
    const groups = matrixGroups(componentTypes, connectionTypes);
    expect(groups[0].rows[1].actions).toEqual(["create", "update", "deleteOwn", "delete"]);
    expect(groups[2].rows.find((row) => row.resource === "diagram")?.actions).toContain("deleteOwn");
    expect(groups[3].rows[0].actions).toEqual(["create", "update", "delete"]);
  });

  it("treats „Löschen“ as including „Eigene löschen“", () => {
    const own = toggleGrant([], "component", "deleteOwn", "c:app", true);
    expect(own).toEqual(["component:deleteOwn:c:app"]);
    expect(grantState(own, "component", "deleteOwn", "c:app")).toEqual({ checked: true, viaAll: false, implied: false });
    const both = toggleGrant(own, "component", "delete", "*", true);
    expect(both).toEqual(["component:delete:*"]);
    expect(grantState(both, "component", "deleteOwn", "c:app")).toEqual({ checked: true, viaAll: false, implied: true });
    expect(summarizeGrants(["diagram:create", "diagram:deleteOwn"])).toEqual(["Diagramme: anlegen, eigene löschen"]);
  });

  it("gives the Modellierer exactly create, edit and delete-own", () => {
    const set = grantSet(SYSTEM_ROLE_GRANTS.Modeler);
    expect(can(set, "component", "deleteOwn", "c:app")).toBe(true);
    expect(can(set, "component", "delete", "c:app")).toBe(false);
    expect(summarizeGrants(SYSTEM_ROLE_GRANTS.Modeler)).toEqual([
      "Komponenten: anlegen (alle Typen), bearbeiten (alle Typen), eigene löschen (alle Typen)",
      "Verbindungen: anlegen (alle Typen), bearbeiten (alle Typen), eigene löschen (alle Typen)",
      "Diagramme: anlegen, bearbeiten, eigene löschen",
      "Ordner: bearbeiten"
    ]);
  });
});

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AccessContext, canOpenArea, systemAccess } from "./access";
import SidebarPanels from "./Sidebar/SidebarPanels";
import { integrationDirty } from "./IntegrationsView";
import { managedProperties, sourceLink, sourceOf, type ServiceNowConfig } from "./integrationApi";
import { SYSTEM_ROLE_GRANTS } from "../../backend/src/auth/policy";
import type { SidebarState } from "./Sidebar/sidebarTypes";

const settings: ServiceNowConfig["settings"] = { authMode: "basic", autoSync: false, classMappings: [{ className: "cmdb_ci_server", componentTypeId: "type" }], relationMappings: [], fieldMappings: [], filter: "", maxItems: 1000 };
const config: ServiceNowConfig = {
  configured: true, version: 1, instanceUrl: "https://dev1.service-now.com", username: "eam", hasPassword: true,
  settings, lastSyncAt: null, lastSyncSummary: null, syncHistory: [], canManage: true, canSync: true
};

describe("#157 ServiceNow integration in the UI", () => {
  it("opens the area for admins and importers, not for modelers or viewers", () => {
    expect(canOpenArea(systemAccess("Admin"), "integrations")).toBe(true);
    expect(canOpenArea(systemAccess("Architect"), "integrations")).toBe(true);
    expect(canOpenArea(systemAccess("Modeler"), "integrations")).toBe(false);
    expect(canOpenArea(systemAccess("Viewer"), "integrations")).toBe(false);
    expect(SYSTEM_ROLE_GRANTS.Admin).toContain("integration:manage");
    expect(SYSTEM_ROLE_GRANTS.Architect).not.toContain("integration:manage");
  });

  it("treats only real differences as unsaved changes", () => {
    const form = { instanceUrl: config.instanceUrl, username: "eam", password: "" };
    expect(integrationDirty(config, form, settings)).toBe(false);
    expect(integrationDirty(config, { ...form, instanceUrl: ` ${config.instanceUrl} ` }, settings)).toBe(false);
    expect(integrationDirty(config, { ...form, password: "neu" }, settings)).toBe(true);
    expect(integrationDirty(config, form, { ...settings, filter: "operational_status=1" })).toBe(true);
    expect(integrationDirty(config, form, { ...settings, autoSync: true })).toBe(true);
    expect(integrationDirty(config, form, { ...settings, authMode: "oauth" })).toBe(true);
    expect(integrationDirty({ ...config, configured: false, instanceUrl: "", username: "" }, { instanceUrl: "", username: "", password: "" }, settings)).toBe(false);
  });

  it("marks components that come from a source system in the detail panel", () => {
    expect(sourceOf("servicenow:0123456789abcdef0123456789abcdef")?.kind).toBe("servicenow");
    expect(sourceOf("jira-assets:101")?.kind).toBe("jira-assets");
    expect(sourceOf("rest-cmdb:app-1")?.kind).toBe("rest");
    expect(sourceOf("SAP-4711")).toBeUndefined();
    const state: SidebarState = {
      metamodel: { id: "mm", name: "Test", description: "", version: "1", isActive: true, createdAt: "", updatedAt: "" },
      componentTypes: [{ id: "type", name: "Application", description: "", color: "#fff", icon: "app", customPropertyKeys: [] }],
      connectionTypes: [], connectionRules: [], viewpoints: [], viewpointRules: [], validationRules: [], diagrams: [], catalogs: [], connections: [],
      components: [
        { id: "sn", name: "SAP ERP", componentTypeId: "type", description: "", properties: {}, externalId: "servicenow:0123456789abcdef0123456789abcdef" },
        { id: "own", name: "Eigenbau", componentTypeId: "type", description: "", properties: {} }
      ]
    };
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const render = (id: string) => renderToStaticMarkup(<AccessContext.Provider value={systemAccess("Architect")}>
      <SidebarPanels selection={{ kind: "component", id }} sidebarState={state} onStateChange={() => {}} onSelect={() => {}} onOpenDiagram={() => {}} onOpenCatalog={() => {}} onClose={() => {}} />
    </AccessContext.Provider>);
    expect(render("sn")).toContain("Stammt aus der CMDB");
    expect(render("own")).not.toContain("Stammt aus der CMDB");
    spy.mockRestore();
  });

  it("links to the record in the source system and knows which properties come from there", () => {
    const id = "0123456789abcdef0123456789abcdef";
    expect(sourceLink("https://dev1.service-now.com", `servicenow:${id}`)).toBe(`https://dev1.service-now.com/nav_to.do?uri=${encodeURIComponent(`cmdb_ci.do?sys_id=${id}`)}`);
    expect(sourceLink("https://dev1.service-now.com/", `servicenow:rel:${id}`)).toContain(encodeURIComponent("cmdb_rel_ci.do"));
    expect(sourceLink("https://dev1.service-now.com", "servicenow:<script>")).toBeNull();
    expect(sourceLink("javascript:alert(1)", `servicenow:${id}`)).toBeNull();
    expect(sourceLink("", `servicenow:${id}`)).toBeNull();
    expect(sourceLink("https://firma.atlassian.net", "jira-assets:101")).toBe("https://firma.atlassian.net/jira/servicedesk/assets/object/101");
    expect(sourceLink("https://firma.atlassian.net", "jira-assets:rel:101-7-201")).toBeNull();
    expect(sourceLink("https://firma.atlassian.net", "jira-assets:../x")).toBeNull();
    expect(sourceLink("https://cmdb.firma.de/api", "rest-cmdb:app-1")).toBeNull();
    const withFields = { ...config, settings: { ...settings, fieldMappings: [{ field: "owned_by", property: "owner" }, { field: "os", property: "platform" }] } };
    expect(managedProperties(withFields, ["owner", "version"])).toEqual(["owner"]);
    expect(managedProperties({ ...withFields, configured: false }, ["owner"])).toEqual([]);
    expect(managedProperties(null, ["owner"])).toEqual([]);
  });
});

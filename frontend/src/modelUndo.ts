import { useSyncExternalStore } from "react";
import { sidebarApi } from "./Sidebar/sidebarApi";
import { ApiError } from "./authApi";
import { saveTracker } from "./saveTracker";
import { removeComponentFromState } from "./Sidebar/repositoryReferences";
import type { ComponentInstance, ConnectionInstance, Diagram, FolderTree, SidebarState } from "./Sidebar/sidebarTypes";
import { createUndoStack, isVersionConflict, type UndoEntry } from "./undoStack";

/** #116: one undo history for the open diagram and the elements edited while it is open. */
export const modelUndo = createUndoStack<SidebarState>();

/** The next undoable step (or null), re-rendering when it changes. */
export function useNextUndo(): UndoEntry<SidebarState> | null {
  return useSyncExternalStore(modelUndo.subscribe, modelUndo.peek, modelUndo.peek);
}

const replaceDiagram = (diagram: Diagram) => (state: SidebarState): SidebarState => ({
  ...state,
  diagrams: state.diagrams.map((item) => (item.id === diagram.id ? diagram : item))
});

export interface CreatedInAction {
  /** Connection the action created in the repository (removed again on undo if nobody else uses it). */
  connection?: ConnectionInstance;
  /** Component the action created in the repository. */
  component?: ComponentInstance;
  /** True if the created element is meanwhile used outside this diagram – then it stays in the repository. */
  usedElsewhere?: () => boolean;
}

/**
 * Undo entry for a change of diagram content or layout (move, resize, add, remove, new connection/component).
 * Restores membership and positions exactly as they were before the action.
 */
export function diagramUndoEntry(label: string, before: Diagram, after: Diagram, created: CreatedInAction = {}): UndoEntry<SidebarState> {
  return {
    label,
    target: `diagram:${before.id}`,
    versionBefore: before.version ?? 1,
    versionAfter: after.version ?? 1,
    async revert(expectedVersion) {
      const restored = await sidebarApi.updateDiagram(
        before.id,
        { componentIds: before.componentIds, connectionIds: before.connectionIds, positions: before.positions },
        expectedVersion
      );
      let apply = replaceDiagram(restored);
      // Created in the repository by this action: remove it again – but only unchanged and unused elsewhere.
      const removeCreated = async (remove: () => Promise<void>, update: (state: SidebarState) => SidebarState) => {
        if (created.usedElsewhere?.()) return;
        try {
          await remove();
          const previous = apply;
          apply = (state) => update(previous(state));
        } catch (error) {
          // Geändert oder (#152) kein Löschrecht: Das Element bleibt im Repository, das Diagramm wird trotzdem zurückgesetzt.
          if (!isVersionConflict(error) && !(error instanceof ApiError && error.status === 403)) throw error;
          // Changed meanwhile: it stays in the repository; the diagram is restored anyway (no failure banner).
          saveTracker.dismiss();
        }
      };
      if (created.connection) {
        const connection = created.connection;
        await removeCreated(
          () => sidebarApi.deleteConnection(connection.id, connection.version ?? 1),
          (state) => ({
            ...state,
            connections: state.connections.filter((item) => item.id !== connection.id),
            diagrams: state.diagrams.map((item) => ({ ...item, connectionIds: item.connectionIds.filter((id) => id !== connection.id) }))
          })
        );
      }
      if (created.component) {
        const component = created.component;
        await removeCreated(
          () => sidebarApi.deleteComponent(component.id, component.version ?? 1),
          (state) => removeComponentFromState(state, component.id)
        );
      }
      return { version: restored.version ?? expectedVersion + 1, apply };
    }
  };
}

/** Undo entry for a saved change of a component in the detail panel. */
export function componentUndoEntry(before: ComponentInstance, after: ComponentInstance): UndoEntry<SidebarState> {
  const id = before.id;
  const fields: Partial<ComponentInstance> = { ...before };
  delete fields.id;
  delete fields.version;
  return {
    label: `Änderung an „${before.name}“`,
    target: `component:${id}`,
    versionBefore: before.version ?? 1,
    versionAfter: after.version ?? 1,
    async revert(expectedVersion) {
      const restored = await sidebarApi.updateComponent(id, fields, expectedVersion);
      return {
        version: restored.version ?? expectedVersion + 1,
        apply: (state) => ({ ...state, components: state.components.map((item) => (item.id === id ? restored : item)) })
      };
    }
  };
}

/** Undo entry for a saved change of a connection in the detail panel. */
export function connectionUndoEntry(before: ConnectionInstance, after: ConnectionInstance, label: string): UndoEntry<SidebarState> {
  const id = before.id;
  const fields: Partial<ConnectionInstance> = { ...before };
  delete fields.id;
  delete fields.version;
  return {
    label,
    target: `connection:${id}`,
    versionBefore: before.version ?? 1,
    versionAfter: after.version ?? 1,
    async revert(expectedVersion) {
      const restored = await sidebarApi.updateConnection(id, fields, expectedVersion);
      return {
        version: restored.version ?? expectedVersion + 1,
        apply: (state) => ({ ...state, connections: state.connections.map((item) => (item.id === id ? restored : item)) })
      };
    }
  };
}

/** Undo entry for a change of the folders in the navigation tree (create, rename, move, delete, place). */
export function folderUndoEntry(label: string, before: FolderTree, after: FolderTree): UndoEntry<SidebarState> {
  return {
    label,
    target: "folders",
    versionBefore: before.version,
    versionAfter: after.version,
    async revert(expectedVersion) {
      const restored = await sidebarApi.updateFolderTree(before, expectedVersion);
      return { version: restored.version, apply: (state) => ({ ...state, folderTree: restored }) };
    }
  };
}

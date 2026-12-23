import { createContext, useCallback, useContext, useSyncExternalStore } from "react";

type Recovery = { text: string; status: "available" | "not-sent" | "uncertain" };
type PaneDraft = { value: string; recovery?: Recovery };

/** Owned by one App mount: drafts never leave this browser tab or survive a reload. */
export function createCommandDraftStore() {
  const drafts = new Map<string, Map<string, PaneDraft>>();
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  const read = (bridgeId: string, paneId: string) => drafts.get(bridgeId)?.get(paneId);
  const write = (bridgeId: string, paneId: string, draft: PaneDraft) => {
    const panes = drafts.get(bridgeId) ?? new Map<string, PaneDraft>();
    if (draft.value || draft.recovery) panes.set(paneId, draft);
    else panes.delete(paneId);
    if (panes.size) drafts.set(bridgeId, panes);
    else drafts.delete(bridgeId);
    notify();
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    read,
    get(bridgeId: string, paneId: string) {
      return read(bridgeId, paneId)?.value ?? "";
    },
    set(bridgeId: string, paneId: string, value: string) {
      const draft = read(bridgeId, paneId);
      if ((draft?.value ?? "") !== value) write(bridgeId, paneId, { ...draft, value });
    },
    /** Keep one command and report interruptions only for that attempt. */
    remember(bridgeId: string, paneId: string, text: string) {
      const recovery: Recovery = { text, status: "available" };
      write(bridgeId, paneId, { value: read(bridgeId, paneId)?.value ?? "", recovery });
      return (bodySent: boolean, checkTerminal: boolean) => {
        const current = read(bridgeId, paneId);
        // A closed pane or a newer submission must not inherit a late failure.
        if (current?.recovery !== recovery) return;
        write(bridgeId, paneId, {
          // Only text that never left the queue can go back into an empty draft.
          value: bodySent ? current.value : current.value || text,
          recovery: { text, status: checkTerminal ? "uncertain" : "not-sent" },
        });
      };
    },
    /** Call only with a successful, current, complete bridge snapshot. */
    retainPanes(bridgeId: string, paneIds: readonly string[]) {
      const panes = drafts.get(bridgeId);
      if (!panes) return;
      const live = new Set(paneIds);
      let changed = false;
      for (const paneId of panes.keys()) {
        if (!live.has(paneId)) {
          panes.delete(paneId);
          changed = true;
        }
      }
      if (!panes.size) drafts.delete(bridgeId);
      if (changed) notify();
    },
  };
}

export const CommandDraftContext = createContext<ReturnType<typeof createCommandDraftStore> | null>(null);

export function useCommandDraft(bridgeId: string, paneId: string) {
  const store = useContext(CommandDraftContext);
  if (!store) throw new Error("Command composer requires an app draft store");
  const getSnapshot = useCallback(() => store.read(bridgeId, paneId), [store, bridgeId, paneId]);
  const draft = useSyncExternalStore(store.subscribe, getSnapshot);
  const setValue = (next: string) => store.set(bridgeId, paneId, next);
  return [draft?.value ?? "", setValue, draft?.recovery] as const;
}

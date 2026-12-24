/**
 * @vitest-environment jsdom
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CommandDraftContext, createCommandDraftStore } from "./commandDrafts";
import type { TerminalRenderer, TerminalSize } from "./terminalRenderer";
import { TerminalView } from "./TerminalView";
import type { PaneInfo } from "./types";

const MOUNTED_TERMINAL_SIZE: TerminalSize = { cols: 80, rows: 24 };
const REFRESHED_TERMINAL_SIZE: TerminalSize = { cols: 120, rows: 48 };

class FakeTerminalRenderer implements TerminalRenderer {
  readonly refreshedSizes: TerminalSize[] = [];
  private pendingMountCompletion: (() => void) | null = null;

  mount() {
    return new Promise<TerminalSize>((resolve) => {
      this.pendingMountCompletion = () => resolve(MOUNTED_TERMINAL_SIZE);
    });
  }

  completeMount() {
    const complete = this.pendingMountCompletion;
    if (!complete) {
      throw new Error("Fake terminal renderer has no pending mount");
    }
    this.pendingMountCompletion = null;
    complete();
  }

  write() {}

  setAccessibleScreenListener() {}

  onInput() {
    return () => {};
  }

  onScroll() {
    return () => {};
  }

  setTapFocusHandler() {}

  setMobileTouchSelection() {}

  fit() {
    return MOUNTED_TERMINAL_SIZE;
  }

  refreshMetrics() {
    this.refreshedSizes.push(REFRESHED_TERMINAL_SIZE);
    return REFRESHED_TERMINAL_SIZE;
  }

  setFontSize() {
    return null;
  }

  focus() {}

  focusTextInput() {}

  clearSelection() {}

  setScrollSensitivity() {}

  dispose() {}
}

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static readonly instances: FakeWebSocket[] = [];

  readonly sent: string[] = [];
  readonly url: string;
  binaryType: BinaryType = "blob";
  readyState = FakeWebSocket.CONNECTING;

  constructor(url: string) {
    super();
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  open() {
    if (this.readyState !== FakeWebSocket.CONNECTING) {
      throw new Error("Fake WebSocket can only open while connecting");
    }
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  send(data: string) {
    if (this.readyState !== FakeWebSocket.OPEN) {
      throw new Error("Fake WebSocket cannot send before opening");
    }
    this.sent.push(data);
  }

  close() {
    if (this.readyState === FakeWebSocket.CLOSED) {
      return;
    }
    this.readyState = FakeWebSocket.CLOSING;
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
  }
}

const roots: Root[] = [];
const terminalRenderers: FakeTerminalRenderer[] = [];

function createFakeTerminalRenderer() {
  const renderer = new FakeTerminalRenderer();
  terminalRenderers.push(renderer);
  return renderer;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(performance.now()), 16),
  );
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => window.clearTimeout(handle));

  FakeWebSocket.instances.length = 0;
  terminalRenderers.length = 0;
});

afterEach(async () => {
  await act(async () => {
    for (const root of roots.splice(0)) {
      root.unmount();
    }
  });
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("TerminalView mobile refitting", () => {
  it("starts refit retries only after the current terminal renderer mounts", async () => {
    const drafts = createCommandDraftStore();
    const root = await renderTerminalView(testPane("terminal-1"), drafts);
    const firstRenderer = terminalRenderers[0];
    if (!firstRenderer) {
      throw new Error("Expected the first terminal renderer");
    }

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(firstRenderer.refreshedSizes).toEqual([]);

    await renderPane(root, testPane("terminal-2"), drafts);
    expect(terminalRenderers).toHaveLength(2);
    const currentRenderer = terminalRenderers[1];
    if (!currentRenderer) {
      throw new Error("Expected the current terminal renderer");
    }

    await act(async () => {
      firstRenderer.completeMount();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(firstRenderer.refreshedSizes).toEqual([]);
    expect(currentRenderer.refreshedSizes).toEqual([]);

    await act(async () => {
      currentRenderer.completeMount();
      await Promise.resolve();
    });
    const currentSocket = FakeWebSocket.instances.at(-1);
    if (!currentSocket) {
      throw new Error("Expected a terminal WebSocket");
    }
    expect(currentSocket.readyState).toBe(FakeWebSocket.CONNECTING);
    expect(currentSocket.sent).toEqual([]);
    expect(currentRenderer.refreshedSizes).toEqual([]);

    await act(async () => {
      currentSocket.open();
      await Promise.resolve();
    });
    expect(currentRenderer.refreshedSizes).toEqual([]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(16);
    });
    expect(currentRenderer.refreshedSizes).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(520);
    });
    expect(currentRenderer.refreshedSizes).toHaveLength(4);
    expect(currentSocket.sent.at(-1)).toBe(JSON.stringify({ type: "resize", cols: 120, rows: 48 }));
  });

  it("does not schedule replacement refits from stale terminal readiness", async () => {
    const requestAnimationFrameSpy = vi.spyOn(window, "requestAnimationFrame");
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const retryTimerDelays = () =>
      setTimeoutSpy.mock.calls
        .map(([, delay]) => delay)
        .filter((delay) => delay === 80 || delay === 280 || delay === 520);
    const drafts = createCommandDraftStore();
    const root = await renderTerminalView(testPane("terminal-1"), drafts);
    const firstRenderer = terminalRenderers[0];
    if (!firstRenderer) {
      throw new Error("Expected the first terminal renderer");
    }

    await act(async () => {
      firstRenderer.completeMount();
      await Promise.resolve();
    });
    expect(requestAnimationFrameSpy).toHaveBeenCalledTimes(1);
    expect(retryTimerDelays()).toEqual([80, 280, 520]);

    await renderPane(root, testPane("terminal-2"), drafts);
    const currentRenderer = terminalRenderers[1];
    if (!currentRenderer) {
      throw new Error("Expected the current terminal renderer");
    }

    expect(requestAnimationFrameSpy).toHaveBeenCalledTimes(1);
    expect(retryTimerDelays()).toEqual([80, 280, 520]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(currentRenderer.refreshedSizes).toEqual([]);

    await act(async () => {
      currentRenderer.completeMount();
      await Promise.resolve();
    });
    expect(requestAnimationFrameSpy).toHaveBeenCalledTimes(2);
    expect(retryTimerDelays()).toEqual([80, 280, 520, 80, 280, 520]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(16);
    });
    expect(currentRenderer.refreshedSizes).toHaveLength(1);
  });
});

describe("TerminalView command delivery", () => {
  const field = () => document.querySelector<HTMLInputElement>(".term-native-input")!;
  const inputs = (socket: FakeWebSocket) => socket.sent.map((frame) => JSON.parse(frame))
    .filter((frame) => frame.type === "input").map((frame) => frame.data);
  const click = async (label: string) => {
    await act(async () => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
  };
  const type = async (value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), value);
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const attach = async () => {
    await act(async () => terminalRenderers.at(-1)!.completeMount());
    const socket = FakeWebSocket.instances.at(-1)!;
    await act(async () => socket.open());
    return socket;
  };
  const start = async () => {
    const drafts = createCommandDraftStore();
    const root = await renderTerminalView(testPane("terminal-1"), drafts);
    const socket = await attach();
    await type("first prompt");
    return { drafts, root, socket };
  };

  it("sends text once, waits 35 ms for Enter, and keeps empty Send and Stage distinct", async () => {
    const { socket } = await start();
    await click("Send command");
    expect(field().value).toBe("");
    await act(async () => { vi.advanceTimersByTime(34); });
    expect(inputs(socket)).toEqual(["first prompt"]);
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(inputs(socket)).toEqual(["first prompt", "\r"]);
    await click("Send enter");
    await click("Restore last input");
    expect(field().value).toBe("first prompt");
    await type("staged");
    await click("Stage command in terminal");
    await act(async () => { vi.advanceTimersByTime(100); });
    expect(inputs(socket)).toEqual(["first prompt", "\r", "\r", "staged"]);
    await click("Restore last input");
    expect(field().value).toBe("staged");
    expect(inputs(socket)).toHaveLength(4);
  });

  it.each(["Send command", "Stage command in terminal"])("keeps the draft if the socket closes at %s", async (label) => {
    const { root, drafts, socket } = await start();
    socket.readyState = FakeWebSocket.CLOSING;
    await click(label);
    expect(field().value).toBe("first prompt");
    expect(document.body.textContent).toContain("Not sent. Draft kept.");
    await renderPane(root, { ...testPane("terminal-2"), pane_id: "pane-2" }, drafts);
    expect(field().value).toBe("");
    await renderPane(root, testPane("terminal-1"), drafts);
    const next = await attach();
    expect(field().value).toBe("first prompt");
    expect(inputs(socket)).toEqual([]);
    expect(inputs(next)).toEqual([]);
  });

  it("never replays a pending Enter on foreground reconnect or overwrites a new draft", async () => {
    const { socket } = await start();
    await click("Send command");
    await type("next draft");
    await act(async () => {
      socket.close();
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(1000);
    });
    const next = FakeWebSocket.instances.at(-1)!;
    expect(next).not.toBe(socket);
    await act(async () => next.open());
    await act(async () => { vi.advanceTimersByTime(100); });
    expect(inputs(socket)).toEqual(["first prompt"]);
    expect(inputs(next)).toEqual([]);
    expect(document.body.textContent).toContain("Delivery uncertain. Check the terminal before resending.");
    await click("Restore last input");
    expect(field().value).toBe("next draft");
    await type("");
    await click("Restore last input");
    expect(field().value).toBe("first prompt");
    expect(inputs(next)).toEqual([]);
  });

  it.each([true, false])("recovers only queued text after resume (prior Enter pending: %s)", async (pendingEnter) => {
    const { socket } = await start();
    const visibility = vi.spyOn(document, "visibilityState", "get");
    await click("Send command");
    await type("second prompt");
    await click("Send command");
    if (!pendingEnter) await act(async () => { vi.advanceTimersByTime(35); });
    await act(async () => {
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      socket.readyState = FakeWebSocket.CLOSING;
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const next = FakeWebSocket.instances.at(-1)!;
    expect(next).not.toBe(socket);
    await act(async () => next.open());
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(inputs(socket)).toEqual(pendingEnter ? ["first prompt"] : ["first prompt", "\r"]);
    expect(inputs(next)).toEqual([]);
    if (pendingEnter) {
      expect(document.body.textContent).toContain("Delivery uncertain. Check the terminal before resending.");
      expect(document.body.textContent).not.toContain("Not sent.");
    } else {
      expect(document.body.textContent).toContain("Not sent. Draft kept.");
      expect(document.body.textContent).not.toContain("Delivery uncertain.");
    }
    expect(field().value).toBe("second prompt");
    await type("");
    await click("Restore last input");
    expect(field().value).toBe("second prompt");
    expect(inputs(next)).toEqual([]);
  });

  it("cancels queued commands when sending an upload path throws, without retrying the path", async () => {
    const { socket } = await start();
    await click("Send command");
    const path = "/uploads/test.txt";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true, json: async () => ({ file: { name: "test.txt", path, size: 1 } }),
    }));
    const picker = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(picker, "files", { value: [new File(["x"], "test.txt")] });
    await act(async () => { picker.dispatchEvent(new Event("change", { bubbles: true })); });
    await type("queued");
    await click("Send command");
    const send = socket.send.bind(socket);
    let attempts = 0;
    vi.spyOn(socket, "send").mockImplementation((frame) => {
      if (JSON.parse(frame).data === path && ++attempts === 1) throw new Error("send failed");
      send(frame);
    });
    await act(async () => { vi.advanceTimersByTime(150); });
    expect(field().value).toBe("queued");
    expect(document.body.textContent).toContain("Not sent. Draft kept.");
    await type("fresh");
    await click("Send command");
    await act(async () => { vi.advanceTimersByTime(150); });
    expect(attempts).toBe(1);
    expect(inputs(socket)).toEqual(["first prompt", "\r", "fresh", "\r"]);
  });

  it("keeps a partial submission with its original pane on a switch before Enter", async () => {
    const { socket, drafts, root } = await start();
    await click("Send command");
    await renderPane(root, { ...testPane("terminal-2"), pane_id: "pane-2" }, drafts);
    const other = await attach();
    expect(document.body.textContent).not.toContain("Delivery uncertain.");
    expect(document.querySelector('[aria-label="Restore last input"]')).toBeNull();
    await renderPane(root, testPane("terminal-1"), drafts);
    const next = await attach();
    await act(async () => { vi.advanceTimersByTime(100); });
    expect(document.body.textContent).toContain("Delivery uncertain.");
    await click("Restore last input");
    expect(field().value).toBe("first prompt");
    expect(inputs(socket)).toEqual(["first prompt"]);
    expect(inputs(other)).toEqual([]);
    expect(inputs(next)).toEqual([]);
  });

  it.each(["body", "Enter"])("recovers after a throwing %s send without retrying", async (part) => {
    const { socket } = await start();
    const send = socket.send.bind(socket);
    vi.spyOn(socket, "send").mockImplementation((frame) => {
      if (JSON.parse(frame).data === (part === "body" ? "first prompt" : "\r")) throw new Error("closed");
      send(frame);
    });
    await click("Send command");
    await act(async () => { vi.advanceTimersByTime(200); });
    if (part === "body") {
      expect(document.body.textContent).toContain("Not sent. Draft kept.");
    } else {
      expect(document.body.textContent).toContain("Delivery uncertain.");
      await click("Restore last input");
    }
    expect(field().value).toBe("first prompt");
    expect(inputs(socket)).toEqual(part === "body" ? [] : ["first prompt"]);
  });
});

async function renderTerminalView(
  pane: PaneInfo,
  drafts: ReturnType<typeof createCommandDraftStore>,
) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await renderPane(root, pane, drafts);
  return root;
}

async function renderPane(
  root: Root,
  pane: PaneInfo,
  drafts: ReturnType<typeof createCommandDraftStore>,
) {
  await act(async () => {
    root.render(
      <CommandDraftContext.Provider value={drafts}>
        <TerminalView
          bridgeId="bridge-1"
          pane={pane}
          connectionKey="test-connection"
          resumeToken={0}
          httpUrl={(path) => path}
          wsUrl={(path) => path}
          autoFocus={false}
          mobileControls
          terminalOutputCoalesceMs={0}
          selected
          createTerminalRenderer={createFakeTerminalRenderer}
        />
      </CommandDraftContext.Provider>,
    );
  });
}

function testPane(terminalId: string): PaneInfo {
  return {
    pane_id: "pane-1",
    terminal_id: terminalId,
    workspace_id: "workspace-1",
    tab_id: "tab-1",
    focused: true,
    agent_status: "idle",
    revision: 1,
  };
}

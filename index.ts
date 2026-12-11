import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HStack, type Component as TuiComponent, type OverlayHandle, type TUI } from "@earendil-works/pi-tui";
import { gitStatus, listProjectFiles } from "./files.ts";
import { listSessions } from "./sessions.ts";
import { SideChatManager, type SideChatDeps } from "./sidechat.ts";
import { FullscreenImageComponent, SidebarComponent } from "./sidebar.ts";
import { SidebarStore, type SubagentSnapshot } from "./store.ts";

const execFileAsync = promisify(execFile);

function appendToChatInput(ctx: ExtensionContext, reference: string): void {
	try {
		const current = ctx.ui.getEditorText();
		const separator = current && !/\s$/.test(current) ? " " : "";
		ctx.ui.setEditorText(`${current}${separator}${reference} `);
	} catch {}
}

function isFocusToggleKey(data: string): boolean {
	// ctrl+` and cmd+` (grave toggling, the standard pane-switch chords),
	// in raw, CSI-u, and CSI 27;mod;code forms. alt+backslash kept as fallback.
	return (
		data === "\x1f" ||
		data === "\x1b[27;5;96~" ||
		data === "\x1b[96;5u" ||
		data === "\x1b[96;5~" ||
		data === "\x1b[27;9;96~" ||
		data === "\x1b[96;9u" ||
		data === "\x1b[96;9~" ||
		data === "\x1b\\"
	);
}

interface ActiveRec {
	component?: SidebarComponent;
	getHandle: () => OverlayHandle | undefined;
	splitInstalled: () => boolean;
	editor: () => unknown;
	tui?: TUI;
}
let activeRec: ActiveRec | undefined;
let inputListenerRegistered = false;

export default function sidebarExtension(pi: ExtensionAPI): void {
	const store = new SidebarStore();
	const sidechat = new SideChatManager();
	let gitTimer: ReturnType<typeof setTimeout> | undefined;
	let gitRunning = false;
	let component: SidebarComponent | undefined;
	let capturedTui: TUI | undefined;
	let overlayHandle: OverlayHandle | undefined;

	const refreshGit = async () => {
		if (gitRunning) return;
		gitRunning = true;
		try {
			const [files, git] = await Promise.all([listProjectFiles(store.cwd), gitStatus(store.cwd)]);
			if (files.join("\0") !== store.treeFiles.join("\0")) store.treeFiles = files;
			store.git = git;
			store.treeLoaded = true;
		} catch {
			store.treeLoaded = true;
		} finally {
			gitRunning = false;
			store.notify();
		}
	};
	const scheduleGit = () => {
		if (gitTimer) clearTimeout(gitTimer);
		gitTimer = setTimeout(() => { void refreshGit(); }, 400);
		gitTimer.unref?.();
	};
	const refreshSessionsList = async (currentFile: string | undefined) => {
		try {
			store.sessions = await listSessions(store.cwd, currentFile ?? store.currentSessionFile);
			store.sessionsLoaded = true;
		} catch {
			store.sessionsLoaded = true;
		}
		store.notify();
	};

	let splitInstalled = false;
	let sidebarEntry: { component: TuiComponent; basis?: number | "auto"; grow?: number; shrink?: number; minSize?: number; visible?: (v: { width: number; height: number }) => boolean } | undefined;
	let editorComponent: unknown;

	const findEditorComponent = (tui: TUI): unknown => {
		try {
			const anyTui = tui as unknown as { layoutRoot?: unknown; children?: unknown[] };
			const seen = new Set<unknown>();
			const queue: unknown[] = [anyTui.layoutRoot, ...(anyTui.children ?? [])];
			while (queue.length) {
				const node = queue.shift();
				if (!node || typeof node !== "object" || seen.has(node)) continue;
				seen.add(node);
				if (node !== (component as unknown) && typeof (node as { setText?: unknown }).setText === "function" && typeof (node as { handleInput?: unknown }).handleInput === "function") {
					return node;
				}
				const n = node as { children?: unknown[]; entries?: { component?: unknown }[]; child?: unknown };
				if (Array.isArray(n.children)) queue.push(...n.children);
				if (Array.isArray(n.entries)) for (const e of n.entries) if (e?.component) queue.push(e.component);
				if (n.child) queue.push(n.child);
			}
		} catch {}
		return undefined;
	};

	const installSplit = (tui: TUI): boolean => {
		if (splitInstalled) return true;
		if (!component) return false;
		try {
			const anyTui = tui as unknown as {
				layoutRoot?: TuiComponent;
				setLayoutRoot?: (c: TuiComponent | undefined) => void;
				terminal: { columns: number };
			};
			const oldRoot = anyTui.layoutRoot;
			if (!oldRoot || typeof anyTui.setLayoutRoot !== "function") return false;
			sidebarEntry = {
				component,
				basis: component.widthFor(anyTui.terminal.columns) || 56,
				grow: 0,
				shrink: 0,
				minSize: 36,
				visible: () => component?.visible === true,
			};
			const root = new HStack([
				{ component: oldRoot, basis: 0, grow: 1, shrink: 1, minSize: 40 },
				sidebarEntry,
			]);
			anyTui.setLayoutRoot(root);
			splitInstalled = true;
			return true;
		} catch {
			return false;
		}
	};

	const captureTui = async (ctx: ExtensionContext): Promise<TUI | undefined> => {
		if (capturedTui) return capturedTui;
		try {
			const tui = await new Promise<TUI>((resolvePromise) => {
				ctx.ui.setWidget("__pi_sidebar_probe", (t) => {
					resolvePromise(t as unknown as TUI);
					return { render: () => [], invalidate: () => {} };
				});
				try { (ctx.ui as unknown as { requestRender?: () => void }).requestRender?.(); } catch {}
			});
			ctx.ui.setWidget("__pi_sidebar_probe", undefined);
			capturedTui = tui;
			if (!inputListenerRegistered) {
				inputListenerRegistered = true;
				tui.addInputListener((data) => {
					const rec = activeRec;
					const comp = rec?.component;
					if (!comp?.visible) return undefined;
					const handle = rec?.getHandle();
					const focusedNow = rec?.splitInstalled() ? comp.focused : (handle?.isFocused() ?? false);
					if (data === "\x1b" && !focusedNow) {
						if (rec?.splitInstalled()) {
							comp.visible = false;
							comp.focused = false;
						} else if (handle) {
							handle.setHidden(true);
							comp.visible = false;
							comp.focused = false;
						}
						comp.invalidate();
						return { consume: true };
					}
					if (!isFocusToggleKey(data)) return undefined;
					try {
						const anyTui = rec?.tui as unknown as { setFocus?: (c: unknown) => void } | undefined;
						if (rec?.splitInstalled()) {
							if (comp.focused) {
								const ed = rec.editor();
								if (ed) { anyTui?.setFocus?.(ed); }
								comp.focused = false;
							} else {
								anyTui?.setFocus?.(comp);
								comp.focused = true;
							}
						} else if (handle) {
							if (handle.isFocused()) handle.unfocus();
							else handle.focus();
							comp.focused = handle.isFocused();
						}
					} catch {}
					comp.invalidate();
					return { consume: true };
				});
			}
			return tui;
		} catch {
			return undefined;
		}
	};

	pi.events.on("subagent:changed", (data: unknown) => {
		const d = data as Partial<SubagentSnapshot> | undefined;
		if (!d || typeof d.id !== "string" || typeof d.status !== "string") return;
		store.upsertSubagent({
			id: d.id,
			name: typeof d.name === "string" ? d.name : d.id,
			model: typeof d.model === "string" ? d.model : undefined,
			level: typeof d.level === "string" ? d.level : undefined,
			status: d.status,
			prompt: typeof d.prompt === "string" ? d.prompt : undefined,
			finalOutput: typeof d.finalOutput === "string" ? d.finalOutput : undefined,
			error: typeof d.error === "string" ? d.error : undefined,
			elapsedMs: typeof d.elapsedMs === "number" ? d.elapsedMs : undefined,
			ts: typeof d.ts === "number" ? d.ts : Date.now(),
		});
	});

	pi.on("session_start", (_event, ctx) => {
		store.resetForSession(ctx.cwd, ctx.sessionManager?.getSessionFile?.());
		try { store.seedTouched(ctx.sessionManager?.getBranch?.() ?? []); } catch {}
		sidechat.dispose();
		scheduleGit();
		void refreshSessionsList(store.currentSessionFile);
	});
	pi.on("session_shutdown", () => { sidechat.dispose(); });
	const pendingArgs = new Map<string, unknown>();
	pi.on("tool_execution_start", (event) => {
		pendingArgs.set(event.toolCallId, event.args);
		store.trackToolStart(event.toolName, event.args);
	});
	pi.on("tool_execution_end", (event) => {
		store.trackToolEnd(event.toolName, pendingArgs.get(event.toolCallId), event.isError);
		pendingArgs.delete(event.toolCallId);
		scheduleGit();
	});


	pi.registerCommand("sidebar", {
		description: "Toggle the sidebar (Files, Sub-agents, Side chat, Resume). alt+\\ switches focus between sidebar and main editor.",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) return;
			store.cwd = ctx.cwd;
			store.currentSessionFile = ctx.sessionManager?.getSessionFile?.();
			try { pi.events.emit("subagent:request-state", {}); } catch {}
			const tui = await captureTui(ctx);
			if (!tui) return;
			const deps: SideChatDeps = {
				cwd: ctx.cwd,
				model: ctx.model,
				modelRegistry: ctx.modelRegistry,
				getBranch: () => { try { return ctx.sessionManager?.getBranch?.() ?? []; } catch { return []; } },
			};
			try { editorComponent = ctx.ui.getEditorComponent(); } catch {}
			const fresh = {
				isFocused: () =>
					splitInstalled
						? (tui as unknown as { getFocusedComponent?: () => unknown }).getFocusedComponent?.() === component
						: (overlayHandle?.isFocused() ?? false),
				getTheme: () => ctx.ui.theme,
				sidechatDeps: deps,
				appendToEditor: (text: string) => appendToChatInput(ctx, text),
				refreshFiles: () => { scheduleGit(); },
				refreshSessions: () => { void refreshSessionsList(store.currentSessionFile); },
			};
			if (!component) {
				component = new SidebarComponent({
					tui, store, sidechat, ...fresh,
					onResume: (path) => { void ctx.switchSession(path).catch(() => {}); },
				});
				component.onHide = () => { overlayHandle?.setHidden(true); };
				component.unfocusSidebar = () => { overlayHandle?.unfocus(); };
			} else {
				component.setContext(fresh);
				component.onResume = (path) => { void ctx.switchSession(path).catch(() => {}); };
			}

			component.onFullscreenImage = (rel, absPath) => {
				const wasVisible = component!.visible;
				if (splitInstalled) {
					component!.visible = false;
				} else {
					overlayHandle?.setHidden(true);
				}
				let fsHandle: OverlayHandle | undefined;
				const fsComp = new FullscreenImageComponent({
					tui,
					getTheme: () => ctx.ui.theme,
					absPath,
					rel,
					done: () => {
						fsHandle?.hide();
						if (wasVisible) {
							if (splitInstalled) component!.visible = true;
							else overlayHandle?.setHidden(false);
						}
						try { tui.requestRender(); } catch {}
					},
				});
				fsHandle = tui.showOverlay(fsComp, { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 });
			};

			try { editorComponent = ctx.ui.getEditorComponent(); } catch {}
			activeRec = {
				component,
				getHandle: () => overlayHandle,
				splitInstalled: () => splitInstalled,
				editor: () => editorComponent ?? findEditorComponent(tui),
				tui,
			};
			const canSplit = installSplit(tui);
			if (canSplit) {
				component.unfocusSidebar = () => {
					try {
						const ed = editorComponent ?? findEditorComponent(tui);
						if (ed) { editorComponent = ed; (tui as unknown as { setFocus?: (c: unknown) => void }).setFocus?.(ed); }
					} catch {}
					component!.focused = false;
				};
				if (component.visible) {
					component.visible = false;
					component.focused = false;
				} else {
					if (sidebarEntry) sidebarEntry.basis = component.widthFor(tui.terminal.columns) || sidebarEntry.basis;
					component.visible = true;
					component.focused = false;
				}
				scheduleGit();
				void refreshSessionsList(store.currentSessionFile);
				try { tui.requestRender(); } catch {}
				return;
			}
			if (overlayHandle && !overlayHandle.isHidden()) {
				overlayHandle.setHidden(true);
				component.visible = false;
				component.focused = false;
				return;
			}
			if (!overlayHandle) {
				overlayHandle = tui.showOverlay(component, {
					anchor: "top-right",
					width: "42%",
					minWidth: 42,
					maxHeight: "100%",
					margin: 0,
					nonCapturing: true,
					visible: (w) => w >= 100,
				});
			} else {
				overlayHandle.setHidden(false);
			}
			component.visible = true;
			component.focused = false;
			scheduleGit();
			void refreshSessionsList(store.currentSessionFile);
			try { tui.requestRender(); } catch {}
		},
	});
}

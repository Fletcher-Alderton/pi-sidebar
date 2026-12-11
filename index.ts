import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { gitStatus, listProjectFiles } from "./files.ts";
import { listSessions } from "./sessions.ts";
import { SideChatManager, type SideChatDeps } from "./sidechat.ts";
import { SidebarComponent, type SidebarResult } from "./sidebar.ts";
import { SidebarStore, type SubagentSnapshot } from "./store.ts";

const execFileAsync = promisify(execFile);

function appendToChatInput(ctx: ExtensionContext, reference: string): void {
	try {
		const current = ctx.ui.getEditorText();
		const separator = current && !/\s$/.test(current) ? " " : "";
		ctx.ui.setEditorText(`${current}${separator}${reference} `);
	} catch {}
}

export default function sidebarExtension(pi: ExtensionAPI): void {
	const store = new SidebarStore();
	const sidechat = new SideChatManager();
	let gitTimer: ReturnType<typeof setTimeout> | undefined;
	let gitRunning = false;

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
		description: "Open the sidebar (Files, Sub-agents, Side chat, Resume)",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) return;
			store.cwd = ctx.cwd;
			store.currentSessionFile = ctx.sessionManager?.getSessionFile?.();
			try { pi.events.emit("subagent:request-state", {}); } catch {}
			let columns = process.stdout.columns ?? 120;
			const deps: SideChatDeps = {
				cwd: ctx.cwd,
				model: ctx.model,
				modelRegistry: ctx.modelRegistry,
				getBranch: () => { try { return ctx.sessionManager?.getBranch?.() ?? []; } catch { return []; } },
			};
			for (;;) {
				const result = await ctx.ui.custom<SidebarResult>(
					(tui, _theme, keybindings, done) => {
						columns = tui.terminal.columns;
						return new SidebarComponent({
							tui,
							getTheme: () => ctx.ui.theme,
							keybindings,
							done,
							store,
							sidechat,
							sidechatDeps: deps,
							appendToEditor: (text) => appendToChatInput(ctx, text),
							refreshFiles: () => { scheduleGit(); },
							refreshSessions: () => { void refreshSessionsList(store.currentSessionFile); },
						});
					},
					{
						overlay: true,
						overlayOptions: () => {
							if (columns < 100) return { anchor: "top-left" as const, width: "100%", maxHeight: "100%" };
							const width = Math.max(42, Math.min(76, Math.round(columns * 0.42)));
							return { anchor: "top-right" as const, width, maxHeight: "100%", margin: 0 };
						},
					},
				);
				if (result?.action === "resume") {
					try { await ctx.switchSession(result.path); } catch {}
				}
				break;
			}
		},
	});
}

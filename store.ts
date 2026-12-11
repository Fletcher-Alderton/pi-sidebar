import type { SessionInfo } from "./sessions.ts";
import { relKey, type TouchedKind } from "./files.ts";

export type { TouchedKind };

export interface SubagentSnapshot {
	id: string;
	name: string;
	model?: string;
	level?: string;
	status: string;
	prompt?: string;
	finalOutput?: string;
	error?: string;
	/** Elapsed milliseconds at emit time; sidebar extrapolates while running. */
	elapsedMs?: number;
	/** Wall-clock ms when the snapshot was emitted. */
	ts: number;
}

export class SidebarStore {
	cwd = "";
	currentSessionFile: string | undefined;
	touched = new Map<string, TouchedKind>();
	git = new Map<string, string>();
	treeFiles: string[] = [];
	treeLoaded = false;
	subagents = new Map<string, SubagentSnapshot>();
	sessions: SessionInfo[] = [];
	sessionsLoaded = false;
	private listeners = new Set<() => void>();

	subscribe(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => { this.listeners.delete(fn); };
	}

	notify(): void {
		for (const fn of [...this.listeners]) { try { fn(); } catch {} }
	}

	upsertSubagent(snap: SubagentSnapshot): void {
		const prev = this.subagents.get(snap.id);
		this.subagents.set(snap.id, { ...prev, ...snap });
		this.notify();
	}

	private mark(pathArg: unknown, kind: TouchedKind): void {
		if (typeof pathArg !== "string" || !pathArg) return;
		const key = relKey(this.cwd, pathArg);
		if (!key) return;
		if (kind === "edited") this.touched.set(key, "edited");
		else if (this.touched.get(key) !== "edited") this.touched.set(key, "read");
	}

	trackToolStart(toolName: string, args: unknown): void {
		const a = (args ?? {}) as { path?: unknown; file_path?: unknown };
		const p = a.path ?? a.file_path;
		if (toolName === "read") this.mark(p, "read");
		else if (toolName === "write" || toolName === "edit") this.mark(p, "edited");
		else return;
		this.notify();
	}

	trackToolEnd(toolName: string, args: unknown, isError: boolean): void {
		if (!isError) return;
		const a = (args ?? {}) as { path?: unknown; file_path?: unknown };
		const p = a.path ?? a.file_path;
		if ((toolName === "write" || toolName === "edit") && typeof p === "string") {
			const key = relKey(this.cwd, p);
			if (key && this.touched.get(key) === "edited") this.touched.set(key, "read");
			this.notify();
		}
	}

	/** Seed touched markers from the restored session branch. */
	seedTouched(branch: unknown[]): void {
		this.touched.clear();
		for (const entry of branch) {
			const e = entry as { type?: string; message?: { role?: string; content?: unknown; toolName?: string; isError?: boolean } };
			const msg = e?.type === "message" ? e.message : undefined;
			if (!msg || !Array.isArray(msg.content)) continue;
			if (msg.role === "assistant") {
				for (const part of msg.content) {
					const p = part as { type?: string; name?: string; arguments?: { path?: unknown; file_path?: unknown } };
					if (p.type !== "toolCall") continue;
					const pathArg = p.arguments?.path ?? p.arguments?.file_path;
					if (p.name === "read") this.mark(pathArg, "read");
					else if (p.name === "write" || p.name === "edit") this.mark(pathArg, "edited");
				}
			} else if (msg.role === "toolResult" && msg.isError && (msg.toolName === "write" || msg.toolName === "edit")) {
				// A failed write/edit may not have landed; keep the marker simple:
				// leave it, the git status still tells the truth.
			}
		}
	}

	resetForSession(cwd: string, currentFile: string | undefined): void {
		this.cwd = cwd;
		this.currentSessionFile = currentFile;
		this.touched.clear();
		this.sessionsLoaded = false;
		this.notify();
	}
}

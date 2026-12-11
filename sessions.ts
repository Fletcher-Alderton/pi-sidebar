import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface SessionInfo {
	path: string;
	name: string;
	cwd: string;
	mtime: number;
	messages: number;
	size: number;
	current: boolean;
}

function parseHead(text: string): { cwd?: string; name?: string; messages: number } {
	let cwd: string | undefined;
	let name: string | undefined;
	let messages = 0;
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const o = JSON.parse(line) as { type?: string; cwd?: string; name?: string; message?: { role?: string } };
			if (o.type === "session" && typeof o.cwd === "string") cwd = o.cwd;
			else if (o.type === "session_info" && typeof o.name === "string" && o.name.trim()) name = o.name.trim();
			else if (o.type === "message") messages++;
		} catch {}
	}
	return { cwd, name, messages };
}

export async function listSessions(cwd: string, currentFile: string | undefined, limit = 30): Promise<SessionInfo[]> {
	const root = join(getAgentDir(), "sessions");
	let dirs: string[] = [];
	try { dirs = await readdir(root); } catch { return []; }
	const found: { path: string; mtime: number; size: number }[] = [];
	for (const dir of dirs) {
		const dirPath = join(root, dir);
		let files: string[] = [];
		try { files = await readdir(dirPath); } catch { continue; }
		for (const f of files) {
			if (!f.endsWith(".jsonl")) continue;
			const path = join(dirPath, f);
			try {
				const st = await stat(path);
				found.push({ path, mtime: st.mtimeMs, size: st.size });
			} catch {}
		}
	}
	found.sort((a, b) => b.mtime - a.mtime);
	const out: SessionInfo[] = [];
	for (const f of found.slice(0, Math.max(limit * 3, 60))) {
		if (out.length >= limit) break;
		let head = "";
		try {
			const buf = await readFile(f.path);
			head = buf.subarray(0, Math.min(buf.length, 2 * 1024 * 1024)).toString("utf8");
		} catch { continue; }
		const parsed = parseHead(head);
		if (parsed.cwd && parsed.cwd !== cwd) continue;
		const base = f.path.split("/").pop() ?? f.path;
		out.push({
			path: f.path,
			name: parsed.name ?? (base.split("_").pop()?.replace(/\.jsonl$/, "").slice(0, 8) ?? base),
			cwd: parsed.cwd ?? cwd,
			mtime: f.mtime,
			messages: parsed.messages,
			size: f.size,
			current: currentFile !== undefined && f.path === currentFile,
		});
	}
	return out;
}

export function fmtAgo(mtime: number, now = Date.now()): string {
	const s = Math.max(0, Math.floor((now - mtime) / 1000));
	if (s < 60) return "now";
	if (s < 3600) return `${Math.floor(s / 60)}m`;
	if (s < 86400) return `${Math.floor(s / 3600)}h`;
	return `${Math.floor(s / 86400)}d`;
}

export function fmtSize(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}K`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
}

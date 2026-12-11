import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type TouchedKind = "read" | "edited";

export interface FileRow {
	/** Path relative to the project root (POSIX-ish, forward slashes). */
	rel: string;
	name: string;
	isDir: boolean;
	depth: number;
}

const SKIP_DIRS = new Set([
	".git",
	"node_modules",
	"dist",
	"build",
	"target",
	".venv",
	"venv",
	"__pycache__",
	".next",
	".cache",
	"vendor",
]);

/** All project files relative to `cwd`: git-aware when in a repo, else a bounded walk. */
export async function listProjectFiles(cwd: string): Promise<string[]> {
	try {
		const { stdout } = await execFileAsync("git", ["-C", cwd, "ls-files", "--cached", "--others", "--exclude-standard", "-z"], { timeout: 8000, maxBuffer: 8 * 1024 * 1024 });
		const files = stdout.split("\0").filter(Boolean);
		if (files.length) return files;
	} catch {}
	const out: string[] = [];
	const walk = async (dir: string, depth: number): Promise<void> => {
		if (depth > 6 || out.length > 4000) return;
		let entries;
		try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const e of entries) {
			if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) await walk(join(dir, e.name), depth + 1); }
			else if (e.isFile()) out.push(relative(cwd, join(dir, e.name)));
		}
	};
	await walk(cwd, 0);
	return out;
}

/** Build the flattened dir/file rows for the tree from a flat file list. */
export function buildRows(files: string[]): FileRow[] {
	const dirs = new Set<string>();
	for (const f of files) {
		let d = dirname(f);
		while (d && d !== ".") { dirs.add(d); d = dirname(d); }
	}
	const rows: FileRow[] = [];
	for (const d of [...dirs].sort()) rows.push({ rel: d, name: basename(d), isDir: true, depth: d.split("/").length - 1 });
	for (const f of files) rows.push({ rel: f, name: basename(f), isDir: false, depth: f.split("/").length - 1 });
	rows.sort((a, b) => {
		if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
		const pa = a.isDir ? `${a.rel}/` : a.rel;
		const pb = b.isDir ? `${b.rel}/` : b.rel;
		return pa.localeCompare(pb);
	});
	return rows;
}

/** Git working-tree status by relative path (porcelain XY codes). */
export async function gitStatus(cwd: string): Promise<Map<string, string>> {
	const map = new Map<string, string>();
	try {
		const { stdout } = await execFileAsync("git", ["-C", cwd, "status", "--porcelain", "-z"], { timeout: 8000, maxBuffer: 8 * 1024 * 1024 });
		const parts = stdout.split("\0").filter(Boolean);
		for (let i = 0; i < parts.length; i++) {
			const line = parts[i];
			const code = line.slice(0, 2);
			const path = line.slice(3);
			map.set(path, code);
			if (code.includes("R") && parts[i + 1]) { map.set(parts[i + 1], code); i++; }
		}
	} catch {}
	return map;
}

export interface PreviewDoc { path: string; plainLines: string[]; truncated: boolean }

export async function loadPreview(absPath: string, maxBytes = 256 * 1024, maxLines = 2000): Promise<PreviewDoc> {
	try {
		const st = await stat(absPath);
		const buf = await readFile(absPath);
		const truncated = buf.length > maxBytes || st.size > maxBytes;
		const text = buf.subarray(0, maxBytes).toString("utf8");
		const lines = text.split("\n");
		return { path: absPath, plainLines: lines.slice(0, maxLines), truncated: truncated || lines.length > maxLines };
	} catch {
		return { path: absPath, plainLines: [], truncated: false };
	}
}

/** Resolve a tool-arg file path to a project-relative key, or undefined outside cwd. */
export function relKey(cwd: string, p: string): string | undefined {
	const abs = resolve(cwd, p);
	const rel = relative(cwd, abs);
	if (!rel || rel.startsWith("..") || rel.startsWith("/")) return undefined;
	return rel.split("\\").join("/");
}

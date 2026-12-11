import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { join } from "node:path";
import {
	getLanguageFromPath,
	getMarkdownTheme,
	highlightCode,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	Image,
	Markdown,
	sliceByColumn,
	wrapTextWithAnsi,
	type Component,
	type KeybindingsManager,
	type TUI,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { buildRows, loadPreview, type FileRow } from "./files.ts";
import { fmtAgo, fmtSize } from "./sessions.ts";
import { SEXTANT_GLYPHS } from "./sextant-map.ts";
import { SideChatManager, type SideChatDeps } from "./sidechat.ts";
import type { SidebarStore } from "./store.ts";

export type SidebarTab = "files" | "subagents" | "sidechat" | "resume";
export type SidebarResult = { action: "resume"; path: string } | undefined;

const TABS: { id: SidebarTab; label: string }[] = [
	{ id: "files", label: "Files" },
	{ id: "subagents", label: "Sub-agents" },
	{ id: "sidechat", label: "Side chat" },
	{ id: "resume", label: "Resume" },
];

function fg(theme: Theme, token: string, text: string): string {
	try { return (theme as unknown as { fg: (c: string, t: string) => string }).fg(token, text); } catch { return text; }
}
function acc(theme: Theme, text: string): string {
	return fg(theme, "accent", text);
}
function boldOf(theme: Theme, text: string): string {
	try { return theme.bold(text); } catch { return text; }
}
function bgOf(theme: Theme, token: string, text: string): string {
	try { return (theme as unknown as { bg: (c: string, t: string) => string }).bg(token, text); } catch { return text; }
}
function fit(line: string, width: number): string {
	if (visibleWidth(line) > width) return truncateToWidth(line, width, "");
	return line + " ".repeat(Math.max(0, width - visibleWidth(line)));
}
function wrapPlain(text: string, width: number): string[] {
	if (width < 8) return [truncateToWidth(text, width, "")];
	const out: string[] = [];
	for (const para of text.split("\n")) {
		if (!para) { out.push(""); continue; }
		out.push(...wrapTextWithAnsi(para, width).map((l) => l.replace(/\x1b\[[0-9;]*m/g, "")));
	}
	return out.length ? out : [""];
}
function fmtElapsed(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
	return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

interface PreviewState {
	rel: string;
	highlighted: string[];
	plainLines: string[];
	scroll: number;
	cursorLine: number;
	truncated: boolean;
	image?: Image;
	halfblock?: string[];
	pdf?: { pages: number; page: number };
	video?: { duration: number; time: number; playing: boolean };
	absPath?: string;
	md?: { comp: Markdown; width: number; lines: readonly string[]; plain: string[] };
	rendered?: string[];
	hscroll: number;
}

const IMAGE_MIME: Record<string, string> = {
	png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
	webp: "image/webp", bmp: "image/bmp", avif: "image/avif", svg: "image/svg+xml",
	heic: "image/heic", heif: "image/heif", heics: "image/heic-sequence", heifs: "image/heif-sequence",
};
function imageMime(rel: string): string | undefined {
	const ext = rel.split(".").pop()?.toLowerCase() ?? "";
	return IMAGE_MIME[ext];
}

function parseCsv(text: string): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let field = "";
	let inQuotes = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (inQuotes) {
			if (c === '"') {
				if (text[i + 1] === '"') { field += '"'; i++; }
				else inQuotes = false;
			} else field += c;
		} else if (c === '"') inQuotes = true;
		else if (c === ",") { row.push(field); field = ""; }
		else if (c === "\n" || c === "\r") {
			if (c === "\r" && text[i + 1] === "\n") i++;
			row.push(field); field = "";
			if (row.some((c2) => c2 !== "")) rows.push(row);
			row = [];
		} else field += c;
	}
	if (field !== "" || row.length) { row.push(field); rows.push(row); }
	return rows;
}

function csvLines(text: string, theme: Theme): { lines: string[]; plain: string[] } {
	return csvLinesFromRows(parseCsv(text), theme);
}

function csvLinesFromRows(allRows: string[][], theme: Theme): { lines: string[]; plain: string[] } {
	const rows = allRows.slice(0, 500);
	if (!rows.length) return { lines: [], plain: [] };
	const cols = Math.max(...rows.map((r) => r.length));
	const widths = Array.from({ length: cols }, (_, c) => Math.min(28, Math.max(3, ...rows.map((r) => (r[c] ?? "").length))));
	const renderRow = (r: string[], header: boolean): string => {
		const cells = widths.map((w, c) => {
			const v = (r[c] ?? "").slice(0, w);
			const numeric = rows.every((x) => { const t = (x[c] ?? "").trim(); return t === "" || /^-?[0-9][0-9,.]*$/.test(t); });
			return numeric && !header ? v.padStart(w) : v.padEnd(w);
		});
		const joined = cells.join("  ");
		return header ? boldOf(theme, acc(theme, joined)) : joined;
	};
	const lines = rows.map((r, i) => renderRow(r, i === 0));
	return { lines, plain: lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, "")) };
}

async function loadSextantBlocks(absPath: string, cols: number, maxRows: number): Promise<string[]> {
	const run = promisify(execFile);
	const dimOut = await run("sips", ["-g", "pixelWidth", "-g", "pixelHeight", absPath], { timeout: 10000 });
	const wM = /pixelWidth:\s*(\d+)/.exec(dimOut.stdout);
	const hM = /pixelHeight:\s*(\d+)/.exec(dimOut.stdout);
	const iw = wM ? Number(wM[1]) : 0;
	const ih = hM ? Number(hM[1]) : 0;
	if (!iw || !ih) throw new Error("no dimensions");
	const boxW = Math.max(2, cols * 2);
	const boxH = Math.max(3, maxRows * 3);
	const scale = Math.min(boxW / iw, boxH / ih);
	const outW = Math.max(2, Math.round(iw * scale));
	const outH = Math.max(3, Math.round(ih * scale));
	const dir = join(tmpdir(), "pi-sidebar-img");
	await mkdir(dir, { recursive: true });
	const bmpPath = join(dir, `sx-${createHash("sha1").update(`${absPath}:${outW}x${outH}`).digest("hex").slice(0, 16)}.bmp`);
	await run("sips", ["-s", "format", "bmp", "-z", String(outH), String(outW), absPath, "--out", bmpPath], { timeout: 20000 });
	const buf = await readFile(bmpPath);
	const dataOff = buf.readUInt32LE(10);
	const width = buf.readInt32LE(18);
	const rawH = buf.readInt32LE(22);
	const bpp = buf.readUInt16LE(28);
	if (bpp !== 24 && bpp !== 32) throw new Error(`unsupported bmp depth ${bpp}`);
	const height = Math.abs(rawH);
	const topDown = rawH < 0;
	const stride = Math.floor((bpp * width + 31) / 32) * 4;
	const px = (x: number, y: number): [number, number, number] => {
		const sy = topDown ? y : height - 1 - y;
		const o = dataOff + sy * stride + x * (bpp / 8);
		return [buf[o + 2] ?? 0, buf[o + 1] ?? 0, buf[o] ?? 0];
	};
	const dist2 = (a: [number, number, number], b: [number, number, number]) =>
		(a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
	const lines: string[] = [];
	const cellRows = Math.ceil(outH / 3);
	for (let cy = 0; cy < cellRows; cy++) {
		let line = "";
		for (let cx = 0; cx * 2 < width; cx++) {
			const subs: [number, number, number][] = [];
			for (let sy = 0; sy < 3; sy++) for (let sx = 0; sx < 2; sx++) {
				subs.push(px(Math.min(width - 1, cx * 2 + sx), Math.min(height - 1, cy * 3 + sy)));
			}
			const uniq = new Map<string, [number, number, number]>();
			for (const c of subs) uniq.set(c.join(","), c);
			const colors = [...uniq.values()];
			let best: { fg: [number, number, number]; bg: [number, number, number]; mask: number; err: number } | undefined;
			if (colors.length === 1) {
				best = { fg: colors[0], bg: colors[0], mask: 63, err: 0 };
			} else {
				for (const fgC of colors) for (const bgC of colors) {
					if (fgC === bgC) continue;
					let mask = 0;
					let err = 0;
					subs.forEach((c, i) => {
						const df = dist2(c, fgC), db = dist2(c, bgC);
						if (df <= db) { mask |= 1 << i; err += df; } else err += db;
					});
					if (!mask) err = Number.POSITIVE_INFINITY;
					if (!best || err < best.err) best = { fg: fgC, bg: bgC, mask, err };
				}
			}
			if (!best) continue;
			const glyph = SEXTANT_GLYPHS[best.mask] ?? "█";
			line += `\x1b[38;2;${best.fg[0]};${best.fg[1]};${best.fg[2]};48;2;${best.bg[0]};${best.bg[1]};${best.bg[2]}m${glyph}`;
		}
		lines.push(line + "\x1b[0m");
	}
	return lines;
}

const execFileP = promisify(execFile);

async function loadImageBuffer(abs: string, mime: string): Promise<{ buf: Buffer; mime: string; abs: string }> {
	let buf = await readFile(abs);
	let useMime = mime;
	let useAbs = abs;
	if (mime !== "image/png") {
		try {
			const dir = join(tmpdir(), "pi-sidebar-img");
			await mkdir(dir, { recursive: true });
			const key = createHash("sha1").update(`${abs}:${buf.length}`).digest("hex").slice(0, 16);
			const out = join(dir, `${key}.png`);
			await execFileP("sips", ["-s", "format", "png", abs, "--out", out], { timeout: 20000 });
			buf = await readFile(out);
			useMime = "image/png";
			useAbs = out;
		} catch {}
	}
	return { buf, mime: useMime, abs: useAbs };
}

async function pdfPageCount(abs: string): Promise<number> {
	try {
		const { stdout } = await execFileP("pdfinfo", [abs], { timeout: 10000 });
		const m = /Pages:\s*(\d+)/.exec(stdout);
		if (m) return Math.max(1, Number(m[1]));
	} catch {}
	return 1;
}

async function renderPdfPage(abs: string, page1: number, pages: number): Promise<string> {
	const dir = join(tmpdir(), "pi-sidebar-img", `pdf-${createHash("sha1").update(abs).digest("hex").slice(0, 12)}`);
	await mkdir(dir, { recursive: true });
	const pad = String(Math.max(1, pages)).length;
	const expected = join(dir, `pg-${String(page1).padStart(pad, "0")}.png`);
	try { await readFile(expected); return expected; } catch {}
	try {
		await execFileP("pdftoppm", ["-png", "-r", "110", "-f", String(page1), "-l", String(page1), abs, join(dir, "pg")], { timeout: 30000 });
		return expected;
	} catch {
		// Fallback: sips renders the first page only.
		await execFileP("sips", ["-s", "format", "png", abs, "--out", expected], { timeout: 20000 });
		return expected;
	}
}

function toMarkdownTable(rows: string[][]): string {
	const cols = Math.max(...rows.map((r) => r.length), 1);
	const esc = (v: string) => (v ?? "").replaceAll("|", "\\|").replace(/\s*\n\s*/g, " ").trim();
	const numeric = (c: number) => rows.every((r) => { const t = (r[c] ?? "").trim(); return t === "" || /^-?[0-9][0-9,.]*$/.test(t); });
	const head = `| ${Array.from({ length: cols }, (_, c) => esc(rows[0]?.[c] ?? "")).join(" | ")} |`;
	const sep = `| ${Array.from({ length: cols }, (_, c) => (numeric(c) ? "---:" : "---")).join(" | ")} |`;
	const body = rows.slice(1).map((r) => `| ${Array.from({ length: cols }, (_, c) => esc(r[c] ?? "")).join(" | ")} |`);
	return [head, sep, ...body].join("\n");
}

const VIDEO_EXTS = new Set(["mov", "mp4", "m4v", "webm", "mkv", "avi", "mpg", "mpeg"]);

async function probeVideoDuration(abs: string): Promise<number> {
	try {
		const { stdout } = await execFileP("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", abs], { timeout: 10000 });
		const n = Number.parseFloat(stdout.trim());
		return Number.isFinite(n) && n > 0 ? n : 0;
	} catch { return 0; }
}

async function renderVideoFrame(abs: string, timeSec: number): Promise<string> {
	const dir = join(tmpdir(), "pi-sidebar-img", `vid-${createHash("sha1").update(abs).digest("hex").slice(0, 12)}`);
	await mkdir(dir, { recursive: true });
	const out = join(dir, `f${Math.round(timeSec * 4)}.png`);
	try { await readFile(out); return out; } catch {}
	await execFileP("ffmpeg", ["-ss", timeSec.toFixed(2), "-i", abs, "-frames:v", "1", "-y", out], { timeout: 25000 });
	return out;
}

function fmtTc(sec: number): string {
	const s = Math.max(0, Math.floor(sec));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export interface SidebarOptions {
	tui: TUI;
	getTheme: () => Theme;
	keybindings?: KeybindingsManager;
	onHide?: () => void;
	onResume?: (path: string) => void;
	isFocused?: () => boolean;
	store: SidebarStore;
	sidechat: SideChatManager;
	sidechatDeps: SideChatDeps;
	appendToEditor: (text: string) => void;
	refreshFiles: () => void;
	refreshSessions: () => void;
}

export class SidebarComponent implements Component {
	private readonly tui: TUI;
	private readonly getTheme: () => Theme;
	private readonly keybindings: KeybindingsManager | undefined;
	onHide: (() => void) | undefined;
	onResume: ((path: string) => void) | undefined;
	private isFocusedFn: (() => boolean) | undefined;
	unfocusSidebar: (() => void) | undefined;
	onFullscreenImage: ((rel: string, absPath: string) => void) | undefined;
	private readonly store: SidebarStore;
	private readonly sidechat: SideChatManager;
	private readonly deps: SideChatDeps;
	private readonly appendToEditor: (text: string) => void;
	private readonly refreshFiles: () => void;
	private readonly refreshSessions: () => void;
	private tab: SidebarTab = "files";
	visible = false;
	focused = false;
	private disposed = false;
	private unsubscribe: (() => void) | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	private expanded = new Set<string>();
	private filesCursor = 0;
	private filesScroll = 0;
	private preview: PreviewState | undefined;
	private previewLoading = false;
	private findActive = false;
	private findText = "";
	private videoTimer: ReturnType<typeof setInterval> | undefined;
	private subCursor = 0;
	private resumeCursor = 0;
	private sideInput = "";
	private sideCursor = 0;
	private lastContentH = 20;
	private rowsCache: FileRow[] = [];
	private rowsForFiles: string[] = [];

	constructor(opts: SidebarOptions) {
		this.tui = opts.tui;
		this.getTheme = opts.getTheme;
		this.keybindings = opts.keybindings;
		this.onHide = opts.onHide;
		this.onResume = opts.onResume;
		this.isFocusedFn = opts.isFocused;
		this.store = opts.store;
		this.sidechat = opts.sidechat;
		this.deps = opts.sidechatDeps;
		this.appendToEditor = opts.appendToEditor;
		this.refreshFiles = opts.refreshFiles;
		this.refreshSessions = opts.refreshSessions;
		this.unsubscribe = this.store.subscribe(() => this.refresh());
		this.sidechat.setListener(() => this.refresh());
		this.timer = setInterval(() => this.refresh(), 1000);
		this.timer.unref?.();
		this.refreshFiles();
		this.refreshSessions();
	}

	invalidate(): void { this.refresh(); }

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.timer) clearInterval(this.timer);
		this.unsubscribe?.();
		this.sidechat.setListener(undefined);
	}

	private refresh(): void {
		if (this.disposed) return;
		try { this.tui.requestRender(); } catch {}
	}

	private stopVideoPlayback(): void {
		if (this.videoTimer) { clearInterval(this.videoTimer); this.videoTimer = undefined; }
		if (this.preview?.video) this.preview.video.playing = false;
	}

	private finish(): void {
		this.stopVideoPlayback();
		// Split mode: closing the sidebar just hides it; the component instance
		// (and side-chat session) lives on for the next toggle.
		this.visible = false;
		this.focused = false;
		try { this.onHide?.(); } catch {}
		this.refresh();
	}

	setContext(opts: { getTheme: () => Theme; sidechatDeps: SideChatDeps; appendToEditor: (text: string) => void; refreshFiles: () => void; refreshSessions: () => void; isFocused?: () => boolean }): void {
		(this as unknown as { getTheme: () => Theme }).getTheme = opts.getTheme;
		(this as unknown as { deps: SideChatDeps }).deps = opts.sidechatDeps;
		(this as unknown as { appendToEditor: (t: string) => void }).appendToEditor = opts.appendToEditor;
		(this as unknown as { refreshFiles: () => void }).refreshFiles = opts.refreshFiles;
		(this as unknown as { refreshSessions: () => void }).refreshSessions = opts.refreshSessions;
		if (opts.isFocused) this.isFocusedFn = opts.isFocused;
	}




	render(width: number): string[] {
		const theme = this.getTheme();
		const totalH = Math.max(12, this.tui.terminal.rows || 40);
		const innerW = Math.max(10, width - 2);
		const contentW = Math.max(8, innerW - 2);
		const contentH = Math.max(4, totalH - 3);
		this.lastContentH = contentH;
		const bc = (t: string) => acc(theme, t);
		const running = [...this.store.subagents.values()].filter((s) => s.status === "running").length;
		const tabLabels = TABS.map((t) => {
			const label = t.id === "subagents" && running > 0 ? `Sub-agents (${running})` : t.label;
			return t.id === this.tab ? boldOf(theme, acc(theme, label)) : fg(theme, "muted", label);
		});
		const tabsLine = tabLabels.join(fg(theme, "muted", " · "));
		const topHead = `${bc("╭─ ")}${tabsLine}${bc(" ")}`;
		const topRest = Math.max(1, innerW - visibleWidth(topHead));
		const top = `${topHead}${bc("─".repeat(topRest))}${bc("╮")}`;
		const content = this.renderTab(theme, contentW, contentH);
		while (content.length < contentH) content.push("");
		const hint = this.hintLine(theme);
		const hintRow = `${bc("│")} ${fit(hint, contentW - 2)} ${bc("│")}`;
		const bottom = `${bc("╰")}${bc("─".repeat(Math.max(0, width - 2)))}${bc("╯")}`;
		const rows = [
			top,
			...content.slice(0, contentH).map((l) => {
				// Image lines carry graphics escapes: appending the right
				// border corrupts their width accounting, so skip it there.
				if (l.includes("\x1b_G") || l.includes("\x1bP")) return `${bc("│")} ${l}`;
				return `${bc("│")} ${fit(l, contentW - 2)} ${bc("│")}`;
			}),
			hintRow,
			bottom,
		];
		while (rows.length < totalH) rows.splice(rows.length - 1, 0, `${bc("│")} ${" ".repeat(Math.max(0, contentW - 2))} ${bc("│")}`);
		return rows.slice(0, totalH);
	}

	widthFor(totalWidth: number): number {
		if (totalWidth < 100) return 0;
		return Math.min(Math.max(42, Math.min(76, Math.round(totalWidth * 0.42))), totalWidth - 40);
	}

	private effectiveFocused(): boolean {
		try { return this.isFocusedFn ? this.isFocusedFn() : this.focused; } catch { return this.focused; }
	}

	private hintLine(theme: Theme): string {
		const k = (s: string) => acc(theme, s);
		if (!this.effectiveFocused()) return `${k("ctrl+`")} sidebar focus · ${k("/sidebar")} toggle`;
		if (this.tab === "files") {
			return this.preview
				? this.findActive
					? `${k("enter")} find · ${k("esc")} done`
					: this.preview.image || this.preview.halfblock || this.preview.pdf || this.preview.video
						? `${k("↑↓")} move · ${k("f")} full · ${k("o")} open · ${k("a")} side · ${k("esc")} back`
						: `${k("↑↓")} line · ${k("←→")} scroll · ${k("/")} find · ${k("a")} side · ${k("esc")} back`
				: `${k("↑↓")} move · ${k("enter")} open · ${k("a")} side · ${k("m")} main · ${k("r")} refresh`;
		}
		if (this.tab === "subagents") return `${k("↑↓/jk")} select · ${k("tab")} switch · ${k("esc")} close`;
		if (this.tab === "sidechat") return this.sidechat.generating ? `${k("esc")} stop · ${k("tab")} switch` : `${k("enter")} send · ${k("ctrl+r")} refresh · ${k("tab")} switch`;
		return `${k("↑↓/jk")} select · ${k("enter")} resume · ${k("r")} refresh · ${k("esc")} close`;
	}

	private renderTab(theme: Theme, w: number, h: number): string[] {
		if (this.tab === "files") return this.renderFiles(theme, w, h);
		if (this.tab === "subagents") return this.renderSubagents(theme, w, h);
		if (this.tab === "sidechat") return this.renderSidechat(theme, w, h);
		return this.renderResume(theme, w, h);
	}

	private visibleRows(): FileRow[] {
		const files = this.store.treeFiles;
		if (files !== this.rowsForFiles) {
			this.rowsForFiles = files;
			this.rowsCache = buildRows(files);
			// Expand top-level dirs by default.
			for (const r of this.rowsCache) if (r.isDir && r.depth === 0) this.expanded.add(r.rel);
		}
		return this.rowsCache.filter((r) => {
			if (!r.isDir) {
				const parts = r.rel.split("/");
				for (let i = 1; i < parts.length; i++) if (!this.expanded.has(parts.slice(0, i).join("/"))) return false;
				return true;
			}
			const parts = r.rel.split("/");
			for (let i = 1; i < parts.length; i++) if (!this.expanded.has(parts.slice(0, i).join("/"))) return false;
			return true;
		});
	}

	private renderFiles(theme: Theme, w: number, h: number): string[] {
		if (this.previewLoading) return [fg(theme, "muted", "loading…")];
		if (this.preview) {
			const p = this.preview;
			if (p.image || p.halfblock) {
				const head = p.pdf
					? `${acc(theme, p.rel)}${fg(theme, "muted", ` · page ${p.pdf.page + 1}/${p.pdf.pages}`)}`
					: p.video
						? `${acc(theme, p.rel)}${fg(theme, "muted", ` · ${fmtTc(p.video.time)} / ${fmtTc(p.video.duration)}${p.video.playing ? " · playing" : " · space plays"}`)}`
						: `${acc(theme, p.rel)}${fg(theme, "muted", " (image)")}`;
				let imgLines: readonly string[] = p.halfblock ?? [];
				if (p.image) { try { imgLines = p.image.render(w); } catch {} }
				const avail = Math.max(1, h - 1);
				p.scroll = Math.max(0, Math.min(p.scroll, Math.max(0, imgLines.length - avail)));
				return [head, ...imgLines.slice(p.scroll, p.scroll + avail)];
			}
			if (p.md && p.md.width !== w) {
				try {
					const lines = p.md.comp.render(w);
					const plain = lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
					p.md = { comp: p.md.comp, width: w, lines, plain };
					p.highlighted = [...lines];
					p.plainLines = plain;
					p.cursorLine = Math.min(p.cursorLine, Math.max(0, lines.length - 1));
				} catch {}
			}
			const findSuffix = this.findActive || this.findText ? acc(theme, ` /${this.findText}`) : "";
			const head = `${acc(theme, p.rel)}${p.truncated ? fg(theme, "muted", " (truncated)") : ""}${findSuffix}`;
			const linesAvailable = Math.max(1, h - 1);
			p.scroll = Math.min(p.scroll, Math.max(0, p.plainLines.length - linesAvailable));
			if (p.cursorLine < p.scroll) p.scroll = p.cursorLine;
			if (p.cursorLine >= p.scroll + linesAvailable) p.scroll = p.cursorLine - linesAvailable + 1;
			const out = [head];
			const numW = String(p.plainLines.length).length;
			for (let i = p.scroll; i < Math.min(p.plainLines.length, p.scroll + linesAvailable); i++) {
				const marker = i === p.cursorLine ? acc(theme, "›") : " ";
				const num = fg(theme, "muted", String(i + 1).padStart(numW));
				const rawText = p.highlighted[i] ?? p.plainLines[i] ?? "";
				const text = p.hscroll > 0 && !p.md ? sliceByColumn(rawText, p.hscroll, p.hscroll + w) : rawText;
				const row = `${marker}${num} ${text}`;
				out.push(i === p.cursorLine ? bgOf(theme, "selectedBg", fit(row, w)) : row);
			}
			return out;
		}
		if (!this.store.treeLoaded) return [fg(theme, "muted", "loading files…")];
		const rows = this.visibleRows();
		if (!rows.length) return [fg(theme, "muted", "no files found")];
		this.filesCursor = Math.min(this.filesCursor, rows.length - 1);
		if (this.filesCursor < this.filesScroll) this.filesScroll = this.filesCursor;
		if (this.filesCursor >= this.filesScroll + h) this.filesScroll = this.filesCursor - h + 1;
		const gitMark = (code: string | undefined): string => {
			if (!code) return "";
			if (code.includes("D")) return fg(theme, "error", " D");
			if (code.includes("R")) return acc(theme, " R");
			if (code.includes("A")) return fg(theme, "success", " A");
			if (code.includes("M")) return fg(theme, "warning", " M");
			if (code.includes("?")) return fg(theme, "muted", " ?");
			return "";
		};
		const out: string[] = [];
		for (let i = this.filesScroll; i < Math.min(rows.length, this.filesScroll + h); i++) {
			const r = rows[i];
			const indent = "  ".repeat(r.depth);
			const exp = r.isDir ? (this.expanded.has(r.rel) ? "▾ " : "▸ ") : "  ";
			const touched = this.store.touched.get(r.rel);
			const touchTag = touched === "edited" ? fg(theme, "warning", " edited") : touched === "read" ? acc(theme, " read") : "";
			const git = gitMark(this.store.git.get(r.rel) ?? (r.isDir ? undefined : undefined));
			const name = r.isDir ? boldOf(theme, acc(theme, r.name)) : r.name;
			const row = `${indent}${exp}${name}${git}${touchTag}`;
			out.push(i === this.filesCursor ? bgOf(theme, "selectedBg", fit(row, w)) : row);
		}
		return out;
	}

	private renderSubagents(theme: Theme, w: number, h: number): string[] {
		const list = [...this.store.subagents.values()].sort((a, b) => b.ts - a.ts);
		if (!list.length) {
			return [
				fg(theme, "muted", "No sub-agents yet."),
				fg(theme, "muted", "Launch one with launch_subagent — it appears here live"),
				fg(theme, "muted", "(requires the subagents extension event patch)."),
			];
		}
		this.subCursor = Math.min(this.subCursor, list.length - 1);
		const statusGlyph = (status: string): string => {
			if (status === "running") return acc(theme, "●");
			if (status === "succeeded") return fg(theme, "success", "✓");
			if (status === "failed") return fg(theme, "error", "✗");
			return fg(theme, "muted", "■");
		};
		const listH = Math.max(1, Math.min(list.length, Math.floor(h * 0.45)));
		const out: string[] = [];
		for (let i = 0; i < listH; i++) {
			const s = list[i];
			const elapsed = s.elapsedMs === undefined ? "" : fmtElapsed(s.status === "running" ? s.elapsedMs + Math.max(0, Date.now() - s.ts) : s.elapsedMs);
			const model = (s.model ?? "").split("/").pop() ?? "";
			const row = `${statusGlyph(s.status)} ${s.name} ${fg(theme, "muted", `${model} · ${s.level ?? ""} · ${elapsed}`)}`;
			out.push(i === this.subCursor ? bgOf(theme, "selectedBg", fit(row, w)) : row);
		}
		const sel = list[this.subCursor];
		if (sel && out.length < h) {
			out.push(fg(theme, "muted", "─".repeat(Math.min(w, 24))));
			if (sel.prompt) for (const l of wrapPlain(sel.prompt, w).slice(0, 4)) { if (out.length >= h) break; out.push(fg(theme, "muted", l)); }
			const body = sel.error ? fg(theme, "error", sel.error) : sel.finalOutput ?? (sel.status === "running" ? "(running…)" : "(no output)");
			for (const l of wrapPlain(body, w)) { if (out.length >= h) break; out.push(l); }
		}
		return out;
	}

	private renderResume(theme: Theme, w: number, h: number): string[] {
		const sessions = this.store.sessions;
		if (!sessions.length) {
			return [fg(theme, "muted", this.store.sessionsLoaded ? "No sessions for this folder yet." : "loading sessions…")];
		}
		this.resumeCursor = Math.min(this.resumeCursor, sessions.length - 1);
		const out: string[] = [];
		let scrollStart = 0;
		if (this.resumeCursor >= this.filesScrollResume(h)) scrollStart = this.resumeCursor - h + 1;
		for (let i = scrollStart; i < Math.min(sessions.length, scrollStart + h); i++) {
			const s = sessions[i];
			const dot = s.current ? acc(theme, "●") : fg(theme, "muted", "○");
			const meta = fg(theme, "muted", ` · ${fmtAgo(s.mtime)} · ${s.messages} msgs · ${fmtSize(s.size)}`);
			const row = `${dot} ${s.name}${meta}`;
			out.push(i === this.resumeCursor ? bgOf(theme, "selectedBg", fit(row, w)) : row);
		}
		return out;
	}

	private filesScrollResume(contentH: number): number { return contentH; }

	private renderSidechat(theme: Theme, w: number, h: number): string[] {
		const header = `${acc(theme, "side")}${fg(theme, "muted", ` · ${this.sidechat.modelLabel || this.deps.model ? `${this.deps.model?.provider ?? ""}/${this.deps.model?.id ?? ""}` : "model"} · ctx ${this.sidechat.contextMessages} msgs`)}${this.sidechat.generating ? acc(theme, " · running…") : ""}`;
		const bodyH = Math.max(1, h - 2);
		const rendered: string[] = [];
		for (const line of this.sidechat.lines) {
			const prefix = line.role === "you" ? "you › " : line.role === "sys" ? "sys · " : "side › ";
			const wrapped = wrapPlain(line.text, Math.max(8, w - prefix.length));
			wrapped.forEach((wl, wi) => {
				const p = wi === 0 ? prefix : " ".repeat(prefix.length);
				const colored = line.role === "you" ? acc(theme, p) + wl : line.role === "sys" ? fg(theme, "muted", p + wl) : p + wl;
				rendered.push(colored);
			});
		}
		if (this.sidechat.partial) {
			const wrapped = wrapPlain(this.sidechat.partial, Math.max(8, w - 7));
			wrapped.forEach((wl, wi) => rendered.push(wi === 0 ? `side › ${wl}▌` : `       ${wl}`));
		}
		if (!rendered.length) {
			rendered.push(fg(theme, "muted", "Ask about the main session — e.g. “what has it changed so far?”"));
			rendered.push(fg(theme, "muted", "First message starts the side agent with the current transcript as context."));
		}
		const shown = rendered.slice(-bodyH);
		while (shown.length < bodyH) shown.unshift("");
		shown.push(header);
		const chars = [...this.sideInput];
		const cur = Math.min(this.sideCursor, chars.length);
		const before = chars.slice(0, cur).join("");
		const at = chars[cur] ?? " ";
		const after = chars.slice(cur + 1).join("");
		const inputRender = `${acc(theme, ">")} ${before}${bgOf(theme, "selectedBg", at)}${after}`;
		shown.push(fit(inputRender, w));
		return shown;
	}

	handleInput(data: string): void {
		if (!data || isKeyRelease(data) || this.disposed) return;
		if (matchesKey(data, "escape")) {
			if (this.tab === "files" && this.findActive) { this.findActive = false; this.refresh(); return; }
			if (this.tab === "files" && this.preview) { this.stopVideoPlayback(); this.preview = undefined; this.refresh(); return; }
			if (this.tab === "sidechat" && this.sidechat.generating) { void this.sidechat.abort(); return; }
			this.focused = false;
			try { this.unfocusSidebar?.(); } catch {}
			this.refresh();
			return;
		}
		if (matchesKey(data, "ctrl+c")) {
			if (this.tab === "sidechat" && this.sidechat.generating) { void this.sidechat.abort(); return; }
			this.focused = false;
			try { this.unfocusSidebar?.(); } catch {}
			this.refresh();
			return;
		}
		if (data === "\x1b[Z" || data === "\x1b[27;2;9~" || matchesKey(data, "shift+tab")) { this.cycleTab(-1); return; }
		if (data === "\t" || matchesKey(data, "tab")) { this.cycleTab(1); return; }
		if ((data === "[" || data === "]") && this.tab !== "sidechat" && !(this.tab === "files" && this.findActive)) {
			this.cycleTab(data === "]" ? 1 : -1);
			return;
		}
		if (matchesKey(data, "ctrl+r") || data === "\x12") {
			if (this.tab === "sidechat") void this.sidechat.refreshContext(this.deps);
			else if (this.tab === "resume") this.refreshSessions();
			else this.refreshFiles();
			return;
		}
		if (this.tab === "files") this.handleFilesInput(data);
		else if (this.tab === "subagents") this.handleSubagentsInput(data);
		else if (this.tab === "resume") this.handleResumeInput(data);
		else this.handleSidechatInput(data);
	}

	handleMouse(event: TuiMouseEvent) {
		if (!this.visible || this.disposed) return undefined;
		if (event.type === "wheel") {
			const d = event.wheelDelta ?? 0;
			if (!d) return undefined;
			const step = d > 0 ? 3 : -3;
			if (this.tab === "files") {
				if (this.preview) {
					const p = this.preview;
					if (!p.image) p.cursorLine = this.moveCursor(p.cursorLine, step, Math.max(1, p.plainLines.length));
				} else {
					this.filesCursor = this.moveCursor(this.filesCursor, step, Math.max(1, this.visibleRows().length));
				}
			} else if (this.tab === "subagents") {
				this.subCursor = this.moveCursor(this.subCursor, step, Math.max(1, this.store.subagents.size));
			} else if (this.tab === "resume") {
				this.resumeCursor = this.moveCursor(this.resumeCursor, step, Math.max(1, this.store.sessions.length));
			}
			this.refresh();
			return { handled: true, render: true };
		}
		if ((event.type !== "click" && event.type !== "press") || event.button !== "left") return undefined;
		this.focused = true;
		if (event.y === 0) {
			const running = [...this.store.subagents.values()].filter((x) => x.status === "running").length;
			let x = 3;
			for (const t of TABS) {
				const label = t.id === "subagents" && running > 0 ? `Sub-agents (${running})` : t.label;
				const w = visibleWidth(label);
				if (event.x >= x && event.x < x + w) this.tab = t.id;
				x += w + 3;
			}
			this.refresh();
			return { focus: true, handled: true, render: true };
		}
		const cy = event.y - 1;
		if (cy >= 0) {
			if (this.tab === "files") {
				if (this.preview) {
					const p = this.preview;
					if (!p.image) p.cursorLine = Math.max(0, Math.min(p.plainLines.length - 1, p.scroll + cy));
				} else {
					const rows = this.visibleRows();
					const idx = this.filesScroll + cy;
					if (idx >= 0 && idx < rows.length) {
						this.filesCursor = idx;
						if ((event.clickCount ?? 1) >= 2) {
							const r = rows[idx];
							if (r?.isDir) { this.expanded.has(r.rel) ? this.expanded.delete(r.rel) : this.expanded.add(r.rel); }
							else if (r) this.openPreview(r.rel);
						}
					}
				}
			} else if (this.tab === "subagents") {
				this.subCursor = Math.max(0, Math.min(this.store.subagents.size - 1, cy));
			} else if (this.tab === "resume") {
				const start = this.resumeCursor >= this.lastContentH ? this.resumeCursor - this.lastContentH + 1 : 0;
				const idx = start + cy;
				if (idx >= 0 && idx < this.store.sessions.length) this.resumeCursor = idx;
			}
		}
		this.refresh();
		return { focus: true, handled: true, render: true };
	}

	private cycleTab(dir: 1 | -1): void {
		this.stopVideoPlayback();
		const idx = TABS.findIndex((t) => t.id === this.tab);
		this.tab = TABS[(idx + dir + TABS.length) % TABS.length].id;
		this.refresh();
	}

	private moveCursor(cursor: number, delta: number, len: number): number {
		return Math.max(0, Math.min(len - 1, cursor + delta));
	}

	private handleFilesInput(data: string): void {
		if (this.preview) { this.handlePreviewInput(data); return; }
		const rows = this.visibleRows();
		if (matchesKey(data, "up") || data === "k") this.filesCursor = this.moveCursor(this.filesCursor, -1, Math.max(1, rows.length));
		else if (matchesKey(data, "down") || data === "j") this.filesCursor = this.moveCursor(this.filesCursor, 1, Math.max(1, rows.length));
		else if (matchesKey(data, "right") || data === "l") {
			const r = rows[this.filesCursor];
			if (r?.isDir) this.expanded.add(r.rel);
		} else if (matchesKey(data, "left") || data === "h") {
			const r = rows[this.filesCursor];
			if (r?.isDir && this.expanded.has(r.rel)) this.expanded.delete(r.rel);
			else if (r) {
				const parent = r.rel.split("/").slice(0, -1).join("/");
				if (parent) {
					const pi = rows.findIndex((x) => x.rel === parent);
					if (pi >= 0) this.filesCursor = pi;
				}
			}
		} else if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
			const r = rows[this.filesCursor];
			if (r?.isDir) { this.expanded.has(r.rel) ? this.expanded.delete(r.rel) : this.expanded.add(r.rel); }
			else if (r) this.openPreview(r.rel);
		} else if (data === "a") {
			const r = rows[this.filesCursor];
			if (r) { this.appendSideInput(`@${r.rel} `); this.tab = "sidechat"; }
		} else if (data === "m") {
			const r = rows[this.filesCursor];
			if (r) this.appendToEditor(`@${r.rel}`);
		} else if (data === "r") {
			this.refreshFiles();
		}
		this.refresh();
	}

	private async attachImage(rel: string, buf: Buffer, mime: string, absForHalfblock: string): Promise<void> {
		const theme = this.getTheme();
		const image = new Image(buf.toString("base64"), mime, { fallbackColor: (t) => fg(theme, "muted", t) }, { maxWidthCells: 200, maxHeightCells: Math.max(4, this.lastContentH) });
		let nativeLines: readonly string[] = [];
		try { nativeLines = image.render(60); } catch {}
		const nativeOk = nativeLines.length > 0 && !nativeLines.some((l) => l.includes("[Image:"));
		let halfblock: string[] | undefined;
		if (!nativeOk) {
			try {
				const cols = Math.max(20, Math.min(160, Math.round((this.tui.terminal.columns || 120) * 0.42) - 4));
				halfblock = await loadSextantBlocks(absForHalfblock, cols, Math.max(6, this.lastContentH - 2));
			} catch {}
		}
		if (this.disposed) return;
		const pdf = this.preview?.pdf;
		const video = this.preview?.video;
		const page = pdf?.page ?? 0;
		this.preview = { rel, highlighted: [], plainLines: [], scroll: 0, cursorLine: page, truncated: buf.length > 4 * 1024 * 1024, image: nativeOk ? image : undefined, halfblock, hscroll: 0, pdf, video, absPath: absForHalfblock };
		this.previewLoading = false;
		this.refresh();
	}

	private async loadPdfPage(abs: string, page0: number): Promise<void> {
		const pages = this.preview?.pdf?.pages ?? 1;
		const page = Math.max(0, Math.min(pages - 1, page0));
		if (this.preview?.pdf) this.preview.pdf.page = page;
		try {
			const pngPath = await renderPdfPage(abs, page + 1, pages);
			const buf = await readFile(pngPath);
			const rel = this.preview?.rel ?? abs;
			await this.attachImage(rel, buf, "image/png", pngPath);
		} catch {
			this.previewLoading = false;
			this.refresh();
		}
	}

	private async loadVideoFrame(abs: string, timeSec: number): Promise<void> {
		try {
			const pngPath = await renderVideoFrame(abs, timeSec);
			const buf = await readFile(pngPath);
			const rel = this.preview?.rel ?? abs;
			await this.attachImage(rel, buf, "image/png", pngPath);
		} catch {
			this.previewLoading = false;
			this.refresh();
		}
	}

	private openPreview(rel: string): void {
		const mime = imageMime(rel);
		this.previewLoading = true;
		this.refresh();
		const ext0 = rel.split(".").pop()?.toLowerCase() ?? "";
		this.stopVideoPlayback();
		if (VIDEO_EXTS.has(ext0)) {
			void (async () => {
				const abs = join(this.store.cwd, rel);
				const duration = await probeVideoDuration(abs);
				if (this.disposed) return;
				this.preview = { rel, highlighted: [], plainLines: [], scroll: 0, cursorLine: 0, truncated: false, hscroll: 0, video: { duration, time: 0, playing: false } };
				await this.loadVideoFrame(abs, 0);
			})().catch(() => { this.previewLoading = false; this.refresh(); });
			return;
		}
		if (ext0 === "pdf") {
			void (async () => {
				const abs = join(this.store.cwd, rel);
				const pages = await pdfPageCount(abs);
				if (this.disposed) return;
				this.preview = { rel, highlighted: [], plainLines: [], scroll: 0, cursorLine: 0, truncated: false, hscroll: 0, pdf: { pages, page: 0 } };
				await this.loadPdfPage(abs, 0);
			})().catch(() => { this.previewLoading = false; this.refresh(); });
			return;
		}
		if (mime) {
			void (async () => {
				const abs = join(this.store.cwd, rel);
				const loaded = await loadImageBuffer(abs, mime);
				await this.attachImage(rel, loaded.buf, loaded.mime, loaded.abs);
			})().catch(() => { this.previewLoading = false; this.refresh(); });
			return;
		}
		void loadPreview(join(this.store.cwd, rel)).then((doc) => {
			if (this.disposed) return;
			const lang = getLanguageFromPath(doc.path);
			let highlighted: string[] = doc.plainLines;
			try { highlighted = highlightCode(doc.plainLines.join("\n"), lang); } catch {}
			if (highlighted.length !== doc.plainLines.length) highlighted = doc.plainLines;
			const ext = rel.split(".").pop()?.toLowerCase() ?? "";
			if (ext === "md" || ext === "markdown" || ext === "mdx") {
				const comp = new Markdown(doc.plainLines.join("\n"), 0, 0, getMarkdownTheme());
				this.preview = { rel, highlighted: doc.plainLines, plainLines: doc.plainLines, scroll: 0, cursorLine: 0, truncated: doc.truncated, hscroll: 0, md: { comp, width: -1, lines: [], plain: [] } };
			} else if (ext === "csv" || ext === "tsv") {
				const rowsData = ext === "tsv" ? doc.plainLines.map((l) => l.split("\t")) : parseCsv(doc.plainLines.join("\n"));
				const ncols = Math.max(0, ...rowsData.map((r) => r.length));
				if (ncols <= 6) {
					const comp = new Markdown(toMarkdownTable(rowsData), 0, 0, getMarkdownTheme());
					this.preview = { rel, highlighted: doc.plainLines, plainLines: doc.plainLines, scroll: 0, cursorLine: 0, truncated: doc.truncated, hscroll: 0, md: { comp, width: -1, lines: [], plain: [] } };
				} else {
					// Wide tables crush under Markdown layout; aligned columns
					// with horizontal scrolling (arrows) stay readable.
					const parsed = csvLinesFromRows(rowsData, this.getTheme());
					this.preview = { rel, highlighted: parsed.lines, plainLines: parsed.plain, scroll: 0, cursorLine: 0, truncated: doc.truncated, hscroll: 0, rendered: parsed.lines };
				}
			} else {
				this.preview = { rel, highlighted, plainLines: doc.plainLines, scroll: 0, cursorLine: 0, truncated: doc.truncated, hscroll: 0 };
			}
			this.previewLoading = false;
			this.refresh();
		});
	}

	private jumpFind(p: PreviewState, dir: 1 | -1): void {
		if (!this.findText) return;
		const hits: number[] = [];
		p.plainLines.forEach((l, i) => { if (l.includes(this.findText)) hits.push(i); });
		if (!hits.length) return;
		const next = dir > 0 ? hits.find((h) => h > p.cursorLine) ?? hits[0] : [...hits].reverse().find((h) => h < p.cursorLine) ?? hits[hits.length - 1];
		p.cursorLine = next;
	}

	private openExternal(absPath: string): void {
		try { void promisify(execFile)("open", [absPath]).catch(() => {}); } catch {}
	}

	private handlePreviewInput(data: string): void {
		const p = this.preview;
		if (!p) return;
		if (p.video) {
			const abs = join(this.store.cwd, p.rel);
			const dur = p.video.duration;
			const seek = (t: number) => {
				const nt = dur > 0 ? Math.max(0, Math.min(dur, t)) : Math.max(0, t);
				p.video!.time = nt;
				void this.loadVideoFrame(abs, nt);
			};
			if (data === " ") {
				if (p.video.playing) {
					this.stopVideoPlayback();
				} else {
					p.video.playing = true;
					this.videoTimer = setInterval(() => {
						const cur = this.preview?.video;
						if (!cur || !cur.playing) { this.stopVideoPlayback(); return; }
						const nt = cur.time + 0.25;
						if (cur.duration > 0 && nt >= cur.duration) {
							cur.time = cur.duration;
							this.stopVideoPlayback();
							void this.loadVideoFrame(abs, cur.time);
						} else {
							cur.time = nt;
							void this.loadVideoFrame(abs, nt);
						}
						this.refresh();
					}, 250);
					this.videoTimer.unref?.();
				}
			}
			else if (matchesKey(data, "down") || data === "j" || matchesKey(data, "right") || data === "l") seek(p.video.time + 1);
			else if (matchesKey(data, "up") || data === "k" || matchesKey(data, "left") || data === "h") seek(p.video.time - 1);
			else if (data === "g" || matchesKey(data, "home")) seek(0);
			else if (data === "G" || matchesKey(data, "end")) seek(dur);
			else if (data === "f" && p.absPath) this.onFullscreenImage?.(p.rel, p.absPath);
			else if (data === "o") this.openExternal(join(this.store.cwd, p.rel));
			else if (data === "a") { this.appendSideInput(`@${p.rel}#t=${Math.round(p.video.time)}s `); this.tab = "sidechat"; }
			else if (data === "m") this.appendToEditor(`@${p.rel}#t=${Math.round(p.video.time)}s`);
			this.refresh();
			return;
		}
		if (p.pdf) {
			const abs = join(this.store.cwd, p.rel);
			const gotoPage = (np: number) => {
				const clamped = Math.max(0, Math.min(p.pdf!.pages - 1, np));
				if (clamped !== p.pdf!.page) { this.previewLoading = true; void this.loadPdfPage(abs, clamped); }
			};
			if (matchesKey(data, "down") || data === "j" || data === "n") gotoPage(p.pdf.page + 1);
			else if (matchesKey(data, "up") || data === "k" || data === "p") gotoPage(p.pdf.page - 1);
			else if (data === "g" || matchesKey(data, "home")) gotoPage(0);
			else if (data === "G" || matchesKey(data, "end")) gotoPage(p.pdf.pages - 1);
			else if (data === "f" && p.absPath) this.onFullscreenImage?.(p.rel, p.absPath);
			else if (data === "o") this.openExternal(join(this.store.cwd, p.rel));
			else if (data === "a") { this.appendSideInput(`@${p.rel}#page=${p.pdf.page + 1} `); this.tab = "sidechat"; }
			else if (data === "m") this.appendToEditor(`@${p.rel}#page=${p.pdf.page + 1}`);
			this.refresh();
			return;
		}
		if (p.image || p.halfblock) {
			if (data === "o") { this.openExternal(join(this.store.cwd, p.rel)); this.refresh(); return; }
			if (data === "f" && p.absPath) { this.onFullscreenImage?.(p.rel, p.absPath); this.refresh(); return; }
			const page = Math.max(1, this.lastContentH - 2);
			if (matchesKey(data, "up") || data === "k") p.scroll = Math.max(0, p.scroll - 1);
			else if (matchesKey(data, "down") || data === "j") p.scroll += 1;
			else if (matchesKey(data, "pageUp") || data === "b") p.scroll = Math.max(0, p.scroll - page);
			else if (matchesKey(data, "pageDown") || data === " ") p.scroll += page;
			else if (data === "g" || matchesKey(data, "home")) p.scroll = 0;
			else if (data === "a") { this.appendSideInput(`@${p.rel} `); this.tab = "sidechat"; }
			else if (data === "m") this.appendToEditor(`@${p.rel}`);
			this.refresh();
			return;
		}
		if (this.findActive) {
			if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
				this.findActive = false;
				this.jumpFind(p, 1);
			} else if (data === "\x7f" || data === "\x08") {
				this.findText = [...this.findText].slice(0, -1).join("");
			} else if (!data.startsWith("\x1b") && [...data].every((c) => c.codePointAt(0)! >= 0x20)) {
				this.findText += data.replace(/[\r\n]+/g, " ");
			}
			this.refresh();
			return;
		}
		if (matchesKey(data, "right")) { p.hscroll += 4; this.refresh(); return; }
		if (matchesKey(data, "left")) { p.hscroll = Math.max(0, p.hscroll - 4); this.refresh(); return; }
		if (data === "/") { this.findActive = true; this.findText = ""; this.refresh(); return; }
		if (data === "n") { this.jumpFind(p, 1); this.refresh(); return; }
		if (data === "N") { this.jumpFind(p, -1); this.refresh(); return; }
		const page = Math.max(1, this.lastContentH - 2);
		if (matchesKey(data, "up") || data === "k") p.cursorLine = this.moveCursor(p.cursorLine, -1, Math.max(1, p.plainLines.length));
		else if (matchesKey(data, "down") || data === "j") p.cursorLine = this.moveCursor(p.cursorLine, 1, Math.max(1, p.plainLines.length));
		else if (matchesKey(data, "pageUp") || data === "b") p.cursorLine = this.moveCursor(p.cursorLine, -page, Math.max(1, p.plainLines.length));
		else if (matchesKey(data, "pageDown") || data === " ") p.cursorLine = this.moveCursor(p.cursorLine, page, Math.max(1, p.plainLines.length));
		else if (data === "g" || matchesKey(data, "home")) p.cursorLine = 0;
		else if (data === "G" || matchesKey(data, "end")) p.cursorLine = Math.max(0, p.plainLines.length - 1);
		else if (data === "a") { this.appendSideInput(`@${p.rel}#L${p.cursorLine + 1} `); this.tab = "sidechat"; }
		else if (data === "m") this.appendToEditor(`@${p.rel}#L${p.cursorLine + 1}`);
		this.refresh();
	}

	private appendSideInput(text: string): void {
		const chars = [...this.sideInput];
		const at = Math.min(this.sideCursor, chars.length);
		chars.splice(at, 0, ...[...text]);
		this.sideInput = chars.join("");
		this.sideCursor = at + [...text].length;
	}

	private handleSubagentsInput(data: string): void {
		const len = Math.max(1, this.store.subagents.size);
		if (matchesKey(data, "up") || data === "k") this.subCursor = this.moveCursor(this.subCursor, -1, len);
		else if (matchesKey(data, "down") || data === "j") this.subCursor = this.moveCursor(this.subCursor, 1, len);
		this.refresh();
	}

	private handleResumeInput(data: string): void {
		const sessions = this.store.sessions;
		if (matchesKey(data, "up") || data === "k") this.resumeCursor = this.moveCursor(this.resumeCursor, -1, Math.max(1, sessions.length));
		else if (matchesKey(data, "down") || data === "j") this.resumeCursor = this.moveCursor(this.resumeCursor, 1, Math.max(1, sessions.length));
		else if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
			const s = sessions[this.resumeCursor];
			if (s && !s.current) { this.finish(); this.onResume?.(s.path); return; }
		} else if (data === "r") this.refreshSessions();
		this.refresh();
	}

	private handleSidechatInput(data: string): void {
		const chars = [...this.sideInput];
		if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
			const text = this.sideInput;
			if (text.trim() && !this.sidechat.generating) {
				this.sideInput = "";
				this.sideCursor = 0;
				void this.sidechat.submit(this.deps, text);
			}
			this.refresh();
			return;
		}
		if (data === "\x7f" || data === "\x08" || matchesKey(data, "backspace")) {
			if (this.sideCursor > 0) { chars.splice(this.sideCursor - 1, 1); this.sideCursor--; this.sideInput = chars.join(""); }
			this.refresh();
			return;
		}
		if (matchesKey(data, "left")) { this.sideCursor = Math.max(0, this.sideCursor - 1); this.refresh(); return; }
		if (matchesKey(data, "right")) { this.sideCursor = Math.min(chars.length, this.sideCursor + 1); this.refresh(); return; }
		if (matchesKey(data, "home") || data === "\x01") { this.sideCursor = 0; this.refresh(); return; }
		if (matchesKey(data, "end") || data === "\x05") { this.sideCursor = chars.length; this.refresh(); return; }
		if (data.startsWith("\x1b")) return;
		const clean = data.replace(/[\r\n]+/g, " ");
		if ([...clean].every((c) => c.codePointAt(0)! >= 0x20)) {
			const at = Math.min(this.sideCursor, chars.length);
			chars.splice(at, 0, ...[...clean]);
			this.sideInput = chars.join("");
			this.sideCursor = at + [...clean].length;
			this.refresh();
		}
	}
}

/** Full-terminal image viewer shown as an overlay from the Files preview (`f`). */
export class FullscreenImageComponent implements Component {
	private readonly tui: TUI;
	private readonly getTheme: () => Theme;
	private readonly doneFn: () => void;
	private readonly rel: string;
	private readonly absPath: string;
	private image: Image | undefined;
	private halfblock: string[] | undefined;
	private failed = false;
	private scroll = 0;
	private disposed = false;

	constructor(opts: { tui: TUI; getTheme: () => Theme; absPath: string; rel: string; done: () => void }) {
		this.tui = opts.tui;
		this.getTheme = opts.getTheme;
		this.doneFn = opts.done;
		this.rel = opts.rel;
		this.absPath = opts.absPath;
		void this.load();
	}

	private async load(): Promise<void> {
		try {
			const mime = imageMime(this.absPath) ?? "image/png";
			const loaded = await loadImageBuffer(this.absPath, mime === "application/pdf" ? "image/png" : mime);
			if (this.disposed) return;
			const theme = this.getTheme();
			const image = new Image(loaded.buf.toString("base64"), loaded.mime, { fallbackColor: (t) => fg(theme, "muted", t) }, { maxWidthCells: 400, maxHeightCells: 200 });
			let nativeLines: readonly string[] = [];
			try { nativeLines = image.render(100); } catch {}
			const nativeOk = nativeLines.length > 0 && !nativeLines.some((l) => l.includes("[Image:"));
			if (nativeOk) this.image = image;
			else {
				const cols = Math.max(20, (this.tui.terminal.columns || 120) - 4);
				const rows = Math.max(6, (this.tui.terminal.rows || 40) - 3);
				this.halfblock = await loadSextantBlocks(loaded.abs, cols, rows);
			}
		} catch {
			this.failed = true;
		}
		try { this.tui.requestRender(); } catch {}
	}

	invalidate(): void { try { this.tui.requestRender(); } catch {} }

	render(width: number): string[] {
		const theme = this.getTheme();
		const height = Math.max(6, this.tui.terminal.rows || 40);
		const head = `${acc(theme, this.rel)}${fg(theme, "muted", " · f/esc close · j/k scroll")}`;
		let lines: readonly string[] = [];
		if (this.failed) lines = [fg(theme, "error", "could not load image")];
		else if (this.image) { try { lines = this.image.render(width); } catch {} }
		else if (this.halfblock) lines = this.halfblock;
		else lines = [fg(theme, "muted", "loading image…")];
		const avail = Math.max(1, height - 1);
		this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, lines.length - avail)));
		return [head, ...lines.slice(this.scroll, this.scroll + avail)];
	}

	handleInput(data: string): void {
		if (!data || isKeyRelease(data) || this.disposed) return;
		if (matchesKey(data, "escape") || data === "q" || data === "f" || matchesKey(data, "enter")) {
			this.disposed = true;
			this.doneFn();
			return;
		}
		if (matchesKey(data, "down") || data === "j") this.scroll += 3;
		else if (matchesKey(data, "up") || data === "k") this.scroll = Math.max(0, this.scroll - 3);
		else if (matchesKey(data, "pageDown") || data === " ") this.scroll += 20;
		else if (matchesKey(data, "pageUp") || data === "b") this.scroll = Math.max(0, this.scroll - 20);
		try { this.tui.requestRender(); } catch {}
	}
}

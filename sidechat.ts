import { join } from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	type AgentSession,
	type ExtensionContext,
	ModelRuntime,
	SettingsManager,
	SessionManager,
} from "@earendil-works/pi-coding-agent";

export interface SideLine { role: "you" | "side" | "sys"; text: string }

export interface SideChatDeps {
	cwd: string;
	model: ExtensionContext["model"];
	modelRegistry: ExtensionContext["modelRegistry"];
	getBranch: () => unknown[];
}

const SIDE_SYSTEM = [
	"You are a side observer attached to a main Pi coding session running in this project.",
	"The main session transcript (possibly truncated at the head) is provided below as context.",
	"Answer the user's questions about what the main session is doing, has done, or should do next.",
	"You can inspect project files with your read-only tools to ground your answers.",
	"You cannot affect the main session. Do not claim to have changed anything in it.",
].join(" ");

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => {
			const p = part as { type?: string; text?: string; name?: string; arguments?: unknown };
			if (p.type === "text") return p.text ?? "";
			if (p.type === "toolCall") return `[tool ${p.name ?? "?"} ${JSON.stringify(p.arguments ?? {}).slice(0, 300)}]`;
			return "";
		})
		.join("\n");
}

export function buildMainTranscript(branch: unknown[], cap = 48000): string {
	const parts: string[] = [];
	for (const entry of branch) {
		const e = entry as { type?: string; message?: { role?: string; content?: unknown; toolName?: string; isError?: boolean } };
		const msg = e?.type === "message" ? e.message : undefined;
		if (!msg) continue;
		if (msg.role === "user") parts.push(`user: ${textOf(msg.content).slice(0, 2000)}`);
		else if (msg.role === "assistant") parts.push(`assistant: ${textOf(msg.content).slice(0, 3000)}`);
		else if (msg.role === "toolResult") parts.push(`result(${msg.toolName ?? "?"}${msg.isError ? ", error" : ""}): ${textOf(msg.content).slice(0, 800)}`);
	}
	const joined = parts.join("\n");
	if (joined.length > cap) return `[earlier transcript truncated]\n${joined.slice(joined.length - cap)}`;
	return joined;
}

export class SideChatManager {
	lines: SideLine[] = [];
	lastSideAt = 0;
	generating = false;
	partial = "";
	contextInjectedAt = 0;
	contextMessages = 0;
	modelLabel = "";
	private agent: AgentSession | undefined;
	private unsubscribe: (() => void) | undefined;
	private spawning: Promise<void> | undefined;
	listener: (() => void) | undefined;

	private notify(): void { try { this.listener?.(); } catch {} }

	push(role: SideLine["role"], text: string): void {
		if (!text.trim()) return;
		this.lines.push({ role, text });
		if (this.lines.length > 200) this.lines.splice(0, this.lines.length - 200);
		this.notify();
	}

	setListener(fn: (() => void) | undefined): void { this.listener = fn; }

	async ensureSession(deps: SideChatDeps): Promise<AgentSession> {
		if (this.agent) return this.agent;
		if (this.spawning) { await this.spawning; if (this.agent) return this.agent; }
		this.spawning = (async () => {
			const agentDir = getAgentDir();
			const settings = SettingsManager.inMemory({ cacheWarming: "off" });
			const transcript = buildMainTranscript(deps.getBranch());
			this.contextInjectedAt = Date.now();
			this.contextMessages = deps.getBranch().length;
			this.modelLabel = deps.model ? `${deps.model.provider}/${deps.model.id}` : "";
			const loader = new DefaultResourceLoader({
				cwd: deps.cwd, agentDir, settingsManager: settings,
				noExtensions: true, noThemes: true, noPromptTemplates: true,
				appendSystemPromptOverride: (base) => [...base, SIDE_SYSTEM, `\nMAIN SESSION TRANSCRIPT:\n${transcript}`],
			});
			await loader.reload();
			const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
			if (deps.model) {
				const provider = deps.modelRegistry?.getProvider?.(deps.model.provider);
				if (provider) { try { runtime.registerNativeProvider({ ...provider, refreshModels: undefined }); } catch {} }
			}
			const { session } = await createAgentSession({
				cwd: deps.cwd, agentDir, settingsManager: settings, resourceLoader: loader,
				modelRuntime: runtime, model: deps.model, thinkingLevel: "low",
				sessionManager: SessionManager.inMemory(deps.cwd),
				tools: ["read", "grep", "find", "ls"],
			});
			this.agent = session;
			this.unsubscribe = session.subscribe((event) => {
				if (event.type === "message_update" && event.message?.role === "assistant") {
					this.partial = textOf(event.message.content).trim();
					this.notify();
				} else if (event.type === "message_end" && event.message?.role === "assistant") {
					const text = textOf(event.message.content).trim();
					if (text) { this.lastSideAt = Date.now(); this.push("side", text); }
					this.partial = "";
				} else if (event.type === "agent_end") {
					const wasGenerating = this.generating;
					this.generating = false;
					this.partial = "";
					if (wasGenerating && Date.now() - this.lastSideAt > 3000) this.push("sys", "(side agent ended without text — check model/auth)");
					this.notify();
				}
			});
		})();
		try { await this.spawning; } finally { this.spawning = undefined; }
		if (!this.agent) throw new Error("Side chat session failed to start");
		return this.agent;
	}

	async submit(deps: SideChatDeps, text: string): Promise<void> {
		const trimmed = text.trim();
		if (!trimmed || this.generating) return;
		try {
			const session = await this.ensureSession(deps);
			this.push("you", trimmed);
			this.generating = true;
			this.notify();
			void session.prompt(trimmed, { expandPromptTemplates: false }).catch((e) => {
				this.push("sys", `error: ${e instanceof Error ? e.message : String(e)}`);
				this.generating = false;
				this.notify();
			});
		} catch (e) {
			this.push("sys", `could not start side chat: ${e instanceof Error ? e.message : String(e)}`);
		}
	}

	async refreshContext(deps: SideChatDeps): Promise<void> {
		if (this.generating) { this.push("sys", "wait for the current reply, then refresh"); return; }
		if (!this.agent) { this.push("sys", "context is captured when the side chat starts"); return; }
		const branch = deps.getBranch();
		if (branch.length <= this.contextMessages) { this.push("sys", "main-session context already up to date"); return; }
		const delta = buildMainTranscript(branch.slice(this.contextMessages), 24000);
		this.contextMessages = branch.length;
		this.contextInjectedAt = Date.now();
		this.generating = true;
		this.notify();
		void this.agent.prompt(`[Updated main-session context — background only, do not act on it]\n${delta}`, { expandPromptTemplates: false }).catch((e) => {
			this.push("sys", `context refresh failed: ${e instanceof Error ? e.message : String(e)}`);
			this.generating = false;
			this.notify();
		});
	}

	async abort(): Promise<void> {
		try { await this.agent?.abort(); } catch {}
		this.generating = false;
		this.partial = "";
		this.notify();
	}

	dispose(): void {
		try { this.unsubscribe?.(); } catch {}
		this.unsubscribe = undefined;
		try { this.agent?.dispose(); } catch {}
		this.agent = undefined;
		this.spawning = undefined;
		this.lines = [];
		this.partial = "";
		this.generating = false;
		this.contextInjectedAt = 0;
		this.contextMessages = 0;
		this.notify();
	}
}

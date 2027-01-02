import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROMPTS = path.join(HERE, "..", "prompts");

type Profile = "generic" | "linux";

const PROFILE_STAGES: Record<Profile, string[]> = {
	generic: ["goal", "implementation", "execution_flow", "resources", "concurrency", "security", "performance"],
	linux: ["goal", "implementation", "execution_flow", "resources", "locking", "security", "performance", "hardware"],
};

// File extension to language overlay under profiles/generic/languages/.
// Adding support for a language is just adding an overlay file plus a line here.
const LANGUAGE_OVERLAYS: Record<string, string> = {
	rs: "rust",
	py: "python",
	js: "javascript",
	jsx: "javascript",
	ts: "typescript",
	tsx: "typescript",
	c: "cpp",
	h: "cpp",
	cc: "cpp",
	cpp: "cpp",
	cxx: "cpp",
	hpp: "cpp",
	gd: "gdscript",
	gdshader: "gdscript",
};

interface Concern {
	type: string;
	description: string;
	reasoning: string;
	preexisting?: boolean;
	locations?: unknown[];
}

interface ReviewParams {
	range: string;
	profile: Profile;
	cheap: boolean;
	stages?: string;
	model?: string;
	thinking?: string;
	cwd: string;
}

function sh(cwd: string, args: string[]): string {
	const out = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	if (out.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${out.stderr || out.status}`);
	return out.stdout.trim();
}

function promptFile(...parts: string[]): string {
	return readFileSync(path.join(PROMPTS, ...parts), "utf8");
}

function tryPromptFile(...parts: string[]): string | null {
	const p = path.join(PROMPTS, ...parts);
	return existsSync(p) ? readFileSync(p, "utf8") : null;
}

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

// Reads commits from git without touching the working tree, like sashiko local review.
// A root commit gets git's empty tree as its baseline.
function resolveRange(cwd: string, range: string): { base: string; target: string; commits: string[] } {
	const rev = (r: string) => sh(cwd, ["rev-parse", "--verify", r]);
	let base: string;
	let target: string;
	if (range.includes("..")) {
		const [a, b] = range.split("..");
		base = rev(a);
		target = rev(b || "HEAD");
	} else {
		target = rev(range);
		try {
			base = rev(`${target}^`);
		} catch {
			base = EMPTY_TREE;
		}
	}
	const commits = base === EMPTY_TREE ? [target] : sh(cwd, ["rev-list", "--reverse", `${base}..${target}`]).split("\n").filter(Boolean);
	if (commits.length === 0) throw new Error(`Range ${range} contains no commits.`);
	return { base, target, commits };
}

function languageOverlays(cwd: string, base: string, target: string): string[] {
	const files = sh(cwd, ["diff", "--name-only", `${base}..${target}`]).split("\n").filter(Boolean);
	const names = new Set<string>();
	for (const f of files) {
		const lang = LANGUAGE_OVERLAYS[path.extname(f).slice(1).toLowerCase()];
		if (lang) names.add(lang);
	}
	const out: string[] = [];
	for (const name of names) {
		const body = tryPromptFile("profiles", "generic", "languages", `${name}.md`);
		if (body) out.push(body);
	}
	return out;
}

function buildPreamble(opts: { cwd: string; base: string; target: string; runDir: string; stage: string; taskFile?: string | null }): string {
	return [
		"You are one stage of a multi-stage agentic patch review (pi-shiko, a port of the Sashiko review protocol into pi).",
		`Repository: ${opts.cwd}`,
		`Baseline SHA (state before the patches): ${opts.base}`,
		`Target SHA (state after the patches): ${opts.target}`,
		"Operate strictly read-only. Do not modify files, do not build, do not write. NEVER run any git command that changes repository state: no add, commit, reset, restore, checkout, stash, clean, worktree, rm or mv; only read commands such as show, log, diff, grep, blame, ls-tree, status. Recommending a fix in your JSON is not permission to perform it.",
		"Where instructions mention tools named git_grep, git_read_files, git_show and git_blame, use bash equivalents: `git grep <pattern> <ref> -- <path>`, `git show <ref>:<path>`, `git show <sha>`, `git blame <ref> -- <path>`, `git log -S<text> <ref>`. Prefer git commands against the refs above over reading the working tree, which may differ from the target.",
		"Context blocks referenced by the instructions (<fixes_context>, <pre_fetched_context>, <discovered_code_references>, <code_notes>, <maintainer_notes>, <kernel_threat_model>) are not provided in this port. Ignore sentences that depend on them and verify with git tools instead.",
		opts.taskFile === null
			? "The user message names the task file to read first."
			: `Read the task file ${opts.taskFile ?? path.join(opts.runDir, `TASK-${opts.stage}.md`)} first. It contains the commit messages and full diff under review.`,
	].join("\n\n");
}

function stageSystemPrompt(profile: Profile, stage: string, opts: { cwd: string; base: string; target: string; runDir: string; overlays: string[] }): string {
	const parts: string[] = [buildPreamble({ ...opts, stage })];
	if (profile === "generic") parts.push(promptFile("profiles", "generic", "severity.md"));
	else parts.push(promptFile("profiles", "linux", "guides", "severity.md"));
	// Per-stage guides, matching the guide files sashiko attaches to each stage.
	const guide = tryPromptFile("profiles", "linux", "guides", `${stage}.md`);
	if (profile === "linux" && guide && stage !== "severity") parts.push(guide);
	for (const overlay of opts.overlays) parts.push(overlay);
	const stageBody =
		stage === "combined"
			? PROFILE_STAGES[profile].map((s) => promptFile("profiles", profile, "stages", `${s}.md`)).join("\n\n")
			: promptFile("profiles", profile, "stages", `${stage}.md`);
	parts.push(stageBody);
	parts.push(promptFile("common", "json-analysis.md"));
	return parts.join("\n\n---\n\n");
}

interface StageRun {
	name: string;
	sysFile: string;
	taskFile: string;
}

function prepareStage(
	profile: Profile,
	stage: string,
	repo: string,
	runDir: string,
	base: string,
	target: string,
	overlays: string[],
	diffText: string,
): StageRun {
	const sys = stageSystemPrompt(profile, stage, { cwd: repo, base, target, runDir, overlays });
	const sysFile = path.join(runDir, `SYS-${stage}.md`);
	writeFileSync(sysFile, sys);
	const taskFile = path.join(runDir, `TASK-${stage}.md`);
	writeFileSync(
		taskFile,
		[
			`# Patch under review (${base}..${target})`,
			"",
			diffText,
			"",
			"Perform your assigned stage review now. Investigate callers and context with read-only git tools as needed, then emit your final JSON exactly per the output contract in your instructions.",
		].join("\n"),
	);
	return { name: stage, sysFile, taskFile };
}

interface StageActivity {
	state: string;
	lastTool: string;
	log: string;
	runningLog: string;
}

// Global subprocess budget so concurrent reviews cannot oversubscribe the model or the box.
const liveChildren = new Set<import("node:child_process").ChildProcess>();
// An env knob must be a finite positive number, a garbage value falls back to the default.
const num = (v: string | undefined, d: number) => {
	const n = Number(v);
	return Number.isFinite(n) && n > 0 ? n : d;
};
// pi's thinking ladder, a knob naming anything outside it falls back to unset the same way num() falls back.
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const levelOf = (v: string | undefined) => (v && THINKING_LEVELS.includes(v) ? v : undefined);
// how a phase names the level that ran, and an answer this side cannot confirm says not available
const levelText = (asked: string | undefined, used: string | undefined) => {
	if (used) return asked && used !== asked ? `thinking ${used}, asked ${asked}` : `thinking ${used}`;
	return asked ? "thinking not available" : "";
};
// Seven or eight stage tool calls run at once under pi's parallel tool execution, so the budget fits a whole analyze round.
const MAX_CHILDREN = num(process.env.SHIKO_MAX_CHILDREN, 8);
let childWaiters: (() => void)[] = [];

function killAllChildren() {
	for (const c of liveChildren) c.kill("SIGKILL");
	liveChildren.clear();
	for (const w of childWaiters) w();
	childWaiters = [];
}

async function acquireChildSlot(signal?: AbortSignal) {
	while (liveChildren.size >= MAX_CHILDREN) {
		await new Promise<void>((resolve) => childWaiters.push(resolve));
		if (signal?.aborted) throw new Error("aborted while waiting for a stage slot");
	}
}

function briefArgs(toolName: string, args: Record<string, unknown> | undefined): string {
	if (!args) return toolName;
	const s = toolName === "bash" ? String(args.command ?? "") : `${toolName} ${String(args.path ?? "")}`;
	return s.length > 90 ? s.slice(0, 90) + "\u2026" : s;
}

// pi records the resolved level in the child session at startup, after clamping it to the model,
// so the last thinking_level_change entry names the level that really ran. The session id arrives
// on the json stream's header line, which keeps the file lookup exact when children run side by side.
function readUsedLevel(sessionsDir: string, sid: string): string | undefined {
	if (!sid) return undefined;
	const file = readdirSync(sessionsDir).find((f) => f.endsWith(`_${sid}.jsonl`));
	if (!file) return undefined;
	let used: string | undefined;
	for (const line of readFileSync(path.join(sessionsDir, file), "utf8").split("\n")) {
		try {
			const e = JSON.parse(line);
			if (e?.type === "thinking_level_change") used = e.thinkingLevel;
		} catch {
			/* a partial line is not an entry, skip it */
		}
	}
	return used;
}

// Runs one headless stage and forwards its live thinking and tool activity through onEvent.
async function runPi(
	repo: string,
	sysFile: string,
	userPrompt: string,
	model: string | undefined,
	signal: AbortSignal | undefined,
	onEvent: (e: Record<string, any>) => void,
	sessionDir: string,
	parentSession: string,
	thinking: string | undefined,
	usedOut?: { level?: string; sid?: string },
	resumeSid?: string,
): Promise<string> {
	// Stage sessions are kept for native thinking-block replay but stored under the run directory,
	// so a review never pollutes pi -r of the repo it reviews.
	const args = ["-p", "--session-dir", sessionDir, "--no-skills", "--no-prompt-templates", "--no-context-files", "--mode", "json", "--tools", "read,bash", "--append-system-prompt", sysFile];
	// resuming a cut child continues its own recorded session instead of starting fresh
	if (resumeSid) args.splice(3, 0, "--session", resumeSid);
	if (model) args.push("--model", model);
	// Unset passes no flag at all, which leaves pi's own startup resolution in charge.
	if (thinking) args.push("--thinking", thinking);
	// Headless escape hatch, children load no extensions so a permission ask has no UI to stall an unattended run.
	if (process.env.SHIKO_NE_CHILDREN) args.push("--no-extensions");
	args.push(userPrompt);
	// a healthy child streams constantly, so silence rather than elapsed time is the honest sign
	// of a wedge, and a slow but living run is never cut. An unattended ask waiting on a human
	// answer is the one long silence that is legitimate, so raise this knob when reviewing interactively.
	const idleMs = num(process.env.SHIKO_STAGE_TIMEOUT_MIN, 15) * 60_000;
	await acquireChildSlot(signal);
	const ran = await new Promise<{ text: string; sid: string }>((resolve, reject) => {
		// stdin ignored: pi -p waits for EOF on an open piped stdin and would hang.
		// PI_SUBAGENT_PARENT_SESSION is the whole subagent contract, the child forwards permission asks to the parent session's UI.
		const env = parentSession ? { ...process.env, PI_SUBAGENT_PARENT_SESSION: parentSession } : process.env;
		const child = spawn("pi", args, { cwd: repo, stdio: ["ignore", "pipe", "pipe"], env });
		liveChildren.add(child);
		let buffer = "";
		let stderr = "";
		let finalText = "";
		let sid = "";
		const kill = () => child.kill("SIGTERM");
		let timer: ReturnType<typeof setTimeout>;
		const arm = () => {
			clearTimeout(timer);
			timer = setTimeout(() => {
				kill();
				reject(new Error(`stage went silent for ${idleMs / 60_000} min`));
			}, idleMs);
		};
		arm();
		signal?.addEventListener("abort", kill);
		child.stdout.on("data", (d) => {
			arm();
			buffer += d;
			let nl;
			while ((nl = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, nl);
				buffer = buffer.slice(nl + 1);
				if (!line.trim()) continue;
				let ev: Record<string, any>;
				try {
					ev = JSON.parse(line);
				} catch {
					continue;
				}
				if (ev.type === "session" && ev.id) sid = String(ev.id);
				if (ev.type === "message_end" && ev.message?.role === "assistant") {
					const text = (ev.message.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
					if (text) finalText = text;
				}
				onEvent(ev);
			}
		});
		child.stderr.on("data", (d) => {
			arm();
			stderr += d;
		});
		child.on("error", (e) => {
			liveChildren.delete(child);
			clearTimeout(timer);
			childWaiters.shift()?.();
			reject(e);
		});
		child.on("close", (code) => {
			liveChildren.delete(child);
			clearTimeout(timer);
			childWaiters.shift()?.();
			if (signal?.aborted) reject(new Error("stage cancelled"));
			else if (code !== 0) reject(new Error(`pi stage exited ${code}: ${stderr.slice(0, 400)}`));
			else resolve({ text: finalText, sid });
		});
	});
	// always record what the child actually ran at, even when nothing was asked
	const used = readUsedLevel(sessionDir, ran.sid);
	if (usedOut) { usedOut.level = used; usedOut.sid = ran.sid; }
	onEvent({ type: "shiko_thinking", asked: thinking, used });
	// a reply cut open inside the envelope continues on the child's own session, and the warm
	// llama slot keeps its prefix cached, so the continuation prefills almost free. A resume turn
	// that cuts again is left to the salvage path rather than looping.
	if (resumeSid || !ran.sid || !cutEnvelope(ran.text)) return ran.text;
	onEvent({ type: "shiko_cut" });
	try {
		return ran.text + "\n" + await runPi(repo, sysFile, CONTINUE_PROMPT, model, signal, onEvent, sessionDir, parentSession, undefined, undefined, ran.sid);
	} catch {
		return ran.text;
	}
}

// Small text-only pi call, no tools, to re-serialize a stage's near-miss output as valid JSON.
async function repairJson(repo: string, model: string | undefined, raw: string, signal?: AbortSignal): Promise<string> {
	// The repair child only re-serialises text, so it always runs at thinking off whatever the run asked for.
	const args = ["-p", "--no-session", "--no-skills", "--no-context-files", "--no-tools", "--thinking", "off", "--mode", "text", "Output ONLY a corrected JSON object between the lines `<<<SHIKO_JSON` and `SHIKO_JSON>>>`, identical in content to the broken output below, with every string value properly quoted and escaped. Fix nothing else. If the broken output contains no JSON object at all, do not invent one: output exactly `<<<SHIKO_JSON` then {\"__repair_failed\": true} then `SHIKO_JSON>>>`.\n\nBROKEN OUTPUT:\n" + raw.slice(0, 20000)];
	if (model) args.splice(5, 0, "--model", model);
	await acquireChildSlot(signal);
	return new Promise((resolve, reject) => {
		const child = spawn("pi", args, { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
		liveChildren.add(child);
		let stdout = "";
		const kill = () => child.kill("SIGTERM");
		const timer = setTimeout(() => {
			kill();
			reject(new Error("repair timed out"));
		}, 120_000);
		signal?.addEventListener("abort", kill);
		child.stdout.on("data", (d) => (stdout += d));
		child.on("error", (e) => {
			liveChildren.delete(child);
			clearTimeout(timer);
			childWaiters.shift()?.();
			reject(e);
		});
		child.on("close", () => {
			liveChildren.delete(child);
			clearTimeout(timer);
			childWaiters.shift()?.();
			signal?.removeEventListener("abort", kill);
			resolve(stdout);
		});
	});
}

// an envelope whose JSON never balanced, whether the model stopped mid-object or miscounted its
// closers just before the end marker, the two shapes a small quantized child leaves behind.
// Returns the still-open stack at the end of the envelope, or null when the brackets balance.
function cutEnvelope(text: string): string[] | null {
	const marked = text.indexOf("<<<SHIKO_JSON");
	if (marked < 0) return null;
	const start = text.indexOf("{", marked);
	if (start < 0) return null;
	const close = text.indexOf("SHIKO_JSON>>>", start);
	const body = close >= 0 ? text.slice(start, close) : text.slice(start);
	const stack: string[] = [];
	let instr = false;
	let esc = false;
	for (const ch of body) {
		if (instr) {
			if (esc) esc = false;
			else if (ch === "\\") esc = true;
			else if (ch === '"') instr = false;
			continue;
		}
		if (ch === '"') instr = true;
		else if (ch === "{" || ch === "[") stack.push(ch);
		else if ((ch === "}" || ch === "]") && stack.length) stack.pop();
	}
	return stack.length || instr ? stack : null;
}

// the last resort when no session can be resumed: close the open containers and parse what
// arrived, which recovers every complete field but loses whatever the cut swallowed.
function salvageClosed(text: string): unknown | null {
	const stack = cutEnvelope(text);
	if (!stack || !stack.length) return null;
	const marked = text.indexOf("<<<SHIKO_JSON");
	const start = text.indexOf("{", marked);
	const close = text.indexOf("SHIKO_JSON>>>", start);
	let fixed = (close >= 0 ? text.slice(start, close) : text.slice(start)).trimEnd();
	for (const c of [...stack].reverse()) fixed += c === "[" ? "]" : "}";
	try {
		return JSON.parse(fixed);
	} catch {
		return null;
	}
}

// a re-emit request beats strict continuation because a miscounted closer means the child thinks
// it finished, so the correction turn asks it to write the whole envelope again from its context.
const CONTINUE_PROMPT = "Your final JSON envelope was malformed or cut off, the object did not balance. Emit the complete corrected final JSON once more between the lines <<<SHIKO_JSON and SHIKO_JSON>>>, carrying every finding from your analysis into it. Write nothing outside the markers.";

function extractJson(text: string): unknown | null {
	const marked = text.indexOf("<<<SHIKO_JSON");
	if (marked >= 0) {
		const start = text.indexOf("{", marked);
		const end = text.indexOf("SHIKO_JSON>>>", marked);
		if (start >= 0 && end > start) {
			try {
				return JSON.parse(text.slice(start, end));
			} catch {
				/* fall through to fence scan */
			}
		}
	}
	const fences = [...text.matchAll(/```json\s*([\s\S]*?)```/g)];
	for (let i = fences.length - 1; i >= 0; i--) {
		try {
			return JSON.parse(fences[i][1]);
		} catch {
			/* keep scanning */
		}
	}
	const a = text.indexOf("{");
	const b = text.lastIndexOf("}");
	if (a >= 0 && b > a) {
		try {
			return JSON.parse(text.slice(a, b + 1));
		} catch {
			return null;
		}
	}
	return null;
}

async function mapWithLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
		while (next < items.length) {
			const i = next++;
			out[i] = await fn(items[i], i);
		}
	});
	await Promise.all(workers);
	return out;
}


interface PhaseTask {
	name: string;
	text: string;
}

interface PhaseDetails {
	phase: string;
	tasks: PhaseTask[];
	note?: string;
}

type UpdateFn = (u: { content: { type: "text"; text: string }[]; details: PhaseDetails }) => void;
type PhaseResult = { content: { type: "text"; text: string }[]; details: PhaseDetails };

interface RunState {
	repo: string;
	range: string;
	base: string;
	target: string;
	profile: Profile;
	cheap: boolean;
	stageNames: string[];
	model?: string;
	thinking?: string;
}

const DETAIL_CAP = 20_000;
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "\u2026" : s);

function readRun(runDir: string): RunState {
	const p = path.join(runDir, "run.json");
	if (!existsSync(p)) throw new Error(`${runDir} has no run.json, pass the run directory returned by action=analyze.`);
	return JSON.parse(readFileSync(p, "utf8"));
}

// Rebuild the concern lists from the per-stage OUT files, so parallel stage tool calls never write shared state.
function stageConcerns(runDir: string, stageNames: string[]): { concerns: (Concern & { id: string; stage: string })[]; dismissed: (Concern & { id: string; stage: string })[]; failed: string[] } {
	const concerns: (Concern & { id: string; stage: string })[] = [];
	const dismissed: (Concern & { id: string; stage: string })[] = [];
	const failed: string[] = [];
	for (const name of stageNames) {
		const p = path.join(runDir, `OUT-${name}.txt`);
		if (!existsSync(p)) {
			failed.push(name);
			continue;
		}
		const json = extractJson(readFileSync(p, "utf8")) as { concerns?: Concern[]; dismissed_concerns?: Concern[] } | null;
		if (!json) {
			failed.push(name);
			continue;
		}
		for (const c of json.concerns || []) concerns.push({ ...c, id: `C${concerns.length + 1}`, stage: name });
		for (const d of json.dismissed_concerns || []) dismissed.push({ ...d, id: `D${dismissed.length + 1}`, stage: name });
	}
	return { concerns, dismissed, failed };
}

// Full auditable text for one stage or pass, tail-capped so one tool result cannot bloat the session.
function taskText(runDir: string, name: string): PhaseTask {
	const act = path.join(runDir, `ACTIVITY-${name}.log`);
	const out = path.join(runDir, `OUT-${name}.txt`);
	const parts: string[] = [];
	if (existsSync(act)) parts.push(readFileSync(act, "utf8").trim());
	if (existsSync(out)) parts.push(`--- final output ---\n${readFileSync(out, "utf8").trim()}`);
	let text = parts.join("\n\n");
	if (text.length > DETAIL_CAP) text = `[truncated to the last ${DETAIL_CAP} chars, full text in ${act} and ${out}]\n${text.slice(-DETAIL_CAP)}`;
	return { name, text };
}

// Live progress feed for one phase, repainted into that phase's own tool block while it runs.
function makeTracker(onUpdate: UpdateFn | undefined, runDir: string) {
	const activity = new Map<string, StageActivity>();
	let phase = "";
	let repaintQueued = false;
	const note = (a: StageActivity, s: string) => {
		a.log += s;
		a.runningLog += s;
	};
	const flushActivity = (name?: string) => {
		for (const [n, a] of activity) {
			if (name && n !== name) continue;
			if (!a.log) continue;
			appendFileSync(path.join(runDir, `ACTIVITY-${n}.log`), a.log);
			a.log = "";
		}
	};
	const paint = () => {
		if (repaintQueued || !onUpdate) return;
		repaintQueued = true;
		setTimeout(() => {
			repaintQueued = false;
			flushActivity();
			// collapsed line is status only, no cut-off thinking stream at the top; the full running log
			// for a local child lives in details so an expanded block shows all of it, while a fleet
			// stage keeps no text here at all since the subagents pane holds its full history
			const feed = [...activity].map(([name, a]) => `[${name}] ${a.state}${a.lastTool ? `\n  $ ${a.lastTool}` : ""}`).join("\n");
			const tasks = [...activity].map(([name, a]) => ({ name, text: a.runningLog }));
			onUpdate({ content: [{ type: "text", text: `${phase}\n${feed}` }], details: { phase, tasks } });
		}, 400);
	};
	const report = (msg: string) => {
		phase = msg;
		paint();
	};
	const makeEvent = (name: string) => (ev: Record<string, any>) => {
		let a = activity.get(name);
		if (!a) {
			a = { state: "starting", lastTool: "", log: "", runningLog: "" };
			activity.set(name, a);
		}
		const ame = ev.assistantMessageEvent;
		if (ame?.type === "thinking_delta") {
			a.state = "thinking";
			note(a, ame.delta);
			paint();
		} else if (ame?.type === "text_delta") {
			a.state = "writing verdict";
			a.lastTool = "";
			note(a, ame.delta);
			paint();
		} else if (ev.type === "tool_execution_start") {
			a.state = "running tool";
			a.lastTool = briefArgs(ev.toolName, ev.args);
			note(a, `\n[tool] ${a.lastTool}\n`);
			paint();
		} else if (ev.type === "tool_execution_end") {
			a.state = "thinking";
			a.lastTool = "";
			flushActivity(name);
			paint();
		} else if (ev.type === "shiko_thinking") {
			const text = levelText(ev.asked, ev.used);
			if (text) report(`shiko ${name}: ${text}`);
		} else if (ev.type === "shiko_cut") {
			report(`shiko ${name}: the answer was cut open inside the envelope, its session was resumed once to finish it`);
		}
	};
	const makeFleetFeed = (name: string) => (update: { content?: { type: string; text?: string }[]; details?: Record<string, any> }) => {
		let a = activity.get(name);
		if (!a) {
			a = { state: "starting", lastTool: "", log: "", runningLog: "" };
			activity.set(name, a);
		}
		const partial = (update as { result?: typeof update })?.result ?? update;
		const d = partial?.details;
		if (d?.running === true) a.state = "fleet running";
		else if (d && d.running === false) a.state = "fleet wrapping up";
		// the first push names the leased box, and that is all this block ever shows for a fleet stage
		const head = (partial?.content || []).map((c) => c.text || "").join("\n").split("\n")[0] ?? "";
		if (head.startsWith("subagent on")) a.state = head.replace(" running\u2026", "");
		paint();
	};
	return { report, makeEvent, makeFleetFeed, flushActivity };
}

function prepareRunDir(params: ReviewParams, ctx: ExtensionContext, signal?: AbortSignal): { repo: string; base: string; target: string; runDir: string; sessionsDir: string; guard: () => void } {
	const repo = params.cwd || ctx.cwd;
	sh(repo, ["rev-parse", "--git-dir"]); // fails fast outside a repository
	const { base, target } = resolveRange(repo, params.range || "HEAD");
	const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23);
	const runDir = path.join(repo, ".shiko-review", stamp);
	const guard = () => {
		if (signal?.aborted) throw new Error(`review cancelled; partial output in ${runDir}`);
	};
	guard();
	mkdirSync(runDir, { recursive: true });
	const sessionsDir = path.join(runDir, "sessions");
	// Keep the working directory untracked without touching the index.
	// Linked worktrees have no info directory yet, so create it instead of skipping the rule.
	const exclude = path.join(sh(repo, ["rev-parse", "--absolute-git-dir"]), "info", "exclude");
	mkdirSync(path.dirname(exclude), { recursive: true });
	if (!existsSync(exclude) || !readFileSync(exclude, "utf8").includes(".shiko-review")) appendFileSync(exclude, ".shiko-review\n");
	return { repo, base, target, runDir, sessionsDir, guard };
}

// Phase 1: extract the patch and prepare every stage's prompt files. Each stage then runs as its own tool call,
// so pi's parallel tool execution gives every stage a real streaming, click-expandable block in history.
async function phaseAnalyze(params: ReviewParams, ctx: ExtensionContext, _onUpdate?: UpdateFn, signal?: AbortSignal): Promise<PhaseResult> {
	const { repo, base, target, runDir, guard } = prepareRunDir(params, ctx, signal);
	const messages = base === EMPTY_TREE
		? sh(repo, ["show", "-s", "--format=commit %H%n%an <%ae>%n%cd%n%n%B%n", "--date=short", target])
		: sh(repo, ["log", "--format=commit %H%n%an <%ae>%n%cd%n%n%B%n", "--date=short", `${base}..${target}`]);
	const diff = sh(repo, ["diff", "-U40", base, target]);
	const diffText = `# Commit messages\n\n${messages}\n\n# Diff\n\n${diff}`;
	writeFileSync(path.join(runDir, "PATCH.md"), diffText);
	const warns: string[] = [];

	let stageNames = PROFILE_STAGES[params.profile];
	if (params.stages) {
		const wanted = params.stages.split(",").map((s) => s.trim()).filter(Boolean);
		stageNames = stageNames.filter((s) => wanted.includes(s));
		const unknown = wanted.filter((w) => !PROFILE_STAGES[params.profile].includes(w));
		if (stageNames.length === 0) throw new Error(`stages selected none of the ${params.profile} stages. Valid: ${PROFILE_STAGES[params.profile].join(", ")}${unknown.length ? `. Unknown for this profile: ${unknown.join(", ")}` : ""}.`);
		if (unknown.length) warns.push(`ignoring unknown stages for ${params.profile}: ${unknown.join(", ")}`);
	}
	if (params.cheap) stageNames = ["combined"];
	const overlays = languageOverlays(repo, base, target);
	guard();
	stageNames.forEach((s) => prepareStage(params.profile, s, repo, runDir, base, target, overlays, diffText));

	const state: RunState = { repo, range: params.range || "HEAD", base, target, profile: params.profile, cheap: params.cheap, stageNames, model: params.model, thinking: levelOf(params.thinking ?? process.env.SHIKO_THINKING) };
	writeFileSync(path.join(runDir, "run.json"), JSON.stringify(state, null, 2));

	const lines = [`run: ${runDir}`, "", `stages: ${stageNames.join(", ")}`, ...(warns.length ? ["", ...warns.map((w) => `warning: ${w}`)] : []), ""];
	lines.push(`next: in ONE assistant turn, call shiko_review action=stage ${stageNames.length} time(s), one per stage, each with run=${runDir} and stage=<name>. pi runs those calls in parallel and each gets its own block.`);
	lines.push(`then: shiko_review action=verify run=${runDir}, then action=report run=${runDir}.`);
	return { content: [{ type: "text", text: lines.join("\n") }], details: { phase: "analyze", tasks: [] } };
}

const FLEET_TOOL = "fleet_subagent";

// The stage dispatch queue shared by every action=stage call in this process. Each queued stage is one
// task and the pump keeps every worker saturated with exactly one task. A running stage pins one
// fleet box, no second stage may pin a box that already holds a live stage, and at most one local
// child runs at a time because a llama.cpp slot serves one request and two children on one slot
// thrash each other's context. When a worker finishes its box is handed to the next queued stage
// right away, and a worker that dies mid-task puts its stage back in the queue so another box takes
// it. The pick reads slice-of-pi's fleet_status and pins via model, so leases, health and claim
// rules stay slice-of-pi's job and this stays only the hand-out policy.
interface StageTask {
	name: string;
	repo: string;
	model?: string;
	thinking?: string;
	sysFile: string;
	taskFile: string;
	sessionsDir: string;
	parentSession: string;
	ctx: ExtensionToolContext;
	tracker: ReturnType<typeof makeTracker>;
	signal?: AbortSignal;
	fleetTries: number;
	forceLocal: boolean;
	dispatching: boolean;
	done: boolean;
	settle: (r: { out: string; via: string } | null, err?: Error) => void;
}

const stageQueue: StageTask[] = [];
let localBusy = false;
let fleetDisabled = false;

// The box each running stage pinned, recorded synchronously at pick time, so two concurrent
// dispatches can never lease the same endpoint even before slice-of-pi's busy polling catches up.
const busyFleetBoxes = new Map<StageTask, string>();
let pumpTimer: ReturnType<typeof setInterval> | null = null;

function pumpStages() {
	for (const t of [...stageQueue]) {
		if (!t.dispatching && !t.done) {
			t.dispatching = true;
			void dispatchStage(t);
		}
	}
	if (!pumpTimer && stageQueue.length > 0) pumpTimer = setInterval(pumpStages, 5000);
	if (pumpTimer && stageQueue.length === 0) {
		clearInterval(pumpTimer);
		pumpTimer = null;
	}
}

function runQueuedStage(
	ctx: ExtensionToolContext,
	repo: string,
	model: string | undefined,
	thinking: string | undefined,
	stageName: string,
	sysFile: string,
	taskFile: string,
	sessionsDir: string,
	tracker: ReturnType<typeof makeTracker>,
	signal?: AbortSignal,
): Promise<{ out: string; via: string }> {
	return new Promise((resolve, reject) => {
		const t: StageTask = {
			name: stageName,
			repo,
			model,
			thinking,
			sysFile,
			taskFile,
			sessionsDir,
			parentSession: ctx.sessionManager.getSessionId(),
			ctx,
			tracker,
			signal,
			fleetTries: 0,
			forceLocal: !!process.env.SHIKO_LOCAL_STAGES || fleetDisabled || !ctx.tools.some((x) => x.name === FLEET_TOOL),
			dispatching: false,
			done: false,
			settle: (r, err) => {
				if (t.done) return;
				t.done = true;
				busyFleetBoxes.delete(t);
				const i = stageQueue.indexOf(t);
				if (i >= 0) stageQueue.splice(i, 1);
				if (err) reject(err);
				else resolve(r as { out: string; via: string });
				pumpStages();
			},
		};
		stageQueue.push(t);
		signal?.addEventListener("abort", () => t.settle(null, new Error("stage cancelled")), { once: true });
		tracker.report(`shiko stage ${stageName}: queued for a worker...`);
		pumpStages();
	});
}

type FleetOutcome = { status: "ran"; out: string } | { status: "busy" } | { status: "wait" } | { status: "dead" } | { status: "off" };

// slice-of-pi's fleet_status prints one state line per box, pick the first idle leasable box that
// no live stage already pins. fleet_status stays the only health truth, this only reads it.
// The /fleet allowlist is a human decision about which boxes may run children and it outranks a
// transient idle state, yet it is marked only in the ranked table, so read the excluded rows there.
async function pickFleetBox(ctx: ExtensionToolContext): Promise<string | null> {
	const raw = await ctx.executeTool("fleet_status", {});
	const res = (raw as { result?: typeof raw })?.result ?? raw;
	const text = (res.content ?? [])
		.filter((c: { type: string }) => c.type === "text")
		.map((c: { text?: string }) => c.text ?? "")
		.join("\n");
	const offAllow = new Set<string>();
	for (const line of text.split("\n")) {
		const ex = /^\s*-\s+(\S+)\b.*EXCLUDED: off the \/fleet allowlist/.exec(line);
		if (ex) offAllow.add(ex[1]);
	}
	const held = new Set(busyFleetBoxes.values());
	// slice-of-pi refuses a fleet child on the session's own box, so never pin it, even when it
	// briefly looks idle between turns; the own server still takes stages through the local path
	const ownBox = /\(model ([^/\s]+)/.exec(text)?.[1];
	for (const line of text.split("\n")) {
		const m = /^(\S+): idle /.exec(line);
		if (!m || line.includes("not leasable") || m[1] === ownBox || held.has(m[1]) || offAllow.has(m[1])) continue;
		return m[1];
	}
	return null;
}

// These heads mean no worker was taken rather than a worker that failed, so the stage may still
// run locally. Anything else non-success counts as a dead worker and rejoins the queue.
const FLEET_BUSY_HEADS = ["no fleet slot is idle", "no idle/unclaimed candidate", "waiting for a child on this session's own box", "delegation is off"];

// slice-of-pi names the level that ran in the subagent's result text, and no match means this side cannot confirm it
const fleetLevel = (text: string) => {
	const m = /thinking[: ]+(off|minimal|low|medium|high|xhigh|max)\b/i.exec(text);
	return m ? m[1].toLowerCase() : undefined;
};

// slice-of-pi children journal their session sidecars under the system temp dir, and their first
// prompt names the stage task file, so a fleet child is found by scanning sidecars for that path.
function findFleetChildSid(taskFile: string): { dir: string; sid: string } | null {
	const dir = path.join(os.tmpdir(), "pi-slice-of-pi", String(process.getuid?.() ?? 0), "children");
	if (!existsSync(dir)) return null;
	for (const name of readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort().reverse()) {
		let head = "";
		try {
			head = readFileSync(path.join(dir, name), "utf8").slice(0, 4000);
		} catch {
			continue;
		}
		if (!head.includes(taskFile)) continue;
		const m = /_(.+)\.jsonl$/.exec(name);
		if (m) return { dir, sid: m[1] };
	}
	return null;
}

// context-mode on any box replaces a tool result over 4 KB with a Cut stub carrying a ctx_search
// call, so every child prompt teaches the child to read its own large files back instead of
// giving up on the stub and emitting a hollow envelope
const STUB_RECOVER = 'If a tool result is replaced by a line starting with "Cut," follow the ctx_search call that line gives you and use the full text it returns before continuing.';

// the parent session is a box too, so a nested fleet answer over 4 KB can come back as a Cut stub
// here; ctx_search readback is exempt from that cut, so page the stub's stored source back in full
async function uncutText(ctx: ExtensionToolContext, text: string): Promise<string> {
	// the cut keeps head and tail and buries the stub in the middle, so search anywhere; the stub's
	// handle stores the whole original result, and that recovered text replaces the mutilated one
	const m = /Cut, [\d,]+ B\. Call (\S*ctx_search)\(\{.*?source:"([^"]+)"/s.exec(text);
	if (!m || !ctx.tools.some((x) => x.name === m[1])) return text;
	let full = "";
	let offset = 0;
	for (let i = 0; i < 40; i++) {
		const raw = await ctx.executeTool(m[1], { queries: [""], source: m[2], offset });
		const res = (raw as { result?: typeof raw })?.result ?? raw;
		const page = (res.content ?? [])
			.filter((c: { type: string }) => c.type === "text")
			.map((c: { text?: string }) => c.text ?? "")
			.join("\n");
		// strip the read header and any More pointer, the More offset is the authoritative next read
		const more = /More: \S*ctx_search\(\{.*?offset:(\d+)/.exec(page);
		const span = /bytes (\d+)-(\d+) of (\d+)/.exec(page);
		full += page.replace(/^Source [^\n]*:\n?/, "").replace(/\n?More: \S*ctx_search\([^\n]*\)/g, "");
		if (!more && (!span || Number(span[2]) >= Number(span[3]))) break;
		offset = more ? Number(more[1]) : Number(span?.[2] ?? 0);
	}
	return full.length > text.length ? full : text;
}

async function tryFleetStage(t: StageTask): Promise<FleetOutcome> {
	const box = await pickFleetBox(t.ctx);
	if (!box) return { status: "busy" };
	// two dispatchers can read the same idle box before either claims it, so the claim is checked
	// atomically here with no await between the check and the set; the loser waits for the next
	// pump, where the just-claimed box is excluded and the next free one is picked instead
	if ([...busyFleetBoxes.values()].includes(box)) return { status: "wait" };
	busyFleetBoxes.set(t, box);
	t.tracker.report(`shiko stage ${t.name}: pinned on ${box}...`);
	const task = [
		`You are the ${t.name} analysis stage of a Sashiko multi-stage patch review.`,
		`Read ${t.sysFile} in full first and treat it as your system prompt and output contract.`,
		`Then read ${t.taskFile} in full and perform exactly that review.`,
		`Work read-only inside ${t.repo}. No file writes, no git state changes, no builds.`,
		"End your reply with the JSON object between the <<<SHIKO_JSON and SHIKO_JSON>>> markers and write nothing after it.",
		STUB_RECOVER,
	].join(" ");
	// slice-of-pi pushes the child's stdout tail whenever bytes flow, so an unchanged feed for the
	// idle window means the child went silent and the wait is released as a dead worker instead of
	// duplicating a healthy stage, while the outer wait only ends at a far ceiling
	const idleMs = num(process.env.SHIKO_STAGE_TIMEOUT_MIN, 15) * 60_000;
	const stall = new AbortController();
	let stallTimer: ReturnType<typeof setTimeout>;
	let lastFeed = "";
	const armStall = () => {
		clearTimeout(stallTimer);
		stallTimer = setTimeout(() => stall.abort(), idleMs);
	};
	armStall();
	const onUpdate = (u: { content?: { type: string; text?: string }[]; details?: Record<string, any> }) => {
		const p = JSON.stringify(u);
		if (p !== lastFeed) {
			lastFeed = p;
			armStall();
		}
		t.tracker.makeFleetFeed(t.name)(u);
	};
	const waitSeconds = 240 * 60;
	const toolArgs: Record<string, unknown> = { task, wait: true, wait_seconds: waitSeconds, cwd: t.repo, model: box };
	if (t.thinking) toolArgs.thinking = t.thinking;
	const signals = [t.signal, stall.signal].filter((s): s is AbortSignal => s !== undefined);
	let raw: unknown;
	try {
		raw = await t.ctx.executeTool(FLEET_TOOL, toolArgs, { onUpdate, signal: AbortSignal.any(signals) });
	} finally {
		clearTimeout(stallTimer);
	}
	// executeTool answers with a wrapper, the actual tool result sits under a result field
	const res = (raw as { result?: typeof raw })?.result ?? raw;
	const text = await uncutText(t.ctx, (res.content ?? [])
		.filter((c: { type: string }) => c.type === "text")
		.map((c: { text?: string }) => c.text ?? "")
		.join("\n"));
	if (!res.isError && (res.details as { stillRunning?: boolean } | undefined)?.stillRunning !== true && text.includes("<<<SHIKO_JSON")) {
		// the same continue-on-cut applies here, since a fleet stage's child process runs on this box
		// against a remote slot and journals its session in the local sidecar dir
		if (cutEnvelope(text)) {
			const child = findFleetChildSid(t.taskFile);
			if (child) {
				t.tracker.report(`shiko stage ${t.name}: envelope was cut open, resuming its session to finish it...`);
				try {
					text += "\n" + await runPi(t.repo, t.sysFile, CONTINUE_PROMPT, box, t.signal, t.tracker.makeEvent(`${t.name}-resume`), child.dir, t.parentSession, undefined, undefined, child.sid);
				} catch {
					/* the salvage path in the phase still sees everything that arrived */
				}
			}
		}
		return { status: "ran", out: text };
	}
	if (text.includes("delegation is off")) return { status: "off" };
	if (res.isError && FLEET_BUSY_HEADS.some((h) => text.includes(h))) return { status: "busy" };
	return { status: "dead" };
}

async function dispatchStage(t: StageTask) {
	if (t.done || t.signal?.aborted) {
		t.settle(null, new Error("stage cancelled"));
		return;
	}
	if (!t.forceLocal) {
		let res: FleetOutcome;
		try {
			res = await tryFleetStage(t);
		} catch (e) {
			if (t.signal?.aborted) {
				busyFleetBoxes.delete(t);
				t.settle(null, new Error("stage cancelled"));
				return;
			}
			res = { status: "dead" };
		}
		if (res.status === "ran") {
			// the box only returns to the pool when settle clears it, so the next stage gets it
			const used = t.thinking ? fleetLevel(res.out) : undefined;
			t.tracker.makeEvent(t.name)({ type: "shiko_thinking", asked: t.thinking, used });
			const note = levelText(t.thinking, used);
			t.settle({ out: res.out, via: `fleet box ${busyFleetBoxes.get(t) ?? "?"}${note ? `, ${note}` : ""}` });
			return;
		}
		busyFleetBoxes.delete(t);
		if (res.status === "off") fleetDisabled = true;
		if (res.status === "wait") {
			t.dispatching = false;
			pumpStages();
			return;
		}
		if (res.status === "dead") {
			t.fleetTries += 1;
			if (t.fleetTries >= 2) {
				t.forceLocal = true;
				t.tracker.report(`shiko stage ${t.name}: two workers died on it, the local endpoint takes it instead`);
			} else {
				t.tracker.report(`shiko stage ${t.name}: its worker died, the stage rejoins the queue for another box`);
			}
			t.dispatching = false;
			pumpStages();
			return;
		}
		// busy means no endpoint was free, so replace the stale pinned line before falling to the
		// one local worker, a block still naming a refused pin reads like a stuck stage otherwise
		t.tracker.report(`shiko stage ${t.name}: no fleet endpoint took the pin, queued for the local endpoint...`);
	}
	if (localBusy) {
		t.dispatching = false;
		return;
	}
	localBusy = true;
	t.tracker.report(`shiko stage ${t.name}: running on the local endpoint...`);
	try {
		const usedOut: { level?: string } = {};
		const out = await runPi(t.repo, t.sysFile, `Read ${t.taskFile} and perform your review stage. ${STUB_RECOVER}`, t.model, t.signal, t.tracker.makeEvent(t.name), t.sessionsDir, t.parentSession, t.thinking, usedOut);
		const note = levelText(t.thinking, usedOut.level);
		t.settle({ out, via: `local child${note ? `, ${note}` : ""}` });
	} catch (e) {
		t.settle(null, e as Error);
	} finally {
		localBusy = false;
		pumpStages();
	}
}

// One analysis stage as its own tool call, so each stage streams and expands independently of the others.
// Every call joins the shared queue, and the pump spreads the stages across fleet endpoints as they free
// up while the local endpoint runs at most one at a time, which keeps standalone installs working too.
async function phaseStage(runDir: string, stageName: string, ctx: ExtensionToolContext, onUpdate?: UpdateFn, signal?: AbortSignal): Promise<PhaseResult> {
	const st = readRun(runDir);
	if (!st.stageNames.includes(stageName)) throw new Error(`stage ${stageName} is not in this run. Stages: ${st.stageNames.join(", ")}.`);
	const sysFile = path.join(runDir, `SYS-${stageName}.md`);
	const taskFile = path.join(runDir, `TASK-${stageName}.md`);
	if (!existsSync(sysFile)) throw new Error(`${runDir} has no SYS-${stageName}.md, run action=analyze first.`);
	if (existsSync(path.join(runDir, `OUT-${stageName}.txt`))) throw new Error(`stage ${stageName} already ran in this run, its output is in OUT-${stageName}.txt.`);
	const sessionsDir = path.join(runDir, "sessions");
	const tracker = makeTracker(onUpdate, runDir);
	let out: string;
	let via: string;
	try {
		const r = await runQueuedStage(ctx, st.repo, st.model, st.thinking, stageName, sysFile, taskFile, sessionsDir, tracker, signal);
		out = r.out;
		via = r.via;
	} catch (e) {
		tracker.flushActivity(stageName);
		writeFileSync(path.join(runDir, `OUT-${stageName}.txt`), `stage run failed: ${(e as Error).message}`);
		throw e;
	}
	tracker.flushActivity(stageName);
	writeFileSync(path.join(runDir, `OUT-${stageName}.txt`), out);
	let json = extractJson(out) as { concerns?: Concern[]; dismissed_concerns?: Concern[] } | null;
	if (!json && out.trim()) {
		try {
			const repaired = extractJson(await repairJson(st.repo, st.model, out, signal)) as typeof json;
			if (repaired && !(repaired as any).__repair_failed) {
				json = repaired;
				writeFileSync(path.join(runDir, `REPAIRED-${stageName}.json`), JSON.stringify(json, null, 2));
			}
		} catch {
			/* verify treats the raw output as an unparseable stage */
		}
	}
	let salvaged = false;
	if (!json && out.trim()) {
		const salv = salvageClosed(out) as typeof json;
		if (salv) {
			json = salv;
			salvaged = true;
		}
	}
	const concerns = json?.concerns || [];
	const dismissed = json?.dismissed_concerns || [];
	// the first line keeps the running header's shape, so the block reads the same before and after
	const lines = [`[${stageName}] via ${via}`, `stage ${stageName}: ${concerns.length} concern(s), ${dismissed.length} dismissal(s)`, ...concerns.map((c) => `- ${clip(String(c.description || ""), 160)}`), ...dismissed.map((d) => `- dismissed: ${clip(String(d.description || ""), 120)}`), ""];
	lines.push(json ? `output: ${path.join(runDir, `OUT-${stageName}.txt`)}` : `no parseable JSON, raw output kept in OUT-${stageName}.txt`);
	if (salvaged) lines.push("note: the envelope was closed by salvage at the cut point, everything past the cut is gone");
	return { content: [{ type: "text", text: lines.join("\n") }], details: { phase: `stage ${stageName}`, tasks: [taskText(runDir, stageName)] } };
}

// Phase 2: consolidate and classify every concern in one fresh pass, then one deep pass per contested item.
async function phaseVerify(runDir: string, parentSession: string, onUpdate?: UpdateFn, signal?: AbortSignal): Promise<PhaseResult> {
	const st = readRun(runDir);
	const { repo, base, target, profile, model, thinking } = st;
	const guard = () => {
		if (signal?.aborted) throw new Error(`verify cancelled; partial output in ${runDir}`);
	};
	guard();
	const sessionsDir = path.join(runDir, "sessions");
	const parallel = num(process.env.SHIKO_PARALLEL, 3);
	const tracker = makeTracker(onUpdate, runDir);
	const passNames = ["verification"];
	const { concerns, dismissed, failed: failedStages } = stageConcerns(runDir, st.stageNames);
	const missing = failedStages.length ? ` Stages with no output yet: ${failedStages.join(", ")}.` : "";

	if (concerns.length === 0 && dismissed.length === 0) {
		writeFileSync(path.join(runDir, "VERIFIED.json"), JSON.stringify({ findings: [], dismissed_concerns: [], failedStages }, null, 2));
		return { content: [{ type: "text", text: `run: ${runDir}\n\nnothing to verify, no stage produced concerns.${missing}\nnext: shiko_review action=report run=${runDir}` }], details: { phase: "verify", tasks: [] } };
	}

	tracker.report(`shiko verify: ${concerns.length} concern(s) and ${dismissed.length} dismissal(s) from ${st.stageNames.length - failedStages.length} stage(s)...`);
	const diffText = readFileSync(path.join(runDir, "PATCH.md"), "utf8");
	const verifySys = buildVerifySystem(profile, repo, base, target, runDir);
	const verifyTask = path.join(runDir, "TASK-verification.md");
	writeFileSync(
		verifyTask,
		[
			"# Inputs to consolidate",
			"",
			`Baseline SHA: ${base}. Target SHA: ${target}.`,
			"",
			diffText,
			"",
			"```json",
			JSON.stringify({ concerns, dismissed_concerns: dismissed }, null, 2),
			"```",
			"",
			"Consolidate, verify, and classify every input id now. Emit your final JSON per the output contract in your instructions.",
		].join("\n"),
	);
	let verifyOut = await runPi(repo, verifySys, `Read ${verifyTask} and perform the verification stage. ${STUB_RECOVER}`, model, signal, tracker.makeEvent("verification"), sessionsDir, parentSession, thinking);
	tracker.flushActivity("verification");
	writeFileSync(path.join(runDir, "OUT-verification.txt"), verifyOut);
	let verifyJson = extractJson(verifyOut);
	const arraysOk = (j: unknown) => !!j && typeof j === "object" && Array.isArray((j as any).findings) && Array.isArray((j as any).dismissed_concerns) && Array.isArray((j as any).inconclusive_concerns);
	if (!arraysOk(verifyJson)) {
		// The verifier ran out of turns without emitting its verdict. One forced wrap-up retry.
		tracker.report("shiko verify: produced no verdict JSON; retrying with a forced wrap-up...");
		const retryOut = await runPi(repo, verifySys, `Read ${verifyTask}. A previous attempt already investigated these items and ran out of turns without emitting JSON. Investigate only what is essential, then emit your final verdict JSON now between the markers. ${STUB_RECOVER}`, model, signal, tracker.makeEvent("verification-retry"), sessionsDir, parentSession, thinking);
		tracker.flushActivity("verification-retry");
		passNames.push("verification-retry");
		writeFileSync(path.join(runDir, "OUT-verification-retry.txt"), retryOut);
		verifyJson = extractJson(retryOut) ?? verifyJson;
		if (!arraysOk(verifyJson) && retryOut.trim()) {
			try {
				const repaired = extractJson(await repairJson(repo, model, retryOut, signal));
				if (repaired && !(repaired as any).__repair_failed) verifyJson = repaired;
			} catch {
				/* handled below */
			}
		}
	}
	if (!verifyJson || !arraysOk(verifyJson)) {
		const salv = salvageClosed(verifyOut);
		if (salv && arraysOk(salv)) {
			verifyJson = salv;
			tracker.report("shiko verify: the verdict envelope was closed by salvage at the cut point, the lost tail is gone");
		}
	}
	if (!verifyJson || (verifyJson as any).__repair_failed || !arraysOk(verifyJson)) throw new Error(`verification stage produced no verdict JSON after retry; raw output in ${path.join(runDir, "OUT-verification.txt")} and OUT-verification-retry.txt`);
	const vj = verifyJson as {
		findings?: Record<string, unknown>[];
		dismissed_concerns?: Record<string, unknown>[];
		inconclusive_concerns?: Record<string, unknown>[];
	};
	const findings = [...(vj.findings || [])];
	const finalDismissed = [...(vj.dismissed_concerns || [])];
	const inconclusive = vj.inconclusive_concerns || [];

	if (inconclusive.length > 0) {
		guard();
		tracker.report(`shiko verify: deep-verifying ${inconclusive.length} contested finding(s)...`);
		const pvSys = buildPostVerifySystem(profile, repo, base, target, runDir);
		const pvResults = await mapWithLimit(inconclusive, parallel, async (item, i) => {
			guard();
			try {
				const taskFile = path.join(runDir, `TASK-post-verification-${i + 1}.md`);
				writeFileSync(taskFile, `# Contested candidate\n\nBaseline SHA: ${base}. Target SHA: ${target}.\n\n\`\`\`json\n${JSON.stringify(item, null, 2)}\n\`\`\`\n\nVerify this single candidate now per your instructions and emit the final JSON.`);
				const out = await runPi(repo, pvSys, `Read ${taskFile} and verify this finding. ${STUB_RECOVER}`, model, signal, tracker.makeEvent(`deep-verify-${i + 1}`), sessionsDir, parentSession, thinking);
				tracker.flushActivity(`deep-verify-${i + 1}`);
				writeFileSync(path.join(runDir, `OUT-post-verification-${i + 1}.txt`), out);
				type PvResult = { findings?: Record<string, unknown>[]; dismissed_concerns?: Record<string, unknown>[] };
				let json = extractJson(out) as PvResult | null;
				if (!json && out.trim()) {
					try {
						const repaired = extractJson(await repairJson(repo, model, out, signal)) as PvResult | null;
						if (repaired && !(repaired as any).__repair_failed) json = repaired;
					} catch {
						/* placeholder below */
					}
				}
				if (!json || (!json.findings && !json.dismissed_concerns)) {
					// Same honest placeholder as the catch path, a parsed-but-empty verdict still drops nothing.
					return { findings: [{ ...item, severity: "Unverified", severity_explanation: "deep verification returned no parseable verdict; this item is contested and was not resolved" }] };
				}
				return json;
			} catch (e) {
				if (signal?.aborted) throw e;
				// Honest placeholder so a failed deep pass never silently drops a contested item.
				return { findings: [{ ...item, severity: "Unverified", severity_explanation: `deep verification failed (${(e as Error).message}); this item is contested and was not resolved` }] };
			}
		});
		for (const r of pvResults) {
			findings.push(...(r.findings || []));
			finalDismissed.push(...(r.dismissed_concerns || []));
		}
		for (let i = 0; i < inconclusive.length; i++) passNames.push(`deep-verify-${i + 1}`);
	}

	writeFileSync(path.join(runDir, "VERIFIED.json"), JSON.stringify({ findings, dismissed_concerns: finalDismissed, failedStages }, null, 2));
	const lines = [`run: ${runDir}`, "", `${findings.length} finding(s), ${finalDismissed.length} dismissed.`];
	for (const f of findings) lines.push(`- [${String(f.severity || "Unverified")}] ${clip(String(f.problem || f.description || ""), 160)}`);
	lines.push("", `next: shiko_review action=report run=${runDir}`);
	return { content: [{ type: "text", text: lines.join("\n") }], details: { phase: "verify", tasks: passNames.map((n) => taskText(runDir, n)) } };
}

// Phase 3: severity-calibrated markdown report from the verdicts written by verify.
async function phaseReport(runDir: string): Promise<PhaseResult> {
	const st = readRun(runDir);
	let findings: Record<string, unknown>[] = [];
	let dismissed: Record<string, unknown>[] = [];
	let failedStages: string[] = [];
	if (existsSync(path.join(runDir, "VERIFIED.json"))) {
		const v = JSON.parse(readFileSync(path.join(runDir, "VERIFIED.json"), "utf8"));
		findings = v.findings || [];
		dismissed = v.dismissed_concerns || [];
		failedStages = v.failedStages || [];
	} else {
		const raised = stageConcerns(runDir, st.stageNames);
		if (raised.concerns.length || raised.dismissed.length) throw new Error(`${runDir} has concerns but no VERIFIED.json, run action=verify before action=report.`);
		failedStages = raised.failed;
	}
	const text = renderReport({ range: st.range, profile: st.profile, cheap: st.cheap, cwd: st.repo }, st.base, st.target, runDir, findings, dismissed, failedStages);
	const reportPath = path.join(runDir, "SHIKO-REVIEW.md");
	writeFileSync(reportPath, text);
	return { content: [{ type: "text", text: `report: ${reportPath}\n\n${text}` }], details: { phase: "report", tasks: [], note: reportPath } };
}

function buildVerifySystem(profile: Profile, repo: string, base: string, target: string, runDir: string): string {
	const parts = [buildPreamble({ cwd: repo, base, target, runDir, stage: "verification" })];
	if (profile === "linux") {
		parts.push(promptFile("profiles", "linux", "guides", "severity.md"));
		parts.push(promptFile("profiles", "linux", "guides", "false-positive-guide.md"));
		parts.push(promptFile("profiles", "linux", "stages", "verification.md"));
	} else {
		parts.push(promptFile("profiles", "generic", "severity.md"));
		parts.push(promptFile("profiles", "generic", "verification.md"));
	}
	parts.push(promptFile("common", "json-verification.md"));
	const sysFile = path.join(runDir, "SYS-verification.md");
	writeFileSync(sysFile, parts.join("\n\n---\n\n"));
	return sysFile;
}

function buildPostVerifySystem(profile: Profile, repo: string, base: string, target: string, runDir: string): string {
	const parts = [buildPreamble({ cwd: repo, base, target, runDir, stage: "post-verification", taskFile: null })];
	if (profile === "linux") {
		parts.push(promptFile("profiles", "linux", "guides", "severity.md"));
		parts.push(promptFile("profiles", "linux", "stages", "post_verification.md"));
	} else {
		parts.push(promptFile("profiles", "generic", "severity.md"));
		parts.push(promptFile("profiles", "generic", "post-verification.md"));
	}
	parts.push(promptFile("common", "json-verification.md"));
	const sysFile = path.join(runDir, "SYS-post-verification.md");
	writeFileSync(sysFile, parts.join("\n\n---\n\n"));
	return sysFile;
}

function renderReport(params: ReviewParams, base: string, target: string, runDir: string, findings: Record<string, unknown>[], dismissed: Record<string, unknown>[], failedStages: string[] = []): string {
	const sevOrder = ["Critical", "High", "Medium", "Low", "Unverified"];
	// Case-insensitive match so a variant like "high" lands in its real bucket, and an
	// unrecognized string falls to Unverified instead of vanishing from the report.
	const bySev = (f: Record<string, unknown>) => {
		const s = String(f.severity || "Medium").trim().toLowerCase();
		return sevOrder.find((x) => x.toLowerCase() === s) || "Unverified";
	};
	const confirmed = findings.filter((f) => f.preexisting !== true);
	const preexisting = findings.filter((f) => f.preexisting === true);
	const lines = [
		`# Patch review ${params.range || "HEAD"}`,
		"",
		`Reviewed ${base}..${target} with the ${params.profile} profile (${params.cheap ? "cheap" : "full"} mode).`,
		`${confirmed.length} confirmed finding(s), ${preexisting.length} pre-existing, ${dismissed.length} dismissed.`,
		"",
	];
	if (failedStages.length) lines.push(`WARNING: stage(s) contributed nothing because their output was not parseable JSON: ${failedStages.join(", ")}`, "");
	const emit = (list: Record<string, unknown>[]) => {
		for (const sev of sevOrder) {
			const group = list.filter((f) => bySev(f) === sev);
			if (!group.length) continue;
			lines.push(`## ${sev}`, "");
			for (const f of group) {
				lines.push(`### ${String(f.problem || f.description || "Finding")}`, "");
				if (f.severity_explanation) lines.push(String(f.severity_explanation), "");
				if (f.reasoning) lines.push(String(f.reasoning), "");
				for (const loc of (f.locations as Record<string, unknown>[]) || []) {
					const where = [loc.file, loc.function_or_symbol, loc.line].filter(Boolean).join(":");
					lines.push(`- \`${where}\``, "```", String(loc.code_snippet || ""), "```");
				}
				lines.push("");
			}
		}
	};
	if (confirmed.length) {
		lines.push("# Findings introduced by this patch", "");
		emit(confirmed);
	}
	if (preexisting.length) {
		lines.push("# Pre-existing findings (not introduced by this patch)", "");
		emit(preexisting);
	}
	if (dismissed.length) {
		lines.push("# Investigated and dismissed", "");
		for (const d of dismissed) lines.push(`- ${String(d.problem || d.description || "")}`);
		lines.push("");
	}
	lines.push(`Full stage output: ${runDir}`);
	return lines.join("\n");
}

const Params = Type.Object({
	action: Type.Optional(Type.Union([Type.Literal("analyze"), Type.Literal("stage"), Type.Literal("verify"), Type.Literal("report")], { description: "Pipeline phase to run. Default analyze." })),
	run: Type.Optional(Type.String({ description: "Run directory returned by the analyze phase. Required for stage, verify and report." })),
	stage: Type.Optional(Type.String({ description: "Stage name to run, one of the analyze stage list. For action=stage only." })),
	range: Type.Optional(Type.String({ description: "Commit or range, e.g. HEAD or HEAD~3..HEAD. Default HEAD. Analyze only." })),
	profile: Type.Optional(Type.Union([Type.Literal("generic"), Type.Literal("linux")], { description: "Review profile. Default generic. Analyze only." })),
	cheap: Type.Optional(Type.Boolean({ description: "Combine all analysis stages into one pass to save tokens. Analyze only." })),
	stages: Type.Optional(Type.String({ description: "Comma-separated subset of analysis stages. Analyze only." })),
	model: Type.Optional(Type.String({ description: "Model for stage subprocesses, e.g. provider/id. Default: current default model." })),
	thinking: Type.Optional(Type.Union([Type.Literal("off"), Type.Literal("minimal"), Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max")], { description: "Thinking level for every stage child, clamped down by the target model, and a slice-of-pi /lease thinking cap can bound a fleet stage. Unset leaves pi's own default. Analyze only." })),
	cwd: Type.Optional(Type.String({ description: "Repository directory. Default: session cwd. Analyze only." })),
});

// Collapsed shows the phase summary, expanded adds the full text of every stage or pass in its own section.
function renderPhaseResult(result: { content: { type: string; text?: string }[] }, details: PhaseDetails | undefined, expanded: boolean, isPartial: boolean, theme: any, keyHint: (k: string, d: string) => string) {
	const text = (result.content || []).filter((c) => c.type === "text").map((c) => c.text || "").join("\n");
	const lines = text.split("\n");
	const PREVIEW = 14;
	const parts: string[] = [];
	if (!expanded && !isPartial && lines.length > PREVIEW) {
		parts.push(lines.slice(0, PREVIEW).join("\n"));
		parts.push(theme.fg("dim", `(${lines.length - PREVIEW} more line(s), ${keyHint("app.tools.expand", "to expand")} or click)`));
	} else {
		parts.push(text);
	}
	if (expanded && details?.tasks?.length) {
		for (const t of details.tasks) {
			parts.push("", theme.bold(`=== ${t.name} ===`), t.text);
		}
	}
	return new Text(parts.join("\n"), 0, 0);
}

export default function shikoExtension(pi: ExtensionAPI) {
	// Orphan guard: never leave headless stage processes behind when the session goes away.
	let shutdown = false;
	pi.on("session_shutdown", () => {
		shutdown = true;
		killAllChildren();
	});
	process.once("exit", () => killAllChildren());

	pi.registerTool({
		name: "shiko_review",
		label: "Shiko Review",
		description: "Run one phase of the sashiko multi-stage patch review: action=analyze extracts the patch and prepares the stages, action=stage runs one analysis stage, action=verify consolidates and deep-verifies the concerns, action=report renders the severity-calibrated report. Run the phases in that order, passing the run directory from analyze to the later phases. Each phase and each stage is its own history entry.",
		promptSnippet: "Run one phase of the sashiko multi-stage patch review (analyze, stage, verify, report)",
		promptGuidelines: [
			"Use shiko_review when the user asks to review commits or patches for correctness, bugs, or a sashiko-style review. It reads only commits, never the uncommitted working tree.",
			"Call action=analyze first. Then, in ONE assistant turn, call action=stage once per stage from the returned stage list, all with the same run directory, so pi runs the stage calls in parallel and each stage gets its own block.",
			"After all stage calls finish, call action=verify with the same run directory, then action=report. Finish the phases in order, jumping between phases just slows down the review.",
		],
		parameters: Params,
		async execute(_id, p, signal, onUpdate, ctx) {
			if (shutdown) throw new Error("session is shutting down");
			const action = p.action || "analyze";
			if (action === "analyze") {
				return phaseAnalyze(
					{
						range: p.range || "HEAD",
						profile: p.profile || "generic",
						cheap: p.cheap === true,
						stages: p.stages,
						model: p.model,
						thinking: p.thinking,
						cwd: p.cwd || ctx.cwd,
					},
					ctx,
					onUpdate,
					signal,
				);
			}
			if (!p.run) throw new Error(`action=${action} needs the run directory returned by action=analyze.`);
			if (action === "stage") {
				if (!p.stage) throw new Error("action=stage needs stage=<name> from the analyze stage list.");
				return phaseStage(p.run, p.stage, ctx, onUpdate, signal);
			}
			if (action === "verify") return phaseVerify(p.run, ctx.sessionManager.getSessionId(), onUpdate, signal);
			return phaseReport(p.run);
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			return renderPhaseResult(result, result.details as PhaseDetails | undefined, expanded, isPartial, theme, context.keyHint);
		},
	});

}

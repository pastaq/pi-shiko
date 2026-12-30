import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
): Promise<string> {
	// Stage sessions are kept for native thinking-block replay but stored under the run directory,
	// so a review never pollutes pi -r of the repo it reviews.
	const args = ["-p", "--session-dir", sessionDir, "--no-skills", "--no-prompt-templates", "--no-context-files", "--mode", "json", "--tools", "read,bash", "--append-system-prompt", sysFile];
	if (model) args.push("--model", model);
	// Headless escape hatch, children load no extensions so a permission ask has no UI to stall an unattended run.
	if (process.env.SHIKO_NE_CHILDREN) args.push("--no-extensions");
	args.push(userPrompt);
	const timeoutMin = num(process.env.SHIKO_STAGE_TIMEOUT_MIN, 45);
	await acquireChildSlot(signal);
	return new Promise((resolve, reject) => {
		// stdin ignored: pi -p waits for EOF on an open piped stdin and would hang.
		// PI_SUBAGENT_PARENT_SESSION is the whole subagent contract, the child forwards permission asks to the parent session's UI.
		const env = parentSession ? { ...process.env, PI_SUBAGENT_PARENT_SESSION: parentSession } : process.env;
		const child = spawn("pi", args, { cwd: repo, stdio: ["ignore", "pipe", "pipe"], env });
		liveChildren.add(child);
		let buffer = "";
		let stderr = "";
		let finalText = "";
		const kill = () => child.kill("SIGTERM");
		const timer = setTimeout(() => {
			kill();
			reject(new Error(`stage run timed out after ${timeoutMin} min`));
		}, timeoutMin * 60_000);
		signal?.addEventListener("abort", kill);
		child.stdout.on("data", (d) => {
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
				if (ev.type === "message_end" && ev.message?.role === "assistant") {
					const text = (ev.message.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
					if (text) finalText = text;
				}
				onEvent(ev);
			}
		});
		child.stderr.on("data", (d) => (stderr += d));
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
			else resolve(finalText);
		});
	});
}

// Small text-only pi call, no tools, to re-serialize a stage's near-miss output as valid JSON.
async function repairJson(repo: string, model: string | undefined, raw: string, signal?: AbortSignal): Promise<string> {
	const args = ["-p", "--no-session", "--no-skills", "--no-context-files", "--no-tools", "--mode", "text", "Output ONLY a corrected JSON object between the lines `<<<SHIKO_JSON` and `SHIKO_JSON>>>`, identical in content to the broken output below, with every string value properly quoted and escaped. Fix nothing else. If the broken output contains no JSON object at all, do not invent one: output exactly `<<<SHIKO_JSON` then {\"__repair_failed\": true} then `SHIKO_JSON>>>`.\n\nBROKEN OUTPUT:\n" + raw.slice(0, 20000)];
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
			// collapsed line is status only, no cut-off thinking stream at the top; the full
			// running log lives in details so an expanded block shows all of it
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
		}
	};
	return { report, makeEvent, flushActivity };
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

	const state: RunState = { repo, range: params.range || "HEAD", base, target, profile: params.profile, cheap: params.cheap, stageNames, model: params.model };
	writeFileSync(path.join(runDir, "run.json"), JSON.stringify(state, null, 2));

	const lines = [`run: ${runDir}`, "", `stages: ${stageNames.join(", ")}`, ...(warns.length ? ["", ...warns.map((w) => `warning: ${w}`)] : []), ""];
	lines.push(`next: in ONE assistant turn, call shiko_review action=stage ${stageNames.length} time(s), one per stage, each with run=${runDir} and stage=<name>. pi runs those calls in parallel and each gets its own block.`);
	lines.push(`then: shiko_review action=verify run=${runDir}, then action=report run=${runDir}.`);
	return { content: [{ type: "text", text: lines.join("\n") }], details: { phase: "analyze", tasks: [] } };
}

// context-mode on any box replaces a tool result over 4 KB with a Cut stub carrying a ctx_search
// call, so every child prompt teaches the child to read its own large files back instead of
// giving up on the stub and emitting a hollow envelope
const STUB_RECOVER = 'If a tool result is replaced by a line starting with "Cut," follow the ctx_search call that line gives you and use the full text it returns before continuing.';


// One analysis stage as its own tool call, so each stage streams and expands independently of the others.
// The calls pi issues in one turn run side by side, bounded by the global child budget inside runPi.
async function phaseStage(runDir: string, stageName: string, ctx: ExtensionToolContext, onUpdate?: UpdateFn, signal?: AbortSignal): Promise<PhaseResult> {
	const st = readRun(runDir);
	if (!st.stageNames.includes(stageName)) throw new Error(`stage ${stageName} is not in this run. Stages: ${st.stageNames.join(", ")}.`);
	const sysFile = path.join(runDir, `SYS-${stageName}.md`);
	const taskFile = path.join(runDir, `TASK-${stageName}.md`);
	if (!existsSync(sysFile)) throw new Error(`${runDir} has no SYS-${stageName}.md, run action=analyze first.`);
	if (existsSync(path.join(runDir, `OUT-${stageName}.txt`))) throw new Error(`stage ${stageName} already ran in this run, its output is in OUT-${stageName}.txt.`);
	const sessionsDir = path.join(runDir, "sessions");
	const tracker = makeTracker(onUpdate, runDir);
	tracker.report(`shiko stage ${stageName}: running on the local endpoint...`);
	const via = "local child";
	let out: string;
	try {
		out = await runPi(st.repo, sysFile, `Read ${taskFile} and perform your review stage. ${STUB_RECOVER}`, st.model, signal, tracker.makeEvent(stageName), sessionsDir, ctx.sessionManager.getSessionId());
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
	const concerns = json?.concerns || [];
	const dismissed = json?.dismissed_concerns || [];
	// the first line keeps the running header's shape, so the block reads the same before and after
	const lines = [`[${stageName}] via ${via}`, `stage ${stageName}: ${concerns.length} concern(s), ${dismissed.length} dismissal(s)`, ...concerns.map((c) => `- ${clip(String(c.description || ""), 160)}`), ...dismissed.map((d) => `- dismissed: ${clip(String(d.description || ""), 120)}`), ""];
	lines.push(json ? `output: ${path.join(runDir, `OUT-${stageName}.txt`)}` : `no parseable JSON, raw output kept in OUT-${stageName}.txt`);
	return { content: [{ type: "text", text: lines.join("\n") }], details: { phase: `stage ${stageName}`, tasks: [taskText(runDir, stageName)] } };
}

// Phase 2: consolidate and classify every concern in one fresh pass, then one deep pass per contested item.
async function phaseVerify(runDir: string, parentSession: string, onUpdate?: UpdateFn, signal?: AbortSignal): Promise<PhaseResult> {
	const st = readRun(runDir);
	const { repo, base, target, profile, model } = st;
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
	let verifyOut = await runPi(repo, verifySys, `Read ${verifyTask} and perform the verification stage. ${STUB_RECOVER}`, model, signal, tracker.makeEvent("verification"), sessionsDir, parentSession);
	tracker.flushActivity("verification");
	writeFileSync(path.join(runDir, "OUT-verification.txt"), verifyOut);
	let verifyJson = extractJson(verifyOut);
	const arraysOk = (j: unknown) => !!j && typeof j === "object" && Array.isArray((j as any).findings) && Array.isArray((j as any).dismissed_concerns) && Array.isArray((j as any).inconclusive_concerns);
	if (!arraysOk(verifyJson)) {
		// The verifier ran out of turns without emitting its verdict. One forced wrap-up retry.
		tracker.report("shiko verify: produced no verdict JSON; retrying with a forced wrap-up...");
		const retryOut = await runPi(repo, verifySys, `Read ${verifyTask}. A previous attempt already investigated these items and ran out of turns without emitting JSON. Investigate only what is essential, then emit your final verdict JSON now between the markers. ${STUB_RECOVER}`, model, signal, tracker.makeEvent("verification-retry"), sessionsDir, parentSession);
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
				const out = await runPi(repo, pvSys, `Read ${taskFile} and verify this finding. ${STUB_RECOVER}`, model, signal, tracker.makeEvent(`deep-verify-${i + 1}`), sessionsDir, parentSession);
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

/**
 * A row's time is the tool's time: it starts when the tool runs, as Pi times its
 * own rows, not when the model starts writing the call's arguments.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { advance, animate, announce, CASES, elapse, INDICATOR_INTERVAL_MS, loadExtension, makeRow, restoreClocks, shutdown, text } from "./indicator-harness.ts";
import { timerClock } from "./indicator-harness.ts";
import { isSilent } from "../extensions/compact-tools-silent.ts";

const plain = (lines: readonly string[]) => lines.map((line) => line.replace(/\x1b\[[0-9;]*m/gu, "")).join("\n");
let sequence = 0;

test("Compact shows running time before any output and keeps one timer below partial output", async () => {
	const harness = await loadExtension({ style: "compact" }, { tui: true, idle: false });
	try {
		for (const name of ["bash", "codemode"]) {
			const id = `live-${name}-${++sequence}`;
			const args = name === "bash" ? { command: "sleep 2" } : { code: "text('done')" };
			announce(harness, id, name, args);
			const row = makeRow(name, id, args, harness.definitions.get(name));
			advance(5_000);
			assert.doesNotMatch(plain(row.render(100)), /Running ·/u);
			row.setArgsComplete();
			harness.handlers.get("tool_execution_start")!({ toolCallId: id, toolName: name, args });
			row.markExecutionStarted();
			row.render(100);
			advance(1_000);
			const renders = harness.requestRenders();
			animate([row], 1, 100, (lines) => assert.match(plain(lines), /└ Running · 1s$/mu));
			assert.ok(harness.requestRenders() > renders, "a quiet tool still gets a redraw");
			row.updateResult({ ...text("partial output"), isError: false } as never, true);
			advance(1_125);
			animate([row], 1, 100, (lines) => {
				assert.deepEqual(plain(lines).match(/└ Running.*$/gmu), ["└ Running · 2s"]);
			});
			harness.handlers.get("tool_execution_end")!({ toolCallId: id, toolName: name, isError: false });
			row.updateResult({ ...text("done"), isError: false } as never);
			advance(1_000);
			const done = plain(row.render(100));
			assert.match(done, /└ Done in 2\.125s/u);
			assert.doesNotMatch(done, /└ Running/u);
		}
	} finally {
		shutdown(harness);
	}
});

/**
 * A subagent is a session of its own inside Pi's process. Pi gives it this module from
 * its extension cache, so the factory and its handlers run again while the reader's
 * session, which owns the terminal, is still going.
 */
test("a subagent's session leaves the reader's running rows alone", async () => {
	const harness = await loadExtension({ style: "compact", mode: "silent" }, { tui: true, idle: false });
	const start = (owner: typeof harness, name: string) => {
		const id = `subagent-${++sequence}`;
		announce(owner, id, name);
		const row = makeRow(name, id, {}, owner.definitions.get(name));
		row.setArgsComplete();
		owner.handlers.get("tool_execution_start")!({ toolCallId: id, toolName: name, args: {} });
		row.markExecutionStarted();
		return row;
	};
	try {
		assert.equal(isSilent(), true);
		await harness.commands.get("silent")!.handler("off", {});
		const before = start(harness, "codemode");
		advance(1_000);
		animate([before], 1, 100, (lines) => assert.match(plain(lines), /└ Running · 1s$/mu));

		const child = await loadExtension({ style: "compact", mode: "silent" }, { idle: true, subagent: true });
		child.handlers.get("agent_start")!({});
		const nested = start(child, "read");
		advance(1_000);
		animate([before, nested], 1, 100, (lines) => assert.deepEqual(plain(lines).match(/└ Running.*$/gmu), ["└ Running · 2s", "└ Running · 1s"]));
		child.handlers.get("agent_end")!({});
		child.handlers.get("agent_settled")?.({});
		assert.doesNotMatch(plain(nested.render(100)), /Running/u, "the subagent's own run is over");

		// Called after the subagent finished, in the run that was going on all along.
		const after = start(harness, "codemode");
		// codemode reports its nested calls before it has any.
		after.updateResult({ content: [], details: { calls: [] }, isError: false } as never, true);
		shutdown(child);
		advance(3_000);
		const renders = harness.requestRenders();
		animate([before, after], 1, 100, (lines) => assert.deepEqual(plain(lines).match(/└ Running.*$/gmu), ["└ Running · 5s", "└ Running · 3s"]));
		assert.ok(harness.requestRenders() > renders, "the terminal is still asked for frames");
		await harness.commands.get("silent")!.handler("on", {});
		assert.equal(isSilent(), true, "silent mode still answers to the reader");
	} finally {
		await harness.commands.get("silent")!.handler("off", {});
		shutdown(harness);
	}
});

// Claude Code draws no time on a row; its groups show time, tested below.
test("a long-streamed call is timed from when it runs", async () => {
	const harness = await loadExtension({ style: "compact", auto_compact: { write: true } }, { tui: true, idle: false });
	const id = `write-${++sequence}`;
	announce(harness, id, "write");
	const row = makeRow("write", id, {}, harness.definitions.get("write"));
	// The model spends five seconds writing the file's content.
	for (let chunk = 1; chunk <= 5; chunk++) {
		row.updateArgs({ path: "src/big.ts", content: "x\n".repeat(chunk * 100) });
		advance(1_000);
		animate([row], 1, 100, () => {});
	}
	row.setArgsComplete();
	harness.handlers.get("tool_execution_start")!({ toolCallId: id, toolName: "write", args: {} });
	row.markExecutionStarted();
	advance(120);
	harness.handlers.get("tool_execution_end")!({ toolCallId: id, isError: false });
	row.updateResult({ ...text("Wrote 500 lines"), isError: false } as never, false);
	const drawn = plain(row.render(100));
	assert.match(drawn, /Done in 0\.120s/u);
	assert.doesNotMatch(drawn, /5\.\d{3}s/u);
	shutdown(harness);
});

test("a call that never ran has no time to show", async () => {
	for (const [name, outcome] of Object.entries(CASES)) {
		const harness = await loadExtension({ style: "compact" }, { tui: true, idle: false });
		const id = `aborted-${++sequence}`;
		announce(harness, id, name);
		const row = makeRow(name, id, {}, harness.definitions.get(name));
		row.updateArgs(outcome.args);
		advance(3_000);
		// Pi fails every call still streaming when the turn is aborted.
		row.updateResult({ content: [{ type: "text", text: "Operation aborted" }], isError: true } as never);
		const drawn = plain(row.render(100));
		// Where the output is previewed it says why; otherwise the status line does.
		assert.match(drawn, /└ Failed( · Operation aborted)?$/mu, name);
		assert.match(drawn, /Operation aborted/u, name);
		assert.doesNotMatch(drawn, / in \d/u, name);
		shutdown(harness);
	}
});

test("a custom tool is timed from when it runs", async () => {
	const harness = await loadExtension({ style: "compact" }, { tui: true, idle: false });
	const id = `custom-${++sequence}`;
	announce(harness, id, "web_search");
	const row = makeRow("web_search", id, {}, undefined);
	row.updateArgs({ query: "pi" });
	advance(4_000);
	row.setArgsComplete();
	harness.handlers.get("tool_execution_start")!({ toolCallId: id, toolName: "web_search", args: {} });
	row.markExecutionStarted();
	advance(345);
	harness.handlers.get("tool_execution_end")!({ toolCallId: id, isError: false });
	row.updateResult({ ...text("one\ntwo"), isError: false } as never, false);
	assert.match(plain(row.render(100)), /Done in 0\.345s \(2 lines\)/u);
	shutdown(harness);
});

test("parallel calls are each timed from their own start", async () => {
	const harness = await loadExtension({ style: "compact" }, { tui: true, idle: false });
	const rows = ["read", "grep"].map((name) => {
		const id = `parallel-${++sequence}`;
		announce(harness, id, name);
		const row = makeRow(name, id, CASES[name]!.args, harness.definitions.get(name));
		row.setArgsComplete();
		return { id, row, name };
	});
	const start = ({ id, row, name }: (typeof rows)[number]) => {
		harness.handlers.get("tool_execution_start")!({ toolCallId: id, toolName: name, args: {} });
		row.markExecutionStarted();
	};
	const end = ({ id, row, name }: (typeof rows)[number]) => {
		harness.handlers.get("tool_execution_end")!({ toolCallId: id, isError: false });
		row.updateResult({ ...CASES[name]!.success, isError: false } as never, false);
	};
	start(rows[0]!);
	advance(1_000);
	start(rows[1]!);
	advance(500);
	end(rows[0]!);
	advance(250);
	end(rows[1]!);
	assert.match(plain(rows[0]!.row.render(100)), /Done in 1\.500s/u);
	assert.match(plain(rows[1]!.row.render(100)), /Done in 0\.750s/u);
	shutdown(harness);
});

test("a Claude group counts the time its running call has run, not how long it was written", async () => {
	const harness = await loadExtension({ style: "claude" }, { tui: true, idle: false });
	const id = `group-${++sequence}`;
	announce(harness, id, "grep");
	const row = makeRow("grep", id, {}, harness.definitions.get("grep"));
	harness.chat.children = [row];
	row.updateArgs({ pattern: "TODO", path: "src" });
	advance(3_000);
	row.setArgsComplete();
	harness.handlers.get("tool_execution_start")!({ toolCallId: id, toolName: "grep", args: {} });
	row.markExecutionStarted();
	const tick = () => {
		elapse(INDICATOR_INTERVAL_MS);
		timerClock.tick(INDICATOR_INTERVAL_MS);
		return plain(harness.chat.render(100));
	};
	assert.doesNotMatch(tick(), /·/u, "under two seconds of running shows no time");
	advance(2_100);
	assert.match(tick(), /Searching for 1 pattern · 2\.100s…/u);
	shutdown(harness);
});

/**
 * A codemode script runs tools through `ctx.executeTool()`. Pi marks those calls with
 * `parentToolCallId`; they never get a row, so no execution timing is kept for them.
 * Their outcome counts live separately; the calling tool is timed as any other.
 */
test("calls another tool makes leave no execution timings behind", async () => {
	const harness = await loadExtension({ style: "compact" }, { tui: true, idle: false });
	const timings = (globalThis as Record<symbol, Map<string, unknown>>)[Symbol.for("pi.compact-tools.execution-timings")]!;
	const parent = `codemode-${++sequence}`;
	const nested = `${parent}/1`;
	announce(harness, parent, "codemode");
	harness.handlers.get("tool_execution_start")!({ toolCallId: parent, toolName: "codemode", args: {} });
	harness.handlers.get("tool_execution_start")!({ toolCallId: nested, toolName: "ls", args: { path: "." }, parentToolCallId: parent });
	// Execution belongs to the host; this UI extension observes only its events.
	harness.handlers.get("tool_execution_end")!({ toolCallId: nested, toolName: "ls", isError: false, parentToolCallId: parent });
	harness.handlers.get("tool_execution_end")!({ toolCallId: parent, toolName: "codemode", isError: false });
	assert.equal(timings.has(nested), false, "the nested call left no timing behind");
	assert.equal(timings.has(parent), true, "the calling tool is timed");
	shutdown(harness);
});

test.after(restoreClocks);

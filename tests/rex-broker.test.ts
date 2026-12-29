import { afterEach, expect, test } from "bun:test"
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const REPO = dirname(dirname(fileURLToPath(import.meta.url)))
const BROKER = join(REPO, "bin", "rex-broker")
const PYTHON = "/opt/homebrew/bin/python3"

const SID = "session:11111111-1111-4111-8111-111111111111"
const W1 = "window:22222222-2222-4222-8222-222222222222"
const W2 = "window:33333333-3333-4333-8333-333333333333"
const B1 = "block:44444444-4444-4444-8444-444444444444"
const B2 = "block:55555555-5555-4555-8555-555555555555"
const B3 = "block:66666666-6666-4666-8666-666666666666"
const OTHER_SID = "session:99999999-9999-4999-8999-999999999999"
const FOREIGN_W = "window:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const FOREIGN_B = "block:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"

const SERVER = "unix:///tmp/fake-rex/server.sock"
const PREFIX = ["-S", SERVER, "--color", "never"]
const LOOKUP = [...PREFIX, "api", "call", "-s", B1, "session.view"]

const ALLOWED = [
	"rex session inspect [--json]",
	"rex window ls [--json]",
	"rex block ls [--json]",
	"rex session rename LABEL",
	"rex window rename [WINDOW] LABEL",
	"rex block rename [BLOCK] LABEL",
	"rex window move [WINDOW] (--before W | --after W | --index N)",
	"rex block move [BLOCK] (left|right|above|below) ANCHOR [--ratio PCT]",
	"rex block swap BLOCK OTHER",
	"rex --help",
]

const FAKE_REX = `#!${PYTHON}
import json, os, sys, time

argv = sys.argv[1:]
with open(os.environ["FAKE_REX_LOG"], "a") as f:
    f.write(json.dumps(argv) + "\\n")

if os.environ.get("REX_AUTOSTART") != "0":
    sys.stderr.write("fake rex: autostart is enabled\\n")
    sys.exit(98)

i = 0
while i < len(argv):
    a = argv[i]
    if a in ("-S", "--server", "--color", "--timeout", "-C", "--client"):
        i += 2
    elif a.startswith("-"):
        i += 1
    else:
        break
cmd = argv[i:]

def label_for(cmd):
    return cmd[-1] if cmd else ""

if cmd == ["api", "call", "-s", ${JSON.stringify(B1)}, "session.view"]:
    mode = os.environ.get("FAKE_REX_VIEW_MODE", "")
    if mode == "slow":
        time.sleep(30)
    if mode == "malformed":
        sys.stdout.write('{"broken":')
    else:
        path = os.environ.get("FAKE_REX_VIEW_FILE") or os.path.join(os.environ["FAKE_REX_FIXTURE_DIR"], "session.json")
        with open(path) as f:
            sys.stdout.write(f.read())
    sys.exit(0)
if cmd[:2] in (["session", "rename"], ["window", "rename"], ["block", "rename"]):
    label = label_for(cmd)
    if label == "OUTERR":
        sys.stdout.buffer.write(b"\\xffout\\n")
        sys.stdout.buffer.flush()
        sys.stderr.write("err\\n")
        sys.exit(7)
    if label == "HANG":
        pidfile = os.environ.get("FAKE_REX_PIDFILE")
        if pidfile:
            with open(pidfile, "w") as f:
                f.write(str(os.getpid()))
        time.sleep(60)
        sys.exit(0)
    sys.exit(0)
if cmd[:2] in (["window", "move"], ["block", "move"], ["block", "swap"]):
    sys.exit(0)
sys.stderr.write("fake rex: unexpected command " + json.dumps(cmd) + "\\n")
sys.exit(99)
`

type ViewBlock = { block_id: string; label: string; creator_name?: string; [key: string]: unknown }
type ViewLayer = { layer_id: string; kind: string; layout: unknown; blocks: ViewBlock[]; [key: string]: unknown }
type ViewWindow = { window_id: string; label: string; layers: ViewLayer[]; [key: string]: unknown }
type View = {
	session_id: string
	label: string
	revision: number
	active_window_id: string
	windows: ViewWindow[]
	[key: string]: unknown
}

const BASE_VIEW: View = {
	session_id: SID,
	label: "work",
	revision: 7,
	active_window_id: W1,
	windows: [
		{
			window_id: W1,
			label: "editor",
			layers: [
				{
					layer_id: "layer:11111111-1111-4111-8111-111111111111",
					kind: "tiled",
					layout: {
						split: {
							direction: "horizontal",
							ratio: 0.5,
							before: { block_id: B1 },
							after: { block_id: B2 },
						},
					},
					blocks: [
						{ block_id: B1, label: "shell", creator_name: "com.superlogical.terminal" },
						{ block_id: B2, label: "logs", creator_name: "com.superlogical.terminal" },
					],
				},
			],
		},
		{
			window_id: W2,
			label: "monitor",
			layers: [
				{
					layer_id: "layer:22222222-2222-4222-8222-222222222222",
					kind: "tiled",
					layout: { block_id: B3 },
					blocks: [{ block_id: B3, label: "watch", creator_name: "com.superlogical.terminal" }],
				},
			],
		},
	],
}

function viewJson(mutator?: (view: View) => void): string {
	const view = JSON.parse(JSON.stringify(BASE_VIEW)) as View
	if (mutator) mutator(view)
	return JSON.stringify(view, null, 2)
}

const SESSION_FIXTURE = viewJson()

type Prepared = {
	dir: string
	sock: string
	log: string
	pidfile: string
	fakeRex: string
	server: string
}

type BrokerProcess = {
	kill: () => void
	exited: Promise<number>
	pid: number
	exitCode: number | null
}

type Live = Prepared & { proc: BrokerProcess }

const active: Live[] = []

afterEach(async () => {
	while (active.length > 0) {
		const env = active.pop()!
		try {
			env.proc.kill()
		} catch {}
		await Promise.race([env.proc.exited, Bun.sleep(1000)])
		await rm(env.dir, { recursive: true, force: true })
	}
})

async function prepareDir(): Promise<Prepared> {
	const dir = await mkdtemp(join(tmpdir(), "rex-broker-"))
	const sock = join(dir, "b.sock")
	const log = join(dir, "rex.log")
	const pidfile = join(dir, "rex.pid")
	const fakeRex = join(dir, "fake-rex")
	await writeFile(log, "")
	await writeFile(join(dir, "session.json"), SESSION_FIXTURE)
	await writeFile(fakeRex, FAKE_REX)
	await chmod(fakeRex, 0o755)
	return { dir, sock, log, pidfile, fakeRex, server: SERVER }
}

type StartOptions = {
	env?: Record<string, string>
	broker?: string
	cwd?: string
}

async function spawnBroker(prepared: Prepared, options: StartOptions = {}): Promise<Live> {
	const proc = Bun.spawn(
		[
			PYTHON,
			options.broker ?? BROKER,
			"serve",
			"--socket",
			prepared.sock,
			"--block",
			B1,
			"--server",
			prepared.server,
			"--rex",
			prepared.fakeRex,
			"--parent-pid",
			String(process.pid),
		],
		{
			env: {
				...process.env,
				REX_AUTOSTART: "1",
				FAKE_REX_LOG: prepared.log,
				FAKE_REX_FIXTURE_DIR: prepared.dir,
				FAKE_REX_PIDFILE: prepared.pidfile,
				...(options.env ?? {}),
			},
			...(options.cwd ? { cwd: options.cwd } : {}),
			stdout: "ignore",
			stderr: "pipe",
		},
	)
	const live: Live = {
		...prepared,
		proc: {
			kill: () => proc.kill(),
			exited: proc.exited,
			pid: proc.pid,
			exitCode: proc.exitCode,
		},
	}
	active.push(live)
	// Real-time polling: the broker is a separate OS process creating a socket file.
	for (let i = 0; i < 200; i++) {
		if (existsSync(prepared.sock)) return live
		if (proc.exitCode !== null) break
		await Bun.sleep(10)
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text()
	throw new Error(`broker did not start: ${stderr}`)
}

async function startBroker(options: StartOptions = {}): Promise<Live> {
	return spawnBroker(await prepareDir(), options)
}

async function startBrokerWithView(
	view: string,
	options: Omit<StartOptions, "env"> = {},
): Promise<Live> {
	const prepared = await prepareDir()
	const viewFile = join(prepared.dir, "custom-view.json")
	await writeFile(viewFile, view)
	return spawnBroker(prepared, { ...options, env: { FAKE_REX_VIEW_FILE: viewFile } })
}

async function readInvocations(env: Prepared): Promise<string[][]> {
	const text = await readFile(env.log, "utf8")
	return text
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as string[])
}

async function clearLog(env: Prepared): Promise<void> {
	await writeFile(env.log, "")
}

function cleanEnv(overrides: Record<string, string | undefined> = {}): Record<string, string> {
	const env: Record<string, string> = {}
	for (const [key, value] of Object.entries(process.env)) {
		if (typeof value === "string") env[key] = value
	}
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) delete env[key]
		else env[key] = value
	}
	return env
}

function extractBashFunction(script: string, name: string): string {
	const lines = script.split("\n")
	const start = lines.findIndex((line) => line.startsWith(`${name}() {`))
	if (start < 0) throw new Error(`missing bash function ${name}`)
	const first = lines[start]
	if (!first) throw new Error(`missing bash function ${name}`)
	if (first.endsWith("}")) return first
	const end = lines.indexOf("}", start)
	if (end < 0) throw new Error(`unterminated bash function ${name}`)
	return lines.slice(start, end + 1).join("\n")
}

async function runClientExecutable(
	executable: string,
	args: string[],
	env: Record<string, string>,
): Promise<{ code: number; stdout: Uint8Array; stderrBytes: Uint8Array; stdoutText: string; stderrText: string }> {
	const proc = Bun.spawn([PYTHON, executable, ...args], {
		env,
		stdout: "pipe",
		stderr: "pipe",
	})
	const [outBuf, errBuf, code] = await Promise.all([
		new Response(proc.stdout as ReadableStream).arrayBuffer(),
		new Response(proc.stderr as ReadableStream).arrayBuffer(),
		proc.exited,
	])
	const stdout = new Uint8Array(outBuf)
	const stderrBytes = new Uint8Array(errBuf)
	const decoder = new TextDecoder()
	return {
		code,
		stdout,
		stderrBytes,
		stdoutText: decoder.decode(stdout),
		stderrText: decoder.decode(stderrBytes),
	}
}

async function client(
	env: Prepared,
	args: string[],
	options: { sock?: string | null } = {},
): Promise<{ code: number; stdout: string; stderr: string; stdoutBytes: Uint8Array; stderrBytes: Uint8Array }> {
	const sockValue = options.sock === undefined ? env.sock : options.sock === null ? undefined : options.sock
	const result = await runClientExecutable(BROKER, ["client", ...args], cleanEnv({ OMP_REX_BROKER_SOCK: sockValue }))
	return {
		code: result.code,
		stdout: result.stdoutText,
		stderr: result.stderrText,
		stdoutBytes: result.stdout,
		stderrBytes: result.stderrBytes,
	}
}

function rawRequest(
	sockPath: string,
	payload: string | Uint8Array,
): Promise<{ code: number; stdout: string; stderr: string }> {
	const { promise, resolve, reject } = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>()
	const sock = net.createConnection(sockPath)
	const chunks: Buffer[] = []
	let done = false
	sock.on("connect", () => sock.write(payload))
	sock.on("data", (chunk) => {
		chunks.push(chunk)
		const all = Buffer.concat(chunks)
		const index = all.indexOf(10)
		if (index >= 0 && !done) {
			done = true
			const line = all.subarray(0, index).toString("utf8")
			sock.end()
			try {
				resolve(JSON.parse(line))
			} catch (err) {
				reject(err)
			}
		}
	})
	sock.on("error", (err) => {
		if (!done) {
			done = true
			reject(err)
		}
	})
	sock.on("close", () => {
		if (!done) {
			done = true
			reject(new Error("connection closed without a response"))
		}
	})
	return promise
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

test("allowed commands produce exact real-rex argv with fixed prefix and resolved IDs", async () => {
	const env = await startBroker()
	const cases: { args: string[]; action?: string[] }[] = [
		{ args: ["session", "inspect", "--json"] },
		{ args: ["session", "inspect"] },
		{ args: ["window", "ls", "--json"] },
		{ args: ["window", "ls"] },
		{ args: ["block", "ls", "--json"] },
		{ args: ["block", "ls"] },
		{ args: ["session", "rename", "new label"], action: ["session", "rename", SID, "new label"] },
		{ args: ["window", "rename", "Main"], action: ["window", "rename", W1, "Main"] },
		{ args: ["window", "rename", "monitor", "Secondary"], action: ["window", "rename", W2, "Secondary"] },
		{ args: ["window", "rename", W2, "ById"], action: ["window", "rename", W2, "ById"] },
		{ args: ["block", "rename", "Shell"], action: ["block", "rename", B1, "Shell"] },
		{ args: ["block", "rename", "logs", "Logs"], action: ["block", "rename", B2, "Logs"] },
		{ args: ["block", "rename", B2, "ById"], action: ["block", "rename", B2, "ById"] },
		{ args: ["window", "move", "--before", "monitor"], action: ["window", "move", W1, "--before", W2] },
		{ args: ["window", "move", "monitor", "--after", "editor"], action: ["window", "move", W2, "--after", W1] },
		{ args: ["window", "move", "--index", "2"], action: ["window", "move", W1, "--index", "2"] },
		{ args: ["window", "move", "--before=monitor"], action: ["window", "move", W1, "--before", W2] },
		{
			args: ["block", "move", "left", "logs", "--ratio", "30"],
			action: ["block", "move", B1, "left", B2, "--ratio", "30"],
		},
		{
			args: ["block", "move", "shell", "above", "watch"],
			action: ["block", "move", B1, "above", B3],
		},
		{
			args: ["block", "move", "right", "logs", "--ratio=75"],
			action: ["block", "move", B1, "right", B2, "--ratio", "75"],
		},
		{ args: ["block", "swap", "shell", "logs"], action: ["block", "swap", B1, B2] },
		{ args: ["block", "swap", B2, B3], action: ["block", "swap", B2, B3] },
	]

	for (const testCase of cases) {
		await clearLog(env)
		const result = await client(env, testCase.args)
		expect(result.code, `args ${JSON.stringify(testCase.args)} stderr ${result.stderr}`).toBe(0)
		const invocations = await readInvocations(env)
		const expected = testCase.action ? [LOOKUP, [...PREFIX, ...testCase.action]] : [LOOKUP]
		expect(invocations, `args ${JSON.stringify(testCase.args)}`).toEqual(expected)
	}
})

test("disallowed commands, flags, and malformed arguments are refused without running rex", async () => {
	const env = await startBroker()
	await clearLog(env)
	const refused: string[][] = [
		["run", "echo", "hi"],
		["split", "--split=right"],
		["new", "name"],
		["send", "text"],
		["send-key", "Return"],
		["capture"],
		["do", "session.select"],
		["api", "call"],
		["kill", SID],
		["open", "https://example.com"],
		["cp", "a", "b"],
		["forward"],
		["config", "edit"],
		["server", "status"],
		["hosts"],
		["frobnicate"],
		[],
		["--help", "extra"],
		["__internal"],
		["__internal", "skill", "extra"],
		["__internal", "other"],
		["window", "move", "--to", "ops"],
		["window", "move", "editor", "--to", "ops"],
		["window", "move", "--focus", "editor"],
		["block", "ls", "-s", "x"],
		["block", "ls", "-S", "x"],
		["block", "ls", "-C", "x"],
		["block", "ls", "--server", "x"],
		["block", "ls", "--session", "x"],
		["block", "ls", "--client", "x"],
		["block", "ls", "--server=x"],
		["--server=x", "block", "ls"],
		["block", "ls", "-v"],
		["block", "ls", "--color", "never"],
		["block", "ls", "--timeout", "5s"],
		["block", "ls", "-q"],
		["window", "ls", "--all"],
		["window", "ls", "--bogus"],
		["block", "ls", "-A"],
		["window", "move", "--index", "0"],
		["window", "move", "--index", "-1"],
		["window", "move", "--index", "1", "--after", "monitor"],
		["window", "move"],
		["block", "move", "shell", "sideways", "logs"],
		["block", "move", "shell", "left", "logs", "--ratio", "0"],
		["block", "move", "shell", "left", "logs", "--ratio", "100"],
		["block", "move", "shell", "left", "logs", "--ratio", "x"],
		["block", "move", "left"],
		["block", "swap", "shell"],
		["block", "rename", "shell", "--to"],
		["block", "rename", "shell", "bad\nlabel"],
		["block", "rename", "shell", "bad\tlabel"],
		["window", "rename"],
		["session", "rename"],
		["session", "inspect", "--json", "extra"],
		["block", "inspect", B1],
	]
	for (const args of refused) {
		const result = await client(env, args)
		expect(result.code, `expected refusal for ${JSON.stringify(args)}`).toBe(2)
		expect(result.stderr, `expected allowed list for ${JSON.stringify(args)}`).toContain("allowed commands")
		expect(result.stderr.split("\n").filter((l) => l.length > 0)).toHaveLength(1)
	}
	expect(await readInvocations(env)).toEqual([])
})

test("targets outside the launch session are refused and no mutation runs", async () => {
	const env = await startBroker()
	await clearLog(env)
	for (const args of [
		["block", "rename", FOREIGN_B, "x"],
		["block", "rename", "ghost", "x"],
		["window", "move", FOREIGN_W, "--index", "1"],
		["block", "swap", "shell", FOREIGN_B],
		["window", "rename", "33333333", "x"],
		["block", "rename", "block:55555555", "x"],
		["block", "swap", "shell", "66666666"],
	]) {
		const result = await client(env, args)
		expect(result.code).toBe(2)
		expect(result.stderr).toContain("this session")
	}
	const invocations = await readInvocations(env)
	expect(invocations.length).toBeGreaterThan(0)
	for (const invocation of invocations) expect(invocation).toEqual(LOOKUP)
})

test("an exact unique label wins over a window ID sharing its prefix", async () => {
	const env = await startBrokerWithView(
		viewJson((view) => {
			const first = view.windows[0]
			if (!first) throw new Error("missing window")
			first.label = "3"
		}),
	)
	await clearLog(env)
	const result = await client(env, ["window", "rename", "3", "x"])
	expect(result.code, result.stderr).toBe(0)
	expect(await readInvocations(env)).toEqual([LOOKUP, [...PREFIX, "window", "rename", W1, "x"]])
})

test("client request fields cannot override fixed broker configuration", async () => {
	const env = await startBroker()
	await clearLog(env)
	const response = await rawRequest(
		env.sock,
		JSON.stringify({
			argv: ["block", "rename", "logs", "x"],
			block: FOREIGN_B,
			server: "unix:///evil/server.sock",
			rex: "/bin/true",
			socket: "/tmp/evil.sock",
		}) + "\n",
	)
	expect(response.code).toBe(0)
	expect(await readInvocations(env)).toEqual([LOOKUP, [...PREFIX, "block", "rename", B2, "x"]])

	await clearLog(env)
	const refused = await client(env, ["-S", "unix:///evil/server.sock", "block", "rename", "logs", "y"])
	expect(refused.code).toBe(2)
	expect(await readInvocations(env)).toEqual([])
})

test("labels are validated and passed as single argv elements without a shell", async () => {
	const env = await startBroker()
	await clearLog(env)
	const weird = "name with spaces; $(touch pwned) `id`"
	const result = await client(env, ["block", "rename", "logs", weird])
	expect(result.code).toBe(0)
	expect(await readInvocations(env)).toEqual([LOOKUP, [...PREFIX, "block", "rename", B2, weird]])
	expect(existsSync(join(env.dir, "pwned"))).toBe(false)
	expect(existsSync(join(REPO, "pwned"))).toBe(false)

	await clearLog(env)
	for (const args of [
		["block", "rename", "", "x"],
		["window", "rename", "", "x"],
		["block", "rename", "logs", "--to"],
		["block", "rename", "logs", "line\nbreak"],
		["block", "rename", "logs", "tab\tchar"],
		["block", "rename", "logs", "bell\u0007"],
		["block", "rename", "logs", "x".repeat(121)],
	]) {
		const refused = await client(env, args)
		expect(refused.code).toBe(2)
	}
	const overLong = await rawRequest(
		env.sock,
		JSON.stringify({ argv: ["block", "ls"], pad: "x".repeat(5000) }) + "\n",
	)
	expect(overLong.code).toBe(2)
	expect(overLong.stderr).toContain("allowed commands")
	const tooManyArgs = await rawRequest(
		env.sock,
		JSON.stringify({ argv: ["block", "ls", ...Array.from({ length: 64 }, () => "x")] }) + "\n",
	)
	expect(tooManyArgs.code).toBe(2)
	expect(await readInvocations(env)).toEqual([])
})

test("rex --help is answered locally with exactly the allowed commands and no rex call", async () => {
	const env = await startBroker()
	await clearLog(env)
	const result = await client(env, ["--help"])
	expect(result.code).toBe(0)
	const listed = result.stdout
		.split("\n")
		.filter((line) => line.startsWith("  rex "))
		.map((line) => line.trim())
	expect(listed).toEqual(ALLOWED)
	expect(await readInvocations(env)).toEqual([])
})

test("the command Rex's own skill runs prints the sandbox guide and calls no rex", async () => {
	const env = await startBroker()
	await clearLog(env)
	const result = await client(env, ["__internal", "skill"])
	expect(result.code, result.stderr).toBe(0)
	for (const command of ALLOWED) expect(result.stdout).toContain(`- \`${command}\`\n`)
	expect(result.stdout).toContain("Never overwrite a name the user chose")
	expect(await readInvocations(env)).toEqual([])
})

test("listing JSON is filtered to the launch session", async () => {
	const env = await startBroker()
	const windows = await client(env, ["window", "ls", "--json"])
	expect(windows.code).toBe(0)
	const parsedWindows = JSON.parse(windows.stdout) as { windows: { window_id: string; session_id: string }[] }
	expect(parsedWindows.windows.map((w) => w.window_id)).toEqual([W1, W2])
	expect(parsedWindows.windows.every((w) => w.session_id === SID)).toBe(true)

	const blocks = await client(env, ["block", "ls", "--json"])
	expect(blocks.code).toBe(0)
	const parsedBlocks = JSON.parse(blocks.stdout) as { blocks: { block_id: string; session_id: string }[] }
	expect(parsedBlocks.blocks.map((b) => b.block_id)).toEqual([B1, B2, B3])
	expect(parsedBlocks.blocks.every((b) => b.session_id === SID)).toBe(true)
})

test("malformed session.view is refused without running a mutation", async () => {
	const env = await startBroker({ env: { FAKE_REX_VIEW_MODE: "malformed" } })
	const result = await client(env, ["session", "rename", "x"])
	expect(result.code).toBe(1)
	expect(await readInvocations(env)).toEqual([LOOKUP])
})

test("a session.view without the launch block is refused as not found", async () => {
	const env = await startBrokerWithView(
		viewJson((view) => {
			const window = view.windows[0]
			if (!window) throw new Error("missing window")
			const layer = window.layers[0]
			if (!layer) throw new Error("missing layer")
			layer.blocks = layer.blocks.filter((block) => block.block_id !== B1)
			layer.layout = { block_id: B2 }
		}),
	)
	const result = await client(env, ["block", "rename", "logs", "x"])
	expect(result.code).toBe(2)
	expect(result.stderr).toContain("not found")
	expect(await readInvocations(env)).toEqual([LOOKUP])
})

test("duplicate window labels in the view are refused as ambiguous", async () => {
	const env = await startBrokerWithView(
		viewJson((view) => {
			const second = view.windows[1]
			const first = view.windows[0]
			if (!second || !first) throw new Error("missing window")
			second.label = first.label
		}),
	)
	const result = await client(env, ["window", "rename", "editor", "x"])
	expect(result.code).toBe(2)
	expect(result.stderr).toContain("ambiguous")
	expect(await readInvocations(env)).toEqual([LOOKUP])
})

test("an unknown extra field in session.view is accepted and ignored", async () => {
	const env = await startBrokerWithView(
		viewJson((view) => {
			view.future_top_level = { anything: true }
			const window = view.windows[0]
			if (!window) throw new Error("missing window")
			window.future_window = "ignored"
			const layer = window.layers[0]
			if (!layer) throw new Error("missing layer")
			layer.layout = { ignored: true }
			layer.future_layer = [1, 2, 3]
			const block = layer.blocks[0]
			if (!block) throw new Error("missing block")
			block.future_block = null
		}),
	)
	const result = await client(env, ["block", "ls", "--json"])
	expect(result.code).toBe(0)
	const parsed = JSON.parse(result.stdout) as { blocks: { block_id: string }[] }
	expect(parsed.blocks.map((b) => b.block_id)).toEqual([B1, B2, B3])
	expect(await readInvocations(env)).toEqual([LOOKUP])
})

test("a lone surrogate argv is refused and the broker keeps serving", async () => {
	const env = await startBroker()
	const lone = await rawRequest(env.sock, '{"argv":["\\ud800"]}\n')
	expect(lone.code).toBe(2)
	expect(lone.stderr).toContain("allowed commands")
	const after = await client(env, ["block", "ls", "--json"])
	expect(after.code).toBe(0)
	expect(await readInvocations(env)).toEqual([LOOKUP])
})

test("planted modules beside a copy of the broker are never imported", async () => {
	const prepared = await prepareDir()
	const brokerDir = join(prepared.dir, "broker-dir")
	const brokerCopy = join(brokerDir, "rex-broker-copy")
	const marker = join(prepared.dir, "imported")
	await mkdir(brokerDir)
	await copyFile(BROKER, brokerCopy)
	const plant = (name: string) =>
		[
			"import os",
			'with open(os.environ["BROKER_IMPORT_MARKER"], "a") as f:',
			`    f.write(${JSON.stringify(name)} + "\\n")`,
			"raise SystemExit(91)",
			"",
		].join("\n")
	await writeFile(join(brokerDir, "json.py"), plant("json"))
	await writeFile(join(brokerDir, "traceback.py"), plant("traceback"))
	const env = await spawnBroker(prepared, {
		broker: brokerCopy,
		cwd: brokerDir,
		env: { BROKER_IMPORT_MARKER: marker },
	})
	const result = await client(env, ["block", "ls", "--json"])
	expect(result.code, result.stderr).toBe(0)
	expect(existsSync(marker)).toBe(false)
})

test("slow session.view times out near the rex timeout and never runs a mutation", async () => {
	const env = await startBroker({ env: { FAKE_REX_VIEW_MODE: "slow" } })
	const started = Date.now()
	const result = await client(env, ["session", "rename", "x"])
	const elapsed = Date.now() - started
	expect(result.code).not.toBe(0)
	expect(elapsed).toBeGreaterThanOrEqual(4000)
	expect(elapsed).toBeLessThan(10000)
	expect(await readInvocations(env)).toEqual([LOOKUP])
}, 20000)

test("labels Rex leaves out and null lists do not break the session view", async () => {
	const view = viewJson((v) => {
		const raw = v as unknown as Record<string, unknown>
		delete raw.label
		const first = v.windows[0] as unknown as Record<string, unknown>
		delete first.label
		const block = v.windows[0]!.layers[0]!.blocks[0] as unknown as Record<string, unknown>
		delete block.label
		v.windows[0]!.layers.push({ layer_id: "layer:x", kind: "floating", layout: null, blocks: null as never })
		v.windows[1]!.layers = null as never
	})
	const env = await startBrokerWithView(view)
	const renamed = await client(env, ["window", "rename", "Main"])
	expect(renamed.code, renamed.stderr).toBe(0)
	expect(await readInvocations(env)).toEqual([LOOKUP, [...PREFIX, "window", "rename", W1, "Main"]])
	const listed = await client(env, ["window", "ls", "--json"])
	expect(listed.code, listed.stderr).toBe(0)
	expect(listed.stdout).toContain(W2)
})

test("files the agent can edit cannot make a folder outside ~/.omp/wt writable", async () => {
	// Not under the temp folder: the wrapper refuses every worktree base there.
	const stage = await realpath(await mkdtemp(join(REPO, "tests", ".worktree-base-")))
	try {
		const repo = join(stage, "repo")
		const home = join(stage, "home")
		const work = join(home, "work")
		const tools = join(stage, "tools")
		const target = join(home, "Library", "LaunchAgents")
		const allowed = join(home, ".omp", "wt", "team")
		for (const dir of [join(repo, "bin"), join(work, ".omp"), tools, target, allowed, join(home, ".local", "lib", "omp")]) {
			await mkdir(dir, { recursive: true })
		}
		// Its own repo, so the wrapper does not take this checkout as the launch root.
		expect(await Bun.spawn(["git", "init", "-q", work], { stdout: "ignore", stderr: "ignore" }).exited).toBe(0)
		await copyFile(join(REPO, "bin", "omp-sandbox"), join(repo, "bin", "omp-sandbox"))
		await writeFile(join(repo, "bin", "dots-mode"), "#!/bin/sh\necho macos\n", { mode: 0o755 })
		await writeFile(join(repo, "bin", "agent-git-wiring"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
		await writeFile(join(home, ".local", "lib", "omp", "omp"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
		// macOS realpath has no -m, and without it the wrapper ignores the setting.
		await writeFile(
			join(tools, "realpath"),
			`#!${PYTHON}\nimport os, sys\nprint(os.path.realpath(sys.argv[-1]))\n`,
			{ mode: 0o755 },
		)
		await symlink(target, join(home, ".omp", "wt", "link"))
		const outside = join(stage, "owner.yml")
		await writeFile(outside, `worktree:\n  base: ${target}\n`)
		await symlink(join(work, "overlay.yml"), join(stage, "linked.yml"))
		await writeFile(join(work, "overlay.yml"), `worktree:\n  base: ${target}\n`)

		const run = async (base: string | null, args: string[] = []) => {
			await writeFile(join(work, ".omp", "config.yml"), base ? `worktree:\n  base: ${base}\n` : "")
			const proc = Bun.spawn(["bash", join(repo, "bin", "omp-sandbox"), ...args], {
				cwd: work,
				env: cleanEnv({
					HOME: home,
					PATH: `${tools}:${process.env.PATH}`,
					OMP_AGENT_CONFIG_DIR: join(stage, "agent-config"),
					OMP_SANDBOX_DOTS_RW: undefined,
					OMP_SANDBOX_PRINT: "1",
					OMP_SANDBOX_EXEC: undefined,
					// Set, so the wrapper does not read the real keys from the Keychain.
					NEURALWATT_API_KEY: "test",
					ANTHROPIC_OAUTH_TOKEN: "test",
					OMP_SANDBOX: undefined,
					OMP_NO_SANDBOX: undefined,
					OMP_WORKTREE_DIR: undefined,
					OMP_SANDBOX_RW: undefined,
					PI_CONFIG_FILES: undefined,
					OMP_PROFILE: undefined,
					PI_PROFILE: undefined,
					REX_BLOCK: undefined,
				}),
				stdout: "pipe",
				stderr: "pipe",
			})
			const [code, stdout, stderr] = await Promise.all([
				proc.exited,
				new Response(proc.stdout as ReadableStream).text(),
				new Response(proc.stderr as ReadableStream).text(),
			])
			expect(code, stderr).toBe(0)
			const roots = stdout
				.split("\n")
				.filter((line) => line.startsWith("(allow file-write"))
				.flatMap((line) => [...line.matchAll(/\(subpath "([^"]*)"\)/g)].map((match) => match[1]))
			return { roots, stderr }
		}

		for (const [base, args] of [
			[target, []],
			[join(home, ".omp", "wt", "link"), []],
			[join(home, ".omp", "wt", "..", "..", "Library", "LaunchAgents"), []],
			[null, ["--config", "overlay.yml"]],
			[null, ["--config", join(stage, "linked.yml")]],
		] as [string | null, string[]][]) {
			const refused = await run(base, args)
			expect(refused.stderr).toContain("may only choose a directory under ~/.omp/wt")
			expect(refused.roots).not.toContain(target)
			expect(refused.roots).toContain(join(home, ".omp", "wt"))
		}

		const inside = await run(allowed)
		expect(inside.stderr).not.toContain("refused")
		expect(inside.roots).toContain(allowed)
		expect((await run(null, ["--config", outside])).roots).toContain(target)

		await mkdir(join(work, "agent"), { recursive: true })
		await writeFile(join(work, "agent", "config.yml"), `worktree:\n  base: ${target}\n`)
		await mkdir(join(home, ".omp", "profiles"), { recursive: true })
		const profile = await run(null, ["--profile", "../../work"])
		expect(profile.stderr).toContain("ignoring profile name")
		expect(profile.roots).not.toContain(target)
	} finally {
		await rm(stage, { recursive: true, force: true })
	}
}, 120000)

test("devcontainer mode refuses rex and creates no broker socket", async () => {
	const stage = await mkdtemp(join(tmpdir(), "rex-devcontainer-"))
	try {
		const repo = join(stage, "repo")
		const home = join(stage, "home")
		const work = join(stage, "work")
		const tmp = join(stage, "tmp")
		const agentConfig = join(stage, "agent-config")
		const out = join(stage, "out")
		await mkdir(join(repo, "bin"), { recursive: true })
		await mkdir(join(home, ".local", "lib", "omp"), { recursive: true })
		await mkdir(work, { recursive: true })
		await mkdir(tmp, { recursive: true })
		await mkdir(out, { recursive: true })
		await copyFile(join(REPO, "bin", "omp-sandbox"), join(repo, "bin", "omp-sandbox"))
		await copyFile(BROKER, join(repo, "bin", "rex-broker"))
		await chmod(join(repo, "bin", "omp-sandbox"), 0o755)
		await writeFile(join(repo, "bin", "dots-mode"), "#!/bin/sh\necho devcontainer\n")
		await chmod(join(repo, "bin", "dots-mode"), 0o755)
		await writeFile(join(repo, "bin", "agent-git-wiring"), "#!/bin/sh\nexit 0\n")
		await chmod(join(repo, "bin", "agent-git-wiring"), 0o755)
		await writeFile(join(home, ".local", "lib", "omp", "omp"), "#!/bin/sh\nexit 0\n")
		await chmod(join(home, ".local", "lib", "omp", "omp"), 0o755)
		await writeFile(join(stage, "rex"), `#!${PYTHON}\nimport sys\nsys.exit(0)\n`)
		await chmod(join(stage, "rex"), 0o755)
		const check = join(stage, "check.sh")
		await writeFile(
			check,
			[
				"#!/bin/sh",
				'printf "%s\\n" "$(command -v rex 2>/dev/null || true)" > "$DEV_OUT/rex_path"',
				'printf "%s\\n" "${OMP_REX_BROKER_SOCK:-}" > "$DEV_OUT/sock"',
				"if command -v rex >/dev/null 2>&1; then",
				'  rex --help >"$DEV_OUT/stdout" 2>"$DEV_OUT/stderr"',
				'  printf "%s\\n" "$?" > "$DEV_OUT/code"',
				"fi",
				'if [ -n "${OMP_REX_BROKER_SOCK:-}" ] && [ -e "$OMP_REX_BROKER_SOCK" ]; then',
				'  printf "yes\\n" > "$DEV_OUT/sock_exists"',
				"else",
				'  printf "no\\n" > "$DEV_OUT/sock_exists"',
				"fi",
				'if find "${TMPDIR:-/tmp}" -type s 2>/dev/null | grep -q .; then',
				'  printf "yes\\n" > "$DEV_OUT/socket_found"',
				"else",
				'  printf "no\\n" > "$DEV_OUT/socket_found"',
				"fi",
				"",
			].join("\n"),
		)
		await chmod(check, 0o755)
		const wrapper = join(repo, "bin", "omp-sandbox")
		const proc = Bun.spawn(["bash", wrapper], {
			cwd: work,
			env: cleanEnv({
				HOME: home,
				TMPDIR: tmp,
				DEV_OUT: out,
				OMP_AGENT_CONFIG_DIR: agentConfig,
				OMP_SANDBOX_NO_LANDLOCK: "1",
				OMP_SANDBOX_EXEC: `sh ${check}`,
				OMP_SANDBOX_PRINT: undefined,
				OMP_SANDBOX: undefined,
				OMP_NO_SANDBOX: undefined,
				REX_BLOCK: B1,
				REX_SERVER: SERVER,
				REX_BIN_DIR: stage,
			}),
			stdout: "pipe",
			stderr: "pipe",
		})
		const [code, stderrText] = await Promise.all([proc.exited, new Response(proc.stderr as ReadableStream).text()])
		expect(code, stderrText).toBe(0)
		const rexPath = (await readFile(join(out, "rex_path"), "utf8")).trim()
		expect(rexPath.length).toBeGreaterThan(0)
		expect(Number((await readFile(join(out, "code"), "utf8")).trim())).toBe(1)
		const lines = (await readFile(join(out, "stderr"), "utf8")).split("\n").filter((line) => line.length > 0)
		expect(lines).toEqual(["rex: not available in this mode"])
		expect(await readFile(join(out, "stdout"), "utf8")).toBe("")
		expect((await readFile(join(out, "sock_exists"), "utf8")).trim()).toBe("no")
		expect((await readFile(join(out, "socket_found"), "utf8")).trim()).toBe("no")
	} finally {
		await rm(stage, { recursive: true, force: true })
	}
}, 15000)

test("a rex link inside the launch directory starts no broker even when its target is safe", async () => {
	const stage = await mkdtemp(join(tmpdir(), "rex-wrapper-"))
	try {
		const launch = join(stage, "launch")
		const outside = join(stage, "outside")
		const safeTarget = join(stage, "safe-rex")
		const insideTarget = join(launch, "inside-rex")
		const shim = join(stage, "shim")
		const tmp = join(stage, "tmp")
		await mkdir(launch, { recursive: true })
		await mkdir(outside, { recursive: true })
		await mkdir(shim, { recursive: true })
		await mkdir(tmp, { recursive: true })
		for (const target of [safeTarget, insideTarget]) {
			await writeFile(target, "#!/bin/sh\nexit 0\n")
			await chmod(target, 0o755)
		}
		await symlink(safeTarget, join(launch, "rex"))
		await symlink(safeTarget, join(outside, "rex"))
		await symlink(insideTarget, join(outside, "rex-inside"))

		const script = await readFile(join(REPO, "bin", "omp-sandbox"), "utf8")
		const harness = join(stage, "harness.sh")
		const functions = ["warn", "real_path", "path_under", "rex_path_is_writable", "setup_rex_broker"]
			.map((name) => extractBashFunction(script, name))
			.join("\n\n")
		await writeFile(
			harness,
			[
				"#!/usr/bin/env bash",
				functions,
				'launch_path=$(real_path "$LAUNCH")',
				"worktree_dir=$STAGE/no-wt",
				"dots_rw=0",
				"dots_dir=$STAGE/no-dots",
				"sandbox_rw_paths=()",
				"git_extra_rw_paths=()",
				"agent_rw_dirs=()",
				"agent_rw_files=()",
				"dots_mode=macos",
				"python_bin=$PYTHON",
				"_python_candidate=$PYTHON",
				"rex_broker_script=$BROKER",
				"_rex_candidate=$REX_FOUND",
				'real_rex=$(real_path "$REX_FOUND" 2>/dev/null) || real_rex=""',
				'rex_broker_pid=""',
				'rex_broker_dir=""',
				'rex_broker_sock=""',
				"rex_broker_setup_done=0",
				"cleanup_paths=()",
				'if rex_path_is_writable "$REX_FOUND"; then printf "writable=yes\\n"; else printf "writable=no\\n"; fi',
				'setup_rex_broker "$SHIM"',
				'printf "sock=%s\\n" "${OMP_REX_BROKER_SOCK:-}"',
				'printf "dir=%s\\n" "$rex_broker_dir"',
				'printf "pid=%s\\n" "$rex_broker_pid"',
				'if [ -n "$rex_broker_dir" ] && [ -d "$rex_broker_dir" ]; then rm -rf "$rex_broker_dir"; fi',
				"",
			].join("\n"),
		)
		await chmod(harness, 0o755)

		const run = async (found: string, print: boolean) => {
			const proc = Bun.spawn(["bash", harness], {
				env: cleanEnv({
					STAGE: stage,
					LAUNCH: launch,
					SHIM: shim,
					REX_FOUND: found,
					PYTHON,
					BROKER,
					TMPDIR: tmp,
					OMP_SANDBOX_PRINT: print ? "1" : undefined,
					REX_BLOCK: B1,
					REX_SERVER: SERVER,
				}),
				stdout: "pipe",
				stderr: "pipe",
			})
			const [code, stdout, stderr] = await Promise.all([
				proc.exited,
				new Response(proc.stdout as ReadableStream).text(),
				new Response(proc.stderr as ReadableStream).text(),
			])
			const fields = Object.fromEntries(
				stdout
					.split("\n")
					.filter((line) => line.includes("="))
					.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
			)
			return { code, stdout, stderr, fields }
		}

		// Link inside the launch directory pointing to a safe target: refused.
		const linked = await run(join(launch, "rex"), false)
		expect(linked.code, linked.stderr).toBe(0)
		expect(linked.fields.writable).toBe("yes")
		expect(linked.stderr).toContain("no safe rex binary was found")
		expect(linked.fields.sock).toBe("")
		expect(linked.fields.dir).toBe("")
		expect(linked.fields.pid).toBe("")

		// Link outside the launch directory pointing inside it: refused too.
		const targetInside = await run(join(outside, "rex-inside"), false)
		expect(targetInside.code, targetInside.stderr).toBe(0)
		expect(targetInside.fields.writable).toBe("yes")
		expect(targetInside.stderr).toContain("no safe rex binary was found")
		expect(targetInside.fields.sock).toBe("")

		// Control: link and target both safe reach the broker setup.
		const safe = await run(join(outside, "rex"), true)
		expect(safe.code, safe.stderr).toBe(0)
		expect(safe.fields.writable).toBe("no")
		expect(safe.stderr).toBe("")
		expect(safe.fields.sock).not.toBe("")
		expect(safe.fields.dir).not.toBe("")
		expect(safe.fields.pid).toBe("")
	} finally {
		await rm(stage, { recursive: true, force: true })
	}
}, 15000)

test("broker exits and removes its socket on SIGTERM", async () => {
	const env = await startBroker()
	const pid = env.proc.pid
	expect(existsSync(env.sock)).toBe(true)
	env.proc.kill()
	await Promise.race([env.proc.exited, Bun.sleep(3000)])
	let gone = false
	for (let i = 0; i < 100; i++) {
		if (!existsSync(env.sock) && !isAlive(pid)) {
			gone = true
			break
		}
		await Bun.sleep(20)
	}
	expect(gone).toBe(true)
})

test("broker exits and removes its socket when its parent wrapper exits", async () => {
	const prepared = await prepareDir()
	const brokerPidFile = join(prepared.dir, "broker.pid")
	const wrapper = join(prepared.dir, "wrapper.py")
	await writeFile(
		wrapper,
		`import os, subprocess, sys, time
args = ${JSON.stringify([
			PYTHON,
			BROKER,
			"serve",
			"--socket",
			prepared.sock,
			"--block",
			B1,
			"--server",
			prepared.server,
			"--rex",
			prepared.fakeRex,
		])}
p = subprocess.Popen(args + ["--parent-pid", str(os.getpid())], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
with open(${JSON.stringify(brokerPidFile)}, "w") as f:
    f.write(str(p.pid))
for _ in range(250):
    if os.path.exists(${JSON.stringify(prepared.sock)}):
        break
    time.sleep(0.02)
`,
	)
	const wrapperProc = Bun.spawn([PYTHON, wrapper], {
		env: {
			...process.env,
			FAKE_REX_LOG: prepared.log,
			FAKE_REX_FIXTURE_DIR: prepared.dir,
		},
		stdout: "ignore",
		stderr: "pipe",
	})
	await Promise.race([wrapperProc.exited, Bun.sleep(5000)])
	const brokerPid = Number(await readFile(brokerPidFile, "utf8"))
	expect(brokerPid).toBeGreaterThan(0)
	let gone = false
	for (let i = 0; i < 150; i++) {
		if (!existsSync(prepared.sock) && !isAlive(brokerPid)) {
			gone = true
			break
		}
		await Bun.sleep(20)
	}
	expect(gone).toBe(true)
	await rm(prepared.dir, { recursive: true, force: true })
})

test("stuck client and slow rex do not wedge the broker or outlive the timeout", async () => {
	const env = await startBroker()
	const stuck = net.createConnection(env.sock)
	const stuckConnected = Promise.withResolvers<void>()
	stuck.on("connect", () => {
		stuck.write('{"argv":')
		stuckConnected.resolve()
	})
	stuck.on("error", (err) => stuckConnected.reject(err))
	await stuckConnected.promise
	const started = Date.now()
	const quick = await client(env, ["block", "ls", "--json"])
	expect(quick.code).toBe(0)
	expect(Date.now() - started).toBeLessThan(1500)
	stuck.destroy()

	const hangStarted = Date.now()
	const hung = await client(env, ["session", "rename", "HANG"])
	expect(hung.code).toBe(1)
	expect(hung.stderr).toContain("timed out")
	expect(Date.now() - hangStarted).toBeLessThan(10000)
	const rexPid = Number(await readFile(env.pidfile, "utf8"))
	let dead = false
	for (let i = 0; i < 100; i++) {
		if (!isAlive(rexPid)) {
			dead = true
			break
		}
		await Bun.sleep(20)
	}
	expect(dead).toBe(true)
	const after = await client(env, ["block", "ls", "--json"])
	expect(after.code).toBe(0)
}, 20000)

test("client mode passes stdout, stderr, and exit code through byte-for-byte", async () => {
	const env = await startBroker()
	const result = await client(env, ["session", "rename", "OUTERR"])
	expect(result.code).toBe(7)
	expect(Array.from(result.stdoutBytes)).toEqual([0xff, 0x6f, 0x75, 0x74, 0x0a])
	expect(new TextDecoder().decode(result.stderrBytes)).toBe("err\n")
})

test("client mode fails clearly without a broker and works through a rex-named symlink", async () => {
	const env = await startBroker()
	const missing = await client(env, ["block", "ls"], { sock: null })
	expect(missing.code).toBe(1)
	expect(missing.stderr).toContain("not available")
	expect(missing.stderr).toContain("Rex session")

	const empty = await client(env, ["block", "ls"], { sock: "" })
	expect(empty.code).toBe(1)
	expect(empty.stderr).toContain("not available")

	const unreachable = await client(env, ["block", "ls"], { sock: join(env.dir, "missing.sock") })
	expect(unreachable.code).toBe(1)
	expect(unreachable.stderr).toContain("session broker unavailable")

	const link = join(env.dir, "rex")
	await symlink(BROKER, link)
	await clearLog(env)
	const viaLink = await runClientExecutable(link, ["session", "inspect", "--json"], cleanEnv({ OMP_REX_BROKER_SOCK: env.sock }))
	expect(viaLink.code).toBe(0)
	expect(await readInvocations(env)).toEqual([LOOKUP])
})

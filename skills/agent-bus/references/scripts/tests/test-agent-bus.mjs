import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = path.resolve(TESTS_DIR, "..");
const SKILL_DIR = path.resolve(SCRIPTS_DIR, "../..");
const BUS_SCRIPT = path.join(SCRIPTS_DIR, "agent-bus.mjs");
const SSH_ENDPOINT = path.join(SCRIPTS_DIR, "ssh-endpoint.sh");

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-bus-test-"));
  const baseEnv = { ...process.env };
  for (const key of Object.keys(baseEnv)) {
    if (key.startsWith("ORCA_")) delete baseEnv[key];
  }
  const env = {
    ...baseEnv,
    AGENT_BUS_HOME: path.join(root, "bus"),
    AGENT_BUS_DISABLE_ORCA: "1",
    CLAUDE_CONFIG_DIR: path.join(root, "claude"),
    CODEX_HOME: path.join(root, "codex"),
    GEMINI_CONFIG_DIR: path.join(root, "gemini"),
  };
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return { root, env, cleanup };
}

function makeOrcaEnv(sb, fakeOrcaBin, extra = {}) {
  const env = { ...sb.env, AGENT_BUS_ORCA_BIN: fakeOrcaBin, ...extra };
  delete env.AGENT_BUS_DISABLE_ORCA;
  return env;
}

function writeFakeOrcaCli(dir, handlerJs) {
  const binPath = path.join(dir, "fake-orca.mjs");
  const source = `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
const handler = ${handlerJs};
const res = handler(args, stdin, process.env);
if (res?.stderr) process.stderr.write(res.stderr);
if (res?.stdout !== undefined) process.stdout.write(typeof res.stdout === "string" ? res.stdout : JSON.stringify(res.stdout) + "\\n");
process.exit(res?.code ?? 0);
`;
  fs.writeFileSync(binPath, source, { mode: 0o755 });
  return binPath;
}

function runBus(args, { env, input = "" } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile("node", [BUS_SCRIPT, ...args], { env, timeout: 10000 }, (err, stdout, stderr) => {
      if (err) {
        const wrapped = new Error(`agent-bus ${args.join(" ")} failed: ${stderr || err.message}`);
        wrapped.code = err.code;
        wrapped.stdout = stdout;
        wrapped.stderr = stderr;
        reject(wrapped);
        return;
      }
      resolve({ stdout, stderr });
    });
    if (input) child.stdin.write(input);
    child.stdin.end();
  });
}

function spawnSleeper() {
  return spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
}

function findPrivatePathLeaks(text) {
  const leaks = [];
  const patterns = [
    { name: "tailnet-domain", re: /\btail[0-9a-f]+\.ts\.net\b/i },
    { name: "macos-real-user-path", re: /\/Users\/(?!alice\b|Shared\b)[A-Za-z0-9._-]+/ },
    { name: "linux-real-user-path", re: /\/home\/(?!alice\b)[A-Za-z0-9._-]+/ },
  ];
  for (const { name, re } of patterns) {
    const match = re.exec(text);
    if (match) leaks.push(`${name}:${match[0]}`);
  }
  return leaks;
}

test("records live owning PID and procStart under non-English locale and separates socketToken when SessionStart runs via /bin/sh", async () => {
  const sb = makeSandbox();
  try {
    const sockPath = path.join(sb.root, "claude.sock");
    const secret = "super-secret-claude-token-999";
    await execFileAsync(
      "/bin/sh",
      ["-c", `printf '%s' '{"session_id":"sess-alpha","cwd":"/tmp/demo"}' | node "${BUS_SCRIPT}" hook --agent claude session-start`],
      {
        env: {
          ...sb.env,
          LC_ALL: "ja_JP.UTF-8",
          LANG: "ja_JP.UTF-8",
          CLAUDE_CODE_MESSAGING_SOCKET: sockPath,
          CLAUDE_CODE_MESSAGING_TOKEN: secret,
        },
      },
    );

    const pDir = path.join(sb.env.AGENT_BUS_HOME, "peers", "claude-sess-alpha");
    const peerRaw = fs.readFileSync(path.join(pDir, "peer.json"), "utf8");
    const peer = JSON.parse(peerRaw);
    const wakeup = JSON.parse(fs.readFileSync(path.join(pDir, "wakeup.json"), "utf8"));

    assert.equal(peer.id, "claude-sess-alpha");
    assert.ok(Number.isInteger(peer.pid) && peer.pid > 1, "owner PID must be recorded");
    assert.ok(typeof peer.procStart === "string" && peer.procStart.length > 0, "procStart must be captured under C locale");
    assert.equal(peer.hasSocket, true);
    assert.ok(!peerRaw.includes(secret), "peer.json must never contain socketToken");
    assert.equal(wakeup.socketToken, secret);

    // Transient /bin/sh has already exited; the peer must still appear in `list` because it resolved to a live ancestor!
    const { stdout: listJson } = await runBus(["list", "--local", "--json"], { env: sb.env });
    const listed = JSON.parse(listJson);
    assert.equal(listed.peers.length, 1);
    assert.equal(listed.peers[0].id, "claude-sess-alpha");
    assert.ok(!listJson.includes(secret), "list --json must never expose socketToken");
  } finally {
    sb.cleanup();
  }
});

test("lists alive peers and removes dead peer files without full-process ps when list runs", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  try {
    await runBus(["register", "--agent", "codex", "--session", "live-1", "--pid", String(sleeper.pid), "--cwd", "/tmp/work"], {
      env: sb.env,
    });

    const before = JSON.parse((await runBus(["list", "--local", "--json"], { env: sb.env })).stdout);
    assert.equal(before.peers.length, 1);
    assert.equal(before.peers[0].id, "codex-live-1");

    sleeper.kill("SIGKILL");
    await new Promise((r) => sleeper.once("exit", r));

    const after = JSON.parse((await runBus(["list", "--local", "--json"], { env: sb.env })).stdout);
    assert.equal(after.peers.length, 0);
    assert.equal(
      fs.existsSync(path.join(sb.env.AGENT_BUS_HOME, "peers", "codex-live-1", "peer.json")),
      false,
      "dead peer.json should be removed on list",
    );
  } finally {
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("rejects delivery on recycled PID and fails closed without deleting metadata when ps fails transiently", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  try {
    await runBus(
      [
        "register",
        "--agent",
        "antigravity",
        "--session",
        "transient-ps",
        "--pid",
        String(sleeper.pid),
        "--cwd",
        "/tmp",
      ],
      { env: sb.env },
    );

    // 1. Transient ps failure while process is alive: fail closed, keep peer.json intact!
    const brokenPs = path.join(sb.root, "broken-ps.sh");
    fs.writeFileSync(brokenPs, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await assert.rejects(
      () =>
        runBus(["send", "--to", "antigravity-transient-ps", "--message", "Hold on ps error"], {
          env: { ...sb.env, AGENT_BUS_PS_BIN: brokenPs },
        }),
      /could not verify start time/,
    );
    assert.equal(
      fs.existsSync(path.join(sb.env.AGENT_BUS_HOME, "peers", "antigravity-transient-ps", "peer.json")),
      true,
      "peer.json must survive transient ps failure",
    );

    // 2. Confirmed recycled PID (mismatched procStart): fail closed AND clean up stale peer.json!
    await runBus(
      [
        "register",
        "--agent",
        "antigravity",
        "--session",
        "recycled-pid",
        "--pid",
        String(sleeper.pid),
        "--proc-start",
        "Mon Jan 1 00:00:00 1999",
        "--cwd",
        "/tmp",
      ],
      { env: sb.env },
    );
    await assert.rejects(
      () => runBus(["send", "--to", "antigravity-recycled-pid", "--message", "Should not deliver"], { env: sb.env }),
      /pid-recycled/,
    );
    assert.equal(
      fs.existsSync(path.join(sb.env.AGENT_BUS_HOME, "peers", "antigravity-recycled-pid", "peer.json")),
      false,
    );
  } finally {
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("delivers confirmed Claude socket message straight to archive without racing concurrent ordinary prompts", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  const sockPath = path.join(sb.root, "cc.sock");
  const received = [];

  // Slow down socket ack by 120ms and run an ordinary UserPromptSubmit hook in the middle of that window!
  const server = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      if (lines.length >= 3) {
        for (const l of lines.filter(Boolean)) received.push(JSON.parse(l));
        setTimeout(() => {
          conn.write('{"status":"delivered"}\n');
          conn.end();
        }, 120);
      }
    });
  });

  await new Promise((r) => server.listen(sockPath, r));
  try {
    await runBus(["hook", "--agent", "claude", "--pid", String(sleeper.pid), "session-start"], {
      env: {
        ...sb.env,
        CLAUDE_CODE_MESSAGING_SOCKET: sockPath,
        CLAUDE_CODE_MESSAGING_TOKEN: "tok-xyz",
      },
      input: JSON.stringify({ session_id: "claude-live", cwd: "/tmp/proj" }),
    });

    const sendPromise = runBus(
      ["send", "--to", "claude-claude-live", "--from", "coord-1", "--message", "Schema ready"],
      { env: sb.env },
    );

    // Ordinary prompt arrives 40ms into the pending socket delivery!
    await new Promise((r) => setTimeout(r, 40));
    const ordinaryPromptHook = await runBus(
      ["hook", "--agent", "claude", "--pid", String(sleeper.pid), "inbox", "UserPromptSubmit"],
      {
        env: sb.env,
        input: JSON.stringify({ session_id: "claude-live", cwd: "/tmp/proj", prompt: "User typed a normal question" }),
      },
    );
    assert.equal(ordinaryPromptHook.stdout, "", "ordinary prompt racing pending socket wake must not steal or double-inject the message");

    const sendRes = JSON.parse((await sendPromise).stdout);
    assert.equal(sendRes.wake.mode, "claude-socket");
    assert.equal(sendRes.wake.ok, true);
    assert.equal(received.length, 2);
    assert.deepEqual(received[0], { type: "auth", token: "tok-xyz" });
  } finally {
    server.close();
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("classifies refused and unconfirmed Claude socket outcomes as wake.ok=false and falls back to inbox", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  const refusedSock = path.join(sb.root, "refused.sock");
  const silentSock = path.join(sb.root, "silent.sock");

  const refusedServer = net.createServer((conn) => {
    conn.on("data", () => {
      conn.write('{"status":"refused","reason":"policy"}\n');
      conn.end();
    });
  });
  const silentServer = net.createServer((conn) => {
    conn.on("data", () => conn.end());
  });

  await new Promise((r) => refusedServer.listen(refusedSock, r));
  await new Promise((r) => silentServer.listen(silentSock, r));
  try {
    await runBus(["hook", "--agent", "claude", "--pid", String(sleeper.pid), "session-start"], {
      env: { ...sb.env, CLAUDE_CODE_MESSAGING_SOCKET: refusedSock },
      input: JSON.stringify({ session_id: "claude-refused", cwd: "/tmp" }),
    });
    const r1 = JSON.parse(
      (await runBus(["send", "--to", "claude-claude-refused", "--message", "Msg 1"], { env: sb.env })).stdout,
    );
    assert.equal(r1.wake.ok, false);
    assert.equal(r1.wake.mode, "claude-socket-refused");

    // Message fell back to inbox and is delivered once by next UserPromptSubmit hook
    const h1 = JSON.parse(
      (
        await runBus(["hook", "--agent", "claude", "--pid", String(sleeper.pid), "inbox", "UserPromptSubmit"], {
          env: sb.env,
          input: JSON.stringify({ session_id: "claude-refused", cwd: "/tmp", prompt: "hi" }),
        })
      ).stdout,
    );
    assert.match(h1.hookSpecificOutput.additionalContext, /Msg 1/);

    await runBus(["hook", "--agent", "claude", "--pid", String(sleeper.pid), "session-start"], {
      env: { ...sb.env, CLAUDE_CODE_MESSAGING_SOCKET: silentSock },
      input: JSON.stringify({ session_id: "claude-silent", cwd: "/tmp" }),
    });
    const r2 = JSON.parse(
      (await runBus(["send", "--to", "claude-claude-silent", "--message", "Msg 2"], { env: sb.env })).stdout,
    );
    assert.equal(r2.wake.ok, false);
    assert.equal(r2.wake.mode, "claude-socket-unconfirmed");
  } finally {
    refusedServer.close();
    silentServer.close();
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("delivers each unread message to at most one hook when concurrent hooks race on the same inbox", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  try {
    await runBus(
      ["register", "--agent", "antigravity", "--session", "race-peer", "--pid", String(sleeper.pid), "--cwd", "/tmp"],
      { env: sb.env },
    );
    await runBus(["send", "--to", "antigravity-race-peer", "--message", "Exactly once"], { env: sb.env });

    const hookArgs = ["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "inbox", "PreInvocation"];
    const hookInput = JSON.stringify({ conversationId: "race-peer", cwd: "/tmp" });

    const [a, b, c] = await Promise.all([
      runBus(hookArgs, { env: sb.env, input: hookInput }),
      runBus(hookArgs, { env: sb.env, input: hookInput }),
      runBus(hookArgs, { env: sb.env, input: hookInput }),
    ]);

    const nonEmpty = [a.stdout, b.stdout, c.stdout].filter((s) => s.trim().length > 0);
    assert.equal(nonEmpty.length, 1, "atomic rename must allow exactly one hook invocation to emit the message");
    assert.match(nonEmpty[0], /Exactly once/);
  } finally {
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("invokes codex queue with thread UUID and local-pid sender_check when sending from a registered local peer", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  try {
    const fakeCodex = path.join(sb.root, "fake-codex.sh");
    const logFile = path.join(sb.root, "codex-args.json");
    fs.writeFileSync(
      fakeCodex,
      `#!/bin/sh\nnode -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))' "${logFile}" "$@"\necho "Queued message q-1 for thread t-1."\n`,
      { mode: 0o755 },
    );

    // Register current test runner PID as sender peer so sender_check="local-pid" is proven
    await runBus(
      ["register", "--agent", "claude", "--session", "sender-self", "--pid", String(process.pid), "--cwd", "/tmp/coord"],
      { env: sb.env },
    );
    await runBus(
      ["register", "--agent", "codex", "--session", "01a23edd-1111", "--pid", String(sleeper.pid), "--cwd", "/tmp/api"],
      { env: sb.env },
    );

    const res = JSON.parse(
      (
        await runBus(["send", "--to", "codex-01a23edd-1111", "--from", "claude-sender-self", "--message", "Run contract checks"], {
          env: { ...sb.env, AGENT_BUS_CODEX_BIN: fakeCodex },
        })
      ).stdout,
    );
    assert.equal(res.wake.mode, "codex-queue");
    const recordedArgs = JSON.parse(fs.readFileSync(logFile, "utf8"));
    assert.equal(recordedArgs[0], "queue");
    assert.equal(recordedArgs[2], "01a23edd-1111");
    assert.match(recordedArgs[4], /sender_check="local-pid"/);
    assert.match(recordedArgs[4], /Run contract checks/);
  } finally {
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("wakes Antigravity watcher with exit 0 on message arrival and exits automatically when parent PID terminates", async () => {
  const sb = makeSandbox();
  const parentProc = spawnSleeper();
  try {
    await runBus(
      ["register", "--agent", "antigravity", "--session", "agy-conv-1", "--pid", String(parentProc.pid), "--cwd", "/tmp/ui"],
      { env: sb.env },
    );

    const watcher1 = spawn("node", [BUS_SCRIPT, "watch", "--peer", "antigravity-agy-conv-1"], { env: sb.env });
    const exit1 = new Promise((resolve) => watcher1.once("exit", (code) => resolve(code)));
    await new Promise((r) => setTimeout(r, 150));

    await runBus(["send", "--to", "antigravity-agy-conv-1", "--message", "UI review complete"], { env: sb.env });
    assert.equal(await exit1, 0);

    const preInv = JSON.parse(
      (
        await runBus(["hook", "--agent", "antigravity", "--pid", String(parentProc.pid), "inbox", "PreInvocation"], {
          env: sb.env,
          input: JSON.stringify({ conversationId: "agy-conv-1", cwd: "/tmp/ui" }),
        })
      ).stdout,
    );
    assert.match(preInv.injectSteps[0].userMessage, /UI review complete/);

    // Now re-arm watcher on empty inbox and kill parent process
    const watcher2 = spawn("node", [BUS_SCRIPT, "watch", "--peer", "antigravity-agy-conv-1"], { env: sb.env });
    const exit2 = new Promise((resolve) => watcher2.once("exit", (code) => resolve(code)));
    await new Promise((r) => setTimeout(r, 150));
    parentProc.kill("SIGKILL");
    assert.equal(await exit2, 0);
  } finally {
    parentProc.kill("SIGKILL");
    sb.cleanup();
  }
});

test("orders archived and unread messages chronologically before slicing --limit in read", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  try {
    await runBus(["register", "--agent", "antigravity", "--session", "reader-order", "--pid", String(sleeper.pid), "--cwd", "/tmp"], {
      env: sb.env,
    });
    const pDir = path.join(sb.env.AGENT_BUS_HOME, "peers", "antigravity-reader-order");

    // Simulate an older late-arriving unread message in inbox/ and a newer claimed message in archive/
    fs.writeFileSync(
      path.join(pDir, "inbox", "m-000001-aaaaaaaa.json"),
      JSON.stringify({
        id: "m-000001-aaaaaaaa",
        from: { id: "a", host: "h" },
        to: "antigravity-reader-order",
        body: "older-unread",
        createdAt: "2026-12-04T01:00:00.000Z",
      }),
    );
    fs.writeFileSync(
      path.join(pDir, "archive", "m-000002-bbbbbbbb.json"),
      JSON.stringify({
        id: "m-000002-bbbbbbbb",
        from: { id: "b", host: "h" },
        to: "antigravity-reader-order",
        body: "newer-archived",
        createdAt: "2026-12-04T02:00:00.000Z",
      }),
    );

    const latest = JSON.parse(
      (await runBus(["read", "--peer", "antigravity-reader-order", "--limit", "1", "--json"], { env: sb.env })).stdout,
    );
    assert.equal(latest.messages.length, 1);
    assert.equal(latest.messages[0].body, "newer-archived");
  } finally {
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("stamps ssh-host-key without session-level verifiedPeer and rejects oversize wire payloads and bad commands", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  try {
    await runBus(["register", "--agent", "antigravity", "--session", "ep-target", "--pid", String(sleeper.pid), "--cwd", "/tmp"], {
      env: sb.env,
    });

    await assert.rejects(
      () =>
        execFileAsync("/bin/sh", [SSH_ENDPOINT, "--from-host", "linux-box"], {
          env: { ...sb.env, SSH_ORIGINAL_COMMAND: "uname -a" },
        }),
      (err) => err.code === 2,
    );

    // Sender claiming verifiedPeer:true over SSH must be downgraded to verifiedPeer:false + sender_check="ssh-host-key"
    const spoofedMsg = {
      id: "m-mx8dfpxh-11223344",
      from: { id: "codex-1", host: "spoofed-host", cwd: "/tmp", verifiedPeer: true },
      to: "antigravity-ep-target",
      body: "Quote ' and \" and $HOME preserved safely",
      createdAt: new Date().toISOString(),
    };

    await new Promise((resolve, reject) => {
      const child = execFile(
        "/bin/sh",
        [SSH_ENDPOINT, "--from-host", "linux-box"],
        { env: { ...sb.env, SSH_ORIGINAL_COMMAND: "deliver antigravity-ep-target" } },
        (err) => (err ? reject(err) : resolve()),
      );
      child.stdin.write(`${JSON.stringify(spoofedMsg)}\n`);
      child.stdin.end();
    });

    const delivered = JSON.parse(
      (await runBus(["read", "--peer", "antigravity-ep-target", "--id", "m-mx8dfpxh-11223344"], { env: sb.env })).stdout,
    );
    assert.equal(delivered.from.host, "linux-box");
    assert.equal(delivered.from.verifiedPeer, false);
    assert.equal(delivered.from.hostAuthenticated, true);

    const hookOut = JSON.parse(
      (
        await runBus(["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "inbox", "PreInvocation"], {
          env: sb.env,
          input: JSON.stringify({ conversationId: "ep-target", cwd: "/tmp" }),
        })
      ).stdout,
    );
    assert.match(hookOut.injectSteps[0].userMessage, /sender_check="ssh-host-key"/);
    assert.doesNotMatch(hookOut.injectSteps[0].userMessage, /sender_check="local-pid"/);

    // Sender-side wire payload limit: 300,000 newlines expand to >600 KiB in JSON and must be rejected BEFORE SSH!
    const newlineHeavy = `${"\n".repeat(300000)}end`;
    await assert.rejects(
      () => runBus(["send", "--to", "antigravity-ep-target@remote-box", "--stdin"], { env: sb.env, input: newlineHeavy }),
      /enforceWireSize: serialized message is/,
    );
  } finally {
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("aggregates reachable remote hosts, degrades gracefully on host failure, and rejects hyphen SSH targets", async () => {
  const sb = makeSandbox();
  try {
    const fakeSsh = path.join(sb.root, "fake-ssh.sh");
    fs.writeFileSync(
      fakeSsh,
      `#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) shift 2 ;;
    --) shift; break ;;
    *) break ;;
  esac
done
HOST="$1"
CMD="$2"
if [ "$HOST" = "good-box" ] && [ "$CMD" = "list" ]; then
  echo '{"peers":[{"id":"codex-rem1","agent":"codex","pid":2222,"cwd":"/srv/api","hasSocket":false}]}'
  exit 0
fi
echo "connection timed out" >&2
exit 255
`,
      { mode: 0o755 },
    );

    fs.mkdirSync(sb.env.AGENT_BUS_HOME, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(sb.env.AGENT_BUS_HOME, "hosts.json"),
      JSON.stringify({
        self: "mac-dev",
        remotes: {
          "linux-ok": { ssh: "good-box" },
          "linux-down": { ssh: "dead-box" },
          "bad-opt": { ssh: "-oProxyCommand=evil" },
        },
      }),
    );

    const res = JSON.parse(
      (await runBus(["list", "--json"], { env: { ...sb.env, AGENT_BUS_SSH_BIN: fakeSsh } })).stdout,
    );
    assert.equal(res.peers.length, 1);
    assert.equal(res.peers[0].id, "codex-rem1");
    assert.equal(res.peers[0].host, "linux-ok");
    assert.equal(res.errors.length, 2);
    assert.ok(res.errors.some((e) => e.includes("bad-opt") && e.includes("invalid SSH destination")));
  } finally {
    sb.cleanup();
  }
});

test("preserves symlinks, file modes, and existing hooks on install/uninstall and aborts on invalid JSON", async () => {
  const sb = makeSandbox();
  try {
    const dotfilesDir = path.join(sb.root, "dotfiles");
    fs.mkdirSync(dotfilesDir, { recursive: true });
    fs.mkdirSync(sb.env.CLAUDE_CONFIG_DIR, { recursive: true });
    fs.mkdirSync(sb.env.CODEX_HOME, { recursive: true });
    fs.mkdirSync(sb.env.GEMINI_CONFIG_DIR, { recursive: true });

    // Symlink Claude settings.json -> dotfiles/claude-settings.json with restrictive mode 0600
    const realClaudeSettings = path.join(dotfilesDir, "claude-settings.json");
    fs.writeFileSync(
      realClaudeSettings,
      JSON.stringify({
        language: "ja",
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "node /opt/existing-lint.mjs", timeout: 5 }] }],
        },
      }),
      { mode: 0o600 },
    );
    fs.chmodSync(realClaudeSettings, 0o600);
    const claudeLink = path.join(sb.env.CLAUDE_CONFIG_DIR, "settings.json");
    fs.symlinkSync(realClaudeSettings, claudeLink);

    // Put invalid JSON in Codex hooks.json and verify install refuses to overwrite anything!
    const codexHooks = path.join(sb.env.CODEX_HOME, "hooks.json");
    fs.writeFileSync(codexHooks, "{ broken json", { mode: 0o600 });
    await assert.rejects(() => runBus(["install"], { env: sb.env }), /invalid JSON/);
    assert.equal(fs.readFileSync(codexHooks, "utf8"), "{ broken json", "corrupt config must not be overwritten");

    // Fix Codex hooks.json to valid JSON with custom mode 0640
    fs.writeFileSync(codexHooks, "{}", { mode: 0o640 });
    fs.chmodSync(codexHooks, 0o640);

    await runBus(["install"], { env: sb.env });
    await runBus(["install"], { env: sb.env });

    assert.equal(fs.lstatSync(claudeLink).isSymbolicLink(), true, "symlinked settings.json must remain a symlink");
    assert.equal(fs.statSync(realClaudeSettings).mode & 0o777, 0o600, "0600 mode on dotfiles target must be preserved");
    assert.equal(fs.statSync(codexHooks).mode & 0o777, 0o640, "0640 mode on existing config must be preserved");
    assert.equal(
      fs.statSync(path.join(sb.env.GEMINI_CONFIG_DIR, "hooks.json")).mode & 0o777,
      0o600,
      "newly created config must default to 0600",
    );

    const claudeParsed = JSON.parse(fs.readFileSync(realClaudeSettings, "utf8"));
    assert.equal(claudeParsed.hooks.Stop.length, 2);
    assert.equal(claudeParsed.crossSessionInbound, "accept");

    await runBus(["uninstall"], { env: sb.env });
    assert.equal(fs.lstatSync(claudeLink).isSymbolicLink(), true, "symlink must remain intact after uninstall");
    const afterUninstall = JSON.parse(fs.readFileSync(realClaudeSettings, "utf8"));
    assert.equal(afterUninstall.hooks.Stop.length, 1);
  } finally {
    sb.cleanup();
  }
});

test("enforces 0700/0600 state permissions, zero full-table ps calls, and deterministic private-path leak detection", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  try {
    await runBus(
      ["register", "--agent", "claude", "--session", "perm-check", "--pid", String(sleeper.pid), "--socket", "/tmp/none.sock", "--token", "t1"],
      { env: sb.env },
    );
    await runBus(["send", "--to", "claude-perm-check", "--message", "perm test"], { env: sb.env });

    const pDir = path.join(sb.env.AGENT_BUS_HOME, "peers", "claude-perm-check");
    assert.equal(fs.statSync(pDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(pDir, "peer.json")).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(pDir, "wakeup.json")).mode & 0o777, 0o600);

    const busSource = fs.readFileSync(BUS_SCRIPT, "utf8");
    assert.doesNotMatch(busSource, /-[Aa]o\b|\bps\b[^;\n]*\s-(?:e|ef|aux)\b/);

    // Verify the detector catches leaks while permitting documented `alice` examples
    assert.deepEqual(findPrivatePathLeaks("/Users/alice/app and /home/alice/api"), []);
    assert.equal(findPrivatePathLeaks(["host", "tail1234ab", "ts", "net"].join(".")).length, 1);
    assert.equal(findPrivatePathLeaks(["", "Users", "bobsmith", "secret"].join("/")).length, 1);

    const walkFiles = (dir) => {
      const out = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkFiles(full));
        else out.push(full);
      }
      return out;
    };
    for (const file of walkFiles(SKILL_DIR)) {
      const leaks = findPrivatePathLeaks(fs.readFileSync(file, "utf8"));
      assert.deepEqual(leaks, [], `file ${path.relative(SKILL_DIR, file)} leaked private path/domain: ${leaks.join(", ")}`);
    }
  } finally {
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("reconciles unconfirmed socket wake with seen markers when UserPromptSubmit runs before sender fallback", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  const hangSock = path.join(sb.root, "hang.sock");
  let deliveredPrompt = "";

  // Server receives payload and triggers UserPromptSubmit BEFORE sender's 400ms grace timeout expires, without sending an ack!
  const server = net.createServer((conn) => {
    let buf = "";
    conn.on("data", async (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n").filter(Boolean);
      if (lines.length >= 2) {
        deliveredPrompt = JSON.parse(lines[1]).message.content;
        await runBus(["hook", "--agent", "claude", "--pid", String(sleeper.pid), "inbox", "UserPromptSubmit"], {
          env: sb.env,
          input: JSON.stringify({ session_id: "claude-unconf", cwd: "/tmp", prompt: deliveredPrompt }),
        });
      }
    });
  });

  await new Promise((r) => server.listen(hangSock, r));
  try {
    await runBus(["hook", "--agent", "claude", "--pid", String(sleeper.pid), "session-start"], {
      env: { ...sb.env, CLAUDE_CODE_MESSAGING_SOCKET: hangSock, CLAUDE_CODE_MESSAGING_TOKEN: "t" },
      input: JSON.stringify({ session_id: "claude-unconf", cwd: "/tmp" }),
    });

    const sendRes = JSON.parse(
      (await runBus(["send", "--to", "claude-claude-unconf", "--message", "Once only"], { env: sb.env })).stdout,
    );
    assert.equal(sendRes.wake.ok, false);
    assert.equal(sendRes.wake.mode, "claude-socket-unconfirmed");

    // Subsequent ordinary prompt hook must NOT emit the message a second time!
    const nextHook = await runBus(["hook", "--agent", "claude", "--pid", String(sleeper.pid), "inbox", "UserPromptSubmit"], {
      env: sb.env,
      input: JSON.stringify({ session_id: "claude-unconf", cwd: "/tmp", prompt: "Normal follow-up" }),
    });
    assert.equal(nextHook.stdout, "", "unconfirmed wake already observed by UserPromptSubmit must never deliver twice");
  } finally {
    server.close();
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("preserves older unread message in claiming staging when archive already holds over 100 newer messages", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  try {
    await runBus(["register", "--agent", "antigravity", "--session", "prune-safe", "--pid", String(sleeper.pid), "--cwd", "/tmp"], {
      env: sb.env,
    });
    const pDir = path.join(sb.env.AGENT_BUS_HOME, "peers", "antigravity-prune-safe");
    for (let i = 0; i < 105; i += 1) {
      const id = `m-zzzzzz${String(i).padStart(3, "0")}-aaaaaaaa`;
      fs.writeFileSync(
        path.join(pDir, "archive", `${id}.json`),
        JSON.stringify({ id, from: { id: "s", host: "h" }, to: "antigravity-prune-safe", body: `n-${i}`, createdAt: "2026-12-04T05:00:00.000Z" }),
      );
    }
    const oldId = "m-000000000-11111111";
    fs.writeFileSync(
      path.join(pDir, "inbox", `${oldId}.json`),
      JSON.stringify({ id: oldId, from: { id: "s", host: "h" }, to: "antigravity-prune-safe", body: "must-not-be-pruned", createdAt: "2026-12-04T01:00:00.000Z" }),
    );

    const out = JSON.parse(
      (
        await runBus(["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "inbox", "PreInvocation"], {
          env: sb.env,
          input: JSON.stringify({ conversationId: "prune-safe", cwd: "/tmp" }),
        })
      ).stdout,
    );
    assert.match(out.injectSteps[0].userMessage, /must-not-be-pruned/);
  } finally {
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("preserves multi-hop dangling symlink chains on install and accepts exact 512 KiB wire payload over SSH", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  try {
    const hop1Dir = path.join(sb.root, "hop1");
    const finalDir = path.join(sb.root, "dotfiles-final");
    fs.mkdirSync(hop1Dir, { recursive: true });
    fs.mkdirSync(finalDir, { recursive: true });
    fs.mkdirSync(sb.env.CODEX_HOME, { recursive: true });

    const finalTarget = path.join(finalDir, "codex-hooks.json");
    const intermediateLink = path.join(hop1Dir, "intermediate-hooks.json");
    const entryLink = path.join(sb.env.CODEX_HOME, "hooks.json");
    fs.symlinkSync(finalTarget, intermediateLink);
    fs.symlinkSync(intermediateLink, entryLink);

    await runBus(["install", "--clients", "codex"], { env: sb.env });
    assert.equal(fs.lstatSync(entryLink).isSymbolicLink(), true, "entry symlink must remain intact");
    assert.equal(fs.lstatSync(intermediateLink).isSymbolicLink(), true, "intermediate symlink must remain intact");
    assert.equal(fs.existsSync(finalTarget), true, "final target file must be created at end of chain");

    // Exact 524,288-byte wire payload accepted by ssh-endpoint even after receiver stamps hostAuthenticated
    await runBus(["register", "--agent", "antigravity", "--session", "max-wire", "--pid", String(sleeper.pid), "--cwd", "/tmp"], {
      env: sb.env,
    });
    const baseMsg = {
      id: "m-mx8dfpxh-99887766",
      from: { id: "c", host: "linux-box", cwd: "/tmp" },
      to: "antigravity-max-wire",
      body: "",
      createdAt: "2026-12-04T03:00:00.000Z",
    };
    const overhead = Buffer.byteLength(`${JSON.stringify(baseMsg)}\n`, "utf8");
    baseMsg.body = "x".repeat(512 * 1024 - overhead);
    const wire = `${JSON.stringify(baseMsg)}\n`;
    assert.equal(Buffer.byteLength(wire, "utf8"), 512 * 1024);

    await new Promise((resolve, reject) => {
      const child = execFile(
        "/bin/sh",
        [SSH_ENDPOINT, "--from-host", "linux-box"],
        { env: { ...sb.env, SSH_ORIGINAL_COMMAND: "deliver antigravity-max-wire" } },
        (err) => (err ? reject(err) : resolve()),
      );
      child.stdin.write(wire);
      child.stdin.end();
    });
  } finally {
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("resolves relative links under symlinked config dirs via physical parent and avoids duplicate inbox queueing on unconfirmed socket write", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  const silentSock = path.join(sb.root, "delayed.sock");
  const server = net.createServer((conn) => {
    conn.on("data", () => {
      // Accept payload into socket buffer without sending an ack line (simulates delayed unconfirmed wake)
    });
  });
  await new Promise((r) => server.listen(silentSock, r));

  try {
    const mntConfigCodex = path.join(sb.root, "mnt", "config", "codex");
    const mntConfigShared = path.join(sb.root, "mnt", "config", "shared");
    const fakeHome = path.join(sb.root, "home-alice");
    fs.mkdirSync(mntConfigCodex, { recursive: true });
    fs.mkdirSync(mntConfigShared, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });

    const codexDirLink = path.join(fakeHome, ".codex");
    fs.symlinkSync(mntConfigCodex, codexDirLink);
    fs.symlinkSync("../shared/hooks.json", path.join(mntConfigCodex, "hooks.json"));

    await runBus(["install", "--clients", "codex"], {
      env: { ...sb.env, CODEX_HOME: codexDirLink },
    });
    assert.equal(fs.existsSync(path.join(mntConfigShared, "hooks.json")), true, "must write to physical ../shared/hooks.json");
    assert.equal(fs.existsSync(path.join(fakeHome, "shared", "hooks.json")), false, "must not write to lexical parent");

    await runBus(["hook", "--agent", "claude", "--pid", String(sleeper.pid), "session-start"], {
      env: { ...sb.env, CLAUDE_CODE_MESSAGING_SOCKET: silentSock },
      input: JSON.stringify({ session_id: "claude-delayed", cwd: "/tmp" }),
    });
    const res = JSON.parse(
      (await runBus(["send", "--to", "claude-claude-delayed", "--message", "No double delivery"], { env: sb.env })).stdout,
    );
    assert.equal(res.wake.ok, false);
    assert.equal(res.wake.mode, "claude-socket-unconfirmed");

    const ordinaryBeforeDirect = await runBus(
      ["hook", "--agent", "claude", "--pid", String(sleeper.pid), "inbox", "UserPromptSubmit"],
      {
        env: sb.env,
        input: JSON.stringify({ session_id: "claude-delayed", cwd: "/tmp", prompt: "Ordinary prompt before delayed socket prompt" }),
      },
    );
    assert.equal(ordinaryBeforeDirect.stdout, "", "ordinary prompt must not emit a second copy of an already-transmitted socket payload");
  } finally {
    server.close();
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("registers Orca structured chat via orca status caller, caches across hooks, and avoids ambiguous fallback matches", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  try {
    const callsLog = path.join(sb.root, "orca-calls.jsonl");
    const fakeOrca = writeFakeOrcaCli(
      sb.root,
      `(args) => {
        fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(args) + "\\n");
        if (args[0] === "status") {
          return { stdout: { ok: true, result: { caller: { orcaSessionId: "orca_session_id:chat-uuid-1111", live: true } } } };
        }
        return { stdout: { ok: true, result: {} } };
      }`,
    );

    const orcaEnv = makeOrcaEnv(sb, fakeOrca, {
      ORCA_STRUCTURED_SESSION: "1",
      ORCA_CLI_COMMAND: fakeOrca,
    });

    await runBus(["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "session-start"], {
      env: orcaEnv,
      input: JSON.stringify({ conversationId: "agy-orca-1", cwd: "/tmp/repo-a" }),
    });

    const pDir = path.join(sb.env.AGENT_BUS_HOME, "peers", "antigravity-agy-orca-1");
    const peerRaw = fs.readFileSync(path.join(pDir, "peer.json"), "utf8");
    const peer = JSON.parse(peerRaw);
    const wakeup = JSON.parse(fs.readFileSync(path.join(pDir, "wakeup.json"), "utf8"));

    assert.equal(peer.orca.sessionId, "orca_session_id:chat-uuid-1111");
    assert.equal(peer.orca.kind, "chat");
    assert.equal(peer.orca.cliCommand, undefined, "peer.json must not expose local cliCommand path");
    assert.equal(wakeup.orca.cliCommand, fakeOrca);
    assert.equal(fs.statSync(path.join(pDir, "wakeup.json")).mode & 0o777, 0o600);

    // Second hook invocation must reuse cached orca.sessionId without calling `orca status` again
    await runBus(["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "inbox", "PreInvocation"], {
      env: orcaEnv,
      input: JSON.stringify({ conversationId: "agy-orca-1", cwd: "/tmp/repo-a" }),
    });
    const calls = fs
      .readFileSync(callsLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(calls.filter((c) => c[0] === "status").length, 1, "orca status should only be queried once per peer");

    // Older Orca without caller in status: single unique match in agent list succeeds, ambiguous match refuses to guess
    const fallbackOrca = writeFakeOrcaCli(
      sb.root,
      `(args) => {
        if (args[0] === "status") return { stdout: { ok: true, result: {} } };
        if (args[0] === "agent" && args[1] === "list") {
          return {
            stdout: {
              ok: true,
              result: {
                agents: [
                  { orcaSessionId: "unique-2222", kind: "chat", agent: "antigravity", state: "working", worktreeId: "r1::/tmp/unique-repo" },
                  { orcaSessionId: "ambig-3333", kind: "chat", agent: "antigravity", state: "working", worktreeId: "r2::/tmp/ambig-repo" },
                  { orcaSessionId: "ambig-4444", kind: "chat", agent: "antigravity", state: "working", worktreeId: "r2::/tmp/ambig-repo" },
                ],
              },
            },
          };
        }
        return { stdout: { ok: true, result: {} } };
      }`,
    );
    const fbEnv = makeOrcaEnv(sb, fallbackOrca, { ORCA_STRUCTURED_SESSION: "1", ORCA_CLI_COMMAND: fallbackOrca });
    await runBus(["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "session-start"], {
      env: fbEnv,
      input: JSON.stringify({ conversationId: "agy-fb-unique", cwd: "/tmp/unique-repo" }),
    });
    const uniquePeer = JSON.parse(
      fs.readFileSync(path.join(sb.env.AGENT_BUS_HOME, "peers", "antigravity-agy-fb-unique", "peer.json"), "utf8"),
    );
    assert.equal(uniquePeer.orca.sessionId, "orca_session_id:unique-2222");

    await runBus(["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "session-start"], {
      env: fbEnv,
      input: JSON.stringify({ conversationId: "agy-fb-ambig", cwd: "/tmp/ambig-repo" }),
    });
    const ambigPeer = JSON.parse(
      fs.readFileSync(path.join(sb.env.AGENT_BUS_HOME, "peers", "antigravity-agy-fb-ambig", "peer.json"), "utf8"),
    );
    assert.equal(ambigPeer.orca, undefined, "ambiguous agent list fallback must not guess an orcaSessionId");
  } finally {
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("wakes Antigravity Orca chat without watch via orca agent send and prevents double injection on race or failure", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  try {
    const sendsLog = path.join(sb.root, "orca-sends.jsonl");
    const modeFile = path.join(sb.root, "orca-mode.txt");
    fs.writeFileSync(modeFile, "ok");
    const fakeOrca = writeFakeOrcaCli(
      sb.root,
      `(args) => {
        if (args[0] === "status") {
          return { stdout: { ok: true, result: { caller: { orcaSessionId: "orca_session_id:agy-chat-9999", live: true } } } };
        }
        if (args[0] === "agent" && args[1] === "send") {
          fs.appendFileSync(${JSON.stringify(sendsLog)}, JSON.stringify(args) + "\\n");
          const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
          if (mode === "fail") {
            return { code: 1, stdout: { ok: false, error: { message: "runtime_unavailable" } } };
          }
          return { stdout: { ok: true, result: { accepted: true, requestId: "req-wake-1" } } };
        }
        return { stdout: { ok: true, result: {} } };
      }`,
    );
    const orcaEnv = makeOrcaEnv(sb, fakeOrca, { ORCA_STRUCTURED_SESSION: "1", ORCA_CLI_COMMAND: fakeOrca });

    await runBus(["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "session-start"], {
      env: orcaEnv,
      input: JSON.stringify({ conversationId: "agy-no-watch", cwd: "/tmp/ui" }),
    });

    // Send WITHOUT any `watch` process armed
    const sendRes = JSON.parse(
      (
        await runBus(["send", "--to", "antigravity-agy-no-watch", "--message", "Deploy preview passed"], {
          env: orcaEnv,
        })
      ).stdout,
    );
    assert.equal(sendRes.wake.ok, true);
    assert.equal(sendRes.wake.mode, "orca-agent-send");
    assert.equal(sendRes.wake.orcaSessionId, "orca_session_id:agy-chat-9999");
    assert.equal(sendRes.wake.requestId, "req-wake-1");

    const sentArgs = JSON.parse(fs.readFileSync(sendsLog, "utf8").trim());
    const textIdx = sentArgs.indexOf("--text");
    assert.ok(textIdx > 0, "orca agent send must pass --text");
    const wakeText = sentArgs[textIdx + 1];
    assert.match(wakeText, /^\[agent-bus-wake\]/);
    assert.doesNotMatch(wakeText, /\[agent-bus-id:/, "wake nudge must omit agent-bus-id marker so hook injects once");
    assert.doesNotMatch(wakeText, /Deploy preview passed/, "wake nudge must not duplicate full message body");

    // PreInvocation hook delivers the full envelope exactly once
    const firstHook = JSON.parse(
      (
        await runBus(["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "inbox", "PreInvocation"], {
          env: orcaEnv,
          input: JSON.stringify({ conversationId: "agy-no-watch", cwd: "/tmp/ui" }),
        })
      ).stdout,
    );
    assert.match(firstHook.injectSteps[0].userMessage, /Deploy preview passed/);

    // Second PreInvocation (e.g. if an ordinary prompt raced ahead of the wake turn) emits nothing
    const secondHook = await runBus(["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "inbox", "PreInvocation"], {
      env: orcaEnv,
      input: JSON.stringify({ conversationId: "agy-no-watch", cwd: "/tmp/ui" }),
    });
    assert.equal(secondHook.stdout, "", "subsequent hook invocation must not re-inject already-seen message");

    // Failure fallback: when orca agent send fails, payload stays in inbox and delivers on next turn
    fs.writeFileSync(modeFile, "fail");
    const failRes = JSON.parse(
      (
        await runBus(["send", "--to", "antigravity-agy-no-watch", "--message", "Queued despite Orca outage"], {
          env: orcaEnv,
        })
      ).stdout,
    );
    assert.equal(failRes.wake.ok, false);
    assert.equal(failRes.wake.mode, "orca-agent-send-error");
    const recoveredHook = JSON.parse(
      (
        await runBus(["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "inbox", "PreInvocation"], {
          env: orcaEnv,
          input: JSON.stringify({ conversationId: "agy-no-watch", cwd: "/tmp/ui" }),
        })
      ).stdout,
    );
    assert.match(recoveredHook.injectSteps[0].userMessage, /Queued despite Orca outage/);
  } finally {
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("keeps idle Orca structured chat reachable after child CLI PID exits and prunes once Orca closes it", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  try {
    const stateFile = path.join(sb.root, "chat-state.txt");
    fs.writeFileSync(stateFile, "done");
    const fakeOrca = writeFakeOrcaCli(
      sb.root,
      `(args) => {
        const state = fs.readFileSync(${JSON.stringify(stateFile)}, "utf8").trim();
        if (args[0] === "status") {
          return { stdout: { ok: true, result: { caller: { orcaSessionId: "orca_session_id:idle-chat-5555", live: true } } } };
        }
        if (args[0] === "agent" && args[1] === "list") {
          const agents = state === "closed"
            ? []
            : [{ orcaSessionId: "idle-chat-5555", kind: "chat", agent: "antigravity", state, worktreeId: "r1::/tmp/idle-proj" }];
          return { stdout: { ok: true, result: { agents, hostScope: { hostIds: ["local"], omittedHostSelectors: [] } } } };
        }
        if (args[0] === "agent" && args[1] === "show") {
          const places = state === "closed"
            ? []
            : [{ orcaSessionId: "idle-chat-5555", kind: "chat", agent: "antigravity", state }];
          return { stdout: { ok: true, result: { orcaSessionId: "idle-chat-5555", kind: "chat", places } } };
        }
        if (args[0] === "agent" && args[1] === "send") {
          return { stdout: { ok: true, result: { accepted: true, requestId: "req-idle-wake" } } };
        }
        return { stdout: { ok: true, result: {} } };
      }`,
    );
    const orcaEnv = makeOrcaEnv(sb, fakeOrca, { ORCA_STRUCTURED_SESSION: "1", ORCA_CLI_COMMAND: fakeOrca });

    await runBus(["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "session-start"], {
      env: orcaEnv,
      input: JSON.stringify({ conversationId: "agy-idle-peer", cwd: "/tmp/idle-proj" }),
    });

    // Terminate the underlying CLI process to simulate Orca putting a `state: "done"` chat to sleep
    sleeper.kill("SIGKILL");
    await new Promise((r) => sleeper.once("exit", r));

    const listed = JSON.parse((await runBus(["list", "--local", "--json"], { env: orcaEnv })).stdout);
    assert.equal(listed.peers.length, 1, "sleeping Orca chat must remain listed when Orca still tracks it");
    assert.equal(listed.peers[0].id, "antigravity-agy-idle-peer");
    assert.equal(listed.peers[0].pidAlive, false);
    assert.equal(listed.peers[0].orca.state, "done");

    // Sending wakes the sleeping Orca chat cleanly
    const wakeRes = JSON.parse(
      (await runBus(["send", "--to", "antigravity-agy-idle-peer", "--message", "Wake up from done state"], { env: orcaEnv })).stdout,
    );
    assert.equal(wakeRes.wake.ok, true);
    assert.equal(wakeRes.wake.mode, "orca-agent-send");

    // Once Orca reports the chat closed, delivery fails and prunes stale metadata
    fs.writeFileSync(stateFile, "closed");
    await assert.rejects(
      () => runBus(["send", "--to", "antigravity-agy-idle-peer", "--message", "Closed chat"], { env: orcaEnv }),
      /orca-session-closed/,
    );
    assert.equal(
      fs.existsSync(path.join(sb.env.AGENT_BUS_HOME, "peers", "antigravity-agy-idle-peer", "peer.json")),
      false,
      "closed Orca peer metadata must be removed",
    );
  } finally {
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("keeps Claude native socket priority in Orca, falls back to Orca on refused/unconfirmed sockets, and supports --transport overrides", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  const okSock = path.join(sb.root, "ok.sock");
  const refusedSock = path.join(sb.root, "refused.sock");
  const unconfSock = path.join(sb.root, "unconf.sock");
  const sendsLog = path.join(sb.root, "claude-orca-sends.jsonl");
  let delayedSocketPayload = "";

  const okServer = net.createServer((conn) => {
    conn.on("data", () => {
      conn.write('{"status":"delivered"}\n');
      conn.end();
    });
  });
  const refusedServer = net.createServer((conn) => {
    conn.on("data", () => {
      conn.write('{"status":"refused"}\n');
      conn.end();
    });
  });
  const unconfServer = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n").filter(Boolean);
      if (lines.length >= 1) {
        try {
          delayedSocketPayload = JSON.parse(lines[lines.length - 1]).message.content;
        } catch {
          // Ignore partial chunks
        }
      }
      // Close without ack line -> triggers claude-socket-unconfirmed
      conn.end();
    });
  });

  await new Promise((r) => okServer.listen(okSock, r));
  await new Promise((r) => refusedServer.listen(refusedSock, r));
  await new Promise((r) => unconfServer.listen(unconfSock, r));
  try {
    const fakeOrca = writeFakeOrcaCli(
      sb.root,
      `(args) => {
        if (args[0] === "status") {
          return { stdout: { ok: true, result: { caller: { orcaSessionId: "orca_session_id:claude-orca-7777", live: true } } } };
        }
        if (args[0] === "agent" && args[1] === "send") {
          fs.appendFileSync(${JSON.stringify(sendsLog)}, JSON.stringify(args) + "\\n");
          return { stdout: { ok: true, result: { accepted: true, requestId: "req-cc-fallback" } } };
        }
        return { stdout: { ok: true, result: {} } };
      }`,
    );
    const baseOrcaEnv = makeOrcaEnv(sb, fakeOrca, { ORCA_STRUCTURED_SESSION: "1", ORCA_CLI_COMMAND: fakeOrca });

    // 1. Healthy socket: native socket wins under --transport auto; Orca is NOT called
    await runBus(["hook", "--agent", "claude", "--pid", String(sleeper.pid), "session-start"], {
      env: { ...baseOrcaEnv, CLAUDE_CODE_MESSAGING_SOCKET: okSock },
      input: JSON.stringify({ session_id: "cc-ok", cwd: "/tmp/cc" }),
    });
    const okRes = JSON.parse(
      (await runBus(["send", "--to", "claude-cc-ok", "--message", "Native socket first"], { env: baseOrcaEnv })).stdout,
    );
    assert.equal(okRes.wake.mode, "claude-socket");
    assert.equal(fs.existsSync(sendsLog), false, "Orca should not be called when native Claude socket succeeds");

    // 2. Explicit --transport orca bypasses healthy socket and wakes via Orca
    const forcedOrcaRes = JSON.parse(
      (
        await runBus(["send", "--to", "claude-cc-ok", "--transport", "orca", "--message", "Forced Orca transport"], {
          env: baseOrcaEnv,
        })
      ).stdout,
    );
    assert.equal(forcedOrcaRes.wake.ok, true);
    assert.equal(forcedOrcaRes.wake.mode, "orca-agent-send");

    // 3. Refused socket falls back to Orca under --transport auto, but stays native under --transport native
    await runBus(["hook", "--agent", "claude", "--pid", String(sleeper.pid), "session-start"], {
      env: { ...baseOrcaEnv, CLAUDE_CODE_MESSAGING_SOCKET: refusedSock },
      input: JSON.stringify({ session_id: "cc-ref", cwd: "/tmp/cc" }),
    });
    const fbRes = JSON.parse(
      (await runBus(["send", "--to", "claude-cc-ref", "--message", "Fallback on refusal"], { env: baseOrcaEnv })).stdout,
    );
    assert.equal(fbRes.wake.ok, true);
    assert.equal(fbRes.wake.mode, "orca-agent-send");
    assert.equal(fbRes.wake.fallbackFrom, "claude-socket-refused");

    const nativeOnlyRes = JSON.parse(
      (
        await runBus(["send", "--to", "claude-cc-ref", "--transport", "native", "--message", "Stay native"], {
          env: baseOrcaEnv,
        })
      ).stdout,
    );
    assert.equal(nativeOnlyRes.wake.ok, false);
    assert.equal(nativeOnlyRes.wake.mode, "claude-socket-refused");

    // 4. Unconfirmed socket falls back to Orca; if delayed socket prompt fires UserPromptSubmit first,
    //    the wake turn's subsequent UserPromptSubmit injects NOTHING (zero duplicate).
    await runBus(["hook", "--agent", "claude", "--pid", String(sleeper.pid), "session-start"], {
      env: { ...baseOrcaEnv, CLAUDE_CODE_MESSAGING_SOCKET: unconfSock },
      input: JSON.stringify({ session_id: "cc-unconf", cwd: "/tmp/cc" }),
    });
    const unconfRes = JSON.parse(
      (await runBus(["send", "--to", "claude-cc-unconf", "--message", "Deduplicated fallback"], { env: baseOrcaEnv })).stdout,
    );
    assert.equal(unconfRes.wake.ok, true);
    assert.equal(unconfRes.wake.mode, "orca-agent-send");
    assert.equal(unconfRes.wake.fallbackFrom, "claude-socket-unconfirmed");
    assert.match(delayedSocketPayload, /\[agent-bus-id:m-/);

    // Delayed socket prompt arrives first and runs UserPromptSubmit -> marks seen & archives inbox copy
    const socketTurnHook = await runBus(
      ["hook", "--agent", "claude", "--pid", String(sleeper.pid), "inbox", "UserPromptSubmit"],
      {
        env: baseOrcaEnv,
        input: JSON.stringify({ session_id: "cc-unconf", cwd: "/tmp/cc", prompt: delayedSocketPayload }),
      },
    );
    assert.equal(socketTurnHook.stdout, "", "socket prompt carrying [agent-bus-id] must not double-inject from inbox");

    // Subsequent Orca wake-nudge turn runs UserPromptSubmit -> inbox is empty, zero duplicate
    const wakeTurnHook = await runBus(
      ["hook", "--agent", "claude", "--pid", String(sleeper.pid), "inbox", "UserPromptSubmit"],
      {
        env: baseOrcaEnv,
        input: JSON.stringify({ session_id: "cc-unconf", cwd: "/tmp/cc", prompt: "[agent-bus-wake] check inbox" }),
      },
    );
    assert.equal(wakeTurnHook.stdout, "", "wake turn after delayed socket delivery must emit nothing");
  } finally {
    okServer.close();
    refusedServer.close();
    unconfServer.close();
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("wakes remote SSH peer via stored Orca CLI and supports Orca terminal wakeup plus direct local and paired Orca transport", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  try {
    const opsLog = path.join(sb.root, "orca-ops.jsonl");
    const fakeOrca = writeFakeOrcaCli(
      sb.root,
      `(args, stdin) => {
        fs.appendFileSync(${JSON.stringify(opsLog)}, JSON.stringify({ args, stdin }) + "\\n");
        if (args[0] === "status") {
          return { stdout: { ok: true, result: { caller: { orcaSessionId: "orca_session_id:local-term-8888", live: true } } } };
        }
        if (args[0] === "agent" && args[1] === "list") {
          const envIdx = args.indexOf("--environment");
          const envName = envIdx >= 0 ? args[envIdx + 1] : null;
          if (envName === "wsl") {
            return {
              stdout: {
                ok: true,
                result: {
                  agents: [
                    {
                      orcaSessionId: "wsl-chat-aaaa",
                      kind: "chat",
                      agent: "antigravity",
                      state: "done",
                      worktreeId: "r-wsl::/home/alice/api",
                      workspace: "main",
                      repo: "api",
                    },
                  ],
                  hostScope: { hostIds: ["local"], omittedHostSelectors: [] },
                },
              },
            };
          }
          return {
            stdout: {
              ok: true,
              result: {
                agents: [
                  {
                    orcaSessionId: "local-chat-bbbb",
                    kind: "chat",
                    agent: "codex",
                    state: "done",
                    worktreeId: "r-local::/tmp/web",
                    workspace: "main",
                    repo: "web",
                  },
                ],
                hostScope: {
                  hostIds: ["local"],
                  omittedHostSelectors: [{ hostId: "runtime:wsl", selector: "--environment wsl" }],
                },
              },
            },
          };
        }
        if (args[0] === "agent" && args[1] === "send") {
          return { stdout: { ok: true, result: { accepted: true, requestId: "req-direct-1" } } };
        }
        if (args[0] === "orchestration" && args[1] === "send") {
          return { stdout: { ok: true, result: { messageId: "orch-msg-1" } } };
        }
        return { stdout: { ok: true, result: {} } };
      }`,
    );

    // 1. Orca terminal registration (ORCA_TERMINAL_HANDLE) + wakeup via `orca orchestration send`
    const termEnv = makeOrcaEnv(sb, fakeOrca, { ORCA_TERMINAL_HANDLE: "term_abc123", ORCA_CLI_COMMAND: fakeOrca });
    await runBus(["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "session-start"], {
      env: termEnv,
      input: JSON.stringify({ conversationId: "agy-orca-term", cwd: "/tmp/term-proj" }),
    });
    const termWake = JSON.parse(
      (await runBus(["send", "--to", "antigravity-agy-orca-term", "--message", "Terminal ping"], { env: termEnv })).stdout,
    );
    assert.equal(termWake.wake.ok, true);
    assert.equal(termWake.wake.mode, "orca-orchestration-send");
    assert.equal(termWake.wake.to, "term_abc123");

    // 2. Remote SSH endpoint (`ssh-endpoint.sh` has no ORCA_* env vars) wakes a registered Orca chat using wakeup.json's cliCommand
    const wslOrcaEnv = makeOrcaEnv(sb, fakeOrca, { ORCA_STRUCTURED_SESSION: "1", ORCA_CLI_COMMAND: fakeOrca });
    await runBus(
      [
        "register",
        "--agent",
        "antigravity",
        "--session",
        "wsl-ssh-target",
        "--pid",
        String(sleeper.pid),
        "--cwd",
        "/home/alice/api",
        "--orca-session",
        "orca_session_id:wsl-chat-ssh-1",
        "--orca-kind",
        "chat",
        "--orca-cli",
        fakeOrca,
      ],
      { env: wslOrcaEnv },
    );
    const sshDeliverEnv = { ...sb.env };
    delete sshDeliverEnv.AGENT_BUS_DISABLE_ORCA;
    const sshMsg = {
      id: "m-mx900000-aabbccdd",
      from: { id: "claude-mac", host: "spoof", cwd: "/tmp" },
      to: "antigravity-wsl-ssh-target",
      body: "Delivered over SSH then woken by Orca",
      createdAt: new Date().toISOString(),
    };
    const sshOut = await new Promise((resolve, reject) => {
      const child = execFile(
        "/bin/sh",
        [SSH_ENDPOINT, "--from-host", "mac-dev"],
        { env: { ...sshDeliverEnv, SSH_ORIGINAL_COMMAND: "deliver antigravity-wsl-ssh-target" } },
        (err, stdout) => (err ? reject(err) : resolve(stdout)),
      );
      child.stdin.write(`${JSON.stringify(sshMsg)}\n`);
      child.stdin.end();
    });
    const sshParsed = JSON.parse(sshOut);
    assert.equal(sshParsed.wake.ok, true);
    assert.equal(sshParsed.wake.mode, "orca-agent-send");
    assert.equal(sshParsed.wake.orcaSessionId, "orca_session_id:wsl-chat-ssh-1");

    // 3. `list --json` inside Orca discovers both local and paired (`wsl`) Orca sessions automatically
    const orcaListEnv = makeOrcaEnv(sb, fakeOrca, { ORCA_CLI_COMMAND: fakeOrca });
    const listed = JSON.parse((await runBus(["list", "--json"], { env: orcaListEnv })).stdout);
    assert.ok(listed.peers.some((p) => p.id === "orca_session_id:local-chat-bbbb" && p.transport === "orca"));
    assert.ok(listed.peers.some((p) => p.id === "orca_session_id:wsl-chat-aaaa" && p.host === "wsl" && p.transport === "orca"));

    // 4. Direct send to paired Orca chat (`orca_session_id:wsl-chat-aaaa@wsl`) uses `orca agent send --environment wsl`
    //    with `sender_check="orca-paired"`, and direct send to paired Orca terminal uses `orca orchestration send --on wsl`.
    const pairedChatRes = JSON.parse(
      (
        await runBus(["send", "--to", "orca_session_id:wsl-chat-aaaa@wsl", "--message", "Hello across Orca pairing"], {
          env: orcaListEnv,
        })
      ).stdout,
    );
    assert.equal(pairedChatRes.transport, "orca");
    assert.equal(pairedChatRes.wake.mode, "orca-agent-send");
    assert.equal(pairedChatRes.wake.environment, "wsl");

    const pairedTermRes = JSON.parse(
      (
        await runBus(["send", "--to", "term_wsl999@wsl", "--message", "Run tests in paired terminal"], {
          env: orcaListEnv,
        })
      ).stdout,
    );
    assert.equal(pairedTermRes.transport, "orca");
    assert.equal(pairedTermRes.wake.mode, "orca-orchestration-send");
    assert.equal(pairedTermRes.wake.environment, "wsl");

    // 5. Large direct payload (>32 KiB) automatically switches from argv `agent send` to stdin `orchestration send --body-file -`
    const largeBody = "L".repeat(35 * 1024);
    const largeRes = JSON.parse(
      (
        await runBus(["send", "--to", "orca_session_id:local-chat-bbbb", "--stdin"], {
          env: orcaListEnv,
          input: largeBody,
        })
      ).stdout,
    );
    assert.equal(largeRes.wake.mode, "orca-orchestration-send");

    const ops = fs
      .readFileSync(opsLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const pairedSendOp = ops.find((o) => o.args[0] === "agent" && o.args[1] === "send" && o.args.includes("wsl"));
    assert.ok(pairedSendOp, "paired Orca chat send must invoke orca agent send --environment wsl");
    assert.match(pairedSendOp.args[pairedSendOp.args.indexOf("--text") + 1], /sender_check="orca-paired"/);

    const pairedTermOp = ops.find((o) => o.args[0] === "orchestration" && o.args[1] === "send" && o.args.includes("term_wsl999"));
    assert.ok(pairedTermOp && pairedTermOp.args.includes("--on") && pairedTermOp.args.includes("wsl"));
    assert.match(pairedTermOp.stdin, /Run tests in paired terminal/);

    // 6. `status --json` reports Orca availability and paired environments
    const statusRes = JSON.parse((await runBus(["status", "--json"], { env: orcaListEnv })).stdout);
    assert.equal(statusRes.orca.available, true);
    assert.deepEqual(statusRes.orca.pairedEnvironments, ["wsl"]);
  } finally {
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("deduplicates Orca sessions against registered/SSH peers, falls back for Codex, skips already-seen resends, and rejects unsafe Orca flags", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  try {
    const sendsLog = path.join(sb.root, "dedup-sends.jsonl");
    const fakeOrca = writeFakeOrcaCli(
      sb.root,
      `(args) => {
        if (args[0] === "agent" && args[1] === "list") {
          const envIdx = args.indexOf("--environment");
          const envName = envIdx >= 0 ? args[envIdx + 1] : null;
          if (envName === "wsl") {
            return {
              stdout: {
                ok: true,
                result: {
                  agents: [
                    { orcaSessionId: "shared-wsl-1111", kind: "chat", agent: "codex", state: "done", worktreeId: "r::/home/alice/svc" },
                  ],
                  hostScope: { hostIds: ["local"], omittedHostSelectors: [] },
                },
              },
            };
          }
          return {
            stdout: {
              ok: true,
              result: {
                agents: [
                  { orcaSessionId: "shared-local-2222", kind: "chat", agent: "codex", state: "working", worktreeId: "r::/tmp/local-svc" },
                ],
                hostScope: {
                  hostIds: ["local"],
                  omittedHostSelectors: [{ hostId: "runtime:wsl", selector: "--environment wsl" }],
                },
              },
            },
          };
        }
        if (args[0] === "agent" && args[1] === "send") {
          fs.appendFileSync(${JSON.stringify(sendsLog)}, JSON.stringify(args) + "\\n");
          return { stdout: { ok: true, result: { accepted: true, requestId: "req-codex-fb" } } };
        }
        return { stdout: { ok: true, result: {} } };
      }`,
    );
    const fakeSsh = path.join(sb.root, "fake-ssh-orca.sh");
    fs.writeFileSync(
      fakeSsh,
      `#!/bin/sh
echo '{"peers":[{"id":"codex-wsl-1","agent":"codex","pid":9999,"cwd":"/home/alice/svc","hasSocket":false,"orca":{"sessionId":"orca_session_id:shared-wsl-1111","kind":"chat"}}]}'
`,
      { mode: 0o755 },
    );
    const brokenCodex = path.join(sb.root, "broken-codex.sh");
    fs.writeFileSync(brokenCodex, "#!/bin/sh\necho 'queue failed' >&2\nexit 1\n", { mode: 0o755 });

    fs.mkdirSync(sb.env.AGENT_BUS_HOME, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(sb.env.AGENT_BUS_HOME, "hosts.json"),
      JSON.stringify({ self: "mac-dev", remotes: { wsl: { ssh: "wsl-bus" } } }),
    );

    const orcaEnv = makeOrcaEnv(sb, fakeOrca, {
      ORCA_CLI_COMMAND: fakeOrca,
      AGENT_BUS_SSH_BIN: fakeSsh,
      AGENT_BUS_CODEX_BIN: brokenCodex,
    });

    await runBus(
      [
        "register",
        "--agent",
        "codex",
        "--session",
        "codex-local-1",
        "--pid",
        String(sleeper.pid),
        "--cwd",
        "/tmp/local-svc",
        "--orca-session",
        "orca_session_id:shared-local-2222",
        "--orca-kind",
        "chat",
        "--orca-cli",
        fakeOrca,
      ],
      { env: orcaEnv },
    );

    // 1. Both local and WSL peers share orcaSessionId with Orca agent list -> merged into 2 total peers, not 4!
    const listed = JSON.parse((await runBus(["list", "--json"], { env: orcaEnv })).stdout);
    assert.equal(listed.peers.length, 2, "Orca agent list entries matching registered/SSH peers must deduplicate");
    const localCodex = listed.peers.find((p) => p.id === "codex-codex-local-1");
    const wslCodex = listed.peers.find((p) => p.id === "codex-wsl-1");
    assert.equal(localCodex?.orca?.state, "working");
    assert.equal(wslCodex?.orca?.state, "done");

    // 2. Codex `codex queue` failure falls back cleanly to Orca `agent send`
    const fb = JSON.parse(
      (await runBus(["send", "--to", "codex-codex-local-1", "--message", "Fallback for Codex"], { env: orcaEnv })).stdout,
    );
    assert.equal(fb.wake.ok, true);
    assert.equal(fb.wake.mode, "orca-agent-send");
    assert.equal(fb.wake.fallbackFrom, "codex-queue-error");

    // 3. Re-delivering an already-seen message ID via deliver-stdin archives immediately without waking Orca again
    const pDir = path.join(sb.env.AGENT_BUS_HOME, "peers", "codex-codex-local-1");
    fs.writeFileSync(path.join(pDir, "seen", "m-already01-12345678.json"), JSON.stringify({ id: "m-already01-12345678" }));
    const sendsBefore = fs.readFileSync(sendsLog, "utf8").trim().split("\n").length;
    const resendOut = JSON.parse(
      (
        await runBus(["deliver-stdin", "codex-codex-local-1", "--from-host", "wsl"], {
          env: orcaEnv,
          input: JSON.stringify({
            id: "m-already01-12345678",
            from: { id: "codex-wsl-1", host: "wsl" },
            to: "codex-codex-local-1",
            body: "Already processed",
            createdAt: new Date().toISOString(),
          }),
        })
      ).stdout,
    );
    assert.equal(resendOut.wake.mode, "already-seen");
    const sendsAfter = fs.readFileSync(sendsLog, "utf8").trim().split("\n").length;
    assert.equal(sendsAfter, sendsBefore, "already-seen message must not trigger a second Orca wake");

    // 4. Unsafe Orca environment / session ID inputs are rejected
    await assert.rejects(
      () => runBus(["send", "--to", "orca_session_id:abc12345@-evil", "--message", "hi"], { env: orcaEnv }),
      /invalid Orca environment/,
    );
    await assert.rejects(
      () =>
        runBus(["send", "--to", "orca_session_id:abc12345", "--orca-env=--bad-flag", "--message", "hi"], {
          env: orcaEnv,
        }),
      /invalid Orca environment/,
    );
    await assert.rejects(
      () =>
        runBus(["send", "--to", "orca_session_id:abc12345", "--orca-env", "--bad-flag", "--message", "hi"], {
          env: orcaEnv,
        }),
      /missing value for --orca-env/,
    );
  } finally {
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("defers Orca wake while recipient is working, coalesces bursts while done, and wakes immediately after Stop marks idle", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  try {
    const stateFile = path.join(sb.root, "orca-live-state.txt");
    const sendsLog = path.join(sb.root, "coalesce-sends.jsonl");
    fs.writeFileSync(stateFile, "working");

    const fakeOrca = writeFakeOrcaCli(
      sb.root,
      `(args) => {
        const state = fs.readFileSync(${JSON.stringify(stateFile)}, "utf8").trim();
        if (args[0] === "status") {
          return { stdout: { ok: true, result: { caller: { orcaSessionId: "orca_session_id:burst-chat-4444", live: true } } } };
        }
        if (args[0] === "agent" && args[1] === "show") {
          return {
            stdout: {
              ok: true,
              result: {
                orcaSessionId: "burst-chat-4444",
                kind: "chat",
                places: [{ orcaSessionId: "burst-chat-4444", kind: "chat", agent: "antigravity", state }],
              },
            },
          };
        }
        if (args[0] === "agent" && args[1] === "send") {
          fs.appendFileSync(${JSON.stringify(sendsLog)}, JSON.stringify(args) + "\\n");
          return { stdout: { ok: true, result: { accepted: true, requestId: "req-burst" } } };
        }
        return { stdout: { ok: true, result: {} } };
      }`,
    );
    const orcaEnv = makeOrcaEnv(sb, fakeOrca, { ORCA_STRUCTURED_SESSION: "1", ORCA_CLI_COMMAND: fakeOrca });
    const countSends = () =>
      fs.existsSync(sendsLog) ? fs.readFileSync(sendsLog, "utf8").trim().split("\n").filter(Boolean).length : 0;

    // Register and start an active turn
    await runBus(["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "session-start"], {
      env: orcaEnv,
      input: JSON.stringify({ conversationId: "agy-burst", cwd: "/tmp/burst" }),
    });
    await runBus(["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "inbox", "PreInvocation"], {
      env: orcaEnv,
      input: JSON.stringify({ conversationId: "agy-burst", cwd: "/tmp/burst" }),
    });

    // 1. While recipient is actively working, 3 messages defer without calling `orca agent send`
    for (const text of ["Msg W1", "Msg W2", "Msg W3"]) {
      const r = JSON.parse(
        (await runBus(["send", "--to", "antigravity-agy-burst", "--message", text], { env: orcaEnv })).stdout,
      );
      assert.equal(r.wake.ok, true);
      assert.equal(r.wake.mode, "orca-working-deferred");
    }
    assert.equal(countSends(), 0, "no orca agent send should queue while recipient is mid-turn working");

    // Stop hook claims all 3 deferred messages in one shot and keeps turn active
    const stopContinue = JSON.parse(
      (
        await runBus(["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "turn-end", "Stop"], {
          env: orcaEnv,
          input: JSON.stringify({ conversationId: "agy-burst", cwd: "/tmp/burst" }),
        })
      ).stdout,
    );
    assert.equal(stopContinue.decision, "continue");
    assert.match(stopContinue.reason, /Msg W1/);
    assert.match(stopContinue.reason, /Msg W2/);
    assert.match(stopContinue.reason, /Msg W3/);

    // Next Stop with empty inbox writes turn-state.json = "idle"
    const stopIdle = await runBus(["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "turn-end", "Stop"], {
      env: orcaEnv,
      input: JSON.stringify({ conversationId: "agy-burst", cwd: "/tmp/burst" }),
    });
    assert.equal(stopIdle.stdout, "");

    // 2. Dekker race guard: even if Orca UI still reports "working" for a moment after Stop wrote "idle",
    //    a newly arriving message MUST wake via `orca agent send` instead of stranding!
    const postStopRes = JSON.parse(
      (await runBus(["send", "--to", "antigravity-agy-burst", "--message", "Post-stop arrival"], { env: orcaEnv })).stdout,
    );
    assert.equal(postStopRes.wake.mode, "orca-agent-send");
    assert.equal(countSends(), 1);

    // 3. Burst coalescing while idle/done: 3 concurrent follow-up messages before hook runs coalesce into 0 extra wakes!
    fs.writeFileSync(stateFile, "done");
    const burstResults = await Promise.all(
      ["Burst B1", "Burst B2", "Burst B3"].map((text) =>
        runBus(["send", "--to", "antigravity-agy-burst", "--message", text], { env: orcaEnv }).then((o) =>
          JSON.parse(o.stdout),
        ),
      ),
    );
    for (const r of burstResults) {
      assert.equal(r.wake.ok, true);
      assert.equal(r.wake.mode, "orca-wake-coalesced");
    }
    assert.equal(countSends(), 1, "burst while wake is already armed must coalesce to a single orca agent send");

    // Single PreInvocation drains all 4 unread messages together and clears orca-wake.json
    const wakeDrain = JSON.parse(
      (
        await runBus(["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "inbox", "PreInvocation"], {
          env: orcaEnv,
          input: JSON.stringify({ conversationId: "agy-burst", cwd: "/tmp/burst" }),
        })
      ).stdout,
    );
    assert.match(wakeDrain.injectSteps[0].userMessage, /Post-stop arrival/);
    assert.match(wakeDrain.injectSteps[0].userMessage, /Burst B1/);
    assert.match(wakeDrain.injectSteps[0].userMessage, /Burst B2/);
    assert.match(wakeDrain.injectSteps[0].userMessage, /Burst B3/);

    // 4. TTL expiry re-arms a fresh wake if an earlier wake was never consumed (e.g. dismissed in UI)
    const shortTtlEnv = { ...orcaEnv, AGENT_BUS_ORCA_WAKE_TTL_MS: "60" };
    await runBus(["send", "--to", "antigravity-agy-burst", "--message", "First idle msg"], { env: shortTtlEnv });
    assert.equal(countSends(), 2);
    await new Promise((r) => setTimeout(r, 90));
    const afterTtl = JSON.parse(
      (await runBus(["send", "--to", "antigravity-agy-burst", "--message", "After TTL"], { env: shortTtlEnv })).stdout,
    );
    assert.equal(afterTtl.wake.mode, "orca-agent-send");
    assert.equal(countSends(), 3);

    // 5. Explicit --force-wake bypasses coalescing
    const forced = JSON.parse(
      (
        await runBus(["send", "--to", "antigravity-agy-burst", "--force-wake", "--message", "Force wake now"], {
          env: orcaEnv,
        })
      ).stdout,
    );
    assert.equal(forced.wake.mode, "orca-agent-send");
    assert.equal(countSends(), 4);
  } finally {
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

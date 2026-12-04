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
  const env = {
    ...process.env,
    AGENT_BUS_HOME: path.join(root, "bus"),
    CLAUDE_CONFIG_DIR: path.join(root, "claude"),
    CODEX_HOME: path.join(root, "codex"),
    GEMINI_CONFIG_DIR: path.join(root, "gemini"),
  };
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return { root, env, cleanup };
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

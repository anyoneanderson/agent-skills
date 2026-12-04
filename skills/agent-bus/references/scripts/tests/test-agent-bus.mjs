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
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  return child;
}

test("records owning process PID and separates socketToken from peer.json when SessionStart runs via /bin/sh", async () => {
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
    assert.equal(peer.hasSocket, true);
    assert.ok(!peerRaw.includes(secret), "peer.json must never contain socketToken");
    assert.equal(wakeup.socketToken, secret);

    const { stdout: listJson } = await runBus(["list", "--local", "--json"], { env: sb.env });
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

test("rejects delivery and cleans up peer metadata when recorded procStart mismatches live process", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  try {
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
        "Mon Jan  1 00:00:00 1999",
        "--cwd",
        "/tmp",
      ],
      { env: sb.env },
    );

    await assert.rejects(
      () => runBus(["send", "--to", "antigravity-recycled-pid", "--message", "Should not deliver"], { env: sb.env }),
      /not active/,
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

test("delivers auth and user JSON to Claude Unix socket and suppresses duplicate injection when UserPromptSubmit runs", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  const sockPath = path.join(sb.root, "cc.sock");
  const received = [];
  const server = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      if (lines.length >= 3) {
        for (const l of lines.filter(Boolean)) received.push(JSON.parse(l));
        conn.write('{"status":"delivered"}\n');
        conn.end();
      }
    });
  });

  await new Promise((r) => server.listen(sockPath, r));
  try {
    await runBus(
      ["hook", "--agent", "claude", "--pid", String(sleeper.pid), "session-start"],
      {
        env: {
          ...sb.env,
          CLAUDE_CODE_MESSAGING_SOCKET: sockPath,
          CLAUDE_CODE_MESSAGING_TOKEN: "tok-xyz",
        },
        input: JSON.stringify({ session_id: "claude-live", cwd: "/tmp/proj" }),
      },
    );

    const sendRes = JSON.parse(
      (await runBus(["send", "--to", "claude-claude-live", "--from", "coord-1", "--message", "Schema ready"], { env: sb.env })).stdout,
    );
    assert.equal(sendRes.wake.mode, "claude-socket");
    assert.equal(received.length, 2);
    assert.deepEqual(received[0], { type: "auth", token: "tok-xyz" });
    assert.equal(received[1].type, "user");
    assert.match(received[1].message.content, /Schema ready/);

    const dupHook = await runBus(
      ["hook", "--agent", "claude", "--pid", String(sleeper.pid), "inbox", "UserPromptSubmit"],
      {
        env: sb.env,
        input: JSON.stringify({ session_id: "claude-live", cwd: "/tmp/proj", prompt: received[1].message.content }),
      },
    );
    assert.equal(dupHook.stdout, "", "socket-delivered prompt must not be re-injected by UserPromptSubmit");
  } finally {
    server.close();
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("invokes codex queue with thread UUID and formatted envelope when sending to a Codex peer", async () => {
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

    await runBus(
      ["register", "--agent", "codex", "--session", "01a23edd-1111", "--pid", String(sleeper.pid), "--cwd", "/tmp/api"],
      { env: sb.env },
    );

    const res = JSON.parse(
      (
        await runBus(["send", "--to", "codex-01a23edd-1111", "--message", "Run contract checks"], {
          env: { ...sb.env, AGENT_BUS_CODEX_BIN: fakeCodex },
        })
      ).stdout,
    );
    assert.equal(res.wake.mode, "codex-queue");
    const recordedArgs = JSON.parse(fs.readFileSync(logFile, "utf8"));
    assert.equal(recordedArgs[0], "queue");
    assert.equal(recordedArgs[1], "--thread");
    assert.equal(recordedArgs[2], "01a23edd-1111");
    assert.equal(recordedArgs[3], "--message");
    assert.match(recordedArgs[4], /Run contract checks/);
  } finally {
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("wakes Antigravity watcher with exit 0 on message arrival and formats PreInvocation and Stop hooks", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  try {
    await runBus(
      ["register", "--agent", "antigravity", "--session", "agy-conv-1", "--pid", String(sleeper.pid), "--cwd", "/tmp/ui"],
      { env: sb.env },
    );

    const watcher = spawn("node", [BUS_SCRIPT, "watch", "--peer", "antigravity-agy-conv-1"], { env: sb.env });
    const exitPromise = new Promise((resolve) => watcher.once("exit", (code) => resolve(code)));
    await new Promise((r) => setTimeout(r, 150));

    await runBus(["send", "--to", "antigravity-agy-conv-1", "--message", "UI review complete"], { env: sb.env });
    const watchExit = await exitPromise;
    assert.equal(watchExit, 0);

    const preInv = JSON.parse(
      (
        await runBus(["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "inbox", "PreInvocation"], {
          env: sb.env,
          input: JSON.stringify({ conversationId: "agy-conv-1", cwd: "/tmp/ui" }),
        })
      ).stdout,
    );
    assert.match(preInv.injectSteps[0].userMessage, /UI review complete/);

    // Verify Stop hook shape on a second message
    await runBus(["send", "--to", "antigravity-agy-conv-1", "--message", "Follow-up item"], { env: sb.env });
    const stopOut = JSON.parse(
      (
        await runBus(["hook", "--agent", "antigravity", "--pid", String(sleeper.pid), "turn-end", "Stop"], {
          env: sb.env,
          input: JSON.stringify({ conversationId: "agy-conv-1", cwd: "/tmp/ui" }),
        })
      ).stdout,
    );
    assert.equal(stopOut.decision, "continue");
    assert.match(stopOut.reason, /Follow-up item/);
  } finally {
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("exits Antigravity watcher automatically when parent session PID terminates", async () => {
  const sb = makeSandbox();
  const parentProc = spawnSleeper();
  try {
    await runBus(
      ["register", "--agent", "antigravity", "--session", "agy-orphan-check", "--pid", String(parentProc.pid), "--cwd", "/tmp"],
      { env: sb.env },
    );

    const watcher = spawn("node", [BUS_SCRIPT, "watch", "--peer", "antigravity-agy-orphan-check"], { env: sb.env });
    const exitPromise = new Promise((resolve) => watcher.once("exit", (code) => resolve(code)));
    await new Promise((r) => setTimeout(r, 150));

    parentProc.kill("SIGKILL");
    const code = await exitPromise;
    assert.equal(code, 0);
  } finally {
    parentProc.kill("SIGKILL");
    sb.cleanup();
  }
});

test("reads unread and archived messages non-destructively when read runs", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  try {
    await runBus(["register", "--agent", "antigravity", "--session", "reader-1", "--pid", String(sleeper.pid), "--cwd", "/tmp"], {
      env: sb.env,
    });
    const sent = JSON.parse(
      (await runBus(["send", "--to", "antigravity-reader-1", "--message", "Check line 42"], { env: sb.env })).stdout,
    );

    const unreadList = JSON.parse(
      (await runBus(["read", "--peer", "antigravity-reader-1", "--unread", "--json"], { env: sb.env })).stdout,
    );
    assert.equal(unreadList.messages.length, 1);
    assert.equal(unreadList.messages[0].id, sent.id);

    const single = JSON.parse(
      (await runBus(["read", "--peer", "antigravity-reader-1", "--id", sent.id], { env: sb.env })).stdout,
    );
    assert.equal(single.body, "Check line 42");
    assert.equal(single.status, "unread");
  } finally {
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

test("allows list and deliver, overrides spoofed from.host, and rejects arbitrary commands when ssh-endpoint runs", async () => {
  const sb = makeSandbox();
  const sleeper = spawnSleeper();
  try {
    await runBus(["register", "--agent", "antigravity", "--session", "ep-target", "--pid", String(sleeper.pid), "--cwd", "/tmp"], {
      env: sb.env,
    });

    // 1. Forbidden arbitrary command must fail with exit code 2
    await assert.rejects(
      () =>
        execFileAsync("/bin/sh", [SSH_ENDPOINT, "--from-host", "linux-box"], {
          env: { ...sb.env, SSH_ORIGINAL_COMMAND: "uname -a" },
        }),
      (err) => err.code === 2,
    );

    // 2. Shell metacharacter peerId must fail with exit code 2
    await assert.rejects(
      () =>
        execFileAsync("/bin/sh", [SSH_ENDPOINT], {
          env: { ...sb.env, SSH_ORIGINAL_COMMAND: "deliver bad;id" },
        }),
      (err) => err.code === 2,
    );

    // 3. Allowed list command succeeds
    const { stdout: listOut } = await execFileAsync("/bin/sh", [SSH_ENDPOINT], {
      env: { ...sb.env, SSH_ORIGINAL_COMMAND: "list" },
    });
    assert.equal(JSON.parse(listOut).peers.length, 1);

    // 4. Allowed deliver overrides spoofed from.host with --from-host value
    const spoofedMsg = {
      id: "m-mx8dfpxh-11223344",
      from: { id: "codex-1", host: "spoofed-host", cwd: "/tmp" },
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
    assert.equal(delivered.body, "Quote ' and \" and $HOME preserved safely");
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
# Skip -o flags and --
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

test("preserves existing hooks, sets crossSessionInbound, stays idempotent on repeat install, and restores cleanly on uninstall", async () => {
  const sb = makeSandbox();
  try {
    fs.mkdirSync(sb.env.CLAUDE_CONFIG_DIR, { recursive: true });
    fs.mkdirSync(sb.env.CODEX_HOME, { recursive: true });
    fs.mkdirSync(sb.env.GEMINI_CONFIG_DIR, { recursive: true });

    fs.writeFileSync(
      path.join(sb.env.CLAUDE_CONFIG_DIR, "settings.json"),
      JSON.stringify({
        language: "ja",
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "node /opt/existing-lint.mjs", timeout: 5 }] }],
        },
      }),
    );
    fs.writeFileSync(
      path.join(sb.env.GEMINI_CONFIG_DIR, "hooks.json"),
      JSON.stringify({
        "handover-session-start": {
          SessionStart: [{ type: "command", command: "node /opt/handover.mjs", timeout: 5 }],
        },
      }),
    );

    // Run install twice to verify idempotency
    await runBus(["install"], { env: sb.env });
    await runBus(["install"], { env: sb.env });

    const stInstalled = JSON.parse((await runBus(["status", "--json"], { env: sb.env })).stdout);
    assert.equal(stInstalled.clients.claude.installed, true);
    assert.equal(stInstalled.clients.claude.crossSessionInbound, "accept");
    assert.equal(stInstalled.clients.codex.installed, true);
    assert.equal(stInstalled.clients.antigravity.installed, true);

    const claudeAfterInstall = JSON.parse(fs.readFileSync(path.join(sb.env.CLAUDE_CONFIG_DIR, "settings.json"), "utf8"));
    assert.equal(claudeAfterInstall.hooks.Stop.length, 2, "must keep existing Stop hook and add exactly one agent-bus hook");
    assert.equal(claudeAfterInstall.hooks.SessionStart.length, 1, "repeat install must not duplicate SessionStart");

    // Uninstall and confirm existing hooks remain intact
    await runBus(["uninstall"], { env: sb.env });
    const stRemoved = JSON.parse((await runBus(["status", "--json"], { env: sb.env })).stdout);
    assert.equal(stRemoved.clients.claude.installed, false);
    assert.equal(stRemoved.clients.codex.installed, false);
    assert.equal(stRemoved.clients.antigravity.installed, false);

    const claudeAfterUninstall = JSON.parse(fs.readFileSync(path.join(sb.env.CLAUDE_CONFIG_DIR, "settings.json"), "utf8"));
    assert.equal(claudeAfterUninstall.hooks.Stop.length, 1);
    assert.match(claudeAfterUninstall.hooks.Stop[0].hooks[0].command, /existing-lint/);

    const agyAfterUninstall = JSON.parse(fs.readFileSync(path.join(sb.env.GEMINI_CONFIG_DIR, "hooks.json"), "utf8"));
    assert.ok(agyAfterUninstall["handover-session-start"]);
    assert.equal(agyAfterUninstall["agent-bus"], undefined);
  } finally {
    sb.cleanup();
  }
});

test("enforces 0700 directory permissions, 0600 file permissions, zero full-table ps calls, and zero private identifiers", async () => {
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
    const msgFiles = fs.readdirSync(path.join(pDir, "inbox"));
    assert.equal(fs.statSync(path.join(pDir, "inbox", msgFiles[0])).mode & 0o777, 0o600);

    // Ensure source never invokes full-table ps (-A / -e / aux)
    const busSource = fs.readFileSync(BUS_SCRIPT, "utf8");
    assert.doesNotMatch(busSource, /-[Aa]o\b|\bps\b[^;\n]*\s-(?:e|ef|aux)\b/);

    // Ensure no machine-private identifiers exist anywhere in skills/agent-bus/
    const walkFiles = (dir) => {
      const out = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkFiles(full));
        else out.push(full);
      }
      return out;
    };
    const forbidden = [os.userInfo().username, os.hostname().split(".")[0]].filter(
      (s) => s && s.length >= 4 && !["root", "user", "node", "test", "localhost"].includes(s.toLowerCase()),
    );
    for (const file of walkFiles(SKILL_DIR)) {
      const text = fs.readFileSync(file, "utf8");
      for (const word of forbidden) {
        assert.ok(
          !text.toLowerCase().includes(word.toLowerCase()),
          `file ${path.relative(SKILL_DIR, file)} must not contain host-private identifier "${word}"`,
        );
      }
    }
  } finally {
    sleeper.kill("SIGKILL");
    sb.cleanup();
  }
});

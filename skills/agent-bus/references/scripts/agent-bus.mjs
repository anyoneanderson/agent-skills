#!/usr/bin/env node
/**
 * agent-bus: Daemon-free, zero-ps-scan session messaging CLI and hook handler
 * for Claude Code, Codex CLI, and Antigravity CLI (agy).
 */

import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const PEER_ID_RE = /^[a-z0-9][a-z0-9._-]{1,120}$/i;
const HOST_ALIAS_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/i;
const SSH_TARGET_RE = /^[a-zA-Z0-9._@][a-zA-Z0-9._@:-]{0,127}$/;
const ORCA_SESSION_ID_RE = /^orca_session_id:[a-zA-Z0-9._-]{4,128}$/;
const ORCA_RAW_ID_RE = /^[a-zA-Z0-9._-]{4,128}$/;
const ORCA_TERMINAL_HANDLE_RE = /^term_[a-zA-Z0-9._-]{2,128}$/;
const ORCA_ENV_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const ORCA_KINDS = new Set(["chat", "terminal"]);
const SEND_TRANSPORTS = new Set(["auto", "orca", "native"]);
const ORCA_METHODS = new Set(["auto", "agent", "orchestration"]);
const MSG_ID_RE = /^m-[0-9a-z]+-[0-9a-f]+$/;
const MSG_FILE_RE = /^m-[0-9a-z]+-[0-9a-f]+\.json$/;
const MARKER_RE = /\[agent-bus-id:(m-[0-9a-z]+-[0-9a-f]+)\]/g;
const SUPPORTED_AGENTS = new Set(["claude", "codex", "antigravity"]);
const SHELL_OR_WRAPPER_RE = /(?:^|\/)(?:sh|zsh|bash|dash|node|agy-hook-runner(?:\.mjs)?)$/;
const MAX_WIRE_BYTES = 512 * 1024;
const MAX_RECORD_BYTES = MAX_WIRE_BYTES + 4096;
const ORCA_MAX_DIRECT_TEXT_BYTES = 32 * 1024;
const DEFAULT_ORCA_WAKE_TTL_MS = 60 * 1000;
const ARCHIVE_LIMIT = 100;
const SEEN_LIMIT = 200;

function busHome() {
  return process.env.AGENT_BUS_HOME?.trim() || path.join(os.homedir(), ".agent-bus");
}

function peersRoot() {
  return path.join(busHome(), "peers");
}

function validatePeerId(id) {
  if (typeof id !== "string" || !PEER_ID_RE.test(id) || id.includes("..")) {
    throw new Error(`validatePeerId: invalid peer id "${id}"`);
  }
  return id;
}

function validateHostAlias(alias) {
  if (typeof alias !== "string" || !HOST_ALIAS_RE.test(alias) || alias.includes("..")) {
    throw new Error(`validateHostAlias: invalid host alias "${alias}"`);
  }
  return alias;
}

function validateSshTarget(target) {
  if (typeof target !== "string" || target.startsWith("-") || !SSH_TARGET_RE.test(target)) {
    throw new Error(`validateSshTarget: invalid SSH destination "${target}"`);
  }
  return target;
}

function normalizeOrcaSessionId(raw) {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("..")) return undefined;
  if (ORCA_SESSION_ID_RE.test(trimmed)) return trimmed;
  if (ORCA_RAW_ID_RE.test(trimmed)) return `orca_session_id:${trimmed}`;
  return undefined;
}

function validateOrcaSessionId(raw) {
  const normalized = normalizeOrcaSessionId(raw);
  if (!normalized) {
    throw new Error(`validateOrcaSessionId: invalid Orca session id "${raw}"`);
  }
  return normalized;
}

function validateOrcaTerminalHandle(raw) {
  if (typeof raw !== "string") {
    throw new Error(`validateOrcaTerminalHandle: invalid Orca terminal handle "${raw}"`);
  }
  const trimmed = raw.trim();
  if (!ORCA_TERMINAL_HANDLE_RE.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`validateOrcaTerminalHandle: invalid Orca terminal handle "${raw}"`);
  }
  return trimmed;
}

function validateOrcaEnv(raw) {
  if (typeof raw !== "string") {
    throw new Error(`validateOrcaEnv: invalid Orca environment "${raw}"`);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-") || trimmed.includes("..") || !ORCA_ENV_RE.test(trimmed)) {
    throw new Error(`validateOrcaEnv: invalid Orca environment "${raw}"`);
  }
  return trimmed;
}

function isOrcaDisabled() {
  return process.env.AGENT_BUS_DISABLE_ORCA === "1";
}

function isRunningInOrcaEnv() {
  if (isOrcaDisabled()) return false;
  return Boolean(
    process.env.ORCA_STRUCTURED_SESSION === "1" ||
      process.env.ORCA_TERMINAL_HANDLE?.trim() ||
      process.env.ORCA_CLI_COMMAND?.trim() ||
      process.env.AGENT_BUS_ORCA_BIN?.trim(),
  );
}

function orcaCandidateBins(preferredBin) {
  if (isOrcaDisabled()) return [];
  const raw = [];
  const pushValid = (v) => {
    if (typeof v !== "string") return;
    const t = v.trim();
    if (!t || t.startsWith("-")) return;
    if (!raw.includes(t)) raw.push(t);
  };
  pushValid(process.env.AGENT_BUS_ORCA_BIN);
  pushValid(preferredBin);
  pushValid(process.env.ORCA_CLI_COMMAND);
  if (process.env.ORCA_DEV_REPO_ROOT?.trim()) {
    pushValid("orca-dev");
  }
  if (process.platform === "darwin") {
    pushValid("/Applications/Orca.app/Contents/Resources/bin/orca");
    pushValid("/usr/local/bin/orca");
    pushValid("/opt/homebrew/bin/orca");
    pushValid("orca");
  } else {
    // On Linux/WSL never invoke bare `orca` outside Orca's exported ORCA_CLI_COMMAND,
    // because `/usr/bin/orca` is the GNOME screen reader.
    pushValid(path.join(os.homedir(), ".local", "bin", "orca-ide"));
    pushValid("/usr/local/bin/orca-ide");
    pushValid("/usr/bin/orca-ide");
    pushValid("orca-ide");
  }
  return raw;
}

function execOrcaJson(args, { preferredBin, timeoutMs = 4000, stdinText } = {}) {
  const bins = orcaCandidateBins(preferredBin);
  if (bins.length === 0) {
    return Promise.resolve({ ok: false, error: "Orca CLI is disabled or unavailable" });
  }
  return (async () => {
    let lastErr;
    let lastBin = bins[0];
    for (const bin of bins) {
      lastBin = bin;
      try {
        const result = await new Promise((resolve, reject) => {
          const child = execFile(bin, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) {
              err.stdout = stdout;
              err.stderr = stderr;
              reject(err);
              return;
            }
            resolve({ stdout, stderr });
          });
          if (stdinText !== undefined) {
            child.stdin.write(stdinText);
          }
          child.stdin.end();
        });
        const trimmed = String(result.stdout || "").trim();
        let data;
        try {
          data = trimmed ? JSON.parse(trimmed) : {};
        } catch {
          return { ok: false, bin, error: `invalid JSON from Orca CLI: ${trimmed.slice(0, 160)}` };
        }
        if (data?.ok === false) {
          const detail = data?.error?.message || data?.error || trimmed.slice(0, 200);
          return { ok: false, bin, data, error: typeof detail === "string" ? detail : JSON.stringify(detail) };
        }
        return { ok: true, bin, data };
      } catch (err) {
        lastErr = err;
        if (err?.code === "ENOENT") continue;
        // Try to parse structured JSON error from stdout/stderr if Orca exited non-zero.
        const rawErr = String(err?.stdout || err?.stderr || err?.message || err).trim();
        try {
          const parsedErr = JSON.parse(rawErr);
          const msg = parsedErr?.error?.message || parsedErr?.error || rawErr;
          return { ok: false, bin, data: parsedErr, error: typeof msg === "string" ? msg : JSON.stringify(msg) };
        } catch {
          return { ok: false, bin, error: rawErr.slice(0, 240) };
        }
      }
    }
    return {
      ok: false,
      bin: lastBin,
      error: (lastErr?.stderr || lastErr?.message || "Orca CLI not found").trim(),
    };
  })();
}

function normalizePathForCompare(p) {
  if (typeof p !== "string" || !p.trim()) return "";
  const resolved = path.resolve(p.trim());
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function extractOrcaWorktreePath(agentRow) {
  if (typeof agentRow?.cwd === "string" && agentRow.cwd.trim()) return agentRow.cwd.trim();
  if (typeof agentRow?.worktreePath === "string" && agentRow.worktreePath.trim()) return agentRow.worktreePath.trim();
  if (typeof agentRow?.worktreeId === "string") {
    const idx = agentRow.worktreeId.indexOf("::");
    if (idx >= 0) return agentRow.worktreeId.slice(idx + 2).trim();
  }
  return "";
}

function parseOmittedOrcaEnvironments(hostScope) {
  const selectors = Array.isArray(hostScope?.omittedHostSelectors) ? hostScope.omittedHostSelectors : [];
  const envs = [];
  for (const item of selectors) {
    const raw = typeof item?.selector === "string" ? item.selector.trim() : "";
    const match = /^--environment\s+(\S+)$/.exec(raw);
    if (!match) continue;
    try {
      const envName = validateOrcaEnv(match[1]);
      if (envName !== "local" && !envs.includes(envName)) envs.push(envName);
    } catch {
      // Ignore malformed selectors.
    }
  }
  return envs;
}

async function fetchOrcaAgentList({ preferredBin, environment, timeoutMs = 3500 } = {}) {
  const args = ["agent", "list", "--json"];
  if (environment) {
    args.splice(2, 0, "--environment", validateOrcaEnv(environment));
  }
  const res = await execOrcaJson(args, { preferredBin, timeoutMs });
  if (!res.ok) return { ok: false, agents: [], omittedEnvs: [], error: res.error, bin: res.bin };
  const rawAgents = Array.isArray(res.data?.result?.agents) ? res.data.result.agents : [];
  const agents = [];
  for (const row of rawAgents) {
    const sessionId = normalizeOrcaSessionId(row?.orcaSessionId);
    if (!sessionId) continue;
    agents.push({
      sessionId,
      kind: ORCA_KINDS.has(row?.kind) ? row.kind : "chat",
      agent: typeof row?.agent === "string" ? row.agent : "unknown",
      state: typeof row?.state === "string" ? row.state : "unknown",
      cwd: extractOrcaWorktreePath(row),
      workspace: typeof row?.workspace === "string" ? row.workspace : undefined,
      repo: typeof row?.repo === "string" ? row.repo : undefined,
      title: typeof row?.title === "string" ? row.title : undefined,
      terminalHandle:
        typeof row?.terminalHandle === "string" && ORCA_TERMINAL_HANDLE_RE.test(row.terminalHandle)
          ? row.terminalHandle
          : undefined,
      environment: environment || undefined,
    });
  }
  return {
    ok: true,
    agents,
    omittedEnvs: parseOmittedOrcaEnvironments(res.data?.result?.hostScope),
    bin: res.bin,
  };
}

async function checkOrcaSessionLive({ orcaSessionId, preferredBin, environment, timeoutMs = 3000 }) {
  const normalized = validateOrcaSessionId(orcaSessionId);
  const args = ["agent", "show", normalized, "--json"];
  if (environment) {
    args.splice(3, 0, "--environment", validateOrcaEnv(environment));
  }
  const res = await execOrcaJson(args, { preferredBin, timeoutMs });
  if (res.ok) {
    const places = Array.isArray(res.data?.result?.places) ? res.data.result.places : [];
    return { state: places.length > 0 ? "live" : "closed", places, bin: res.bin };
  }
  // Fallback to `orca agent list --json` in case `agent show` failed on an older build.
  const listRes = await fetchOrcaAgentList({ preferredBin, environment, timeoutMs });
  if (!listRes.ok) {
    return { state: "error", error: res.error || listRes.error };
  }
  const found = listRes.agents.find((a) => a.sessionId === normalized);
  return found ? { state: "live", places: [found], bin: listRes.bin } : { state: "closed", places: [], bin: listRes.bin };
}

async function resolveCallerOrcaSessionId({ agent, kind, cwd, preferredBin, environment }) {
  const statusArgs = ["status", "--json"];
  if (environment) {
    statusArgs.splice(1, 0, "--environment", validateOrcaEnv(environment));
  }
  const statusRes = await execOrcaJson(statusArgs, { preferredBin, timeoutMs: 2500 });
  if (statusRes.ok) {
    const callerId = normalizeOrcaSessionId(statusRes.data?.result?.caller?.orcaSessionId);
    if (callerId) {
      return { sessionId: callerId, cliCommand: preferredBin || statusRes.bin };
    }
  }

  // Fallback for older Orca builds without `result.caller.orcaSessionId`:
  // match uniquely by kind + agent + normalized cwd (preferring state === "working").
  const listRes = await fetchOrcaAgentList({ preferredBin, environment, timeoutMs: 2500 });
  if (!listRes.ok) return { sessionId: undefined, cliCommand: preferredBin || statusRes.bin };
  const targetCwd = normalizePathForCompare(cwd);
  const matching = listRes.agents.filter((row) => {
    if (row.kind !== kind) return false;
    if (agent && row.agent !== agent) return false;
    if (targetCwd && row.cwd && normalizePathForCompare(row.cwd) !== targetCwd) return false;
    return true;
  });
  const working = matching.filter((row) => row.state === "working");
  const narrowed = working.length > 0 ? working : matching;
  if (narrowed.length === 1) {
    return { sessionId: narrowed[0].sessionId, cliCommand: preferredBin || listRes.bin };
  }
  return { sessionId: undefined, cliCommand: preferredBin || listRes.bin };
}

async function detectOrcaSessionContext({ agent, cwd, existingPeer, existingWake, explicit = {} } = {}) {
  if (isOrcaDisabled()) return undefined;
  const rawEnvHandle = process.env.ORCA_TERMINAL_HANDLE?.trim();
  const terminalHandle = explicit.terminalHandle
    ? validateOrcaTerminalHandle(explicit.terminalHandle)
    : rawEnvHandle && ORCA_TERMINAL_HANDLE_RE.test(rawEnvHandle)
      ? rawEnvHandle
      : undefined;
  const isStructured = explicit.kind === "chat" || process.env.ORCA_STRUCTURED_SESSION === "1";
  const explicitSessionId = explicit.sessionId ? validateOrcaSessionId(explicit.sessionId) : undefined;
  if (!explicitSessionId && !isStructured && !terminalHandle) {
    return undefined;
  }

  const kind =
    explicit.kind && ORCA_KINDS.has(explicit.kind)
      ? explicit.kind
      : isStructured
        ? "chat"
        : terminalHandle
          ? "terminal"
          : "chat";
  const rawEnv = explicit.environment ?? process.env.ORCA_ENVIRONMENT?.trim();
  const environment =
    rawEnv && rawEnv !== "local" && ORCA_ENV_RE.test(rawEnv) && !rawEnv.startsWith("-") ? rawEnv : undefined;
  const preferredBin =
    explicit.cliCommand?.trim() ||
    process.env.AGENT_BUS_ORCA_BIN?.trim() ||
    process.env.ORCA_CLI_COMMAND?.trim() ||
    existingWake?.orca?.cliCommand ||
    undefined;

  let sessionId = explicitSessionId;
  let resolvedBin = preferredBin;

  const canReuseExisting =
    !sessionId &&
    existingPeer?.orca?.sessionId &&
    existingPeer?.orca?.kind === kind &&
    (kind === "chat" || existingPeer?.orca?.terminalHandle === terminalHandle) &&
    (existingPeer?.orca?.environment || undefined) === environment;

  if (canReuseExisting) {
    sessionId = existingPeer.orca.sessionId;
  } else if (!sessionId) {
    const resolved = await resolveCallerOrcaSessionId({
      agent,
      kind,
      cwd,
      preferredBin,
      environment: explicit.environment ? environment : undefined,
    });
    sessionId = resolved.sessionId;
    if (!resolvedBin && resolved.cliCommand) resolvedBin = resolved.cliCommand;
  }

  if (!sessionId && !terminalHandle) return undefined;
  return {
    ...(sessionId ? { sessionId } : {}),
    kind,
    ...(terminalHandle ? { terminalHandle } : {}),
    ...(environment ? { environment } : {}),
    ...(resolvedBin ? { cliCommand: resolvedBin } : {}),
  };
}

function peerDir(id) {
  return path.join(peersRoot(), validatePeerId(id));
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Ignore chmod errors on filesystems without POSIX permissions.
  }
  return dir;
}

function writeJsonAtomic(filePath, value, mode = 0o600) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  try {
    fs.chmodSync(tmp, mode);
  } catch {
    // Ignore chmod errors on non-POSIX filesystems.
  }
  fs.renameSync(tmp, filePath);
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

function isPidAlive(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function normalizeProcStart(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}

function psCommandEnv() {
  return { ...process.env, LC_ALL: "C", LANG: "C" };
}

function psBin() {
  return process.env.AGENT_BUS_PS_BIN?.trim() || "ps";
}

/**
 * Query single-PID start time under C locale. Returns:
 * - `{ state: "ok", lstart }` when `ps -p` succeeds with non-empty output
 * - `{ state: "dead" }` when `ps -p` exits non-zero and `kill(pid, 0)` reports ESRCH
 * - `{ state: "error" }` when `ps` fails or times out while the PID still exists
 */
function querySinglePidLstart(pid) {
  if (process.env.AGENT_BUS_SKIP_PROCSTART_CHECK === "1") {
    return { state: "skipped", lstart: "" };
  }
  try {
    const out = execFileSync(psBin(), ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: psCommandEnv(),
      timeout: 1000,
    });
    const normalized = normalizeProcStart(out);
    if (!normalized) {
      return isPidAlive(pid) ? { state: "error", lstart: "" } : { state: "dead", lstart: "" };
    }
    return { state: "ok", lstart: normalized };
  } catch {
    return isPidAlive(pid) ? { state: "error", lstart: "" } : { state: "dead", lstart: "" };
  }
}

/**
 * Walk up to 5 parent hops using single-PID `ps -p` under LC_ALL=C (never scanning all processes)
 * so shell-wrapped hooks record the owning CLI process rather than transient `/bin/sh`.
 */
function resolveOwnerProcess(startPid = process.ppid) {
  let current = startPid;
  let best = { pid: startPid, procStart: "" };
  for (let hop = 0; hop < 5 && current > 1; hop += 1) {
    try {
      const out = execFileSync(psBin(), ["-o", "ppid=,lstart=,comm=", "-p", String(current)], {
        encoding: "utf8",
        env: psCommandEnv(),
        timeout: 1000,
      }).trim();
      const match = /^(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(out);
      if (!match) break;
      const ppid = Number(match[1]);
      const procStart = normalizeProcStart(match[2]);
      const comm = match[3].trim();
      best = { pid: current, procStart };
      if (/(?:^|\/)(?:claude|codex|agy|Antigravity)(?:$|\s|-)/i.test(comm)) {
        return best;
      }
      if (!SHELL_OR_WRAPPER_RE.test(comm)) {
        return best;
      }
      current = ppid;
    } catch {
      break;
    }
  }
  if (!best.procStart && best.pid > 1) {
    const fallback = querySinglePidLstart(best.pid);
    if (fallback.state === "ok") best.procStart = fallback.lstart;
  }
  return best;
}

function ancestorPids(startPid = process.ppid) {
  const pids = new Set([process.pid, startPid]);
  let current = startPid;
  for (let hop = 0; hop < 5 && current > 1; hop += 1) {
    try {
      const out = execFileSync(psBin(), ["-o", "ppid=", "-p", String(current)], {
        encoding: "utf8",
        env: psCommandEnv(),
        timeout: 1000,
      }).trim();
      const ppid = Number(out);
      if (!Number.isInteger(ppid) || ppid <= 1) break;
      pids.add(ppid);
      current = ppid;
    } catch {
      break;
    }
  }
  return pids;
}

function readHostsConfig() {
  const cfg = readJson(path.join(busHome(), "hosts.json"));
  const fallbackSelf = os.hostname().split(".")[0].toLowerCase().replace(/[^a-z0-9._-]/g, "-") || "localhost";
  const self = cfg?.self && HOST_ALIAS_RE.test(cfg.self) ? cfg.self : fallbackSelf;
  const remotes = cfg?.remotes && typeof cfg?.remotes === "object" ? cfg.remotes : {};
  return { self, remotes };
}

function localHostName() {
  return readHostsConfig().self;
}

function resolveSenderCheckMode(from) {
  if (from?.transport === "ssh") {
    return from?.hostAuthenticated === true ? "ssh-host-key" : "unverified";
  }
  if (from?.transport === "orca-paired") {
    return "orca-paired";
  }
  return from?.verifiedPeer === true ? "local-pid" : "unverified";
}

function formatEnvelope(msg) {
  const sender = msg.from?.host ? `${msg.from.id}@${msg.from.host}` : msg.from?.id || "unknown";
  const senderCheck = resolveSenderCheckMode(msg.from);
  const cwdAttr = msg.from?.cwd ? ` cwd="${String(msg.from.cwd).replace(/["<>]/g, "")}"` : "";
  return `<agent-bus-message from="${sender}" sender_check="${senderCheck}"${cwdAttr} sent="${msg.createdAt}"> [agent-bus-id:${msg.id}]\n${msg.body}\n</agent-bus-message>`;
}

function removeDeadPeerFiles(dir) {
  try {
    fs.rmSync(path.join(dir, "peer.json"), { force: true });
    fs.rmSync(path.join(dir, "wakeup.json"), { force: true });
    fs.rmSync(path.join(dir, "listener.json"), { force: true });
    fs.rmSync(path.join(dir, "orca-wake.json"), { force: true });
    fs.rmSync(path.join(dir, "turn-state.json"), { force: true });
  } catch {
    // Ignore concurrent cleanup races.
  }
}

function orcaWakeTtlMs() {
  const raw = Number(process.env.AGENT_BUS_ORCA_WAKE_TTL_MS);
  if (Number.isFinite(raw) && raw >= 0) return raw;
  return DEFAULT_ORCA_WAKE_TTL_MS;
}

function isFreshOrcaWake(record, nowMs = Date.now()) {
  const ttl = orcaWakeTtlMs();
  if (!record || ttl <= 0) return false;
  const armedAt = Number(record.armedAtMs);
  return Number.isFinite(armedAt) && nowMs - armedAt < ttl;
}

function clearOrcaWakeState(dir) {
  try {
    fs.rmSync(path.join(dir, "orca-wake.json"), { force: true });
  } catch {
    // Ignore concurrent cleanup races.
  }
}

function tryClaimOrcaWakeSlot(dir, msgId) {
  const ttl = orcaWakeTtlMs();
  if (ttl <= 0) return { claimed: true, token: null };
  const wakeFile = path.join(ensureDir(dir), "orca-wake.json");
  const token = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const payload = `${JSON.stringify({ token, msgId, pid: process.pid, armedAtMs: Date.now(), armedAt: new Date().toISOString() }, null, 2)}\n`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(wakeFile, payload, { flag: "wx", mode: 0o600 });
      try {
        fs.chmodSync(wakeFile, 0o600);
      } catch {
        // Ignore chmod errors on non-POSIX filesystems.
      }
      return { claimed: true, token };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      const existing = readJson(wakeFile);
      if (isFreshOrcaWake(existing)) {
        return { claimed: false, existing };
      }
      try {
        fs.rmSync(wakeFile, { force: true });
      } catch {
        // Retry once after best-effort stale lock removal.
      }
    }
  }
  return { claimed: false, existing: readJson(wakeFile) };
}

function updateOrcaWakeSlot(dir, token, extra) {
  if (!token) return;
  const wakeFile = path.join(dir, "orca-wake.json");
  const existing = readJson(wakeFile);
  if (existing?.token !== token) return;
  writeJsonAtomic(wakeFile, { ...existing, ...extra, updatedAt: new Date().toISOString() });
}

function releaseOrcaWakeSlot(dir, token) {
  if (!token) return;
  const wakeFile = path.join(dir, "orca-wake.json");
  const existing = readJson(wakeFile);
  if (existing?.token === token) {
    clearOrcaWakeState(dir);
  }
}

function readTurnState(dir) {
  return readJson(path.join(dir, "turn-state.json"));
}

function writeTurnState(dir, state) {
  writeJsonAtomic(path.join(ensureDir(dir), "turn-state.json"), {
    state,
    pid: process.pid,
    updatedAtMs: Date.now(),
    updatedAt: new Date().toISOString(),
  });
}

function buildPublicOrcaRecord(orca) {
  if (!orca || typeof orca !== "object") return undefined;
  const sessionId = normalizeOrcaSessionId(orca.sessionId);
  const kind = ORCA_KINDS.has(orca.kind) ? orca.kind : undefined;
  const terminalHandle =
    typeof orca.terminalHandle === "string" && ORCA_TERMINAL_HANDLE_RE.test(orca.terminalHandle)
      ? orca.terminalHandle
      : undefined;
  const environment =
    typeof orca.environment === "string" &&
    orca.environment !== "local" &&
    ORCA_ENV_RE.test(orca.environment) &&
    !orca.environment.startsWith("-")
      ? orca.environment
      : undefined;
  if (!sessionId && !terminalHandle) return undefined;
  return {
    ...(sessionId ? { sessionId } : {}),
    kind: kind || (terminalHandle ? "terminal" : "chat"),
    ...(terminalHandle ? { terminalHandle } : {}),
    ...(environment ? { environment } : {}),
  };
}

function registerPeer({ agent, sessionId, pid, procStart, cwd, transcriptPath, socketPath, socketToken, orca }) {
  if (!SUPPORTED_AGENTS.has(agent)) {
    throw new Error(`registerPeer: unsupported agent "${agent}"`);
  }
  const cleanSession = String(sessionId || `pid-${pid}`)
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 100);
  const id = validatePeerId(`${agent}-${cleanSession}`);
  const dir = peerDir(id);
  ensureDir(dir);
  ensureDir(path.join(dir, "inbox"));
  ensureDir(path.join(dir, "claiming"));
  ensureDir(path.join(dir, "archive"));
  ensureDir(path.join(dir, "seen"));

  const existing = readJson(path.join(dir, "peer.json"));
  const existingWake = readJson(path.join(dir, "wakeup.json"));
  const sameOwner = existing?.pid === pid;
  const effectiveSocket = socketPath || (sameOwner ? existingWake?.socketPath : undefined);
  const effectiveToken = socketToken || (sameOwner ? existingWake?.socketToken : undefined);

  const incomingPublicOrca = buildPublicOrcaRecord(orca);
  const preservedPublicOrca = sameOwner ? buildPublicOrcaRecord(existing?.orca || existingWake?.orca) : undefined;
  const effectivePublicOrca = incomingPublicOrca || preservedPublicOrca;
  const effectiveOrcaCli =
    (typeof orca?.cliCommand === "string" && orca.cliCommand.trim() && !orca.cliCommand.trim().startsWith("-")
      ? orca.cliCommand.trim()
      : undefined) ||
    (effectivePublicOrca && (sameOwner || incomingPublicOrca) ? existingWake?.orca?.cliCommand : undefined);

  if (effectiveSocket || effectivePublicOrca) {
    writeJsonAtomic(path.join(dir, "wakeup.json"), {
      ...(effectiveSocket ? { socketPath: effectiveSocket } : {}),
      ...(effectiveToken ? { socketToken: effectiveToken } : {}),
      ...(effectivePublicOrca
        ? {
            orca: {
              ...effectivePublicOrca,
              ...(effectiveOrcaCli ? { cliCommand: effectiveOrcaCli } : {}),
            },
          }
        : {}),
      updatedAt: new Date().toISOString(),
    });
  }

  let effectiveProcStart = normalizeProcStart(procStart) || (sameOwner ? normalizeProcStart(existing?.procStart) : "");
  if (!effectiveProcStart && pid > 1) {
    const queried = querySinglePidLstart(pid);
    if (queried.state === "ok") effectiveProcStart = queried.lstart;
  }

  const record = {
    id,
    agent,
    sessionId: sessionId || existing?.sessionId || null,
    pid,
    ...(effectiveProcStart ? { procStart: effectiveProcStart } : {}),
    cwd: cwd || existing?.cwd || process.cwd(),
    host: localHostName(),
    hasSocket: Boolean(effectiveSocket),
    ...(effectivePublicOrca ? { orca: effectivePublicOrca } : {}),
    ...(transcriptPath || existing?.transcriptPath
      ? { transcriptPath: transcriptPath || existing?.transcriptPath }
      : {}),
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(path.join(dir, "peer.json"), record);
  return record;
}

function listAliveLocalPeersSync() {
  const root = peersRoot();
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return [];
  }
  const alive = [];
  for (const entry of entries) {
    if (!PEER_ID_RE.test(entry.name)) continue;
    const dir = path.join(root, entry.name);
    const peer = readJson(path.join(dir, "peer.json"));
    if (!peer || !isPidAlive(peer.pid)) continue;
    const { socketPath: _sp, socketToken: _st, ...publicPeer } = peer;
    alive.push(publicPeer);
  }
  return alive;
}

async function listLocalPeers({ prefetchedOrca } = {}) {
  const root = peersRoot();
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return [];
  }

  let orcaFetchCache = prefetchedOrca || null;
  const getOrcaMap = async (preferredBin) => {
    if (!orcaFetchCache) {
      const res = await fetchOrcaAgentList({ preferredBin, timeoutMs: 3000 });
      const bySession = new Map();
      for (const a of res.agents) bySession.set(a.sessionId, a);
      orcaFetchCache = { ok: res.ok, bySession, agents: res.agents, omittedEnvs: res.omittedEnvs, error: res.error };
    }
    return orcaFetchCache;
  };

  const alive = [];
  for (const entry of entries) {
    if (!PEER_ID_RE.test(entry.name)) continue;
    const dir = path.join(root, entry.name);
    const peer = readJson(path.join(dir, "peer.json"));
    if (!peer) continue;
    const pidAlive = isPidAlive(peer.pid);
    const { socketPath: _sp, socketToken: _st, ...publicPeer } = peer;

    if (pidAlive) {
      const listener = readJson(path.join(dir, "listener.json"));
      const watching = Boolean(listener?.pid && isPidAlive(listener.pid));
      let enrichedOrca = publicPeer.orca;
      if (enrichedOrca?.sessionId && orcaFetchCache?.ok) {
        const matched = orcaFetchCache.bySession.get(enrichedOrca.sessionId);
        if (matched) {
          enrichedOrca = {
            ...enrichedOrca,
            state: matched.state,
            ...(matched.workspace ? { workspace: matched.workspace } : {}),
            ...(matched.repo ? { repo: matched.repo } : {}),
          };
        }
      }
      alive.push({ ...publicPeer, ...(enrichedOrca ? { orca: enrichedOrca } : {}), watching });
      continue;
    }

    // Orca structured chats may exit their child CLI process while idle (`state: "done"`)
    // and still wake cleanly via `orca agent send`. Verify against Orca before pruning!
    if (publicPeer.orca?.kind === "chat" && publicPeer.orca?.sessionId && !isOrcaDisabled()) {
      const wakeup = readJson(path.join(dir, "wakeup.json"));
      const orcaState = await getOrcaMap(wakeup?.orca?.cliCommand);
      if (orcaState.ok) {
        const matched = orcaState.bySession.get(publicPeer.orca.sessionId);
        if (matched) {
          alive.push({
            ...publicPeer,
            pidAlive: false,
            watching: false,
            orca: {
              ...publicPeer.orca,
              state: matched.state,
              ...(matched.workspace ? { workspace: matched.workspace } : {}),
              ...(matched.repo ? { repo: matched.repo } : {}),
            },
          });
          continue;
        }
        removeDeadPeerFiles(dir);
        continue;
      }
      // Transient Orca CLI failure: keep metadata intact instead of pruning blindly.
      continue;
    }

    removeDeadPeerFiles(dir);
  }
  return alive.sort((a, b) => a.id.localeCompare(b.id));
}

function sshBin() {
  return process.env.AGENT_BUS_SSH_BIN?.trim() || "ssh";
}

function makeOrcaDiscoveredPeer(agentRow, hostName, environment) {
  return {
    id: agentRow.sessionId,
    agent: agentRow.agent,
    sessionId: null,
    pid: null,
    cwd: agentRow.cwd || "",
    host: hostName,
    hasSocket: false,
    watching: false,
    transport: "orca",
    orca: {
      sessionId: agentRow.sessionId,
      kind: agentRow.kind,
      state: agentRow.state,
      ...(agentRow.terminalHandle ? { terminalHandle: agentRow.terminalHandle } : {}),
      ...(environment ? { environment } : {}),
      ...(agentRow.workspace ? { workspace: agentRow.workspace } : {}),
      ...(agentRow.repo ? { repo: agentRow.repo } : {}),
      ...(agentRow.title ? { title: agentRow.title } : {}),
    },
  };
}

function mergeOrcaAgentsIntoPeers(combined, orcaAgents, hostName, environment) {
  const bySession = new Map();
  for (const peer of combined) {
    if (peer.host === hostName && peer.orca?.sessionId) {
      bySession.set(peer.orca.sessionId, peer);
    }
  }
  for (const row of orcaAgents) {
    const existing = bySession.get(row.sessionId);
    if (existing) {
      existing.orca = {
        ...existing.orca,
        kind: row.kind,
        state: row.state,
        ...(row.terminalHandle ? { terminalHandle: row.terminalHandle } : {}),
        ...(environment ? { environment } : {}),
        ...(row.workspace ? { workspace: row.workspace } : {}),
        ...(row.repo ? { repo: row.repo } : {}),
        ...(row.title ? { title: row.title } : {}),
      };
      continue;
    }
    const discovered = makeOrcaDiscoveredPeer(row, hostName, environment);
    combined.push(discovered);
    bySession.set(row.sessionId, discovered);
  }
}

async function listAllPeers({
  localOnly = false,
  cwdFilter = "",
  agentFilter = "",
  includeOrca,
  orcaEnv = "",
} = {}) {
  const shouldQueryOrca =
    !isOrcaDisabled() &&
    includeOrca !== false &&
    (includeOrca === true || Boolean(orcaEnv) || (!localOnly && isRunningInOrcaEnv()));

  const errors = [];
  let prefetchedOrca = null;
  if (shouldQueryOrca && !orcaEnv) {
    const localOrca = await fetchOrcaAgentList({ timeoutMs: 3500 });
    if (localOrca.ok) {
      const bySession = new Map();
      for (const a of localOrca.agents) bySession.set(a.sessionId, a);
      prefetchedOrca = {
        ok: true,
        bySession,
        agents: localOrca.agents,
        omittedEnvs: localOrca.omittedEnvs,
      };
    } else if (includeOrca === true) {
      errors.push(`list orca local: ${localOrca.error}`);
    }
  }

  const local = orcaEnv ? [] : await listLocalPeers({ prefetchedOrca });
  let combined = [...local];

  if (prefetchedOrca?.ok) {
    mergeOrcaAgentsIntoPeers(combined, prefetchedOrca.agents, localHostName(), undefined);
  }

  if (!localOnly && !orcaEnv) {
    const cfg = readHostsConfig();
    const tasks = Object.entries(cfg.remotes).map(async ([hostAlias, info]) => {
      try {
        validateHostAlias(hostAlias);
        const rawTarget = typeof info === "string" ? info : info?.ssh;
        if (!rawTarget) return { peers: [], error: null };
        const sshTarget = validateSshTarget(rawTarget);
        const { stdout } = await execFileAsync(
          sshBin(),
          ["-o", "BatchMode=yes", "-o", "ConnectTimeout=3", "--", sshTarget, "list"],
          { timeout: 6000, maxBuffer: 1024 * 1024 },
        );
        const parsed = JSON.parse(stdout);
        const remotePeers = Array.isArray(parsed?.peers)
          ? parsed.peers.map((p) => {
              const { socketPath: _sp, socketToken: _st, ...safe } = p;
              return { ...safe, host: hostAlias };
            })
          : [];
        return { peers: remotePeers, error: null };
      } catch (err) {
        return {
          peers: [],
          error: `list remote "${hostAlias}": ${(err?.stderr || err?.message || String(err)).trim()}`,
        };
      }
    });

    const results = await Promise.all(tasks);
    for (const r of results) {
      combined.push(...r.peers);
      if (r.error) errors.push(r.error);
    }
  }

  if (shouldQueryOrca) {
    const targetEnvs = orcaEnv
      ? [validateOrcaEnv(orcaEnv)]
      : !localOnly && prefetchedOrca?.ok
        ? prefetchedOrca.omittedEnvs
        : [];
    if (targetEnvs.length > 0) {
      const orcaTasks = targetEnvs.map(async (envName) => {
        const res = await fetchOrcaAgentList({ environment: envName, timeoutMs: 4000 });
        return { envName, ...res };
      });
      const orcaResults = await Promise.all(orcaTasks);
      for (const r of orcaResults) {
        if (r.ok) {
          mergeOrcaAgentsIntoPeers(combined, r.agents, r.envName, r.envName);
        } else {
          errors.push(`list orca "${r.envName}": ${r.error}`);
        }
      }
    }
  }

  if (agentFilter) {
    combined = combined.filter((p) => p.agent === agentFilter);
  }
  if (cwdFilter) {
    combined = combined.filter((p) => typeof p.cwd === "string" && p.cwd.includes(cwdFilter));
  }
  return { peers: combined, errors };
}

function classifyClaudeSocketLine(rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed) return undefined;
  try {
    const obj = JSON.parse(trimmed);
    const tag = String(obj?.outcome ?? obj?.status ?? obj?.type ?? "").toLowerCase();
    if (obj?.ok === false || obj?.error || ["refused", "held", "expired", "failed", "error", "rejected"].includes(tag)) {
      return { ok: false, mode: `claude-socket-${tag || "rejected"}`, detail: trimmed.slice(0, 160) };
    }
    if (obj?.ok === true || ["delivered", "ok", "accepted", "queued"].includes(tag)) {
      return { ok: true, mode: "claude-socket", detail: trimmed.slice(0, 160) };
    }
  } catch {
    const lower = trimmed.toLowerCase();
    if (lower.includes("refused") || lower.includes("error") || lower.includes("held")) {
      return { ok: false, mode: "claude-socket-rejected", detail: trimmed.slice(0, 160) };
    }
    if (lower.includes("delivered") || lower === "ok") {
      return { ok: true, mode: "claude-socket", detail: trimmed.slice(0, 160) };
    }
  }
  return undefined;
}

function postClaudeSocket(sockPath, token, content, timeoutMs = 4000) {
  const lines = [JSON.stringify({ type: "user", message: { role: "user", content } })];
  if (token) lines.unshift(JSON.stringify({ type: "auth", token }));
  const payload = `${lines.join("\n")}\n`;

  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    let payloadWritten = false;
    let replyBuf = "";
    const socket = net.createConnection(sockPath);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      clearTimeout(graceTimer);
      socket.destroy();
      resolve(result);
    };
    const overallTimer = setTimeout(() => {
      finish(
        connected
          ? { ok: false, sentToSocket: payloadWritten, mode: "claude-socket-unconfirmed", detail: "timed out awaiting ack" }
          : { ok: false, sentToSocket: false, mode: "claude-socket-timeout", error: "connection timed out" },
      );
    }, timeoutMs);
    let graceTimer;
    socket.on("connect", () => {
      connected = true;
      socket.write(payload, (err) => {
        if (err) {
          finish({ ok: false, sentToSocket: false, mode: "claude-socket-error", error: err.message });
          return;
        }
        payloadWritten = true;
        graceTimer = setTimeout(
          () => finish({ ok: false, sentToSocket: true, mode: "claude-socket-unconfirmed", detail: "no ack before grace timeout" }),
          400,
        );
      });
    });
    socket.on("data", (chunk) => {
      replyBuf += chunk.toString("utf8");
      const parts = replyBuf.split("\n");
      replyBuf = parts.pop() ?? "";
      for (const line of parts) {
        const classified = classifyClaudeSocketLine(line);
        if (classified) {
          finish({ ...classified, sentToSocket: classified.ok });
          return;
        }
      }
    });
    socket.on("error", (err) => finish({ ok: false, sentToSocket: payloadWritten, mode: "claude-socket-error", error: err.message }));
    socket.on("close", () => {
      if (replyBuf.trim()) {
        const classified = classifyClaudeSocketLine(replyBuf);
        if (classified) {
          finish({ ...classified, sentToSocket: classified.ok });
          return;
        }
      }
      finish(
        connected
          ? { ok: false, sentToSocket: payloadWritten, mode: "claude-socket-unconfirmed", detail: "socket closed without ack" }
          : { ok: false, sentToSocket: false, mode: "claude-socket-error", error: "socket closed before connect" },
      );
    });
  });
}

function codexCandidateBins() {
  return [
    process.env.AGENT_BUS_CODEX_BIN?.trim(),
    process.env.CODEX_BIN?.trim(),
    path.join(os.homedir(), ".local", "share", "mise", "shims", "codex"),
    path.join(os.homedir(), ".local", "bin", "codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
    "codex",
  ].filter(Boolean);
}

async function wakeCodexQueue(threadId, formattedText) {
  let lastErr;
  for (const bin of codexCandidateBins()) {
    try {
      const { stdout } = await execFileAsync(
        bin,
        ["queue", "--thread", threadId, "--message", formattedText],
        { timeout: 10000, maxBuffer: 1024 * 1024 },
      );
      return { ok: true, mode: "codex-queue", detail: stdout.trim() };
    } catch (err) {
      lastErr = err;
      if (err?.code !== "ENOENT") break;
    }
  }
  return {
    ok: false,
    mode: "codex-queue-error",
    error: (lastErr?.stderr || lastErr?.message || String(lastErr)).trim(),
  };
}

async function verifyPeerProcessIdentity(dir, peer) {
  if (!peer) {
    removeDeadPeerFiles(dir);
    return { ok: false, reason: "not-running" };
  }

  let pidReason = null;
  if (!isPidAlive(peer.pid)) {
    pidReason = "not-running";
  } else {
    const recordedStart = normalizeProcStart(peer.procStart);
    if (recordedStart && process.env.AGENT_BUS_SKIP_PROCSTART_CHECK !== "1") {
      const queried = querySinglePidLstart(peer.pid);
      if (queried.state === "dead") {
        pidReason = "not-running";
      } else if (queried.state === "error") {
        // Keep metadata intact on transient ps failure, but fail closed rather than trusting PID alone.
        return { ok: false, reason: "process-identity-unverifiable" };
      } else if (queried.state === "ok" && queried.lstart !== recordedStart) {
        pidReason = "pid-recycled";
      }
    }
  }

  if (!pidReason) {
    return { ok: true, pidAlive: true };
  }

  // Orca structured chats may exit their child CLI process while idle (`state: "done"`).
  // Verify liveness directly against Orca before pruning, and keep `pidAlive: false` so
  // delivery never touches a stale/recycled PID's socket or watcher.
  if (peer.orca?.kind === "chat" && peer.orca?.sessionId && !isOrcaDisabled()) {
    const wakeup = readJson(path.join(dir, "wakeup.json"));
    const orcaCheck = await checkOrcaSessionLive({
      orcaSessionId: peer.orca.sessionId,
      preferredBin: wakeup?.orca?.cliCommand,
      environment: peer.orca.environment,
    });
    if (orcaCheck.state === "live") {
      return { ok: true, pidAlive: false, orcaLive: true, orcaPlaces: orcaCheck.places };
    }
    if (orcaCheck.state === "error") {
      return { ok: false, reason: "orca-session-unverifiable" };
    }
    removeDeadPeerFiles(dir);
    return { ok: false, reason: "orca-session-closed" };
  }

  removeDeadPeerFiles(dir);
  return { ok: false, reason: pidReason };
}

function pruneDirectoryByLimit(folder, filterFn, limit) {
  try {
    const files = fs.readdirSync(folder).filter(filterFn).sort();
    if (files.length <= limit) return;
    const excess = files.slice(0, files.length - limit);
    for (const f of excess) {
      fs.rmSync(path.join(folder, f), { force: true });
    }
  } catch {
    // Ignore pruning failures.
  }
}

function pruneArchive(dir) {
  pruneDirectoryByLimit(path.join(dir, "archive"), (f) => MSG_FILE_RE.test(f), ARCHIVE_LIMIT);
}

function recordSeenMessageIds(dir, ids) {
  if (!ids || ids.size === 0) return;
  const seenDir = ensureDir(path.join(dir, "seen"));
  const now = new Date().toISOString();
  for (const msgId of ids) {
    if (!MSG_ID_RE.test(msgId)) continue;
    writeJsonAtomic(path.join(seenDir, `${msgId}.json`), { id: msgId, seenAt: now });
  }
  pruneDirectoryByLimit(seenDir, (f) => MSG_FILE_RE.test(f), SEEN_LIMIT);
}

function isMessageSeen(dir, msgId) {
  return MSG_ID_RE.test(msgId) && fs.existsSync(path.join(dir, "seen", `${msgId}.json`));
}

function enforceWireSize(msg, limitBytes = MAX_WIRE_BYTES) {
  const encoded = `${JSON.stringify(msg)}\n`;
  const byteLen = Buffer.byteLength(encoded, "utf8");
  if (byteLen > limitBytes) {
    throw new Error(`enforceWireSize: serialized message is ${byteLen} bytes (limit ${limitBytes} bytes)`);
  }
  return encoded;
}

function storeFallbackOrArchiveIfSeen(dir, msg) {
  const inboxPath = path.join(ensureDir(path.join(dir, "inbox")), `${msg.id}.json`);
  const archivePath = path.join(ensureDir(path.join(dir, "archive")), `${msg.id}.json`);
  writeJsonAtomic(inboxPath, msg);
  // Reconcile with hook-side `seen/<msgId>.json` in case an unconfirmed wake already ran UserPromptSubmit.
  if (isMessageSeen(dir, msg.id)) {
    try {
      fs.renameSync(inboxPath, archivePath);
      pruneArchive(dir);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    return { queued: false };
  }
  return { queued: true };
}

function buildOrcaWakeNudge(targetPeerId, msg) {
  const sender = msg.from?.host ? `${msg.from.id}@${msg.from.host}` : msg.from?.id || "unknown";
  // Deliberately omit `[agent-bus-id:...]` and the message body so the recipient's inbox hook
  // injects the full `<agent-bus-message>` envelope(s) once without double-injection.
  return `[agent-bus-wake] New agent-bus message(s) arrived in your inbox (latest from ${sender}, id=${msg.id}). Read the injected <agent-bus-message> context; if none was injected, it was already processed in an earlier turn (check with: agent-bus read --peer ${targetPeerId} --unread).`;
}

async function wakeOrcaAgentSend({ orcaSessionId, text, cliCommand, environment }) {
  const normalizedId = validateOrcaSessionId(orcaSessionId);
  const args = ["agent", "send", "--id", normalizedId, "--text", text];
  if (environment) {
    args.push("--environment", validateOrcaEnv(environment));
  }
  args.push("--json");
  const res = await execOrcaJson(args, { preferredBin: cliCommand, timeoutMs: 10000 });
  if (res.ok && res.data?.result?.refused !== true) {
    return {
      ok: true,
      mode: "orca-agent-send",
      orcaSessionId: normalizedId,
      ...(environment ? { environment } : {}),
      ...(res.data?.result?.requestId ? { requestId: res.data.result.requestId } : {}),
    };
  }
  return {
    ok: false,
    mode: "orca-agent-send-error",
    orcaSessionId: normalizedId,
    ...(environment ? { environment } : {}),
    error: res.error || (res.data?.result?.reason ? String(res.data.result.reason) : "orca agent send failed"),
  };
}

async function wakeOrcaOrchestrationSend({ to, subject, body, cliCommand, onServer, type = "question" }) {
  const trimmedTo = typeof to === "string" ? to.trim() : "";
  if (!ORCA_SESSION_ID_RE.test(trimmedTo) && !ORCA_TERMINAL_HANDLE_RE.test(trimmedTo)) {
    throw new Error(`wakeOrcaOrchestrationSend: invalid Orca recipient "${to}"`);
  }
  const args = ["orchestration", "send", "--to", trimmedTo, "--type", type, "--subject", subject, "--body-file", "-"];
  if (onServer) {
    args.push("--on", validateOrcaEnv(onServer));
  }
  args.push("--json");
  const res = await execOrcaJson(args, { preferredBin: cliCommand, timeoutMs: 10000, stdinText: body });
  if (res.ok) {
    const msgId = res.data?.result?.messageId || res.data?.result?.id;
    return {
      ok: true,
      mode: "orca-orchestration-send",
      to: trimmedTo,
      ...(onServer ? { environment: onServer } : {}),
      ...(msgId ? { messageId: msgId } : {}),
    };
  }
  return {
    ok: false,
    mode: "orca-orchestration-send-error",
    to: trimmedTo,
    ...(onServer ? { environment: onServer } : {}),
    error: res.error || "orca orchestration send failed",
  };
}

async function tryWakeRegisteredPeerViaOrca(
  targetPeerId,
  peer,
  wakeup,
  msg,
  { fallbackFrom, orcaMethod = "auto", check = null, forceWake = false } = {},
) {
  const orcaInfo = wakeup?.orca || peer?.orca;
  if (!orcaInfo || isOrcaDisabled()) return null;
  const dir = peerDir(targetPeerId);
  const cliCommand = wakeup?.orca?.cliCommand;
  const environment = orcaInfo.environment;

  // Fast-path coalescing: if a wake nudge was already sent and the recipient's hook has not yet
  // cleared `orca-wake.json` (and TTL has not expired), skip queueing another Orca prompt.
  if (!forceWake) {
    const existingWake = readJson(path.join(dir, "orca-wake.json"));
    if (isFreshOrcaWake(existingWake)) {
      return {
        ok: true,
        mode: "orca-wake-coalesced",
        ...(orcaInfo.sessionId ? { orcaSessionId: orcaInfo.sessionId } : {}),
        ...(orcaInfo.terminalHandle ? { to: orcaInfo.terminalHandle } : {}),
        ...(environment ? { environment } : {}),
        ...(fallbackFrom ? { fallbackFrom } : {}),
      };
    }
  }

  // When an Orca structured chat is actively mid-turn (`state === "working"`) and its Stop hook
  // has not marked `turn-state.json` as `"idle"`, defer `orca agent send` because the already-queued
  // `inbox/` file will be injected by the current turn's next `PreInvocation` or `Stop` hook without
  // stacking duplicate `[agent-bus-wake]` prompts in Orca's chat input queue.
  if (!forceWake && orcaInfo.kind === "chat" && orcaInfo.sessionId && check?.pidAlive) {
    const turnState = readTurnState(dir);
    if (turnState?.state !== "idle") {
      let places = Array.isArray(check?.orcaPlaces) ? check.orcaPlaces : null;
      if (!places) {
        const liveCheck = await checkOrcaSessionLive({
          orcaSessionId: orcaInfo.sessionId,
          preferredBin: cliCommand,
          environment,
          timeoutMs: 2500,
        });
        if (liveCheck.state === "live") {
          places = liveCheck.places;
        }
      }
      if (Array.isArray(places) && places.some((p) => p?.state === "working")) {
        return {
          ok: true,
          mode: "orca-working-deferred",
          orcaSessionId: orcaInfo.sessionId,
          ...(environment ? { environment } : {}),
          ...(fallbackFrom ? { fallbackFrom } : {}),
        };
      }
    }
  }

  let claimToken = null;
  if (!forceWake) {
    const claim = tryClaimOrcaWakeSlot(dir, msg.id);
    if (!claim.claimed) {
      return {
        ok: true,
        mode: "orca-wake-coalesced",
        ...(orcaInfo.sessionId ? { orcaSessionId: orcaInfo.sessionId } : {}),
        ...(orcaInfo.terminalHandle ? { to: orcaInfo.terminalHandle } : {}),
        ...(environment ? { environment } : {}),
        ...(fallbackFrom ? { fallbackFrom } : {}),
      };
    }
    claimToken = claim.token;
  }

  const nudge = buildOrcaWakeNudge(targetPeerId, msg);
  let wake = null;
  try {
    if (orcaInfo.kind === "chat" && orcaInfo.sessionId) {
      if (orcaMethod === "orchestration") {
        wake = await wakeOrcaOrchestrationSend({
          to: orcaInfo.sessionId,
          subject: "agent-bus wake",
          body: nudge,
          cliCommand,
          onServer: environment,
        });
      } else {
        wake = await wakeOrcaAgentSend({
          orcaSessionId: orcaInfo.sessionId,
          text: nudge,
          cliCommand,
          environment,
        });
      }
    } else if (orcaInfo.kind === "terminal" && orcaInfo.terminalHandle) {
      wake = await wakeOrcaOrchestrationSend({
        to: orcaInfo.terminalHandle,
        subject: "agent-bus wake",
        body: nudge,
        cliCommand,
        onServer: environment,
      });
    }
  } catch (err) {
    releaseOrcaWakeSlot(dir, claimToken);
    throw err;
  }

  if (!wake) {
    releaseOrcaWakeSlot(dir, claimToken);
    return null;
  }
  if (wake.ok) {
    updateOrcaWakeSlot(dir, claimToken, {
      mode: wake.mode,
      ...(wake.requestId ? { requestId: wake.requestId } : {}),
      ...(wake.messageId ? { messageId: wake.messageId } : {}),
    });
  } else {
    releaseOrcaWakeSlot(dir, claimToken);
  }
  return fallbackFrom ? { ...wake, fallbackFrom } : wake;
}

/**
 * Deliver a message locally while preventing duplicate injection between direct wakeup
 * and concurrent ordinary prompts:
 * - Attempt direct wakeup (Claude socket or `codex queue`) BEFORE exposing the file in `inbox/`.
 * - When direct wakeup is confirmed (`wake.ok === true`), record the message directly in `archive/`
 *   so an ordinary prompt racing in parallel cannot claim and inject it a second time.
 * - For Orca structured chats / terminals (as primary wakeup for Antigravity without `watch`,
 *   as fallback when socket/`codex queue` fails or is unconfirmed, or when `--transport orca`),
 *   write the message to `inbox/` (reconciling `seen/<msgId>.json`) and send a short wake nudge
 *   via `orca agent send` / `orca orchestration send` so the recipient's hook injects `<agent-bus-message>` once.
 */
async function deliverLocal(targetPeerId, msg, { transport = "auto", orcaMethod = "auto", forceWake = false } = {}) {
  if (!SEND_TRANSPORTS.has(transport)) {
    throw new Error(`deliverLocal: unsupported transport "${transport}"`);
  }
  if (!ORCA_METHODS.has(orcaMethod)) {
    throw new Error(`deliverLocal: unsupported orca method "${orcaMethod}"`);
  }
  enforceWireSize(msg, MAX_RECORD_BYTES);
  const dir = peerDir(targetPeerId);
  const peer = readJson(path.join(dir, "peer.json"));
  const check = await verifyPeerProcessIdentity(dir, peer);
  if (!check.ok) {
    if (check.reason === "process-identity-unverifiable") {
      throw new Error(
        `deliverLocal: could not verify start time for peer "${targetPeerId}" (pid=${peer?.pid}); retry delivery`,
      );
    }
    if (check.reason === "orca-session-unverifiable") {
      throw new Error(
        `deliverLocal: could not verify Orca session "${peer?.orca?.sessionId}" for peer "${targetPeerId}"; retry delivery`,
      );
    }
    throw new Error(`deliverLocal: target peer "${targetPeerId}" is not active on ${localHostName()} (${check.reason})`);
  }

  ensureDir(path.join(dir, "inbox"));
  const archive = ensureDir(path.join(dir, "archive"));
  if (isMessageSeen(dir, msg.id)) {
    const archivePath = path.join(archive, `${msg.id}.json`);
    if (!fs.existsSync(archivePath)) {
      writeJsonAtomic(archivePath, msg);
      pruneArchive(dir);
    }
    return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake: { ok: true, mode: "already-seen" } };
  }
  const formatted = formatEnvelope(msg);
  const wakeup = readJson(path.join(dir, "wakeup.json"));
  const orcaInfo = wakeup?.orca || peer?.orca;
  const hasOrca = Boolean(
    !isOrcaDisabled() &&
      ((orcaInfo?.kind === "chat" && orcaInfo?.sessionId) ||
        (orcaInfo?.kind === "terminal" && orcaInfo?.terminalHandle)),
  );

  if (transport === "orca") {
    if (!hasOrca) {
      throw new Error(`deliverLocal: peer "${targetPeerId}" has no Orca session metadata for --transport orca`);
    }
    const { queued } = storeFallbackOrArchiveIfSeen(dir, msg);
    if (!queued) {
      return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake: { ok: true, mode: "already-seen" } };
    }
    const orcaWake = await tryWakeRegisteredPeerViaOrca(targetPeerId, peer, wakeup, msg, { orcaMethod, check, forceWake });
    return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake: orcaWake };
  }

  if (peer.agent === "claude") {
    if (check.pidAlive && wakeup?.socketPath && fs.existsSync(wakeup.socketPath)) {
      const { sentToSocket, ...wake } = await postClaudeSocket(wakeup.socketPath, wakeup.socketToken, formatted);
      if (wake.ok) {
        writeJsonAtomic(path.join(archive, `${msg.id}.json`), msg);
        pruneArchive(dir);
        return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake };
      }
      if (sentToSocket) {
        // When running in Orca, fall back to inbox + Orca wake nudge on unconfirmed socket writes:
        // Claude's UserPromptSubmit hook reconciles `[agent-bus-id:...]` in the socket prompt against
        // `seen/` + `inbox/`, ensuring at-most-once injection even if the socket delivers asynchronously.
        if (transport === "auto" && hasOrca) {
          const { queued } = storeFallbackOrArchiveIfSeen(dir, msg);
          if (!queued) {
            return {
              ok: true,
              id: msg.id,
              to: targetPeerId,
              host: localHostName(),
              wake: { ok: true, mode: "already-seen", fallbackFrom: wake.mode },
            };
          }
          const orcaWake = await tryWakeRegisteredPeerViaOrca(targetPeerId, peer, wakeup, msg, {
            fallbackFrom: wake.mode,
            orcaMethod,
            check,
            forceWake,
          });
          return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake: orcaWake };
        }
        // Without Orca: archive directly rather than risking a second delivery from `inbox/` on an ordinary prompt.
        writeJsonAtomic(path.join(archive, `${msg.id}.json`), msg);
        pruneArchive(dir);
        return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake };
      }
      const { queued } = storeFallbackOrArchiveIfSeen(dir, msg);
      if (queued && transport === "auto" && hasOrca) {
        const orcaWake = await tryWakeRegisteredPeerViaOrca(targetPeerId, peer, wakeup, msg, {
          fallbackFrom: wake.mode,
          orcaMethod,
          check,
          forceWake,
        });
        return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake: orcaWake };
      }
      return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake };
    }
    const { queued } = storeFallbackOrArchiveIfSeen(dir, msg);
    if (!queued) {
      return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake: { ok: true, mode: "already-seen" } };
    }
    if (transport === "auto" && hasOrca) {
      const orcaWake = await tryWakeRegisteredPeerViaOrca(targetPeerId, peer, wakeup, msg, { orcaMethod, check, forceWake });
      return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake: orcaWake };
    }
    return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake: { ok: true, mode: "inbox-queued" } };
  }

  if (peer.agent === "codex") {
    if (check.pidAlive && peer.sessionId) {
      const wake = await wakeCodexQueue(peer.sessionId, formatted);
      if (wake.ok) {
        writeJsonAtomic(path.join(archive, `${msg.id}.json`), msg);
        pruneArchive(dir);
        return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake };
      }
      const { queued } = storeFallbackOrArchiveIfSeen(dir, msg);
      if (queued && transport === "auto" && hasOrca) {
        const orcaWake = await tryWakeRegisteredPeerViaOrca(targetPeerId, peer, wakeup, msg, {
          fallbackFrom: wake.mode,
          orcaMethod,
          check,
          forceWake,
        });
        return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake: orcaWake };
      }
      return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake };
    }
    const { queued } = storeFallbackOrArchiveIfSeen(dir, msg);
    if (!queued) {
      return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake: { ok: true, mode: "already-seen" } };
    }
    if (transport === "auto" && hasOrca) {
      const orcaWake = await tryWakeRegisteredPeerViaOrca(targetPeerId, peer, wakeup, msg, { orcaMethod, check, forceWake });
      return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake: orcaWake };
    }
    return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake: { ok: true, mode: "inbox-queued" } };
  }

  const { queued } = storeFallbackOrArchiveIfSeen(dir, msg);
  if (!queued) {
    return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake: { ok: true, mode: "already-seen" } };
  }

  if (peer.agent === "antigravity") {
    const listener = readJson(path.join(dir, "listener.json"));
    const watching = Boolean(check.pidAlive && listener?.pid && isPidAlive(listener.pid));
    if (watching) {
      return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake: { ok: true, mode: "agy-watcher-armed" } };
    }
    if (transport === "auto" && hasOrca) {
      const orcaWake = await tryWakeRegisteredPeerViaOrca(targetPeerId, peer, wakeup, msg, { orcaMethod, check, forceWake });
      return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake: orcaWake };
    }
    return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake: { ok: true, mode: "agy-inbox-queued" } };
  }

  return { ok: true, id: msg.id, to: targetPeerId, host: localHostName(), wake: { ok: true, mode: "inbox-queued" } };
}

function recoverOrphanedClaims(dir) {
  const claimingDir = path.join(dir, "claiming");
  const inboxDir = path.join(dir, "inbox");
  let entries = [];
  try {
    entries = fs.readdirSync(claimingDir);
  } catch {
    return;
  }
  for (const name of entries) {
    const match = /^(\d+)-[0-9a-f]+-(m-[0-9a-z]+-[0-9a-f]+\.json)$/.exec(name);
    if (!match) continue;
    const claimPid = Number(match[1]);
    const originalFile = match[2];
    if (!isPidAlive(claimPid)) {
      try {
        ensureDir(inboxDir);
        fs.renameSync(path.join(claimingDir, name), path.join(inboxDir, originalFile));
      } catch {
        // Ignore concurrent recovery races.
      }
    }
  }
}

/**
 * Atomically stage unread messages into `claiming/<pid>-<nonce>-<file>` (outside `archive/` so
 * concurrent archive pruning can never delete a staged message before it is read), continue past
 * per-file errors without stranding earlier claims, and commit staged files to `archive/` via
 * `finalize()` only after hook output has been written.
 */
function stageUnreadMessages(id, alreadyDeliveredIds = new Set()) {
  const dir = peerDir(id);
  recoverOrphanedClaims(dir);
  recordSeenMessageIds(dir, alreadyDeliveredIds);

  const inbox = path.join(dir, "inbox");
  const claiming = ensureDir(path.join(dir, "claiming"));
  const archive = ensureDir(path.join(dir, "archive"));
  let files = [];
  try {
    files = fs.readdirSync(inbox).filter((f) => MSG_FILE_RE.test(f)).sort();
  } catch {
    return { messages: [], finalize: () => {} };
  }

  const nonce = crypto.randomBytes(4).toString("hex");
  const staged = [];
  const messages = [];

  for (const file of files) {
    const src = path.join(inbox, file);
    const stagePath = path.join(claiming, `${process.pid}-${nonce}-${file}`);
    try {
      fs.renameSync(src, stagePath);
    } catch (err) {
      if (err?.code === "ENOENT") {
        continue;
      }
      process.stderr.write(`agent-bus warn: could not claim "${file}" for "${id}": ${err.message}\n`);
      continue;
    }

    let rawStage;
    try {
      rawStage = fs.readFileSync(stagePath, "utf8");
    } catch (err) {
      // Preserve unread message on transient I/O failure rather than deleting the only copy.
      try {
        fs.renameSync(stagePath, src);
      } catch {
        // Leave in claiming/ for orphan recovery if inbox rename also fails.
      }
      process.stderr.write(`agent-bus warn: could not read staged "${file}" for "${id}": ${err.message}\n`);
      continue;
    }

    let msg;
    try {
      msg = JSON.parse(rawStage);
    } catch {
      fs.rmSync(stagePath, { force: true });
      continue;
    }
    if (!msg?.id) {
      fs.rmSync(stagePath, { force: true });
      continue;
    }
    if (alreadyDeliveredIds.has(msg.id) || isMessageSeen(dir, msg.id)) {
      try {
        fs.renameSync(stagePath, path.join(archive, file));
      } catch {
        // Keep seen marker so orphan recovery will archive rather than replay.
      }
      continue;
    }
    staged.push({ msgId: msg.id, stagePath, archivePath: path.join(archive, file) });
    messages.push(msg);
  }

  const finalize = () => {
    if (staged.length > 0) {
      // Record seen markers BEFORE archiving so a transient archive rename error cannot replay an emitted message.
      recordSeenMessageIds(dir, new Set(staged.map((s) => s.msgId)));
    }
    for (const item of staged) {
      try {
        fs.renameSync(item.stagePath, item.archivePath);
      } catch {
        // Staged file will be archived (not replayed) on next run via its seen marker.
      }
    }
    if (staged.length > 0) {
      pruneArchive(dir);
    }
  };

  const rollback = () => {
    for (const item of staged) {
      try {
        fs.renameSync(item.stagePath, path.join(inbox, path.basename(item.archivePath)));
      } catch {
        // Best-effort rollback on stdout failure.
      }
    }
  };

  return { messages, finalize, rollback };
}

function resolveSenderMetadata(explicitFrom) {
  const localPeers = listAliveLocalPeersSync();
  const ancestors = ancestorPids();
  if (explicitFrom) {
    const matched = localPeers.find((p) => p.id === explicitFrom && ancestors.has(p.pid));
    return {
      id: validatePeerId(explicitFrom),
      host: localHostName(),
      cwd: matched?.cwd || process.cwd(),
      verifiedPeer: Boolean(matched),
      transport: "local",
    };
  }
  const autoMatched = localPeers.find((p) => ancestors.has(p.pid));
  if (autoMatched) {
    return {
      id: autoMatched.id,
      host: localHostName(),
      cwd: autoMatched.cwd || process.cwd(),
      verifiedPeer: true,
      transport: "local",
    };
  }
  return {
    id: `cli-${process.ppid}`,
    host: localHostName(),
    cwd: process.cwd(),
    verifiedPeer: false,
    transport: "local",
  };
}

async function readStdinRaw(maxBytes = MAX_WIRE_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error(`readStdinRaw: input exceeded maximum size of ${maxBytes} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) {
        flags[arg.slice(2)] = argv[i + 1];
        i += 1;
      } else {
        flags[arg.slice(2)] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function writeStdoutConfirmed(line) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const onError = (err) => {
      if (settled) return;
      settled = true;
      process.stdout.removeListener("error", onError);
      reject(err);
    };
    process.stdout.once("error", onError);
    process.stdout.write(line, (err) => {
      if (settled) return;
      settled = true;
      process.stdout.removeListener("error", onError);
      if (err) reject(err);
      else resolve();
    });
  });
}

function extractSessionInfo(input) {
  const pick = (keys) => keys.map((k) => input?.[k]).find((v) => typeof v === "string" && v.length > 0);
  const firstArr = (v) => (Array.isArray(v) && typeof v[0] === "string" ? v[0] : undefined);
  return {
    sessionId:
      pick(["session_id", "sessionId", "conversation_id", "conversationId", "thread_id", "threadId"]) ||
      process.env.ANTIGRAVITY_CONVERSATION_ID?.trim(),
    cwd:
      pick(["cwd", "workspaceRoot", "project_dir", "projectDir"]) ||
      firstArr(input?.workspace_roots) ||
      firstArr(input?.workspacePaths),
    transcriptPath: pick(["transcriptPath", "transcript_path"]),
  };
}

async function handleHook(flags, positional) {
  const agent = flags.agent;
  if (!SUPPORTED_AGENTS.has(agent)) {
    throw new Error(`hook: unsupported --agent "${agent}" (expected claude, codex, or antigravity)`);
  }
  const action = positional[1];
  if (!["session-start", "inbox", "turn-end"].includes(action)) {
    throw new Error(`hook: unsupported action "${action}" (expected session-start, inbox, or turn-end)`);
  }
  const eventName = positional[2] || (agent === "antigravity" ? "PreInvocation" : "UserPromptSubmit");
  const raw = (await readStdinRaw()).trim();
  const input = raw ? JSON.parse(raw) : {};
  const info = extractSessionInfo(input);

  const owner = flags.pid
    ? {
        pid: Number(flags.pid),
        procStart:
          typeof flags["proc-start"] === "string"
            ? flags["proc-start"]
            : querySinglePidLstart(Number(flags.pid)).lstart,
      }
    : resolveOwnerProcess();

  const cleanSession = String(info.sessionId || `pid-${owner.pid}`)
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 100);
  const candidateId = validatePeerId(`${agent}-${cleanSession}`);
  const existingPeer = readJson(path.join(peerDir(candidateId), "peer.json"));
  const existingWake = readJson(path.join(peerDir(candidateId), "wakeup.json"));
  const orcaCtx = await detectOrcaSessionContext({
    agent,
    cwd: info.cwd || existingPeer?.cwd || process.cwd(),
    existingPeer,
    existingWake,
  });

  const peer = registerPeer({
    agent,
    sessionId: info.sessionId,
    pid: owner.pid,
    procStart: owner.procStart,
    cwd: info.cwd,
    transcriptPath: info.transcriptPath,
    socketPath: agent === "claude" ? process.env.CLAUDE_CODE_MESSAGING_SOCKET : undefined,
    socketToken: agent === "claude" ? process.env.CLAUDE_CODE_MESSAGING_TOKEN : undefined,
    orca: orcaCtx,
  });

  if (action === "session-start") return;

  const pDir = peerDir(peer.id);
  const seenMarkers = new Set();
  for (const match of raw.matchAll(MARKER_RE)) {
    seenMarkers.add(match[1]);
  }

  // Clear pending Orca wake state BEFORE reading `inbox/` (store-before-load barrier):
  // any message written before this unlink is guaranteed to be seen by `stageUnreadMessages`,
  // and any message written after this unlink sees no `orca-wake.json` and sends a fresh wake.
  if (action === "inbox") {
    writeTurnState(pDir, "active");
  }
  clearOrcaWakeState(pDir);

  let stagedBatch = stageUnreadMessages(peer.id, seenMarkers);
  if (stagedBatch.messages.length === 0) {
    stagedBatch.finalize();
    if (action === "turn-end") {
      // Dekker barrier for `orca-working-deferred`: write `"idle"` BEFORE one final `inbox/` check.
      // Any sender writing `inbox/` before `"idle"` is caught here; any sender reading after `"idle"`
      // sees `turnState.state === "idle"` and triggers `orca agent send`.
      writeTurnState(pDir, "idle");
      stagedBatch = stageUnreadMessages(peer.id, seenMarkers);
      if (stagedBatch.messages.length === 0) {
        stagedBatch.finalize();
        return;
      }
      writeTurnState(pDir, "active");
    } else {
      return;
    }
  } else if (action === "turn-end") {
    writeTurnState(pDir, "active");
  }

  const { messages, finalize, rollback } = stagedBatch;
  const formatted = messages.map((m) => formatEnvelope(m)).join("\n\n");
  try {
    let outLine = "";
    if (action === "inbox") {
      outLine =
        agent === "antigravity"
          ? `${JSON.stringify({ injectSteps: [{ userMessage: formatted }] })}\n`
          : `${JSON.stringify({ hookSpecificOutput: { hookEventName: eventName, additionalContext: formatted } })}\n`;
    } else if (action === "turn-end") {
      outLine =
        agent === "antigravity"
          ? `${JSON.stringify({ decision: "continue", reason: formatted })}\n`
          : `${JSON.stringify({ decision: "block", reason: formatted })}\n`;
    }
    if (outLine) {
      await writeStdoutConfirmed(outLine);
    }
    finalize();
  } catch (err) {
    rollback();
    throw err;
  }
}

function parseSendTarget(rawTo, flags) {
  const atIdx = rawTo.lastIndexOf("@");
  const head = atIdx > 0 ? rawTo.slice(0, atIdx) : rawTo;
  const suffixHost = atIdx > 0 ? rawTo.slice(atIdx + 1) : "";
  if (flags["orca-env"] === true) {
    throw new Error("send: missing value for --orca-env");
  }
  const explicitOrcaEnvRaw = typeof flags["orca-env"] === "string" ? flags["orca-env"].trim() : "";
  const explicitOrcaEnv = explicitOrcaEnvRaw && explicitOrcaEnvRaw !== "local" ? validateOrcaEnv(explicitOrcaEnvRaw) : undefined;

  if (ORCA_SESSION_ID_RE.test(head)) {
    const suffixEnv = suffixHost && suffixHost !== localHostName() && suffixHost !== "local" ? validateOrcaEnv(suffixHost) : undefined;
    if (explicitOrcaEnv && suffixEnv && explicitOrcaEnv !== suffixEnv) {
      throw new Error(`send: conflicting Orca environments "${suffixEnv}" and --orca-env "${explicitOrcaEnv}"`);
    }
    const orcaEnv = explicitOrcaEnv || suffixEnv;
    return {
      kind: "orca-chat",
      orcaSessionId: validateOrcaSessionId(head),
      orcaEnv,
      displayTo: head,
    };
  }

  if (ORCA_TERMINAL_HANDLE_RE.test(head)) {
    const suffixEnv = suffixHost && suffixHost !== localHostName() && suffixHost !== "local" ? validateOrcaEnv(suffixHost) : undefined;
    if (explicitOrcaEnv && suffixEnv && explicitOrcaEnv !== suffixEnv) {
      throw new Error(`send: conflicting Orca environments "${suffixEnv}" and --orca-env "${explicitOrcaEnv}"`);
    }
    const orcaEnv = explicitOrcaEnv || suffixEnv;
    return {
      kind: "orca-terminal",
      terminalHandle: validateOrcaTerminalHandle(head),
      orcaEnv,
      displayTo: head,
    };
  }

  return {
    kind: "peer",
    peerId: validatePeerId(head),
    host: suffixHost ? validateHostAlias(suffixHost) : localHostName(),
    explicitOrcaEnv,
  };
}

async function deliverOrcaDirect(target, msg, { orcaMethod = "auto" } = {}) {
  if (isOrcaDisabled()) {
    throw new Error("send: Orca transport is disabled by AGENT_BUS_DISABLE_ORCA=1");
  }
  enforceWireSize(msg, MAX_RECORD_BYTES);

  // When addressing a local Orca chat that is also registered in agent-bus, route through
  // `deliverLocal(..., { transport: "orca" })` so it retains inbox/archive/seen/hook semantics.
  // Pick the most recently updated matching peer so `/clear` rotations target the current session.
  if (target.kind === "orca-chat" && !target.orcaEnv && orcaMethod === "auto") {
    const localPeers = await listLocalPeers();
    const matched = localPeers
      .filter((p) => p.orca?.sessionId === target.orcaSessionId)
      .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))[0];
    if (matched) {
      return deliverLocal(matched.id, msg, { transport: "orca", orcaMethod });
    }
  }

  const outboundMsg = target.orcaEnv
    ? {
        ...msg,
        from: {
          ...msg.from,
          verifiedPeer: false,
          transport: "orca-paired",
        },
      }
    : msg;
  const formatted = formatEnvelope(outboundMsg);
  const senderLabel = outboundMsg.from?.host ? `${outboundMsg.from.id}@${outboundMsg.from.host}` : outboundMsg.from?.id || "agent-bus";
  const subject = `agent-bus message from ${senderLabel}`;

  let wake;
  if (target.kind === "orca-terminal") {
    wake = await wakeOrcaOrchestrationSend({
      to: target.terminalHandle,
      subject,
      body: formatted,
      onServer: target.orcaEnv,
    });
  } else if (orcaMethod === "orchestration" || Buffer.byteLength(formatted, "utf8") > ORCA_MAX_DIRECT_TEXT_BYTES) {
    wake = await wakeOrcaOrchestrationSend({
      to: target.orcaSessionId,
      subject,
      body: formatted,
      onServer: target.orcaEnv,
    });
  } else {
    wake = await wakeOrcaAgentSend({
      orcaSessionId: target.orcaSessionId,
      text: formatted,
      environment: target.orcaEnv,
    });
  }

  if (!wake.ok) {
    throw new Error(`send via orca "${target.displayTo}": ${wake.error}`);
  }
  return {
    ok: true,
    id: msg.id,
    to: target.displayTo,
    host: target.orcaEnv || localHostName(),
    transport: "orca",
    wake,
  };
}

async function handleSend(flags) {
  const rawTo = flags.to;
  const body = flags.stdin ? (await readStdinRaw()).trimEnd() : flags.message;
  if (!rawTo || typeof body !== "string" || !body.trim()) {
    throw new Error(
      "send: missing --to or message text (usage: agent-bus send --to <peerId[@host]|orca_session_id:<id>[@env]|term_<handle>[@env]> --message <text>)",
    );
  }

  const transport = typeof flags.transport === "string" ? flags.transport.trim() : "auto";
  if (!SEND_TRANSPORTS.has(transport)) {
    throw new Error(`send: unsupported --transport "${transport}" (expected auto, orca, or native)`);
  }
  const orcaMethod = typeof flags["orca-method"] === "string" ? flags["orca-method"].trim() : "auto";
  if (!ORCA_METHODS.has(orcaMethod)) {
    throw new Error(`send: unsupported --orca-method "${orcaMethod}" (expected auto, agent, or orchestration)`);
  }

  const target = parseSendTarget(rawTo, flags);
  const msg = {
    id: `m-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`,
    from: resolveSenderMetadata(typeof flags.from === "string" ? flags.from : undefined),
    to: target.kind === "peer" ? target.peerId : target.displayTo,
    body,
    createdAt: new Date().toISOString(),
  };

  const wirePayload = enforceWireSize(msg);

  if (target.kind === "orca-chat" || target.kind === "orca-terminal") {
    if (transport === "native") {
      throw new Error(`send: --transport native cannot target Orca address "${rawTo}"`);
    }
    const res = await deliverOrcaDirect(target, msg, { orcaMethod });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (target.host === localHostName()) {
    const res = await deliverLocal(target.peerId, msg, {
      transport,
      orcaMethod,
      forceWake: Boolean(flags["force-wake"]),
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (transport === "orca") {
    // Resolve the remote peer's Orca target via SSH list if configured, then send directly through local Orca pairing.
    const cfg = readHostsConfig();
    const remoteEntry = cfg.remotes?.[target.host];
    const rawSsh = typeof remoteEntry === "string" ? remoteEntry : remoteEntry?.ssh;
    let resolvedTarget = null;
    if (rawSsh) {
      const sshTarget = validateSshTarget(rawSsh);
      const { stdout } = await execFileAsync(
        sshBin(),
        ["-o", "BatchMode=yes", "-o", "ConnectTimeout=3", "--", sshTarget, "list"],
        { timeout: 6000, maxBuffer: 1024 * 1024 },
      );
      const parsed = JSON.parse(stdout);
      const matched = Array.isArray(parsed?.peers) ? parsed.peers.find((p) => p.id === target.peerId) : null;
      if (matched?.orca?.kind === "chat" && matched?.orca?.sessionId) {
        resolvedTarget = {
          kind: "orca-chat",
          orcaSessionId: validateOrcaSessionId(matched.orca.sessionId),
          orcaEnv: target.explicitOrcaEnv || validateOrcaEnv(target.host),
          displayTo: validateOrcaSessionId(matched.orca.sessionId),
        };
      } else if (matched?.orca?.kind === "terminal" && matched?.orca?.terminalHandle) {
        resolvedTarget = {
          kind: "orca-terminal",
          terminalHandle: validateOrcaTerminalHandle(matched.orca.terminalHandle),
          orcaEnv: target.explicitOrcaEnv || validateOrcaEnv(target.host),
          displayTo: validateOrcaTerminalHandle(matched.orca.terminalHandle),
        };
      }
    }
    if (!resolvedTarget) {
      throw new Error(
        `send: could not resolve Orca session for remote peer "${target.peerId}@${target.host}"; target it directly with --to orca_session_id:<id>@${target.explicitOrcaEnv || target.host}`,
      );
    }
    const res = await deliverOrcaDirect(resolvedTarget, msg, { orcaMethod });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  const cfg = readHostsConfig();
  const remoteEntry = cfg.remotes?.[target.host];
  const rawSsh = typeof remoteEntry === "string" ? remoteEntry : remoteEntry?.ssh;
  if (!rawSsh) {
    throw new Error(`send: unknown remote host "${target.host}" (configure ~/.agent-bus/hosts.json)`);
  }
  const sshTarget = validateSshTarget(rawSsh);

  const res = await new Promise((resolve, reject) => {
    const child = execFile(
      sshBin(),
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", sshTarget, `deliver ${target.peerId}`],
      { timeout: 15000, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`send remote "${target.host}": ${(stderr || err.message).trim()}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve({ ok: true, id: msg.id, to: target.peerId, host: target.host, raw: stdout.trim() });
        }
      },
    );
    child.stdin.write(wirePayload);
    child.stdin.end();
  });

  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
}

function compareMessagesChronologically(a, b) {
  const timeCmp = String(a?.createdAt || "").localeCompare(String(b?.createdAt || ""));
  if (timeCmp !== 0) return timeCmp;
  return String(a?.id || "").localeCompare(String(b?.id || ""));
}

function handleRead(flags) {
  const id = validatePeerId(flags.peer || "");
  const dir = peerDir(id);
  const unreadOnly = Boolean(flags.unread);
  const targetMsgId = typeof flags.id === "string" ? flags.id : "";
  const limit = Math.max(1, Number(flags.limit) || 10);

  const collectFrom = (subdir, status) => {
    const folder = path.join(dir, subdir);
    let files = [];
    try {
      files = fs.readdirSync(folder).filter((f) => MSG_FILE_RE.test(f)).sort();
    } catch {
      return [];
    }
    return files
      .map((f) => {
        const msg = readJson(path.join(folder, f));
        return msg ? { ...msg, status } : null;
      })
      .filter(Boolean);
  };

  const all = (
    unreadOnly
      ? collectFrom("inbox", "unread")
      : [...collectFrom("archive", "archived"), ...collectFrom("inbox", "unread")]
  ).sort(compareMessagesChronologically);

  if (targetMsgId) {
    if (!MSG_ID_RE.test(targetMsgId)) {
      throw new Error(`read: invalid --id "${targetMsgId}"`);
    }
    const found = all.find((m) => m.id === targetMsgId);
    if (!found) {
      throw new Error(`read: message "${targetMsgId}" not found for peer "${id}"`);
    }
    process.stdout.write(`${JSON.stringify(found, null, 2)}\n`);
    return;
  }

  const sliced = all.slice(-limit);
  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ peer: id, messages: sliced }, null, 2)}\n`);
    return;
  }
  for (const m of sliced) {
    const sender = m.from?.host ? `${m.from.id}@${m.from.host}` : m.from?.id;
    process.stdout.write(`[${m.status}] ${m.id} from=${sender} sent=${m.createdAt}\n${m.body}\n---\n`);
  }
}

async function handleWatch(flags) {
  const id = validatePeerId(
    flags.peer ||
      (process.env.ANTIGRAVITY_CONVERSATION_ID
        ? `antigravity-${process.env.ANTIGRAVITY_CONVERSATION_ID.trim()}`
        : ""),
  );
  const dir = peerDir(id);
  const inbox = ensureDir(path.join(dir, "inbox"));
  const listenerFile = path.join(dir, "listener.json");
  const peer = readJson(path.join(dir, "peer.json"));
  const parentPid = Number(flags["parent-pid"]) || peer?.pid || 0;

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      if (readJson(listenerFile)?.pid === process.pid) {
        fs.rmSync(listenerFile, { force: true });
      }
    } catch {
      // Ignore missing listener file on exit.
    }
  };

  process.on("exit", cleanup);
  process.on("SIGINT", () => {
    cleanup();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(143);
  });

  writeJsonAtomic(listenerFile, { pid: process.pid, startedAt: new Date().toISOString() });

  const checkNow = () => {
    if (parentPid > 1 && !isPidAlive(parentPid)) {
      cleanup();
      process.exit(0);
    }
    try {
      const pending = fs.readdirSync(inbox).filter((f) => MSG_FILE_RE.test(f));
      if (pending.length > 0) {
        cleanup();
        process.stdout.write(`agent-bus: ${pending.length} message(s) arrived for ${id}\n`);
        process.exit(0);
      }
    } catch {
      // Directory may not be ready yet.
    }
  };

  checkNow();
  try {
    const watcher = fs.watch(inbox, () => checkNow());
    watcher.on("error", () => watcher.close());
  } catch {
    // Fall back to interval check on platforms where fs.watch fails.
  }
  setInterval(checkNow, 800);
}

function configPaths() {
  const claudeDir = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude");
  const codexDir = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
  const geminiDir = process.env.GEMINI_CONFIG_DIR?.trim() || path.join(os.homedir(), ".gemini", "config");
  return {
    claude: path.join(claudeDir, "settings.json"),
    codex: path.join(codexDir, "hooks.json"),
    antigravity: path.join(geminiDir, "hooks.json"),
  };
}

function selfScriptPath() {
  return process.env.AGENT_BUS_SCRIPT_PATH?.trim() || fs.realpathSync(fileURLToPath(import.meta.url));
}

function isManagedHookCommand(cmd) {
  return typeof cmd === "string" && cmd.includes("agent-bus.mjs") && cmd.includes(" hook ");
}

function resolveSymlinkChain(filePath, maxHops = 20) {
  let current = path.resolve(filePath);
  for (let hop = 0; hop < maxHops; hop += 1) {
    // Resolve symlinks on the parent directory through the OS first so relative symlinks
    // inside a symlinked config directory (e.g. ~/.codex -> /mnt/config/codex) resolve identically to POSIX.
    let parentDir = path.dirname(current);
    try {
      parentDir = fs.realpathSync(parentDir);
      current = path.join(parentDir, path.basename(current));
    } catch (err) {
      if (err?.code !== "ENOENT") {
        throw new Error(`resolveSymlinkChain: cannot resolve parent "${parentDir}": ${err.message}`);
      }
    }

    let lstat;
    try {
      lstat = fs.lstatSync(current);
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { targetPath: current, exists: false, stat: null };
      }
      throw new Error(`resolveSymlinkChain: cannot stat "${current}": ${err.message}`);
    }
    if (!lstat.isSymbolicLink()) {
      return { targetPath: current, exists: true, stat: lstat };
    }
    const linkTarget = fs.readlinkSync(current);
    current = path.resolve(parentDir, linkTarget);
  }
  throw new Error(`resolveSymlinkChain: too many symlink levels resolving "${filePath}"`);
}

/**
 * Resolve symlink chains (including multi-hop chains to not-yet-created dotfile targets)
 * and read existing JSON config strictly:
 * - Missing final target (`ENOENT`) returns `{ targetPath, data: {}, mode: 0o600, exists: false }`.
 * - Every symlink in the chain stays untouched; atomic rename updates only the final target path.
 * - Corrupt JSON or unreadable files throw instead of silently overwriting user settings with `{}`.
 */
function readConfigJsonStrict(filePath) {
  const { targetPath, exists, stat } = resolveSymlinkChain(filePath);
  if (!exists) {
    return { targetPath, data: {}, mode: 0o600, exists: false };
  }

  let raw;
  try {
    raw = fs.readFileSync(targetPath, "utf8");
  } catch (err) {
    throw new Error(`readConfigJsonStrict: cannot read "${targetPath}": ${err.message}`);
  }

  let parsed;
  try {
    parsed = raw.trim() ? JSON.parse(raw) : {};
  } catch (err) {
    throw new Error(`readConfigJsonStrict: invalid JSON in "${targetPath}" (refusing to overwrite): ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`readConfigJsonStrict: root of "${targetPath}" must be a JSON object`);
  }

  const mode = stat.mode & 0o777 || 0o600;
  return { targetPath, data: parsed, mode, exists: true };
}

function writeConfigJsonPreservingMode(targetPath, obj, mode = 0o600) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode });
  try {
    fs.chmodSync(tmp, mode);
  } catch {
    // Ignore chmod errors on non-POSIX filesystems.
  }
  fs.renameSync(tmp, targetPath);
}

function upsertStdEventHooks(rootObj, agent, scriptPath) {
  const hooks = rootObj.hooks && typeof rootObj.hooks === "object" ? { ...rootObj.hooks } : {};
  const specs = [
    ["SessionStart", `node "${scriptPath}" hook --agent ${agent} session-start`, 10],
    ["UserPromptSubmit", `node "${scriptPath}" hook --agent ${agent} inbox UserPromptSubmit`, 10],
    ["Stop", `node "${scriptPath}" hook --agent ${agent} turn-end Stop`, 10],
  ];

  for (const [eventName, command, timeout] of specs) {
    const current = Array.isArray(hooks[eventName]) ? [...hooks[eventName]] : [];
    const filtered = current
      .map((group) => {
        if (!group || !Array.isArray(group.hooks)) return group;
        const kept = group.hooks.filter((h) => !isManagedHookCommand(h?.command));
        return kept.length > 0 ? { ...group, hooks: kept } : null;
      })
      .filter(Boolean);
    filtered.push({
      hooks: [{ type: "command", command, timeout }],
    });
    hooks[eventName] = filtered;
  }
  return { ...rootObj, hooks };
}

function removeStdEventHooks(rootObj) {
  if (!rootObj?.hooks || typeof rootObj.hooks !== "object") return rootObj;
  const hooks = { ...rootObj.hooks };
  for (const eventName of Object.keys(hooks)) {
    if (!Array.isArray(hooks[eventName])) continue;
    const filtered = hooks[eventName]
      .map((group) => {
        if (!group || !Array.isArray(group.hooks)) return group;
        const kept = group.hooks.filter((h) => !isManagedHookCommand(h?.command));
        return kept.length > 0 ? { ...group, hooks: kept } : null;
      })
      .filter(Boolean);
    if (filtered.length > 0) {
      hooks[eventName] = filtered;
    } else {
      delete hooks[eventName];
    }
  }
  return { ...rootObj, hooks };
}

function parseClientSelection(raw) {
  if (!raw || raw === true) return ["claude", "codex", "antigravity"];
  const list = String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const c of list) {
    if (!SUPPORTED_AGENTS.has(c)) {
      throw new Error(`parseClientSelection: unsupported client "${c}"`);
    }
  }
  return list;
}

function handleInstall(flags) {
  const clients = parseClientSelection(flags.clients);
  const paths = configPaths();
  const scriptPath = selfScriptPath();
  const updated = [];

  // Read and validate all selected config files before writing any of them.
  const loaded = {};
  for (const c of clients) {
    loaded[c] = readConfigJsonStrict(paths[c]);
  }

  if (clients.includes("claude")) {
    const { targetPath, data, mode } = loaded.claude;
    const next = upsertStdEventHooks(data, "claude", scriptPath);
    if (next.crossSessionInbound === undefined) {
      next.crossSessionInbound = "accept";
    }
    writeConfigJsonPreservingMode(targetPath, next, mode);
    updated.push({ client: "claude", path: paths.claude, targetPath, crossSessionInbound: next.crossSessionInbound });
  }

  if (clients.includes("codex")) {
    const { targetPath, data, mode } = loaded.codex;
    const next = upsertStdEventHooks(data, "codex", scriptPath);
    writeConfigJsonPreservingMode(targetPath, next, mode);
    updated.push({ client: "codex", path: paths.codex, targetPath });
  }

  if (clients.includes("antigravity")) {
    const { targetPath, data, mode } = loaded.antigravity;
    const next = {
      ...data,
      "agent-bus": {
        SessionStart: [{ type: "command", command: `node "${scriptPath}" hook --agent antigravity session-start`, timeout: 10 }],
        PreInvocation: [{ type: "command", command: `node "${scriptPath}" hook --agent antigravity inbox PreInvocation`, timeout: 10 }],
        Stop: [{ type: "command", command: `node "${scriptPath}" hook --agent antigravity turn-end Stop`, timeout: 10 }],
      },
    };
    writeConfigJsonPreservingMode(targetPath, next, mode);
    updated.push({ client: "antigravity", path: paths.antigravity, targetPath });
  }

  ensureDir(busHome());
  ensureDir(peersRoot());
  process.stdout.write(`${JSON.stringify({ ok: true, action: "install", scriptPath, updated }, null, 2)}\n`);
}

function handleUninstall(flags) {
  const clients = parseClientSelection(flags.clients);
  const paths = configPaths();
  const updated = [];

  const loaded = {};
  for (const c of clients) {
    loaded[c] = readConfigJsonStrict(paths[c]);
  }

  if (clients.includes("claude") && loaded.claude.exists) {
    const { targetPath, data, mode } = loaded.claude;
    writeConfigJsonPreservingMode(targetPath, removeStdEventHooks(data), mode);
    updated.push({ client: "claude", path: paths.claude, targetPath });
  }

  if (clients.includes("codex") && loaded.codex.exists) {
    const { targetPath, data, mode } = loaded.codex;
    writeConfigJsonPreservingMode(targetPath, removeStdEventHooks(data), mode);
    updated.push({ client: "codex", path: paths.codex, targetPath });
  }

  if (clients.includes("antigravity") && loaded.antigravity.exists) {
    const { targetPath, data, mode } = loaded.antigravity;
    const next = { ...data };
    delete next["agent-bus"];
    writeConfigJsonPreservingMode(targetPath, next, mode);
    updated.push({ client: "antigravity", path: paths.antigravity, targetPath });
  }

  process.stdout.write(`${JSON.stringify({ ok: true, action: "uninstall", updated }, null, 2)}\n`);
}

function hasStdManagedHooks(obj) {
  if (!obj?.hooks) return false;
  return ["SessionStart", "UserPromptSubmit", "Stop"].every(
    (ev) =>
      Array.isArray(obj.hooks[ev]) &&
      obj.hooks[ev].some((g) => Array.isArray(g?.hooks) && g.hooks.some((h) => isManagedHookCommand(h?.command))),
  );
}

async function handleStatus(flags) {
  const paths = configPaths();
  const claudeCfg = readJson(paths.claude);
  const codexCfg = readJson(paths.codex);
  const agyCfg = readJson(paths.antigravity);

  const clients = {
    claude: {
      configPath: paths.claude,
      installed: hasStdManagedHooks(claudeCfg),
      crossSessionInbound: claudeCfg?.crossSessionInbound ?? null,
    },
    codex: {
      configPath: paths.codex,
      installed: hasStdManagedHooks(codexCfg),
    },
    antigravity: {
      configPath: paths.antigravity,
      installed: Boolean(agyCfg?.["agent-bus"]?.PreInvocation),
    },
  };

  const hosts = readHostsConfig();
  const remoteReachability = {};
  for (const [alias, info] of Object.entries(hosts.remotes)) {
    const rawTarget = typeof info === "string" ? info : info?.ssh;
    if (!rawTarget) continue;
    try {
      const sshTarget = validateSshTarget(rawTarget);
      await execFileAsync(
        sshBin(),
        ["-o", "BatchMode=yes", "-o", "ConnectTimeout=3", "--", sshTarget, "list"],
        { timeout: 5000, maxBuffer: 1024 * 1024 },
      );
      remoteReachability[alias] = { ok: true, ssh: sshTarget };
    } catch (err) {
      remoteReachability[alias] = {
        ok: false,
        ssh: rawTarget,
        error: (err?.stderr || err?.message || String(err)).trim(),
      };
    }
  }

  let orcaStatus = {
    available: false,
    inOrcaSession: isRunningInOrcaEnv(),
    structuredSession: process.env.ORCA_STRUCTURED_SESSION === "1",
    terminalHandle: process.env.ORCA_TERMINAL_HANDLE?.trim() || null,
    callerSessionId: null,
    pairedEnvironments: [],
  };
  if (!isOrcaDisabled()) {
    const st = await execOrcaJson(["status", "--json"], { timeoutMs: 2500 });
    if (st.ok) {
      const listProbe = await fetchOrcaAgentList({ preferredBin: st.bin, timeoutMs: 2500 });
      orcaStatus = {
        ...orcaStatus,
        available: true,
        cliCommand: st.bin,
        callerSessionId: normalizeOrcaSessionId(st.data?.result?.caller?.orcaSessionId) || null,
        pairedEnvironments: listProbe.ok ? listProbe.omittedEnvs : [],
      };
    }
  }

  const localPeers = await listLocalPeers();
  const report = {
    self: hosts.self,
    busHome: busHome(),
    clients,
    orca: orcaStatus,
    remotes: remoteReachability,
    localPeerCount: localPeers.length,
  };

  if (flags.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  process.stdout.write(`self: ${report.self} (${report.busHome}, ${report.localPeerCount} active local peer(s))\n`);
  for (const [name, st] of Object.entries(clients)) {
    const extra = name === "claude" ? ` (crossSessionInbound=${st.crossSessionInbound ?? "unset"})` : "";
    process.stdout.write(`client ${name}: ${st.installed ? "installed" : "not-installed"}${extra}\n`);
  }
  if (orcaStatus.available || orcaStatus.inOrcaSession) {
    const envNote = orcaStatus.pairedEnvironments.length > 0 ? ` paired=[${orcaStatus.pairedEnvironments.join(",")}]` : "";
    const callerNote = orcaStatus.callerSessionId ? ` caller=${orcaStatus.callerSessionId}` : "";
    process.stdout.write(`orca: ${orcaStatus.available ? "available" : "unavailable"}${callerNote}${envNote}\n`);
  }
  for (const [alias, st] of Object.entries(remoteReachability)) {
    process.stdout.write(`remote ${alias} (${st.ssh}): ${st.ok ? "reachable" : `unreachable (${st.error})`}\n`);
  }
}

async function main() {
  const { flags, positional } = parseFlags(process.argv.slice(2));
  const sub = positional[0];

  if (sub === "list") {
    if (flags["orca-env"] === true) {
      throw new Error("list: missing value for --orca-env");
    }
    const includeOrca = flags["no-orca"] ? false : flags.orca ? true : undefined;
    const result = await listAllPeers({
      localOnly: Boolean(flags.local),
      cwdFilter: typeof flags.cwd === "string" ? flags.cwd : "",
      agentFilter: typeof flags.agent === "string" ? flags.agent : "",
      includeOrca,
      orcaEnv: typeof flags["orca-env"] === "string" ? flags["orca-env"] : "",
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      for (const p of result.peers) {
        const pidText = p.pid ?? "-";
        const orcaSuffix = p.orca
          ? `\torca=${p.orca.kind}${p.orca.state ? `:${p.orca.state}` : ""}${p.orca.sessionId && p.id !== p.orca.sessionId ? `(${p.orca.sessionId})` : ""}`
          : "";
        process.stdout.write(`${p.id}@${p.host}\tagent=${p.agent}\tpid=${pidText}\tcwd=${p.cwd}${orcaSuffix}\n`);
      }
      for (const e of result.errors) {
        process.stderr.write(`warn: ${e}\n`);
      }
    }
    return;
  }

  if (sub === "register") {
    const agent = flags.agent || "claude";
    const explicitForeignPid = Boolean(flags.pid) && !ancestorPids().has(Number(flags.pid));
    const pid = flags.pid ? Number(flags.pid) : resolveOwnerProcess().pid;
    const cwd = flags.cwd || process.cwd();
    const cleanSession = String(flags.session || `pid-${pid}`)
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .slice(0, 100);
    const candidateId = validatePeerId(`${agent}-${cleanSession}`);
    const existingPeer = readJson(path.join(peerDir(candidateId), "peer.json"));
    const existingWake = readJson(path.join(peerDir(candidateId), "wakeup.json"));
    const explicitOrca = {
      sessionId: typeof flags["orca-session"] === "string" ? flags["orca-session"] : undefined,
      kind: typeof flags["orca-kind"] === "string" ? flags["orca-kind"] : undefined,
      terminalHandle: typeof flags["orca-terminal"] === "string" ? flags["orca-terminal"] : undefined,
      environment: typeof flags["orca-env"] === "string" ? flags["orca-env"] : undefined,
      cliCommand: typeof flags["orca-cli"] === "string" ? flags["orca-cli"] : undefined,
    };
    const hasExplicitOrca = Boolean(explicitOrca.sessionId || explicitOrca.terminalHandle || explicitOrca.kind);
    const orcaCtx =
      explicitForeignPid && !hasExplicitOrca
        ? undefined
        : await detectOrcaSessionContext({
            agent,
            cwd,
            existingPeer,
            existingWake,
            explicit: explicitOrca,
          });
    const rec = registerPeer({
      agent,
      sessionId: flags.session,
      pid,
      procStart: typeof flags["proc-start"] === "string" ? flags["proc-start"] : undefined,
      cwd,
      socketPath: flags.socket,
      socketToken: flags.token,
      orca: orcaCtx,
    });
    process.stdout.write(`${JSON.stringify(rec, null, 2)}\n`);
    return;
  }

  if (sub === "send") {
    await handleSend(flags);
    return;
  }

  if (sub === "read") {
    handleRead(flags);
    return;
  }

  if (sub === "deliver-stdin") {
    const targetPeerId = validatePeerId(positional[1] || "");
    const raw = (await readStdinRaw()).trim();
    const msg = JSON.parse(raw);
    if (!msg?.id || !MSG_ID_RE.test(msg.id) || typeof msg.body !== "string") {
      throw new Error("deliver-stdin: invalid message JSON payload");
    }
    // Cross-host SSH authenticates the remote OS account's SSH key (`--from-host`), never a specific remote session PID.
    const hasTrustedHost = typeof flags["from-host"] === "string" && flags["from-host"].length > 0;
    const effectiveHost = hasTrustedHost
      ? validateHostAlias(flags["from-host"])
      : msg.from?.host && HOST_ALIAS_RE.test(msg.from.host)
        ? msg.from.host
        : "remote";
    const senderId = msg.from?.id && PEER_ID_RE.test(msg.from.id) ? msg.from.id : "remote-peer";
    msg.from = {
      id: senderId,
      host: effectiveHost,
      ...(typeof msg.from?.cwd === "string" ? { cwd: msg.from.cwd } : {}),
      verifiedPeer: false,
      transport: "ssh",
      hostAuthenticated: hasTrustedHost,
    };
    const res = await deliverLocal(targetPeerId, msg);
    process.stdout.write(`${JSON.stringify(res)}\n`);
    return;
  }

  if (sub === "hook") {
    await handleHook(flags, positional);
    return;
  }

  if (sub === "watch") {
    await handleWatch(flags);
    return;
  }

  if (sub === "install") {
    handleInstall(flags);
    return;
  }

  if (sub === "uninstall") {
    handleUninstall(flags);
    return;
  }

  if (sub === "status") {
    await handleStatus(flags);
    return;
  }

  throw new Error(
    `main: unknown subcommand "${sub || "(none)"}" (expected list, send, read, watch, hook, install, status, uninstall)`,
  );
}

main().catch((err) => {
  process.stderr.write(`agent-bus error: ${err.message}\n`);
  process.exit(1);
});

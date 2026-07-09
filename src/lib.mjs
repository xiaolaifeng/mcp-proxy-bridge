/**
 * mcp-proxy-bridge — shared core (zero-dependency, Node stdlib only).
 *
 * Layered config: defaults < JSON file < env vars.
 * Cross-platform launch / detect / stop, HTTP CONNECT + SOCKS5 verification.
 * Used by both the MCP server (server.mjs) and the hook (hook.mjs).
 */
import * as net from 'node:net';
import * as tls from 'node:tls';
import { spawn, execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

export const IS_WIN = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DEFAULTS = {
  // Hosts to verify reachability against.
  targets: ['github.com', 'api.github.com', 'raw.githubusercontent.com'],
  checkPort: 443,
  proxy: { host: '127.0.0.1', port: 7897, scheme: 'http' }, // scheme: 'http' (CONNECT) | 'socks5'
  launch: { command: null, args: [], cwd: null, waitPortMs: 40000 },
  process: { names: [] }, // best-effort process-name detection for status()/stop
  gitProxy: { enable: true, scope: null }, // scope: null => derived from targets
  hook: {
    matchTargets: true,
    extraPatterns: ['\\bgit\\s+[^|;&\\n]*\\b(clone|fetch|pull|push|ls-remote|submodule)\\b'],
  },
};

// ── config ───────────────────────────────────────────────────────────────────

export function configPath() {
  if (process.env.PROXY_BRIDGE_CONFIG) return process.env.PROXY_BRIDGE_CONFIG;
  return path.join(os.homedir(), '.mcp-proxy-bridge.json');
}

function readJsonSafe(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function parseArgs(s) {
  const v = s.trim();
  if (v.startsWith('[')) { try { return JSON.parse(v); } catch { /* fall through */ } }
  return v ? v.split(/\s+/).filter(Boolean) : [];
}
function splitList(s) { return s.split(',').map((x) => x.trim()).filter(Boolean); }

function envOverrides() {
  const e = process.env;
  const o = {};
  if (e.PROXY_BRIDGE_TARGETS) o.targets = splitList(e.PROXY_BRIDGE_TARGETS);
  if (e.PROXY_BRIDGE_CHECK_PORT) o.checkPort = Number(e.PROXY_BRIDGE_CHECK_PORT);
  if (e.PROXY_BRIDGE_PROXY_HOST || e.PROXY_BRIDGE_PROXY_PORT || e.PROXY_BRIDGE_PROXY_SCHEME) {
    o.proxy = {
      ...(e.PROXY_BRIDGE_PROXY_HOST ? { host: e.PROXY_BRIDGE_PROXY_HOST } : {}),
      ...(e.PROXY_BRIDGE_PROXY_PORT ? { port: Number(e.PROXY_BRIDGE_PROXY_PORT) } : {}),
      ...(e.PROXY_BRIDGE_PROXY_SCHEME ? { scheme: e.PROXY_BRIDGE_PROXY_SCHEME } : {}),
    };
  }
  if (e.PROXY_BRIDGE_LAUNCH_CMD) {
    o.launch = { command: e.PROXY_BRIDGE_LAUNCH_CMD, ...(e.PROXY_BRIDGE_LAUNCH_ARGS ? { args: parseArgs(e.PROXY_BRIDGE_LAUNCH_ARGS) } : {}) };
  }
  if (e.PROXY_BRIDGE_PROCESS_NAMES) o.process = { names: splitList(e.PROXY_BRIDGE_PROCESS_NAMES) };
  if (e.PROXY_BRIDGE_SET_GIT_PROXY || e.PROXY_BRIDGE_GIT_SCOPE) {
    o.gitProxy = {
      ...(e.PROXY_BRIDGE_SET_GIT_PROXY ? { enable: e.PROXY_BRIDGE_SET_GIT_PROXY !== '0' } : {}),
      ...(e.PROXY_BRIDGE_GIT_SCOPE ? { enable: true, scope: splitList(e.PROXY_BRIDGE_GIT_SCOPE) } : {}),
    };
  }
  if (e.PROXY_BRIDGE_HOOK_EXTRA) o.hook = { extraPatterns: splitList(e.PROXY_BRIDGE_HOOK_EXTRA) };
  return o;
}

function isPlainObj(v) { return v != null && typeof v === 'object' && !Array.isArray(v); }
function deepMerge(...objs) {
  const out = {};
  for (const o of objs) {
    if (!isPlainObj(o)) continue;
    for (const k of Object.keys(o)) {
      if (isPlainObj(o[k]) && isPlainObj(out[k])) out[k] = deepMerge(out[k], o[k]);
      else out[k] = o[k];
    }
  }
  return out;
}

export function loadConfig() {
  const fileCfg = readJsonSafe(configPath()) || {};
  return deepMerge(structuredClone(DEFAULTS), fileCfg, envOverrides());
}

export function proxyUrl(cfg) {
  const s = cfg.proxy.scheme === 'socks5' ? 'socks5h' : 'http';
  return `${s}://${cfg.proxy.host}:${cfg.proxy.port}`;
}

export function gitScopes(cfg) {
  if (cfg.gitProxy?.scope) return Array.isArray(cfg.gitProxy.scope) ? cfg.gitProxy.scope : [cfg.gitProxy.scope];
  return cfg.targets.map((t) => `https://${t}/`);
}

// ── port / process ───────────────────────────────────────────────────────────

export function probePort(host, port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host, port });
    let done = false;
    const fin = (v) => { if (done) return; done = true; try { s.destroy(); } catch {} resolve(v); };
    s.setTimeout(timeoutMs);
    s.on('connect', () => fin(true));
    s.on('timeout', () => fin(false));
    s.on('error', () => fin(false));
  });
}

export async function waitForPort(host, port, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await probePort(host, port, 500)) return true;
    await sleep(800);
  }
  return false;
}

export function launchProxy(cfg) {
  const cmd = cfg.launch?.command;
  if (!cmd) return { launched: false, reason: 'no launch.command configured' };
  try {
    spawn(cmd, cfg.launch.args || [], {
      detached: true, stdio: 'ignore', windowsHide: false,
      cwd: cfg.launch.cwd || undefined, shell: IS_WIN ? false : false,
    }).unref();
    return { launched: true };
  } catch (e) {
    return { launched: false, error: String(e?.message || e) };
  }
}

function running(name) {
  try {
    if (IS_WIN) {
      const img = name.toLowerCase().endsWith('.exe') ? name : `${name}.exe`;
      const out = execSync(`tasklist /FI "IMAGENAME eq ${img}" /NH /FO CSV`, { encoding: 'utf8', windowsHide: true, timeout: 4000 });
      return out.toLowerCase().includes(img.toLowerCase());
    }
    execSync(`pgrep -f "${name}"`, { stdio: 'ignore', timeout: 4000 });
    return true;
  } catch { return false; }
}

export function processRunningBestEffort(cfg) {
  try {
    for (const name of cfg.process?.names || []) if (running(name)) return true;
    return false;
  } catch { return null; }
}

export function stopProxyBestEffort(cfg) {
  const names = cfg.process?.names || [];
  if (!names.length) return { stopped: false, output: 'no process.names configured' };
  try {
    let out = '';
    if (IS_WIN) {
      const imgs = names.map((n) => (n.toLowerCase().endsWith('.exe') ? n : `${n}.exe`));
      out = execSync(`taskkill /F ${imgs.map((i) => `/IM ${i}`).join(' ')} /T`, { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    } else {
      for (const n of names) { try { execSync(`pkill -f "${n}"`, { encoding: 'utf8', timeout: 8000 }); } catch { /* none matched */ } }
      out = 'pkill attempted';
    }
    return { stopped: true, output: out.trim() };
  } catch (e) {
    return { stopped: false, output: `${e.stdout || ''}${e.stderr || ''}`.trim() };
  }
}

// ── TLS HEAD over an already-established socket ───────────────────────────────

function tlsHeadOver(socket, host, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let tlsSock, done = false;
    const fin = (reachable, detail) => { if (done) return; done = true; try { tlsSock?.destroy(); } catch {} resolve({ reachable, detail }); };
    try { socket.removeAllListeners('data'); } catch {}
    tlsSock = tls.connect({ socket, servername: host, ALPNProtocols: ['http/1.1'] }, () => {
      tlsSock.write(`HEAD / HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: mcp-proxy-bridge/1.0\r\nConnection: close\r\n\r\n`);
    });
    tlsSock.setTimeout(timeoutMs);
    let buf = '';
    tlsSock.on('data', (d) => { buf += d.toString(); const nl = buf.indexOf('\r\n'); if (nl >= 0) fin(/^HTTP\/1\.[01] [23]\d\d/.test(buf), buf.slice(0, nl)); });
    tlsSock.on('error', (e) => fin(false, 'tls: ' + e.message));
    tlsSock.on('timeout', () => fin(false, 'tls timeout'));
  });
}

export function probeTargetDirect(host, port, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const start = Date.now();
    let done = false;
    const fin = (reachable, detail) => { if (done) return; done = true; resolve({ reachable, latencyMs: Date.now() - start, detail }); };
    const raw = net.createConnection({ host, port });
    raw.setTimeout(timeoutMs);
    raw.on('connect', async () => { const r = await tlsHeadOver(raw, host, timeoutMs); fin(r.reachable, r.detail); });
    raw.on('error', (e) => fin(false, 'tcp: ' + e.message));
    raw.on('timeout', () => fin(false, 'tcp timeout'));
  });
}

export function probeTargetViaProxy(host, port, cfg, timeoutMs = 8000) {
  const { host: ph, port: pp, scheme } = cfg.proxy;
  return scheme === 'socks5'
    ? viaSocks5(host, port, ph, pp, timeoutMs)
    : viaHttpConnect(host, port, ph, pp, timeoutMs);
}

function viaHttpConnect(host, port, ph, pp, timeoutMs) {
  return new Promise((resolve) => {
    const start = Date.now();
    let done = false;
    const fin = (reachable, detail) => { if (done) return; done = true; resolve({ reachable, latencyMs: Date.now() - start, detail }); };
    const raw = net.createConnection({ host: ph, port: pp });
    raw.setTimeout(timeoutMs);
    let pbuf = '';
    raw.on('connect', () => raw.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`));
    raw.on('data', (d) => {
      pbuf += d.toString();
      if (pbuf.indexOf('\r\n\r\n') >= 0) {
        const sl = pbuf.split('\r\n')[0];
        if (/^HTTP\/1\.[01] 200/.test(sl)) tlsHeadOver(raw, host, timeoutMs).then((r) => fin(r.reachable, r.detail));
        else fin(false, 'proxy CONNECT: ' + sl);
      }
    });
    raw.on('error', (e) => fin(false, 'proxy: ' + e.message));
    raw.on('timeout', () => fin(false, 'proxy timeout'));
  });
}

function viaSocks5(host, port, ph, pp, timeoutMs) {
  return new Promise((resolve) => {
    const start = Date.now();
    let done = false;
    const fin = (reachable, detail) => { if (done) return; done = true; resolve({ reachable, latencyMs: Date.now() - start, detail }); };
    const raw = net.createConnection({ host: ph, port: pp });
    raw.setTimeout(timeoutMs);
    const step = { s: 0 };
    raw.on('connect', () => raw.write(Buffer.from([0x05, 0x01, 0x00]))); // greet, no-auth
    raw.on('data', (d) => {
      if (step.s === 0) {
        if (d[0] === 0x05 && d[1] === 0x00) {
          const hb = Buffer.from(host, 'utf8');
          raw.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hb.length]), hb, Buffer.from([(port >> 8) & 0xff, port & 0xff])]));
          step.s = 1;
        } else fin(false, 'socks5 auth rejected');
        return;
      }
      if (d[0] === 0x05 && d[1] === 0x00) tlsHeadOver(raw, host, timeoutMs).then((r) => fin(r.reachable, r.detail));
      else fin(false, 'socks5 connect rejected code=' + d[1]);
    });
    raw.on('error', (e) => fin(false, 'socks5: ' + e.message));
    raw.on('timeout', () => fin(false, 'socks5 timeout'));
  });
}

// ── orchestration ─────────────────────────────────────────────────────────────

export async function ensureAccess(cfg, target) {
  const host = target || cfg.targets[0];
  const t0 = Date.now();
  const direct = await probeTargetDirect(host, cfg.checkPort);
  if (direct.reachable) return { ok: true, target: host, direct: true, proxyUp: null, proxyUrl: null, ms: Date.now() - t0, message: `${host} reachable directly; no proxy needed.` };

  let proxyUp = await probePort(cfg.proxy.host, cfg.proxy.port, 500);
  let launched = false;
  if (!proxyUp) {
    const r = launchProxy(cfg);
    launched = r.launched;
    if (!launched && r.error) return { ok: false, target: host, direct: false, proxyUp: false, proxyUrl: proxyUrl(cfg), ms: Date.now() - t0, message: `Failed to launch proxy: ${r.error || r.reason}.` };
    proxyUp = await waitForPort(cfg.proxy.host, cfg.proxy.port, cfg.launch.waitPortMs || 40000);
  }
  if (!proxyUp) return { ok: false, target: host, direct: false, proxyUp: false, proxyUrl: proxyUrl(cfg), ms: Date.now() - t0, message: `Could not bring up proxy ${proxyUrl(cfg)} (launched=${launched}). Start it manually.` };

  const via = await probeTargetViaProxy(host, cfg.checkPort, cfg);
  return {
    ok: via.reachable, target: host, direct: false, proxyUp: true, proxyUrl: proxyUrl(cfg), ms: Date.now() - t0,
    message: via.reachable
      ? `${host} reachable via proxy ${proxyUrl(cfg)}. For git, ensure the URL-scoped http proxy is set (proxy_info).`
      : `Proxy ${proxyUrl(cfg)} is up but ${host} still unreachable (${via.detail}). Check the selected node/subscription.`,
  };
}

// ── git proxy ─────────────────────────────────────────────────────────────────

export function applyGitProxy(cfg) {
  const url = proxyUrl(cfg);
  const scopes = gitScopes(cfg);
  const applied = [];
  for (const scope of scopes) {
    try { execSync(`git config --global http.${scope}.proxy ${url}`, { windowsHide: true, stdio: 'ignore' }); applied.push(scope); } catch { /* ignore */ }
  }
  return { applied, scopes, proxyUrl: url };
}

// ── hook trigger ──────────────────────────────────────────────────────────────

export function isTriggerCommand(cmd, cfg) {
  if (typeof cmd !== 'string' || !cmd) return false;
  if (cfg.hook?.matchTargets && cfg.targets.some((t) => cmd.includes(t))) return true;
  for (const re of cfg.hook?.extraPatterns || []) {
    try { if (new RegExp(re).test(cmd)) return true; } catch { /* bad pattern */ }
  }
  return false;
}

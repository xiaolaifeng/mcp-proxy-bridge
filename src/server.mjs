#!/usr/bin/env node
/**
 * mcp-proxy-bridge — MCP server (stdio JSON-RPC, zero-dependency).
 *
 * Ensures a target host (github.com by default) is reachable, launching your
 * local proxy client if needed and reporting the proxy URL so tools can route
 * through it. Config is layered: defaults < ~/.mcp-proxy-bridge.json < env.
 *
 * CLI helpers (do not start the server):
 *   mcp-proxy-bridge --print-config   print resolved config as JSON
 *   mcp-proxy-bridge --init [path]    write a starter config file
 *
 * NOTE: stdout is the JSON-RPC channel — diagnostics go to stderr.
 */
import * as readline from 'node:readline';
import * as fs from 'node:fs';
import {
  loadConfig, configPath, proxyUrl, gitScopes,
  probePort, probeTargetDirect, probeTargetViaProxy, waitForPort,
  processRunningBestEffort, launchProxy, stopProxyBestEffort,
  ensureAccess, applyGitProxy,
} from './lib.mjs';

// ── CLI helpers ───────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
if (argv.includes('--print-config')) {
  process.stdout.write(JSON.stringify(loadConfig(), null, 2) + '\n');
  process.exit(0);
}
if (argv.includes('--init')) {
  const dest = argv[argv.indexOf('--init') + 1] || configPath();
  const starter = {
    targets: ['github.com', 'api.github.com', 'raw.githubusercontent.com'],
    checkPort: 443,
    proxy: { host: '127.0.0.1', port: 7897, scheme: 'http' },
    launch: { command: 'clash-verge', args: [], waitPortMs: 40000 },
    process: { names: ['clash-verge', 'verge-mihomo', 'mihomo'] },
    gitProxy: { enable: true },
    hook: { matchTargets: true },
  };
  fs.writeFileSync(dest, JSON.stringify(starter, null, 2) + '\n');
  process.stdout.write(`Wrote starter config to ${dest}\nEdit it, then run: mcp-proxy-bridge --print-config\n`);
  process.exit(0);
}

const CFG = loadConfig();

// ── tool implementations ─────────────────────────────────────────────────────

async function status() {
  return {
    processRunning: processRunningBestEffort(CFG),
    proxyPortOpen: await probePort(CFG.proxy.host, CFG.proxy.port, 500),
    proxyUrl: proxyUrl(CFG),
    targets: CFG.targets,
    proxyScheme: CFG.proxy.scheme,
  };
}

async function check(args) {
  const host = args?.target || CFG.targets[0];
  if (args?.useProxy) {
    const up = await probePort(CFG.proxy.host, CFG.proxy.port, 500);
    if (!up) return { target: host, reachable: false, latencyMs: 0, detail: `proxy port closed (${proxyUrl(CFG)})` };
    const r = await probeTargetViaProxy(host, CFG.checkPort, CFG);
    return { target: host, ...r };
  }
  const r = await probeTargetDirect(host, CFG.checkPort);
  return { target: host, ...r };
}

function proxyInfo() {
  const url = proxyUrl(CFG);
  const scopes = gitScopes(CFG);
  return {
    proxyUrl: url,
    envHint: `HTTPS_PROXY=${url} HTTP_PROXY=${url}`,
    gitScopes,
    gitConfigHint: scopes.map((s) => `git config --global http.${s}.proxy ${url}`).join('\n'),
    gitUnsetHint: scopes.map((s) => `git config --global --unset http.${s}.proxy`).join('\n'),
  };
}

async function startProxy() {
  const alreadyRunning = await probePort(CFG.proxy.host, CFG.proxy.port, 300);
  let launched = false;
  if (!alreadyRunning) {
    const r = launchProxy(CFG);
    launched = r.launched;
    if (!launched) return { launched: false, alreadyRunning, error: r.error || r.reason, proxyUrl: proxyUrl(CFG) };
  }
  return { launched, alreadyRunning, proxyUrl: proxyUrl(CFG) };
}

function stopProxy() { return stopProxyBestEffort(CFG); }

function ensureGitProxy() { return applyGitProxy(CFG); }

async function showConfig() {
  // Redact nothing sensitive (there is none), but include configPath for debugging.
  return { configPath: configPath(), config: CFG };
}

// ── MCP plumbing ──────────────────────────────────────────────────────────────

const TOOLS = [
  { name: 'ensure_access',
    description: 'Ensure the target host (default: first configured target) is reachable. Checks direct first; if it fails, launches the proxy, waits for the port, and verifies through the proxy. Returns status + proxy URL.',
    inputSchema: { type: 'object', properties: { target: { type: 'string', description: 'Host to verify, e.g. github.com. Defaults to first configured target.' } }, additionalProperties: false } },
  { name: 'check',
    description: 'Test HTTPS reachability of a target host. useProxy=true routes through the configured proxy; false=direct.',
    inputSchema: { type: 'object', properties: { target: { type: 'string' }, useProxy: { type: 'boolean', default: false } }, additionalProperties: false } },
  { name: 'status',
    description: 'Report whether the proxy process is running (best-effort), the proxy port is open, and the configured targets.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'start_proxy',
    description: 'Launch the configured proxy client (detached). Returns whether it was launched vs. already running.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'stop_proxy',
    description: 'Best-effort kill of the configured proxy process(es).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'proxy_info',
    description: 'Return the proxy URL plus copy-paste hints for HTTPS_PROXY env vars and URL-scoped git config (and how to unset).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'set_git_proxy',
    description: 'Apply the URL-scoped git http proxy for the configured targets (idempotent). Useful after the proxy is up.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'show_config',
    description: 'Return the resolved configuration and the config file path (for debugging).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
];

const RESOURCES = [
  { uri: 'proxy-bridge://proxy-info', name: 'Proxy Info', description: 'Proxy URL and usage hints', mimeType: 'text/plain' },
  { uri: 'proxy-bridge://config', name: 'Resolved Config', description: 'Resolved configuration', mimeType: 'application/json' },
];

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }

async function dispatch(name, args) {
  let data, isError = false;
  try {
    switch (name) {
      case 'ensure_access': data = await ensureAccess(CFG, args?.target); break;
      case 'check': data = await check(args); break;
      case 'status': data = await status(); break;
      case 'start_proxy': data = await startProxy(); break;
      case 'stop_proxy': data = stopProxy(); break;
      case 'proxy_info': data = proxyInfo(); break;
      case 'set_git_proxy': data = ensureGitProxy(); break;
      case 'show_config': data = await showConfig(); break;
      default: data = { error: 'Unknown tool: ' + name }; isError = true;
    }
  } catch (e) {
    data = { error: String(e?.message || e) };
    isError = true;
  }
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], isError };
}

async function handleMessage(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize':
      send({ jsonrpc: '2.0', id, result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'mcp-proxy-bridge', version: '0.1.0' },
      } });
      break;
    case 'notifications/initialized': break;
    case 'tools/list': send({ jsonrpc: '2.0', id, result: { tools: TOOLS } }); break;
    case 'tools/call': send({ jsonrpc: '2.0', id, result: await dispatch(params?.name, params?.arguments) }); break;
    case 'resources/list': send({ jsonrpc: '2.0', id, result: { resources: RESOURCES } }); break;
    case 'resources/read':
      if (params?.uri === 'proxy-bridge://config') send({ jsonrpc: '2.0', id, result: { contents: [{ uri: params.uri, mimeType: 'application/json', text: JSON.stringify(showConfigSync(), null, 2) }] } });
      else send({ jsonrpc: '2.0', id, result: { contents: [{ uri: 'proxy-bridge://proxy-info', mimeType: 'text/plain', text: JSON.stringify(proxyInfo(), null, 2) }] } });
      break;
    default:
      if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
  }
}
function showConfigSync() { return { configPath: configPath(), config: CFG }; }

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  Promise.resolve(handleMessage(msg)).catch((e) => {
    if (msg?.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(e?.message || e) } });
    console.error('[mcp-proxy-bridge] handler error:', e);
  });
});

console.error('[mcp-proxy-bridge] MCP server ready (stdio). proxy=%s targets=%s', proxyUrl(CFG), CFG.targets.join(','));

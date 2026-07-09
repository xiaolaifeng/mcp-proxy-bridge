#!/usr/bin/env node
/**
 * mcp-proxy-bridge — Claude Code PreToolUse hook (matcher: Bash).
 *
 * When a Bash command targets a configured host (or matches a trigger pattern),
 * ensure the local proxy is up (launch it if needed), apply the URL-scoped git
 * proxy, and inject a status note for the model. Always exits 0 (never blocks).
 * Non-matching commands are a fast no-op.
 *
 * Reads the same config as the MCP server (defaults < ~/.mcp-proxy-bridge.json < env).
 */
import { loadConfig, proxyUrl, probePort, waitForPort, launchProxy, applyGitProxy, isTriggerCommand } from './lib.mjs';

const CFG = loadConfig();

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => resolve(data));
    setTimeout(() => resolve(data), 2000); // safety if stdin never closes
  });
}

async function main() {
  let payload = {};
  try { payload = JSON.parse((await readStdin()) || '{}'); } catch { /* ignore */ }

  const toolInput = payload?.tool_input || {};
  const cmd = toolInput.command || toolInput.Cmd?.command || '';
  if (!isTriggerCommand(cmd, CFG)) process.exit(0); // no-op, allow

  let up = await probePort(CFG.proxy.host, CFG.proxy.port, 500);
  let launched = false;
  if (!up) {
    const r = launchProxy(CFG);
    launched = r.launched;
    if (launched) up = await waitForPort(CFG.proxy.host, CFG.proxy.port, CFG.launch.waitPortMs || 40000);
  }

  let git;
  if (up && CFG.gitProxy?.enable) git = applyGitProxy(CFG);

  const url = proxyUrl(CFG);
  let context;
  if (up) {
    context = `Proxy bridge: proxy ${url} is up${launched ? ' (just launched)' : ''}. ` +
      (git?.applied?.length ? `git http proxy set for: ${git.applied.join(', ')}. ` : '') +
      `For non-git tools, also export HTTPS_PROXY=${url} HTTP_PROXY=${url}.`;
  } else {
    context = `Proxy bridge: could not confirm proxy ${url} is up (launched=${launched}). The target may be unreachable — start your proxy client manually, then retry.`;
  }

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', additionalContext: context },
  }) + '\n');
  process.exit(0);
}

main().catch(() => process.exit(0));

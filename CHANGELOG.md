# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-07-09

### Added
- First public release.
- MCP server (`mcp-proxy-bridge`) with tools: `ensure_access`, `check`, `status`,
  `start_proxy`, `stop_proxy`, `proxy_info`, `show_config`.
- Claude Code `PreToolUse` hook (`mcp-proxy-bridge-hook`) that auto-starts the
  proxy and configures git when a Bash command targets a configured host.
- Cross-platform process launch / detect / stop (Windows, macOS, Linux).
- HTTP CONNECT and SOCKS5 proxy verification, zero-dependency (Node stdlib only).
- Layered config: defaults < JSON file (`~/.mcp-proxy-bridge.json`) < env vars.
- `--print-config` and `--init` CLI helpers.
- Example configs for Clash Verge, v2rayN, sing-box, and a generic HTTP proxy.

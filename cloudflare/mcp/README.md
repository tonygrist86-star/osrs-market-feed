# Private OSRS MCP

The separate Worker serves Streamable HTTP at
[`/mcp`](https://osrs-private-mcp.tony-grist86.workers.dev/mcp).
It uses OAuth authorization code with S256 PKCE and dynamic client registration.
Only the `osrs:read` scope is granted. ChatGPT receives its own scoped tokens.
The market service credential, approval code and publisher credential are Worker
secrets. Preview deployment URLs and request logging are disabled.

## Connect from ChatGPT web

1. Sign in to your eligible workspace and open [Plugins](https://chatgpt.com/plugins).
2. Choose **+ → Add custom MCP server**. On the developer-mode interface, enable
   it under **Settings → Apps → Advanced settings** and use **Create app**.
3. Name it **OSRS Market and Trading**. Enter
   `https://osrs-private-mcp.tony-grist86.workers.dev/mcp` and choose **OAuth**.
   Leave manually entered OAuth client credentials blank for dynamic registration.
4. Create it as a private plugin and install it in your own account. When prompted,
   enter the owner code only on `osrs-private-mcp.tony-grist86.workers.dev`.
5. In a new chat, select the plugin with **@** and ask it for market health.

To copy the owner code without displaying it, run this in PowerShell on the
Windows account used to provision the Worker:

```powershell
$codeFile = Join-Path $env:LOCALAPPDATA 'OSRS Dashboard Sync\mcp-owner-code.dpapi'
$ownerCode = Get-Content -LiteralPath $codeFile | ConvertTo-SecureString
[System.Net.NetworkCredential]::new('', $ownerCode).Password | Set-Clipboard
```

Paste it into the **OSRS owner code** field and approve. Clear the clipboard
afterward with `Set-Clipboard -Value ''`. Keep the approval code out of chat.

## Data

Market tools read the current Cloudflare feed, including price timestamps,
separate high and low volumes, ranking confidence and direction. The dashboard
tool reads a limited snapshot published by the existing private GitHub monitor.
The response includes the source dashboard's save and GitHub publication times.
The recorded GE display value has no independent spendable-cash verification.
The snapshot contains the eight dashboard slots, active RuneLite orders, tracked
inventory and aggregate realized profit. Notes, strategy and raw trade history
are excluded. Dashboard publication follows the existing monitor cadence, so
it can lag gameplay.

The machine publisher can update only the private snapshot. OAuth tokens cannot
write it. The MCP tool list contains no order, refresh or administration tools.

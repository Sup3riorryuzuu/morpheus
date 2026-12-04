# Install MORPHEUS on Windows 11 with Ollama Cloud

This guide configures the standalone MORPHEUS CLI to use Ollama's hosted, OpenAI-compatible API.
It does not require the local Ollama desktop application or local model downloads.

## 1. Install Node.js

Install Node.js 22.5 or newer from <https://nodejs.org/>. Open a new PowerShell window and verify:

```powershell
node -v
npm -v
```

## 2. Get the repository

After the repository is published, clone it:

```powershell
New-Item -ItemType Directory -Force C:\AI | Out-Null
Set-Location C:\AI
git clone <repository-url> MORPHEUS
Set-Location C:\AI\MORPHEUS
```

Alternatively, download the repository ZIP from GitHub and extract it to `C:\AI\MORPHEUS`.

## 3. Check the installation

The core runtime has no npm dependencies to install. Run:

```powershell
node bin/morpheus.mjs --version
node bin/morpheus.mjs doctor
node scripts/skills.mjs validate
```

The doctor command loads the configuration and reports the available runtime surfaces. It does not
contact a model provider.

## 4. Create an Ollama API key

Create a key in your Ollama account at <https://ollama.com/settings/keys>. Keep it private. Do not
paste it into source files, configuration files, issues, or pull requests.

## 5. Set the key for this PowerShell session

```powershell
$secureKey = Read-Host "Enter your Ollama API key" -AsSecureString
$env:OLLAMA_API_KEY = [System.Net.NetworkCredential]::new("", $secureKey).Password
Remove-Variable secureKey
```

Verify the variable without printing the key:

```powershell
if ($env:OLLAMA_API_KEY) { "OLLAMA_API_KEY is configured" } else { "OLLAMA_API_KEY is missing" }
```

The key is available only to this PowerShell session. Re-enter it after opening a new terminal. For
persistent configuration, use Windows **User Environment Variables**; do not hardcode it in the repo.

## 6. Choose an Ollama Cloud model

The repository's `config/providers/ollama.jsonc` points to `https://ollama.com/v1` and reads the
`OLLAMA_API_KEY` environment variable. It intentionally does not hardcode a model catalogue.

Choose a model identifier available to your Ollama account, then set it for this session:

```powershell
$env:MORPHEUS_MODEL = "ollama/<model-id>"
```

Replace `<model-id>` with the exact identifier shown in your Ollama account/model catalogue. For a
one-off command, pass `--model ollama/<model-id>` instead. Use a model that supports tool calling if
you want MORPHEUS to execute tools; a plain text response does not prove tool calling works.

## 7. Test the provider connection

```powershell
node bin/morpheus.mjs provider check --model $env:MORPHEUS_MODEL
```

This sends a real request to Ollama and may consume account credits. A successful check should
confirm credential handling, generation, and streaming. If it fails:

- **Missing key:** repeat step 5 in the current PowerShell window.
- **401/403:** create a new key and verify the account is authorized.
- **404:** check the exact model identifier and account access.
- **429:** check account limits and available credits.
- **Network error:** check internet connectivity, VPN, proxy and firewall settings.

## 8. Run a first task

Start with a read-only architecture task:

```powershell
node bin/morpheus.mjs run "Read package.json and explain the project structure" `
  --agent ultimate-architect `
  --model $env:MORPHEUS_MODEL `
  --workspace .
```

Then try a planning task:

```powershell
node bin/morpheus.mjs run "Analyze this project and propose a prioritized improvement plan" `
  --agent supreme-leader `
  --model $env:MORPHEUS_MODEL `
  --workspace .
```

Do not use `--yes` until you understand the permission policy. It approves every action classified
as `ask`, although it cannot override a `deny`.

## 9. Run the checks

```powershell
npm test
npm run test:integration
npm run check:syntax
node scripts/skills.mjs validate
node bin/morpheus.mjs doctor --json
```

## Notes and limitations

- This is the standalone MORPHEUS CLI, not an OpenCode session. OpenCode config generation is optional.
- MORPHEUS currently runs one task per CLI invocation; native interactive TUI and persistent
  multi-turn sessions are not implemented.
- Memory tools and SQLite storage exist, but automatic memory extraction and context injection are
  not implemented.
- Provider tests in the repository use local mocks. Your provider check is the live account test.
- Shell commands run with the current Windows user's privileges. MORPHEUS does not provide an
  operating-system sandbox. Review `docs/SECURITY.md` before using it on sensitive workspaces.

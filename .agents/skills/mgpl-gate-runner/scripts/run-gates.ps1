$ErrorActionPreference = "Stop"

[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$env:NO_COLOR = "1"

# Per-run diagnostics are written by scripts/mgpl-gate-session.js under
# .mgpl/runs/<runId>/ and are never overwritten by a later run.
function Write-GateLine {
    param([AllowNull()][string]$Message = "")

    Write-Host $Message
}

function Get-PortOwnerDescription {
    param([Parameter(Mandatory = $true)][int]$Port)

    $connections = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    if (-not $connections) {
        return $null
    }

    $owners = @()
    foreach ($connection in $connections) {
        $process = Get-Process -Id $connection.OwningProcess -ErrorAction SilentlyContinue
        $commandLine = Get-CimInstance Win32_Process -Filter "ProcessId = $($connection.OwningProcess)" -ErrorAction SilentlyContinue
        $owners += "PID $($connection.OwningProcess) $($process.ProcessName): $($commandLine.CommandLine)"
    }

    return ($owners -join "`n")
}

function Assert-PortAvailable {
    param([Parameter(Mandatory = $true)][int]$Port)

    $ownerDescription = Get-PortOwnerDescription -Port $Port
    if ($ownerDescription) {
        throw "Port $Port is already listening before Playwright starts. Stop the stale server/process first.`n$ownerDescription"
    }
}

function Resolve-DopplerExecutable {
    $dopplerCommand = Get-Command doppler -ErrorAction SilentlyContinue
    if ($dopplerCommand -and (Test-Path -LiteralPath $dopplerCommand.Source)) {
        return $dopplerCommand.Source
    }

    $standardPath = Join-Path $env:LOCALAPPDATA "Programs\Doppler\doppler.exe"
    if (Test-Path -LiteralPath $standardPath) {
        return $standardPath
    }

    throw "Doppler CLI is required and was not found in PATH or the standard user installation directory. Install the Doppler CLI, open a new terminal, and retry. A new worktree also needs 'doppler setup --project mgpl --config dev' in its directory."
}

function Resolve-GitBashExecutable {
    $candidates = @(
        "C:\Program Files\Git\bin\bash.exe",
        "C:\Program Files\Git\usr\bin\bash.exe",
        "C:\Program Files (x86)\Git\bin\bash.exe",
        "C:\Program Files (x86)\Git\usr\bin\bash.exe"
    )

    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate) {
            return $candidate
        }
    }

    $bashCommand = Get-Command bash -ErrorAction SilentlyContinue
    if ($bashCommand -and (Test-Path -LiteralPath $bashCommand.Source) -and ($bashCommand.Source -notlike "$env:WINDIR\system32\bash.exe")) {
        return $bashCommand.Source
    }

    $resolved = if ($bashCommand) { $bashCommand.Source } else { "not found" }
    throw "Git Bash is required for gates/run-all.sh and was not found. Plain 'bash' resolved to '$resolved', which is not acceptable because the Windows WSL launcher can fail when no Linux /bin/bash exists. Install Git for Windows or add Git Bash to PATH, then retry."
}

function Resolve-NodeRuntime {
    $nodeCommand = Get-Command node -ErrorAction SilentlyContinue
    $npmCommand = Get-Command npm -ErrorAction SilentlyContinue
    $missing = @()
    if (-not $nodeCommand) { $missing += "node" }
    if (-not $npmCommand) { $missing += "npm" }
    if ($missing.Count -gt 0) {
        throw "Node.js 22.15 or a later 22.x release is required, but these were not found on PATH: $($missing -join ', '). If nvm-windows is installed, run 'nvm use 22.23.2' or open a new terminal, then retry."
    }

    $ErrorActionPreference = "Continue"
    $nodeVersion = ((& $nodeCommand.Source --version 2>&1) | ForEach-Object { "$_" }) -join " "
    $nodeVersion = $nodeVersion.Trim()
    $nodeExitCode = $LASTEXITCODE
    $supported = $false
    if ($nodeExitCode -eq 0 -and $nodeVersion -match '^v22\.(\d+)\.\d+') {
        $supported = ([int]$Matches[1] -ge 15)
    }
    if (-not $supported) {
        throw "Node.js 22.15 or a later 22.x release is required because the gates use --use-system-ca, but '$($nodeCommand.Source) --version' returned '$nodeVersion' (exit $nodeExitCode). Run 'nvm use 22.23.2', then retry."
    }

    return [pscustomobject]@{ Path = $nodeCommand.Source; Version = $nodeVersion }
}

function Set-GateNodeOptions {
    $flag = "--use-system-ca"
    $current = $env:NODE_OPTIONS
    if ([string]::IsNullOrWhiteSpace($current)) {
        $env:NODE_OPTIONS = $flag
        return "NODE_OPTIONS for gate processes: $flag (added by the runner)"
    }

    if (($current.Trim() -split '\s+') -contains $flag) {
        return "NODE_OPTIONS for gate processes: $flag (already set)"
    }

    $env:NODE_OPTIONS = "$($current.Trim()) $flag"
    return "NODE_OPTIONS for gate processes: $flag (appended to the existing options)"
}

$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..\..")).Path
Set-Location -LiteralPath $repositoryRoot

if (-not (Test-Path -LiteralPath "package.json") -or -not (Test-Path -LiteralPath "gates\run-all.sh")) {
    throw "The MGPL repository root could not be verified. Run this script from within the checked-out MGPL repository."
}

try {
    $dopplerExecutable = Resolve-DopplerExecutable
    $bashExecutable = Resolve-GitBashExecutable
    $nodeRuntime = Resolve-NodeRuntime
    $nodeOptionsLine = Set-GateNodeOptions

    Write-GateLine "Using Doppler: $dopplerExecutable"
    Write-GateLine "Using Git Bash: $bashExecutable"
    Write-GateLine "Using Node: $($nodeRuntime.Path) ($($nodeRuntime.Version))"
    Write-GateLine $nodeOptionsLine

    # One fixed-command session runs all seven stages, observes every exit
    # itself, and is the only writer of the gate evidence receipt.
    $sessionArguments = @(
        "run", "--",
        $nodeRuntime.Path, "scripts/mgpl-gate-session.js",
        "--runner-id", "powershell",
        "--scope", "local",
        "--doppler", $dopplerExecutable,
        "--bash", $bashExecutable,
        "--node", $nodeRuntime.Path,
        "--repository-root", $repositoryRoot
    )
    & $dopplerExecutable @sessionArguments
    $sessionExitCode = $LASTEXITCODE

    if ($sessionExitCode -ne 0) {
        Write-GateLine ""
        Write-GateLine "MGPL gate runner failed: the gate session exited with code $sessionExitCode. See .mgpl/runs/ for the per-run diagnostics."
        exit $sessionExitCode
    }
} catch {
    Write-GateLine ""
    Write-GateLine "MGPL gate runner failed: $($_.Exception.Message)"
    exit 1
}

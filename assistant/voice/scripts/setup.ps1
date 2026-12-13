# Sets up Vera's voice service in ~/.assistant/voice/venv and downloads its models to
# ~/.assistant/models. Safe to run again (it only fetches what's missing).
#
#   powershell -ExecutionPolicy Bypass -File assistant\voice\scripts\setup.ps1 [-Dev] [-NoModels]
#
# -Dev       install the package editable (changes in the repo apply without re-running)
# -NoModels  skip model downloads (they also download on first use)
param([switch]$Dev, [switch]$NoModels)
$ErrorActionPreference = "Stop"

$Project = Resolve-Path (Join-Path $PSScriptRoot "..")
$AssistantHome = if ($env:ASSISTANT_HOME) { $env:ASSISTANT_HOME } else { Join-Path $HOME ".assistant" }
$Venv = Join-Path $AssistantHome "voice\venv"
$Models = Join-Path $AssistantHome "models"
New-Item -ItemType Directory -Force (Join-Path $AssistantHome "voice"), (Join-Path $AssistantHome "logs"), $Models | Out-Null

# 1. uv (Astral's Python manager); installs to ~/.local/bin
$uv = (Get-Command uv -ErrorAction SilentlyContinue).Source
if (-not $uv) { $uv = Join-Path $HOME ".local\bin\uv.exe" }
if (-not (Test-Path $uv)) {
    Write-Host "Installing uv..."
    powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://astral.sh/uv/install.ps1 | iex"
}

# 2. The venv: a uv-managed CPython 3.12 with the locked dependencies (CUDA 12.8 torch)
Write-Host "Syncing $Venv ..."
$env:UV_PROJECT_ENVIRONMENT = $Venv
$sync = @("sync", "--project", $Project, "--frozen", "--python", "3.12", "--managed-python")
if (-not $Dev) { $sync += "--no-editable" }
& $uv @sync
if ($LASTEXITCODE -ne 0) { throw "uv sync failed" }
$py = Join-Path $Venv "Scripts\python.exe"

# 3. Models
if (-not $NoModels) {
    $env:HF_HOME = Join-Path $Models "hf"
    $env:HF_HUB_DISABLE_TELEMETRY = "1"
    Write-Host "Downloading Qwen3-TTS 1.7B Base (about 4.5 GB, once)..."
    & $py -c "from huggingface_hub import snapshot_download as s; s('Qwen/Qwen3-TTS-12Hz-1.7B-Base')"
    if ($LASTEXITCODE -ne 0) { throw "Qwen download failed" }
    # Voice ID's speaker model (assistant_voice/speaker.py), 26 MB, pinned and checksum-checked
    # into models\speaker (the service fetches it on start too).
    $env:ASSISTANT_HOME = $AssistantHome
    Push-Location $Project
    try { & $py -m assistant_voice fetch-models } finally { Pop-Location }
    if ($LASTEXITCODE -ne 0) { throw "speaker model download failed" }
}

$hidden = Join-Path $Venv "Scripts\pythonw.exe"
Write-Host ""
Write-Host "Done. Start the service (no console window):"
Write-Host "  `"$hidden`" -m assistant_voice serve --port 7314"
Write-Host "Try it from a terminal:"
Write-Host "  `"$py`" -m assistant_voice say `"On it. I'll ping you when it's done.`""

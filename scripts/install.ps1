<#
Install Nightporter on Windows, inside WSL 2.

  irm https://raw.githubusercontent.com/dipjyotimetia/nightporter/main/scripts/install.ps1 | iex

The agent needs a Unix system for its protections, so on Windows it lives in a WSL 2
distribution. This checks that one is ready, runs scripts/install.sh in it, and keeps the
distribution running while you are signed in: Windows shuts down an idle one after
seconds, and the agent with it. It needs no administrator rights and changes no WSL settings.

  $env:NIGHTPORTER_WSL_DISTRO = 'Ubuntu'   use this distribution instead of the default one
  $env:NIGHTPORTER_VERSION = '0.2.0'       install this version instead of the newest
  $env:NIGHTPORTER_NO_INIT = '1'           do not start the setup questions

Everything is in a function that the last line calls, so a partial download does nothing.
#>
function Install-Nightporter {
  $ErrorActionPreference = 'Continue' # What wsl.exe writes to stderr is no exception.
  $guide = 'https://github.com/dipjyotimetia/nightporter/blob/main/docs/setup/windows.md'
  $env:WSL_UTF8 = '1'

  if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) {
    throw "WSL is not installed. In PowerShell as administrator run: wsl --install -- then restart Windows and run this again. $guide"
  }
  # NAME STATE VERSION, after a header; a star marks the default. Docker Desktop's own are no place for programs.
  $distros = @(wsl.exe --list --verbose 2>$null | ForEach-Object {
      if ($_ -match '^\s*(\*?)\s*(\S+)\s+.*\s([12])\s*$') {
        [pscustomobject]@{ Name = $Matches[2]; Default = $Matches[1] -eq '*'; Version = $Matches[3] }
      }
    } | Where-Object { $_.Name -notmatch '^(docker-desktop|rancher-desktop|podman-)' })
  $wanted = $env:NIGHTPORTER_WSL_DISTRO
  if ($wanted) { $distro = $distros | Where-Object { $_.Name -eq $wanted } | Select-Object -First 1 }
  else { $distro = $distros | Sort-Object -Property Default -Descending | Select-Object -First 1 }
  if (-not $distro) {
    if ($wanted) { throw "There is no WSL distribution named $wanted. See: wsl --list" }
    throw "WSL has no Linux distribution yet. Run: wsl --install -d Ubuntu -- choose a user name and password, then run this again. $guide"
  }
  $name = $distro.Name
  if ($distro.Version -ne '2') { throw "$name uses WSL 1. Convert it with: wsl --set-version $name 2 -- then run this again." }

  # It would ask for a user name now, unseen, because the answers below are read by this script.
  $fresh = Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss' -ErrorAction SilentlyContinue |
    Where-Object { $_.GetValue('DistributionName') -eq $name -and $_.GetValue('RunOOBE') -eq 1 }
  if ($fresh) { throw "$name has never been opened. Run: wsl -d $name -- choose a user name and password, close it, then run this again." }

  $user = "$(wsl.exe -d $name --exec id -u)".Trim()
  if ($LASTEXITCODE -ne 0) { throw "$name does not start. Try: wsl -d $name" }
  if ($user -eq '0') { throw "$name signs in as root, and the agent must not run as root. Create a user in it first: $guide" }
  if ("$(wsl.exe -d $name --exec cat /proc/1/comm)".Trim() -ne 'systemd') {
    throw "systemd is off in $name. Add the lines [boot] and systemd=true to its /etc/wsl.conf, run: wsl --shutdown -- then run this again. $guide"
  }

  Write-Host "Installing in the WSL distribution $name..."
  if (-not $env:NIGHTPORTER_INSTALL_URL) {
    $env:NIGHTPORTER_INSTALL_URL = 'https://raw.githubusercontent.com/dipjyotimetia/nightporter/main/scripts/install.sh'
  }
  $before = $env:WSLENV
  $env:WSLENV = (@($before, 'NIGHTPORTER_INSTALL_URL', 'NIGHTPORTER_VERSION', 'NIGHTPORTER_NO_INIT', 'NIGHTPORTER_RELEASE_BASE') |
      Where-Object { $_ }) -join ':'
  try { wsl.exe -d $name --cd '~' --exec bash -c 'set -o pipefail; curl -fsSL $NIGHTPORTER_INSTALL_URL | bash' }
  finally { $env:WSLENV = $before }
  if ($LASTEXITCODE -ne 0) { throw 'The installation did not finish; see the message above.' }

  wsl.exe -d $name --exec systemctl --user --quiet is-enabled nightporter.service 2>$null
  if ($LASTEXITCODE -ne 0) {
    Write-Host "Installed. The agent does not run in the background yet. Open the distribution with: wsl -d $name"
    Write-Host 'There, run: ~/.local/bin/nightporter init   (or: service install). Then run this again, so that Windows keeps it running.'
    return
  }

  # wslg.exe is wsl.exe without a window. One waiting command keeps the distribution from being idle.
  $quiet = Join-Path $env:ProgramFiles 'WSL\wslg.exe'
  if (-not (Test-Path $quiet)) { throw "This WSL is too old to keep the agent running. Run: wsl --update -- then run this again." }
  $arguments = "-d $name -- sleep infinity"
  $run = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
  # A new Windows account does not have this key yet.
  if (-not (Test-Path $run)) { New-Item -Path $run -Force | Out-Null }
  Set-ItemProperty -Path $run -Name 'Nightporter' -Value "`"$quiet`" $arguments" -ErrorAction Stop
  Start-Process -FilePath $quiet -ArgumentList $arguments
  Write-Host 'The agent runs in the background and starts when you sign in to Windows.'
}

Install-Nightporter

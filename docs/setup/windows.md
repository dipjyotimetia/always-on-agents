# Run it on Windows

On Windows the agent runs inside [WSL 2](https://learn.microsoft.com/windows/wsl/install), the Linux that Windows can run beside itself. There it has everything it has on Linux: the command sandbox, the background service and nightly updates. You use the control UI in your Windows browser.

It does not run as a plain Windows program, and says so when you try. Its protections rest on things Windows does differently: file modes that keep other accounts out, path rules in the policy, and the command sandbox. The commands that only talk to an agent elsewhere (`login`, `whoami`, `remote`) do work on Windows, from a source checkout with Bun.

## Requirements

- Windows 11, or Windows 10 version 2004 or later.
- WSL 2 with a distribution that uses systemd, such as Ubuntu. If you have none, open PowerShell as administrator, run this, restart Windows, and choose a user name and password when Ubuntu opens:

  ```powershell
  wsl --install
  ```

## Install

In PowerShell, not as administrator:

```powershell
irm https://raw.githubusercontent.com/dipjyotimetia/nightporter/main/scripts/install.ps1 | iex
```

[The script](../../scripts/install.ps1) checks that WSL is ready and says what to do when it is not. Then it runs [`install.sh`](../operations.md#standalone-executable) in your default distribution, which asks for a model provider and offers to run the agent in the background. Say yes to that. `$env:NIGHTPORTER_WSL_DISTRO = 'NAME'` chooses another distribution.

Then open <http://localhost:8787/ui> in Windows.

For the command sandbox and file search, install these in the distribution:

```bash
sudo apt install bubblewrap socat git ripgrep
```

Every `nightporter` command in these docs is typed in the distribution: open it from the Start menu, or with `wsl`.

## Staying on

Windows shuts a distribution down seconds after its last program ends, and does not count services such as the agent. So the installer adds a program named *Nightporter* to those that start when you sign in. It opens no window; it keeps the distribution, and with it the agent, running. If you set up the background service later by hand, run the installer again to add it.

- The agent starts when you **sign in** to Windows, not when the computer starts.
- It pauses while the computer sleeps. For an agent that is always on, turn sleep off in *Settings > System > Power*.
- `wsl --shutdown` stops the agent until you sign in again or run the installer again.

## Your Windows files

The agent works in `~/.nightporter/workspace` inside the distribution. From Windows that folder is `\\wsl.localhost\Ubuntu\home\<you>\.nightporter\workspace`. To let the agent read a Windows folder, add its WSL path:

```bash
nightporter config set FS_READ_ROOTS=/mnt/c/Users/you/Documents
```

Keep `DATA_DIR` inside the distribution. On a Windows drive its file modes do not hold and SQLite is slow and less safe.

## With Docker instead

Docker Desktop works too. Turn on *Settings > Resources > WSL integration* for your distribution and follow the [quick start](quickstart.md) inside it.

## Remove it

```bash
nightporter service uninstall        # in the distribution; settings and data stay
```

```powershell
Remove-ItemProperty HKCU:\Software\Microsoft\Windows\CurrentVersion\Run -Name Nightporter
```

## When something is wrong

| What you see | What to do |
| --- | --- |
| `systemd is off` | Put `[boot]` and, on the next line, `systemd=true` in `/etc/wsl.conf`, then run `wsl --shutdown` in PowerShell and install again. |
| `signs in as root` | Create a user with `adduser NAME` and `usermod -aG sudo NAME`, then run `wsl --manage Ubuntu --set-default-user NAME` in PowerShell. |
| The page does not open in Windows | Check `nightporter service status` in the distribution. If it runs, `localhostForwarding` may be off in `%UserProfile%\.wslconfig`. |
| It stopped after a while | See [Staying on](#staying-on), and `nightporter service logs`. |

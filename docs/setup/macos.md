# Run it on macOS

The [standalone executable](../operations.md#standalone-executable) runs on Apple Silicon and Intel Macs, as you, without root, Bun or Docker.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/dipjyotimetia/nightporter/main/scripts/install.sh | bash
```

It asks for a model provider and offers to run the agent in the background with nightly updates. For checkpoints and file search, also install git and ripgrep:

```bash
xcode-select --install      # git
brew install ripgrep
```

The executable is not notarized by Apple. A download with `curl`, as above, opens anyway. After a download with a browser, check it against `SHA256SUMS` and run `xattr -d com.apple.quarantine nightporter`.

## In the background

`nightporter service install` writes a launchd agent to `~/Library/LaunchAgents`. macOS may tell you that a background item was added; you find it in *System Settings > General > Login Items & Extensions*.

- The agent starts when you **log in**, not when the Mac starts, and stops when you log out. For a Mac that nobody logs in to, turn on automatic login.
- It pauses while the Mac sleeps. To keep a Mac on power awake: `sudo pmset -c sleep 0`.
- Set it up on the Mac's own screen first. Over SSH alone, with nobody logged in, macOS has no place for it.
- Its log is `~/.nightporter/logs/service.log`, also shown by `nightporter service logs`. At 20 MB it starts anew and keeps one older part.

## No command sandbox

The sandbox for shell commands, [bubblewrap](https://github.com/containers/bubblewrap), exists on Linux only. On a Mac every shell command waits for your approval, permission rules cannot lift that, and secrets cannot be used in commands. Everything else works the same.

For commands that run unasked in a sandbox, run the agent in Docker with `./scripts/setup.sh --with-sandbox`: see the [quick start](quickstart.md). It then sees only the folders you mount.

## Tailscale

The Tailscale app for the Mac does not offer the socket that [sign-in with your tailnet identity](tailscale.md) needs. The command-line version from Homebrew does, at another place than on Linux:

```bash
TAILSCALE_SOCKET=/var/run/tailscaled.socket
```

This combination has not been tried yet.

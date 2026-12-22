# Reach the control UI over Tailscale

Keep the runtime on loopback and let [`tailscale serve`](https://tailscale.com/kb/1312/serve) publish it to your tailnet only, with HTTPS and your Tailscale identity. You can then open the control UI from your laptop or phone and be signed in as your tailnet user, without typing the operator secret.

This page covers a native install. For Docker, use the [Tailscale sidecar profile](docker.md#tailscale-sidecar); the same trust rules apply.

## Set up

Once, in the Tailscale admin console, enable MagicDNS and HTTPS certificates. Then add to the env file and restart the service:

```bash
TAILSCALE_USERS=you@example.com                           # tailnet logins allowed in without the secret
TAILSCALE_HOSTNAME=auto                                   # accept <machine>.<tailnet>.ts.net as Host
TAILSCALE_SERVE_SOCKET=/run/always-on-agents/ui.sock      # private socket for serve (unit's RuntimeDirectory)
```

```bash
sudo tailscale serve --bg unix:/run/always-on-agents/ui.sock
tailscale serve status                   # `sudo tailscale serve reset` undoes it
bun dist/cli.js doctor                   # prints the URL, the serve command and any warnings
```

Open `https://<machine>.<tailnet>.ts.net/ui`. You are signed in as your tailnet user.

`unix:` targets need Tailscale 1.94 or later. Without `TAILSCALE_HOSTNAME` the server refuses what Serve forwards. For password login use the private Serve socket or an SSH tunnel to localhost. TCP forwarding alone does not establish a trusted HTTPS origin for the dashboard.

## Why a Unix socket

`tailscale serve` strips any `Tailscale-User-*` headers a client sends and adds its own, plus the client's tailnet address in `X-Forwarded-For`. For a `unix:` target it also replaces the `Host` header with `localhost` and puts the name you opened in `X-Forwarded-Host`, which the runtime reads on this socket alone. Those headers are only as trustworthy as the connection they arrive on. Any local process can reach TCP loopback, including the commands the agent runs and MCP servers, so a header on loopback could be forged by the agent itself.

The runtime therefore listens on a second, private socket for `serve`. It creates `TAILSCALE_SERVE_SOCKET` with mode `0000`, so only root (`tailscaled`) can connect: not the agent, the commands it runs or MCP servers. Under systemd the socket lives in the unit's `RuntimeDirectory` (`/run/always-on-agents`, mode 0700).

## Identity trust rules

The runtime believes a Tailscale identity only when all of these hold:

- the request arrived on `TAILSCALE_SERVE_SOCKET`. Headers on TCP loopback are always ignored;
- `tailscaled` (LocalAPI whois) says the forwarded address belongs to that same login;
- the login is in `TAILSCALE_USERS`;
- when `TAILSCALE_NODES` is set, the device is on it (MagicDNS name, short name or node ID);
- the device is not tagged and is not this machine (checked by node ID and by address), so the agent cannot approve its own actions by calling the API from here;
- the request is not Funnel traffic.

Writes made with a Tailscale identity also need an `x-aoa-csrf: 1` header, on top of the existing Host, Origin and JSON checks, so another website cannot ride on your sign-in. The control UI sends it. Failed sign-ins are rate-limited.

Actions taken through the UI are recorded with the Tailscale login (for example in the STOP file and in operator messages).

## Binding to the tailnet address instead

To skip `serve`, set `HOST=tailscale`. The runtime asks `tailscaled` for this machine's tailnet IPv4 at startup and binds to it. Each connection is identified with whois on its real source address, and identity headers are ignored.

This mode:

- needs `WEBHOOK_SECRET` and an `APPROVAL_SECRET` of at least 24 characters;
- serves plain HTTP inside WireGuard;
- fails to start if `tailscaled` is not up (systemd retries);
- makes `/health`, `/metrics`, `/api/whoami` and the signed `/events` ingest reachable from every device on the tailnet. Limit the port to your own devices with a [Tailscale access rule](https://tailscale.com/kb/1018/acls).

## Notes

- Reading whois and status needs no Tailscale operator rights.
- If `tailscaled` uses a different socket, set `TAILSCALE_SOCKET` (default `/var/run/tailscale/tailscaled.sock`).
- `TAILSCALE_HOSTNAME=auto` fails startup if MagicDNS is off; set the name explicitly in that case.
- Never publish the UI with `tailscale funnel`. The runtime refuses every request that carries `Tailscale-Funnel-Request` (the UI, the API, `/health`, `/ready`, the operator secret), except signed webhooks when `ALLOW_FUNNEL_EVENTS=true`: timestamped `POST /events` and [`POST /hooks/<name>`](webhooks.md). Give those a port of their own, as described there. `doctor` and the System view warn when Funnel is on.
- The whois cache lasts 30 seconds, so a device you remove from the tailnet can keep access for up to that long.
- For the whole picture, including Discord and other tunnels, see [Remote access](remote-access.md).

# Remote access: laptop and homelab

Run the agent on your own computer or a homelab box, and reach it from your phone or another machine without putting it on the internet. This page compares the ways to do that, says which one to pick, and shows how to check what you have.

## The short answer

Keep the runtime on `127.0.0.1` and use [Tailscale Serve](tailscale.md) through the private serve socket. Chat with it over [Discord](discord.md), which needs no inbound port at all.

| Way in | Encrypted | Who is the operator | Inbound port | Recommended |
| --- | --- | --- | --- | --- |
| Tailscale Serve to `TAILSCALE_SERVE_SOCKET` | HTTPS inside WireGuard | Your tailnet login, per device | none | Yes |
| `HOST=tailscale` | WireGuard (plain HTTP inside) | Your tailnet login, from whois | none | Fine for a headless box |
| Discord bot | TLS to Discord | Your Discord user ID | none (outbound websocket) | Yes, for chat and denials |
| SSH tunnel to `127.0.0.1:8787` | SSH | Password or operator secret | SSH | Fine |
| WireGuard or LAN with `HOST=<address>` | Only with WireGuard | Operator secret header only | your choice | Only with a firewall |
| Caddy, nginx, Cloudflare Tunnel | TLS to the proxy | Password, with `TRUSTED_PROXIES` and `PUBLIC_ORIGIN` | depends | Only if Tailscale is not an option |
| Tailscale Funnel | TLS | Nobody: refused | none | Only for signed webhooks |

## Recommended setup

1. Install Tailscale on the box and your devices. In the admin console, turn on MagicDNS and HTTPS certificates.
2. In the env file:

   ```bash
   HOST=127.0.0.1
   TAILSCALE_USERS=you@example.com
   TAILSCALE_NODES=laptop,phone                      # optional: only these devices
   TAILSCALE_HOSTNAME=auto
   TAILSCALE_SERVE_SOCKET=/run/nightporter/ui.sock
   WEBHOOK_SECRET=...                                # if anything posts events
   WEBHOOK_REQUIRE_TIMESTAMP=true                    # once your senders send x-timestamp
   ```

3. Publish it to your tailnet only: `sudo tailscale serve --bg unix:/run/nightporter/ui.sock`.
4. For chat, set up [Discord](discord.md) and consider `DISCORD_APPROVALS=deny-only`, so approvals happen in the control UI where you see the whole request.
5. Run `nightporter doctor` (or open **System** in the UI) and fix any finding marked high or warn.

### Lock the port down with a Tailscale access rule

Every device on the tailnet can reach Serve. Limit it to your own devices with a grant in the tailnet policy file, for example:

```json
{
  "grants": [
    { "src": ["you@example.com"], "dst": ["tag:homelab"], "ip": ["443"] }
  ]
}
```

Tagged devices are never accepted as an operator, so a tag on the box itself does not let anything on it approve actions. Shared nodes and other users can still reach `/health`, the UI shell and signed `/events` unless the access rules stop them.

## Check your posture

`nightporter doctor` lists what is exposed under `Access` (`--json` has the full `exposure` section), `nightporter system` prints it with host and process status, and the **System** view in the UI shows the same. Each finding has a severity and, where there is one, the fix. The service also logs `exposure.finding` lines at startup for anything above info.

It checks:

- what the server listens on (loopback, tailnet, LAN or every interface) and whether that is plain HTTP;
- whether events are signed and timestamped;
- whether tailscaled answers, whether Tailscale sign-in has a private serve socket, a host name and a device list, and whether Serve points at that socket;
- whether Tailscale Funnel is on, also when it was started without `--bg` (read from tailscaled's serve configuration);
- Discord approval mode and the number of Discord users, an open email sender list;
- `WEB_FETCH_ALLOW_PRIVATE` and `SANDBOX_NETWORK`, which let the agent reach other machines on your LAN or tailnet;
- running as root.

Posture is `ok` with no warnings, `review` with warnings and `exposed` with a high finding.

## Rules the server enforces

- `HOST=0.0.0.0` or `::` outside a container refuses to start unless `ALLOW_PUBLIC_BIND=true`. Inside a container it is the norm, so publish the port on `127.0.0.1` and set `DOCKER_LOOPBACK=true` as Compose does.
- Any non-loopback bind needs an explicit `APPROVAL_SECRET` of at least 24 characters and a `WEBHOOK_SECRET`.
- Requests through Tailscale Funnel are refused, except signed webhooks with `ALLOW_FUNNEL_EVENTS=true`: timestamped `POST /events` and [`POST /hooks/<name>`](webhooks.md).
- Tailscale identity is trusted only on the private serve socket, or from whois on a direct tailnet connection, never from headers on TCP loopback. Tagged devices and this machine never count.
- Rate limits on the serve socket are per tailnet device.
- `/ready` detail is for this machine and operators only.
- `/api/system` is operator-only and is never a tool the agent can call: hostnames, paths and process counts would help a prompt-injected run.

## Other tunnels and reverse proxies

Tell the agent which proxy to believe and which address it serves:

```bash
TRUSTED_PROXIES=127.0.0.1                 # where the proxy connects from; an address or CIDR range
PUBLIC_ORIGIN=https://agent.example.com   # the one origin it serves
```

The proxy must keep the `Host` header, set `X-Forwarded-Proto` to `https` and append the client to `X-Forwarded-For`. Caddy does all three by default:

```
agent.example.com {
  reverse_proxy 127.0.0.1:8787
}
```

For nginx add `proxy_set_header Host $host;`, `proxy_set_header X-Forwarded-Proto $scheme;`, `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` and `proxy_buffering off;` (for the live feed). Cloudflare Tunnel keeps the host and sets both headers; `TRUSTED_PROXIES` is then where `cloudflared` runs.

With both settings, password sign-in works with a `Secure` cookie, rate limits count the real client, and MCP OAuth redirects use the public address. Forwarded headers from any other address are ignored. Without them:

- Browser sign-in is refused, because the server cannot tell that the connection is safe. Only the `x-approval-secret` header works, which suits scripts but not the UI.
- A proxy that rewrites `Host` to `127.0.0.1:8787` (nginx's default for `proxy_pass`) makes every remote request look local, so all clients share one rate limit.

A password is then all that stands between the internet and your agent. Put the proxy's own login (or Cloudflare Access) in front if you can; `nightporter system` keeps a finding open as a reminder.

If you need a public webhook endpoint, prefer [Funnel on a port of its own](webhooks.md#let-services-on-the-internet-reach-it), or a tunnel that forwards only `POST /hooks/` and `POST /events`.

## Homelab notes

- `WEB_FETCH_ALLOW_PRIVATE=false` (the default) keeps `web_fetch` away from your router, NAS and admin panels. Turn it on only for a service the agent needs, and deny the rest in [policy](../configuration.md#policyjson).
- Keep `SANDBOX_NETWORK=false`; with it on, sandboxed commands can reach everything the box can. If commands need a few hosts, list them in `SANDBOX_ALLOWED_HOSTS` instead.
- Run as a dedicated user ([systemd unit](linux-systemd.md)), not root.
- `nightporter system` shows CPU, memory, disk and the agent's own footprint, so you can see what it costs a small box. Inside a container it reports the container's view and its cgroup limits.

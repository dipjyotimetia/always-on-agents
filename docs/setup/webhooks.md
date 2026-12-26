# Webhooks from other services

Let GitHub, GitLab, Stripe, Slack, Linear, Sentry and most other services send events to the agent. Each one gets its own address, `/hooks/<name>`, and its own secret, and is checked with the service's own signature.

## Add one

In the control UI, open [**Webhooks**](../control-ui.md#webhooks) and press **Add webhook**: choose the service and its events, then copy the address and the secret into the service. The secret is shown once.

Or in the terminal:

```bash
nightporter webhook add github --type github --events issues.opened,pull_request.opened
```

This prints the address and a new secret. In the GitHub repository, under **Settings > Webhooks**, paste both and choose the content type `application/json`. GitHub's test ping is answered without starting a run.

Stripe, Slack, Linear, Sentry and Standard Webhooks senders show you their secret instead. Pass it on stdin, so it stays out of your shell history:

```bash
nightporter webhook add stripe --type stripe --events invoice.payment_failed --secret-stdin < stripe-secret.txt
```

To change the events of a webhook, run `webhook add` again with the same name and type: it keeps its secret. `nightporter webhook list` shows every webhook and its address, and `nightporter webhook remove <name>` stops one. Changes apply at once, without a restart. With Docker, run the commands inside the container: `docker compose exec agent bun dist/cli.js webhook add ...` (with `-T` when the secret comes on stdin).

| `--type` | Checks | Event names |
| --- | --- | --- |
| `github` | `X-Hub-Signature-256` | `issues.opened`, `push` |
| `gitlab` | The signing token (`whsec_...`), or the older secret token in `X-Gitlab-Token` | `issue.open`, `push`, `pipeline` |
| `stripe` | `Stripe-Signature`, at most five minutes old | `invoice.paid` |
| `slack` | `X-Slack-Signature`, at most five minutes old. Answers the address check. | `app_mention`, `message` |
| `linear` | `Linear-Signature`, at most five minutes old | `Issue.create` |
| `sentry` | `Sentry-Hook-Signature` | `issue.created` |
| `standard` | [Standard Webhooks](https://www.standardwebhooks.com/), used by OpenAI and others, at most five minutes old. Also what services that send through Svix use, such as Clerk and Resend, whose headers start with `svix-` | the payload's `type` |
| `hmac` | An HMAC-SHA256 of the body in the header you name with `--header`. `--prefix` and `--encoding hex` or `base64` describe how it is written. | the payload's `type` or `event` |
| `token` | A fixed token in the header you name, with or without `Bearer`. Use it only when the service cannot sign. | the payload's `type` or `event` |

For example, Shopify is `--type hmac --header X-Shopify-Hmac-SHA256 --encoding base64 --secret-stdin`. Only JSON bodies up to 1 MB are accepted.

## Choose the events

Every event the agent takes starts a model run, so name the ones you want with `--events`. `issues` takes every issue event and `issues.opened` only that one. Other events are answered with 200 and dropped. Choosing fewer events at the service works too.

Then say what to do with them. The webhook's name is the events' source, so a [routine can start on it](../operations.md#start-on-an-event). Press **New routine for these events** on the webhook, or:

```bash
nightporter routine save --on github --where "event=issues.opened" --where "data.repository.full_name=me/app" \
  triage "Suggest a severity and an owner for this issue."
```

The agent sees `event`, the service's name for it, and `data`, the body the service sent. GitHub's many API addresses are left out so that the text fits.

Events from webhooks are untrusted, whatever their signature: it proves that GitHub sent the event, not that the issue's author means well. Writes, commands and browser actions in those runs wait for your approval.

## Let services on the internet reach it

A service on the internet cannot reach your tailnet. [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel) can publish a port for it. Give webhooks a port of their own, so the control UI stays private on 443:

```bash
nightporter config set ALLOW_FUNNEL_EVENTS=true        # then restart the agent
sudo tailscale serve --bg unix:/run/nightporter/ui.sock
sudo tailscale funnel --bg --https=8443 unix:/run/nightporter/ui.sock
```

The address is then `https://<machine>.<tailnet>.ts.net:8443/hooks/<name>`. Funnel allows ports 443, 8443 and 10000, and your tailnet policy must allow Funnel for this machine. Set up [Tailscale](tailscale.md) first.

With Docker, set `ALLOW_FUNNEL_EVENTS=true` and `TS_SERVE_FILE=tailscale-serve-funnel.json` in `.env`, then run `docker compose --profile tailscale up -d`.

The server refuses everything else that arrives through Funnel: the control UI, the API, approvals and the operator secret. Undo it with `sudo tailscale funnel --https=8443 off`.

## webhooks.json

The commands edit `DATA_DIR/webhooks.json`, which you can also write yourself. See [`examples/webhooks.json`](../../examples/webhooks.json).

| Field | Meaning |
| --- | --- |
| `type` | One of the types above. |
| `secret` | A reference: `vault:name`, `env:NAME` or `op://vault/item/field`, never the secret itself. A changed 1Password item is picked up within an hour, the others at once. |
| `events` | Event names to take. Empty or missing takes all. |
| `enabled` | `false` turns it off and keeps the entry. |
| `header`, `prefix`, `encoding` | For `hmac` and `token`, as above. |

Names are up to 30 lowercase letters, digits and hyphens. An entry with a mistake is left out and the others keep working; `nightporter webhook list`, `nightporter doctor` and **Webhooks** in the control UI say what is wrong.

## When it does not work

- **401 invalid signature:** the secret differs, or something between the service and the agent changed the body. For Stripe, Slack, Linear and Standard Webhooks, check this machine's clock too.
- **403:** the request came through Funnel without `ALLOW_FUNNEL_EVENTS=true`, or `TAILSCALE_HOSTNAME` is not set.
- **404 unknown webhook:** no entry has that name, it is turned off, or it has a mistake.
- **415:** the service sends form data. Choose JSON as its content type.
- **429:** more than 120 requests in a minute from one address. `Retry-After` says when the next minute begins.
- **503:** the secret cannot be read. `nightporter doctor` says why.

A repeated delivery is stored once. For services that do not sign a time or an ID (GitHub, Sentry, `hmac`, `token`), the body itself is compared, so a captured request cannot be replayed while the first event is still kept (`RETENTION_DAYS`). A script of your own that reports the same thing every night must therefore put something new in each body, such as the time; otherwise the answer is 200 with `"inserted": false`, and nothing runs.

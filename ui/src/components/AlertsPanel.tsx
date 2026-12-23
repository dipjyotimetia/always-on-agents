import { useState } from "react";
import type { AlertDevice } from "../../../src/http/ui/types.js";
import { api } from "../../../src/http/ui/contract.js";
import { call } from "../lib/api.js";
import { alertSupport, type AlertSupport } from "../lib/alert-support.js";
import { thisBrowser, turnOffAlerts, turnOnAlerts } from "../lib/alerts.js";
import { keys, useAction, useAlerts, useThisDevice } from "../lib/queries.js";
import { Ago } from "./Ago.js";
import { QueryView } from "./ErrorState.js";
import { Badge, Button, Hint, Panel, Skeleton } from "./primitives.js";

/** What to do where alerts cannot be turned on yet. */
const HOW: Record<Exclude<AlertSupport, "ready">, string> = {
  insecure: "This page needs an https address before a browser allows alerts. Tailscale Serve gives it one.",
  install:
    "On an iPhone or iPad, alerts need the app on the Home Screen: tap Share, then Add to Home Screen, and open it from there.",
  blocked: "This browser blocks notifications for this page. Allow them in its settings, then reload.",
  unsupported: "This browser cannot get alerts while the page is closed.",
};

function Device({ device, here }: { device: AlertDevice; here: boolean }) {
  const test = useAction({
    run: () => call(api.testAlert, { params: { id: device.id } }),
    success: (result) => result.message,
    refused: (result) => !result.ok,
    invalidates: [keys.alerts],
  });
  const remove = useAction({
    run: () => turnOffAlerts(device.id, here),
    success: `Alerts are off on ${device.label}`,
    invalidates: [keys.alerts],
  });
  const busy = test.isPending || remove.isPending;
  return (
    <li className="alert-device">
      <div>
        <p className="wrap">
          {device.label} {here ? <Badge tone="ok">this device</Badge> : null}
        </p>
        <p className={device.problem ? "cell-error" : "muted small"}>
          {device.problem ?? (
            <>
              on since <Ago at={device.addedAt} />
            </>
          )}
        </p>
      </div>
      <div className="actions actions-tight">
        <Button size="small" disabled={busy} onClick={() => test.mutate(undefined)}>
          Send a test
        </Button>
        <Button size="small" variant="ghost" disabled={busy} onClick={() => remove.mutate(undefined)}>
          Turn off
        </Button>
      </div>
    </li>
  );
}

/** Which phones and computers are told that an approval waits, and turning that on for this one. */
export function AlertsPanel() {
  const alerts = useAlerts();
  const mine = useThisDevice().data ?? null;
  const [support, setSupport] = useState(() => alertSupport(thisBrowser()));
  const turnOn = useAction({
    run: (publicKey: string) => turnOnAlerts(publicKey).finally(() => setSupport(alertSupport(thisBrowser()))),
    success: "Alerts are on. Send a test to see one.",
    invalidates: [keys.alerts],
  });
  return (
    <Panel title="Alerts on your devices">
      <QueryView query={alerts} skeleton={<Skeleton lines={2} />}>
        {({ devices, publicKey }) => {
          const here = devices.some((device) => device.id === mine);
          return (
            <div className="stack">
              {devices.length ? (
                <ul className="alert-devices">
                  {devices.map((device) => (
                    <Device key={device.id} device={device} here={device.id === mine} />
                  ))}
                </ul>
              ) : null}
              {here ? null : support === "ready" ? (
                <div className="actions">
                  <Button disabled={turnOn.isPending} onClick={() => turnOn.mutate(publicKey)}>
                    Alert this device
                  </Button>
                </div>
              ) : (
                <p className="muted">{HOW[support]}</p>
              )}
              <Hint>
                When an action waits for you, the device shows a notification, also while this page is closed. It says
                how many wait, never what.
              </Hint>
            </div>
          );
        }}
      </QueryView>
    </Panel>
  );
}

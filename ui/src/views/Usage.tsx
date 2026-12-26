import { useSyncExternalStore } from "react";
import type { UsageResponse, UsageRow, WalletView } from "../../../src/http/ui/types.js";
import { api } from "../../../src/http/ui/contract.js";
import { Ago } from "../components/Ago.js";
import { BarChart, type Bar } from "../components/BarChart.js";
import { DataTable } from "../components/DataTable.js";
import { QueryView } from "../components/ErrorState.js";
import { FormProblem } from "../components/FormProblem.js";
import { Field } from "../components/form.js";
import { LimitMeter } from "../components/Meter.js";
import { Button, Panel, ScreenSkeleton, Tabs } from "../components/primitives.js";
import { call } from "../lib/api.js";
import { clearDeposit, depositKey, readDeposit, subscribeDrafts, writeDeposit } from "../lib/drafts.js";
import { count, ledgerWord, tokens, usd, usdExact } from "../lib/format.js";
import { serverNow } from "../lib/server-time.js";
import { keys, useAction, useDashboard, useUsage, useWallet } from "../lib/queries.js";
import type { ViewProps } from "../lib/route.js";
import { useChoice } from "../lib/use-route.js";

const RANGES = ["7", "14", "30", "90"] as const;
type Range = (typeof RANGES)[number];

type AgentTotals = { agent: string; runs: number; tokensIn: number; tokensOut: number; costUsd: number };

function lastDays(days: number, now = serverNow()): string[] {
  return Array.from({ length: days }, (_, index) =>
    new Date(now - (days - 1 - index) * 86_400_000).toISOString().slice(0, 10),
  );
}

/** "Dec 9" for a UTC day. */
const shortDay = (day: string) =>
  new Date(day).toLocaleDateString("en", { month: "short", day: "numeric", timeZone: "UTC" });

function spendBars(rows: readonly UsageRow[], days: number): Bar[] {
  const byDay = new Map<string, number>();
  for (const row of rows) byDay.set(row.day, (byDay.get(row.day) ?? 0) + row.costUsd);
  return lastDays(days).map((day) => {
    const value = byDay.get(day) ?? 0;
    return {
      key: day,
      label: days > 14 ? shortDay(day) : String(Number(day.slice(8))),
      value,
      title: `${usd(value)} on ${shortDay(day)}`,
    };
  });
}

function byAgent(rows: readonly UsageRow[]): AgentTotals[] {
  const totals = new Map<string, AgentTotals>();
  for (const row of rows) {
    const current = totals.get(row.agent) ?? { agent: row.agent, runs: 0, tokensIn: 0, tokensOut: 0, costUsd: 0 };
    totals.set(row.agent, {
      agent: row.agent,
      runs: current.runs + row.runs,
      tokensIn: current.tokensIn + row.tokensIn,
      tokensOut: current.tokensOut + row.tokensOut,
      costUsd: current.costUsd + row.costUsd,
    });
  }
  return [...totals.values()].sort((a, b) => b.costUsd - a.costUsd);
}

function FundForm() {
  const { amount, note } = useSyncExternalStore(subscribeDrafts, readDeposit);
  const fund = useAction({
    run: () =>
      call(api.fundWallet, {
        body: { amount: amount.trim(), note: note.trim(), idempotencyKey: depositKey(), account: "inbox:default" },
      }),
    success: (result) => `Wallet funded: ${usdExact(result.wallet.availableUsd)} available`,
    invalidates: [keys.wallet],
    onSuccess: clearDeposit,
  });
  return (
    <>
      <form
        className="fund"
        onSubmit={(event) => {
          event.preventDefault();
          if (amount.trim()) fund.mutate(undefined);
        }}
      >
        <Field label="Amount in USD">
          <input
            inputMode="decimal"
            placeholder="5.00"
            required
            value={amount}
            onChange={(event) => writeDeposit({ amount: event.target.value })}
          />
        </Field>
        <Field label="Note (optional)">
          <input value={note} onChange={(event) => writeDeposit({ note: event.target.value })} />
        </Field>
        <Button type="submit" variant="primary" disabled={fund.isPending}>
          Add funds
        </Button>
      </form>
      <FormProblem action={fund} />
    </>
  );
}

function WalletPanel({ wallet }: { wallet: WalletView }) {
  return (
    <Panel
      title="Spend wallet"
      help="Once it has money, each run reserves MAX_BUDGET_USD_PER_RUN from it and is then charged its estimated cost. With too little left, no run starts."
    >
      <div className="stack-large">
        <p>
          {wallet.open
            ? `${usdExact(wallet.availableUsd)} left${wallet.heldUsd > 0 ? `, and ${usdExact(wallet.heldUsd)} reserved for runs at work` : ""}.`
            : "Not in use. The daily limits on runs and tokens still hold."}
        </p>
        <FundForm />
        {wallet.entries.length ? (
          <DataTable
            rows={wallet.entries}
            rowKey={(row) => row.id}
            columns={[
              { header: "What", render: (row) => ledgerWord(row.kind) },
              { header: "USD", num: true, render: (row) => usdExact(row.amountUsd) },
              { header: "Reason", className: "wrap", render: (row) => row.reason },
              { header: "When", className: "nowrap muted", render: (row) => <Ago at={row.createdAt} /> },
            ]}
          />
        ) : null}
      </div>
    </Panel>
  );
}

/** How much of what a day allows is used. */
function Today() {
  const metrics = useDashboard().data?.metrics;
  if (!metrics) return null;
  return (
    <Panel title="Today" help="Days start at midnight UTC. At a limit, work waits for the next day.">
      <div className="form-row">
        <LimitMeter label="Runs" used={metrics.runsToday} limit={metrics.runsLimit} format={count} />
        <LimitMeter label="Tokens" used={metrics.tokensToday} limit={metrics.tokensLimit} format={tokens} />
      </div>
    </Panel>
  );
}

/** The days are those of the figures: the ones from before stay while another range loads. */
function UsageBody({ usage }: { usage: UsageResponse }) {
  const { days } = usage;
  return (
    <>
      <Panel
        title="Estimated spend"
        help="From each model's list price, which DATA_DIR/pricing.json can override, or the cost the Agent SDK reports. Days start at midnight UTC."
      >
        <p className="headline">{usd(usage.totals.costUsd)}</p>
        <BarChart bars={spendBars(usage.rows, days)} label={`Estimated spend per day, last ${days} days`} />
      </Panel>
      <Panel title="By agent" flush>
        <DataTable
          rows={byAgent(usage.rows)}
          rowKey={(row) => row.agent}
          empty="No runs in this time."
          columns={[
            { header: "Agent", className: "mono wrap", render: (row) => row.agent },
            { header: "Runs", num: true, render: (row) => count(row.runs) },
            { header: "Input tokens", num: true, render: (row) => tokens(row.tokensIn) },
            { header: "Output tokens", num: true, render: (row) => tokens(row.tokensOut) },
            { header: "Spend", num: true, render: (row) => usd(row.costUsd) },
          ]}
        />
      </Panel>
    </>
  );
}

export function Usage({ route }: ViewProps) {
  const [range, setRange] = useChoice(route, "days", RANGES, "14");
  const usage = useUsage(Number(range));
  const wallet = useWallet();
  const dashboard = useDashboard();
  // All of it at once: a panel that came later would push the others down.
  if (usage.isPending || wallet.isPending || dashboard.isPending) return <ScreenSkeleton />;
  return (
    <div className="grid">
      <Today />
      <div className="view-tabs">
        <Tabs<Range>
          label="Range"
          value={range}
          onChange={setRange}
          options={RANGES.map((value) => ({ value, label: `${value} days` }))}
        />
      </div>
      <QueryView query={usage} skeleton={null}>
        {(data) => <UsageBody usage={data} />}
      </QueryView>
      <QueryView query={wallet} skeleton={null}>
        {(data) => <WalletPanel wallet={data} />}
      </QueryView>
    </div>
  );
}

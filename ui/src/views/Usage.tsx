import { useState, useSyncExternalStore } from "react";
import type { UsageResponse, UsageRow, WalletView } from "../../../src/http/ui/types.js";
import { api } from "../../../src/http/ui/contract.js";
import { Ago } from "../components/Ago.js";
import { BarChart, type Bar } from "../components/BarChart.js";
import { DataTable } from "../components/DataTable.js";
import { QueryView } from "../components/ErrorState.js";
import { FormProblem } from "../components/FormProblem.js";
import { Button, Panel, Skeleton, Stat, Stats, StatusBadge, Tabs } from "../components/primitives.js";
import { call } from "../lib/api.js";
import { clearDeposit, depositKey, readDeposit, subscribeDrafts, writeDeposit } from "../lib/drafts.js";
import { count, ledgerWord, tokens, usd, usdExact } from "../lib/format.js";
import { serverNow } from "../lib/server-time.js";
import { keys, useAction, useUsage, useWallet } from "../lib/queries.js";

const RANGES = [7, 14, 30, 90] as const;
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
      label: days > 14 ? shortDay(day) : day.slice(8),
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
        <label className="field">
          <span>Amount (USD)</span>
          <input
            inputMode="decimal"
            placeholder="5.00"
            required
            value={amount}
            onChange={(event) => writeDeposit({ amount: event.target.value })}
          />
        </label>
        <label className="field field-grow">
          <span>Note</span>
          <input placeholder="optional" value={note} onChange={(event) => writeDeposit({ note: event.target.value })} />
        </label>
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
      actions={
        <span className="hint">
          {wallet.open
            ? "A run reserves MAX_BUDGET_USD_PER_RUN, then charges the estimate"
            : "Not funded. Daily run and token caps still apply"}
        </span>
      }
    >
      <FundForm />
      <DataTable
        rows={wallet.entries}
        rowKey={(row) => row.id}
        empty="No ledger entries yet."
        columns={[
          { header: "When", className: "nowrap muted", render: (row) => <Ago at={row.createdAt} /> },
          {
            header: "What",
            render: (row) => (
              <StatusBadge status={ledgerWord(row.kind)} tone={row.kind === "fund" ? "ok" : "neutral"} />
            ),
          },
          { header: "USD", num: true, render: (row) => usdExact(row.amountUsd) },
          { header: "Reason", className: "wrap", render: (row) => row.reason || "—" },
        ]}
      />
    </Panel>
  );
}

function UsageBody({
  usage,
  wallet,
  days,
}: {
  usage: UsageResponse;
  wallet: ReturnType<typeof useWallet>;
  days: Range;
}) {
  const view = wallet.data;
  const bars = spendBars(usage.rows, days);
  const peak = bars.reduce<Bar | undefined>((top, bar) => (bar.value > (top?.value ?? 0) ? bar : top), undefined);
  return (
    <>
      <Stats>
        <Stat label="Estimated spend" value={usd(usage.totals.costUsd)} note={`last ${days} days`} />
        <Stat label="Runs" value={count(usage.totals.runs)} />
        <Stat label="Input tokens" value={tokens(usage.totals.tokensIn)} />
        <Stat label="Output tokens" value={tokens(usage.totals.tokensOut)} />
        <Stat
          label="Wallet available"
          value={view ? (view.open ? usdExact(view.availableUsd) : "Off") : wallet.isError ? "Unknown" : "…"}
        />
        <Stat label="Wallet held" value={view?.open ? usdExact(view.heldUsd) : "—"} />
      </Stats>
      <Panel title="Spend per day" actions={peak ? <span className="hint">Most: {peak.title}</span> : null}>
        <BarChart bars={bars} label={`Estimated spend per day, last ${days} days`} />
        <p className="hint-block">
          Days start at midnight UTC. Estimates use each model’s list price, which DATA_DIR/pricing.json can override,
          or the cost the Agent SDK reports.
        </p>
      </Panel>
      <div className="grid cols-even">
        <Panel title="By agent" flush>
          <DataTable
            rows={byAgent(usage.rows)}
            rowKey={(row) => row.agent}
            empty="No runs in this window."
            columns={[
              { header: "Agent", className: "mono wrap", render: (row) => row.agent },
              { header: "Runs", num: true, render: (row) => count(row.runs) },
              { header: "Input", num: true, render: (row) => tokens(row.tokensIn) },
              { header: "Output", num: true, render: (row) => tokens(row.tokensOut) },
              { header: "Cost", num: true, render: (row) => usd(row.costUsd) },
            ]}
          />
        </Panel>
        <Panel title="Per day" flush>
          <DataTable
            rows={usage.rows}
            rowKey={(row) => `${row.day}:${row.agent}`}
            empty="No runs in this window."
            columns={[
              { header: "Day", className: "mono nowrap", render: (row) => row.day },
              { header: "Agent", className: "mono wrap", render: (row) => row.agent },
              { header: "Runs", num: true, render: (row) => count(row.runs) },
              { header: "Tokens", num: true, render: (row) => tokens(row.tokensIn + row.tokensOut) },
              { header: "Cost", num: true, render: (row) => usd(row.costUsd) },
            ]}
          />
        </Panel>
      </div>
    </>
  );
}

export function Usage() {
  const [days, setDays] = useState<Range>(14);
  const usage = useUsage(days);
  const wallet = useWallet();
  return (
    <div className="grid">
      {/* Outside the query: a new range loads anew, and its button would lose the keyboard's focus. */}
      <div className="view-tabs">
        <Tabs<Range>
          label="Range"
          value={days}
          onChange={setDays}
          options={RANGES.map((value) => ({ value, label: `${value} days` }))}
        />
      </div>
      <QueryView
        query={usage}
        skeleton={
          <>
            <Skeleton lines={2} block />
            <Skeleton lines={6} />
          </>
        }
      >
        {(data) => <UsageBody usage={data} wallet={wallet} days={days} />}
      </QueryView>
      {/* Outside the range's query, so that it stays while another range loads. */}
      <QueryView query={wallet} skeleton={<Skeleton lines={4} block />}>
        {(data) => <WalletPanel wallet={data} />}
      </QueryView>
    </div>
  );
}

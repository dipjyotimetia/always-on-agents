import { Argument, type Command, Option } from "commander";
import { WEBHOOK_TYPES } from "../../http/ui/types.js";
import type { OutputOptions } from "../output.js";
import type { WebhookAddOptions } from "../store.js";
import { integer, jsonOption, runtime, store, words } from "./shared.js";

/** Plugins, webhooks, secrets, the vault and the wallet. */
export function addSecretCommands(program: Command): void {
  program.commandsGroup("Secrets and money:");

  program
    .command("plugin")
    .description("plugins from DATA_DIR/plugins.json")
    .command("list")
    .description("every plugin, whether it is on, and what is wrong with it")
    .action(async () => (await runtime()).pluginList());

  const webhook = program
    .command("webhook")
    .description("services that may send events to the agent (DATA_DIR/webhooks.json)");
  webhook
    .command("add")
    .argument("<name>", "also the source of its events, such as github")
    .description("accept a service's webhooks; prints the address and, where you choose it, the secret")
    .addOption(
      new Option("--type <type>", "how the service signs its requests").choices(WEBHOOK_TYPES).makeOptionMandatory(),
    )
    .option("--events <names>", "only these, separated by commas, such as issues.opened,push")
    .option("--secret <ref>", "use vault:<name>, env:<NAME> or op://... instead of sealing a new one")
    .option("--secret-stdin", "read the secret the service shows you from stdin")
    .option("--header <name>", "for hmac and token: the header the service sends")
    .option("--prefix <text>", "for hmac: text before the signature, such as sha256=")
    .addOption(new Option("--encoding <encoding>", "for hmac").choices(["hex", "base64"]))
    .action(async (name: string, options: WebhookAddOptions) => (await store()).webhookAdd(name, options));
  jsonOption(webhook.command("list"))
    .description("webhooks and their addresses")
    .action(async (options: OutputOptions) => (await store()).webhookList(options));
  webhook
    .command("remove")
    .argument("<name>")
    .description("stop accepting a service's webhooks")
    .action(async (name: string) => (await store()).webhookRemove(name));

  const secrets = program.command("secrets").description("secret catalog (values are never printed)");
  secrets
    .command("list")
    .description("catalog")
    .action(async () => (await runtime()).secretsList());
  secrets
    .command("check")
    .description("fetch every secret once, without printing values")
    .action(async () => (await runtime()).secretsCheck());
  secrets
    .command("audit")
    .argument("[limit]", "entries", integer("limit", 1), 50)
    .description("secret access log")
    .action(async (limit: number) => (await store()).secretsAudit(limit));

  const vault = program.command("vault").description("local sealed values, referenced as vault:<name>");
  vault
    .command("put")
    .description("seal a value read from stdin (never from argv)")
    .argument("<name>")
    .addArgument(new Argument("<kind>").choices(["secret", "note"]))
    .argument("<label...>", "what it is, for you and the agent")
    .action(async (name: string, kind: string, label: string[]) => (await store()).vaultPut(name, kind, words(label)));
  jsonOption(vault.command("list"))
    .description("entries")
    .action(async (options: OutputOptions) => (await store()).vaultList(options));
  vault
    .command("retire")
    .argument("<name>")
    .description("retire an entry")
    .action(async (name: string) => (await store()).vaultRetire(name));
  vault
    .command("reveal")
    .argument("<name>")
    .description("print a value")
    .action(async (name: string) => (await store()).vaultReveal(name));

  const wallet = program.command("wallet").description("spending ledger");
  for (const view of ["balance", "ledger"] as const) {
    wallet
      .command(view)
      .argument("[account]")
      .description(`${view} of an account (default inbox)`)
      .action(async (account: string | undefined) => (await store()).walletShow(account));
  }
  wallet
    .command("fund")
    .description("add funds")
    .argument("<account>")
    .argument("<usd>")
    .argument("<idempotency-key>")
    .argument("[note...]")
    .action(async (account: string, usd: string, key: string, note: string[]) =>
      (await store()).walletFund(account, usd, key, words(note)),
    );
  wallet
    .command("transfer")
    .description("move funds between accounts")
    .argument("<from>")
    .argument("<to>")
    .argument("<usd>")
    .argument("<idempotency-key>")
    .argument("[note...]")
    .action(async (from: string, to: string, usd: string, key: string, note: string[]) =>
      (await store()).walletTransfer(from, to, usd, key, words(note)),
    );
}

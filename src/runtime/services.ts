import { loadAgents } from "../agent/custom-agents.js";
import type { RunServices } from "../agent/run.js";
import type { Config } from "../core/config.js";
import { log } from "../ops/log.js";
import { DEFAULT_POLICY, loadPolicy } from "../policy/policy.js";
import type { SecretBroker } from "../secrets/broker.js";
import { loadSecretCatalog, type SecretCatalog } from "../secrets/catalog.js";
import { errorMessage } from "../util/errors.js";

export type ServiceLoader = {
  /** What the next batch runs with. */
  services(): RunServices;
  /** Throws when policy.json cannot be read, before anything runs. */
  requirePolicy(): void;
  /** Load the catalog for the service, and from then on fetch each new secret for redaction. */
  warmSecrets(): SecretCatalog;
};

/** Everything of the run services that stays the same while the runtime lives. */
type FixedServices = Omit<RunServices, "policy" | "agents"> & { secrets: SecretBroker };

/** Reads the operator's policy, agent and secret files again for every batch, so edits apply without a restart. */
export function createServiceLoader(config: Config, fixed: FixedServices): ServiceLoader {
  const { secrets } = fixed;
  // A broken policy.json keeps the last good copy; a broken agent file leaves out that agent alone.
  let lastPolicy = DEFAULT_POLICY;
  /** Agent files not in use, as last logged: they are read before every batch. */
  let agentProblems = "";
  let lastSecrets: SecretCatalog = new Map();
  /** Set once the service has loaded every secret for redaction; one-off commands do not. */
  let secretsWarmed = false;
  const loadSecrets = (): SecretCatalog => {
    let problems: readonly string[];
    try {
      const loaded = loadSecretCatalog(config.secretsPath);
      lastSecrets = loaded.catalog;
      problems = loaded.problems;
    } catch (error) {
      problems = [`${errorMessage(error)}; keeping the previous copy`];
    }
    // Read before every batch, so say it once per change rather than each time.
    if (problems.length > 0 && problems.join() !== secrets.problems.join()) {
      log.error("runtime.reload_failed", {
        file: "secrets.json",
        message: "some of secrets.json is not in use",
        error: problems.join("; "),
      });
    }
    secrets.problems = problems;
    secrets.setCatalog(lastSecrets);
    if (secretsWarmed) void secrets.warmMissing();
    return lastSecrets;
  };
  const reload = <T>(label: string, load: () => T, fallback: T): T => {
    try {
      return load();
    } catch (error) {
      log.error("runtime.reload_failed", {
        file: label,
        message: `${label} could not be loaded; keeping the previous copy`,
        error: errorMessage(error),
      });
      return fallback;
    }
  };
  const services = (): RunServices => {
    lastPolicy = reload("policy.json", () => loadPolicy(config.policyPath), lastPolicy);
    const problems: string[] = [];
    const agents = loadAgents(config.agentsDir, (file, error) => {
      problems.push(`${file}: ${errorMessage(error)}`);
    });
    if (problems.length > 0 && problems.join("; ") !== agentProblems) {
      log.error("runtime.reload_failed", {
        file: "agents",
        message: "some agent files are not in use",
        error: problems.join("; "),
      });
    }
    agentProblems = problems.join("; ");
    loadSecrets();
    return {
      policy: lastPolicy,
      agents,
      ...fixed,
    };
  };
  /** Before the first run there is no last good copy, and the built-in policy may allow what the operator's denies. */
  const requirePolicy = (): void => {
    try {
      lastPolicy = loadPolicy(config.policyPath);
    } catch (error) {
      throw new Error(
        `${config.policyPath} could not be loaded, so the agent does not start without your rules: ${errorMessage(error)}`,
      );
    }
  };
  return {
    services,
    requirePolicy,
    warmSecrets() {
      const catalog = loadSecrets();
      secretsWarmed = true;
      return catalog;
    },
  };
}

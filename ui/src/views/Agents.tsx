import type { AgentCard as Agent, PendingSkillCard, SkillCard } from "../../../src/http/ui/types.js";
import { api } from "../../../src/http/ui/contract.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { QueryView } from "../components/ErrorState.js";
import { IconAlert } from "../components/icons.js";
import { Badge, Button, Disclosure, EmptyState, KeyValue, Panel, ScreenSkeleton } from "../components/primitives.js";
import { call } from "../lib/api.js";
import { keys, useAction, useCatalog } from "../lib/queries.js";

function AgentCard({ agent }: { agent: Agent }) {
  return (
    <article className="card">
      <h3>{agent.name}</h3>
      <p className="muted">{agent.description}</p>
      <Disclosure summary="Prompt and tools">
        <KeyValue
          items={[
            ...(agent.model ? [{ term: "Model", value: agent.model, mono: true }] : []),
            { term: "Tools", value: agent.tools ? agent.tools.join(", ") : "all", mono: Boolean(agent.tools) },
            ...(agent.maxTurns ? [{ term: "Most turns", value: agent.maxTurns }] : []),
          ]}
        />
        <pre className="code">{agent.prompt}</pre>
      </Disclosure>
    </article>
  );
}

function Skill({ skill, pending, only }: { skill: SkillCard; pending?: PendingSkillCard; only?: boolean }) {
  const confirm = useConfirm();
  const install = useAction({
    run: () =>
      call(api.approveSkill, { params: { name: skill.name }, body: pending ? { version: pending.version } : {} }),
    success: `Installed ${skill.name}`,
    invalidates: [keys.catalog],
  });
  const reject = useAction({
    run: () => call(api.rejectSkill, { params: { name: skill.name } }),
    success: `Rejected ${skill.name}`,
    invalidates: [keys.catalog],
  });
  const busy = install.isPending || reject.isPending || install.isSuccess || reject.isSuccess;
  const askReject = async () => {
    if (
      await confirm({
        title: `Reject ${skill.name}?`,
        body: "The proposed text is deleted. This cannot be undone, but the agent may propose it again.",
        confirm: "Reject skill",
        tone: "danger",
      })
    )
      reject.mutate(undefined);
  };
  return (
    <article className="card">
      <div className="card-head">
        <h3>{skill.name}</h3>
        {pending?.replaces ? <Badge tone="warn">replaces the installed one</Badge> : null}
        {pending?.untrusted ? <Badge tone="bad">written after reading untrusted content</Badge> : null}
      </div>
      <p className="muted">{skill.description}</p>
      <Disclosure summary="Instructions" open={Boolean(pending)}>
        <pre className="code">{skill.content}</pre>
      </Disclosure>
      {pending ? (
        <div className="actions">
          <Button variant={only ? "primary" : "default"} disabled={busy} onClick={() => install.mutate(undefined)}>
            Install skill
          </Button>
          <Button variant="danger" disabled={busy} onClick={() => void askReject()}>
            Reject skill
          </Button>
        </div>
      ) : null}
    </article>
  );
}

export function Agents() {
  const catalog = useCatalog();
  return (
    <QueryView query={catalog} skeleton={<ScreenSkeleton />}>
      {(data) => (
        <div className="grid">
          {data.problems.length ? (
            <div className="error-state" role="alert">
              <IconAlert />
              <div>
                <p className="error-title">Some files could not be loaded</p>
                {data.problems.map((problem) => (
                  <p key={problem} className="muted wrap">
                    {problem}
                  </p>
                ))}
              </div>
            </div>
          ) : null}
          {data.pendingSkills.length ? (
            <Panel title="Skills the agent proposes" plain>
              <div className="cards">
                {data.pendingSkills.map((skill) => (
                  <Skill
                    key={`${skill.name} ${skill.version}`}
                    skill={skill}
                    pending={skill}
                    only={data.pendingSkills.length === 1}
                  />
                ))}
              </div>
            </Panel>
          ) : null}
          <Panel plain title="Agents" help="One markdown file for each, in DATA_DIR/agents.">
            {data.agents.length ? (
              <div className="cards">
                {data.agents.map((agent) => (
                  <AgentCard key={agent.name} agent={agent} />
                ))}
              </div>
            ) : (
              <EmptyState>No agents of your own yet.</EmptyState>
            )}
          </Panel>
          <Panel plain title="Skills" help="One folder for each, with a SKILL.md, in DATA_DIR/skills.">
            {data.skills.length ? (
              <div className="cards">
                {data.skills.map((skill) => (
                  <Skill key={skill.name} skill={skill} />
                ))}
              </div>
            ) : (
              <EmptyState>No skills yet.</EmptyState>
            )}
          </Panel>
        </div>
      )}
    </QueryView>
  );
}

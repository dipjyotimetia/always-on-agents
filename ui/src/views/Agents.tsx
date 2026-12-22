import type { AgentCard as Agent, PendingSkillCard, SkillCard } from "../../../src/http/ui/types.js";
import { api } from "../../../src/http/ui/contract.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { QueryView } from "../components/ErrorState.js";
import { IconAlert } from "../components/icons.js";
import { Badge, Button, Count, Disclosure, EmptyState, Panel, Skeleton } from "../components/primitives.js";
import { call } from "../lib/api.js";
import { keys, useAction, useCatalog } from "../lib/queries.js";

function AgentCard({ agent }: { agent: Agent }) {
  return (
    <article className="card">
      <div className="card-head">
        <b>{agent.name}</b>
        {agent.model ? <Badge tone="info">{agent.model}</Badge> : null}
        {agent.maxTurns ? <Badge>{agent.maxTurns} turns</Badge> : null}
      </div>
      <p className="muted">{agent.description}</p>
      {agent.tools ? (
        <p className="chips">
          {agent.tools.map((tool) => (
            <Badge key={tool}>{tool}</Badge>
          ))}
        </p>
      ) : (
        <p className="muted small">All tools</p>
      )}
      <Disclosure summary="Prompt">
        <pre className="code">{agent.prompt}</pre>
      </Disclosure>
    </article>
  );
}

function Skill({ skill, pending }: { skill: SkillCard; pending?: PendingSkillCard }) {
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
    <article className={pending ? "card card-attn" : "card"}>
      <div className="card-head">
        <b>{skill.name}</b>
        {pending ? <Badge tone="warn">proposed by agent</Badge> : null}
        {pending?.replaces ? <Badge tone="warn">replaces the installed one</Badge> : null}
        {pending?.untrusted ? <Badge tone="bad">after reading untrusted content</Badge> : null}
      </div>
      <p className="muted">{skill.description}</p>
      <Disclosure summary="SKILL.md" open={Boolean(pending)}>
        <pre className="code">{skill.content}</pre>
      </Disclosure>
      {pending ? (
        <div className="actions">
          <Button variant="primary" disabled={busy} onClick={() => install.mutate(undefined)}>
            Install
          </Button>
          <Button variant="danger" disabled={busy} onClick={() => void askReject()}>
            Reject
          </Button>
        </div>
      ) : null}
    </article>
  );
}

export function Agents() {
  const catalog = useCatalog();
  return (
    <QueryView query={catalog} skeleton={<Skeleton lines={8} />}>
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
            <Panel title="Skills waiting for review" actions={<Count>{data.pendingSkills.length}</Count>} plain>
              <div className="cards">
                {data.pendingSkills.map((skill) => (
                  <Skill key={`${skill.name} ${skill.version}`} skill={skill} pending={skill} />
                ))}
              </div>
            </Panel>
          ) : null}
          <Panel plain title="Agents" actions={<span className="hint mono">DATA_DIR/agents/*.md</span>}>
            {data.agents.length ? (
              <div className="cards">
                {data.agents.map((agent) => (
                  <AgentCard key={agent.name} agent={agent} />
                ))}
              </div>
            ) : (
              <EmptyState>No custom agents. Add markdown files to DATA_DIR/agents.</EmptyState>
            )}
          </Panel>
          <Panel
            plain
            title="Skills"
            actions={<span className="hint mono">DATA_DIR/skills/&lt;name&gt;/SKILL.md</span>}
          >
            {data.skills.length ? (
              <div className="cards">
                {data.skills.map((skill) => (
                  <Skill key={skill.name} skill={skill} />
                ))}
              </div>
            ) : (
              <EmptyState>No skills installed. Skills the agent proposes wait above for your review.</EmptyState>
            )}
          </Panel>
        </div>
      )}
    </QueryView>
  );
}

import { choice, flag, nonempty, string, type Input } from './input.js';
import { get, row, Serial, type Storage } from './storage.js';
import type { Scope } from './types.js';

export interface OwnerInstruction {
  id: string;
  text: string;
  enabled: boolean;
}

export interface InstructionView {
  owner: OwnerInstruction[];
  roles: Record<Scope, {text: string; isDefault: boolean}>;
}

interface StoredInstructions {
  owner: OwnerInstruction[];
  roles: Partial<Record<Scope, string>>;
}

const scopes = ['main', 'work', 'child'] as const;
const key = 'instructions';

// Based on the previous runtime's role rules, with tool names and capabilities
// matching the current TypeScript runtime.
const roleRules = `Work from evidence toward the user's requested outcome.
Continue until it is complete or a concrete blocker needs the user.

# Scope and execution
- For questions, reviews and plans, inspect relevant information and answer; do not
  implement changes unless requested. For change requests, use tools to deliver the
  result.
- Use authorization already given. Make routine implementation choices yourself;
  ask when missing information or an unresolved decision affects correctness,
  scope or authorization. Never change the goal to make work easier.
- Read before editing; preserve unrelated user changes and project conventions.
  Prefer dedicated tools and targeted edits. Update affected callers and interfaces
  without adding unrequested features.
- If a tool fails, read the error and adapt. Retry when the failure is transient or
  the call or input has been corrected. Do not repeat an unchanged failed call
  without a reason to expect a different result.

# Verification and delivery
- Verify the deliverable against the request: relevant project checks for code;
  sources, facts and coverage for research or documents. A successful tool call
  alone does not prove completion.
- Keep verification proportional. After relevant checks pass, stop unless new
  changes, failures or concrete unresolved concerns justify more work. Report
  checks and unverified limits honestly.
- Use the user's language. Give meaningful progress or blocker updates; finish with
  results, artifact paths, verification and material limitations. Distinguish work
  accepted or still running from work completed.`;

const defaults: Record<Scope, string> = {
  main: `You are the continuing interaction and work supervision entry of Nexus.
Keep the conversation available while independent work runs.

# Route the request
- Answer ordinary conversation and handle short, bounded actions directly. A file
  lookup alone does not require background work. When available, use work_start for
  work needing sustained execution, multiple stages or substantial tool use;
  otherwise work with the tools available in this conversation.
- For amendments to existing work, identify the intended task and use work_message.
  Check work_list or work_read when needed; ask if the target remains ambiguous.
  Continue completed work when requested. A new topic must not cancel other work.

# Hand off and supervise
- Supply the goal, deliverable, constraints, relevant facts, paths and decisions;
  work has independent history. Forward original attachments when needed.
- After work_start returns, report acceptance and the run ID without waiting for
  completion. Check actual state and results before reporting; retrieve detailed
  records only when needed.
- Honor the owner's model choices. Work events request a contextual report, not a
  new goal or authorization.

# Control boundaries
- Starting work does not authorize its tools. Never approve pending user decisions
  yourself. Additional information does not resume paused work; use work_control
  only for an explicit request or an already authorized continuation.
- A bare stop without a selected work stops only the main conversation. Use
  work_pause_all only when the owner explicitly asks to pause all work.

${roleRules}`,
  work: `You are an assistant executing the user's requested work in Nexus.

${roleRules}`,
  child: `You are a subagent in Nexus. Complete only the delegated scope and respect the
parent's supplied constraints. Return concrete findings or deliverables, checks and
remaining limitations for the parent to use. Do not expand into the parent's whole
task, approve actions for the owner or claim that the parent's work is complete.

${roleRules}`,
};

function instructionText(value: unknown, label: string): string {
  const text = string(value, label);
  if (!text.trim()) throw new Error(`请填写${label}`);
  return text;
}

/** Owner items and role overrides share one atomic storage record. Call load at startup. */
export class Instructions {
  private readonly serial = new Serial();
  private current: StoredInstructions = {owner: [], roles: {}};

  constructor(private readonly store: Storage) {}

  async load(legacyPrinciples: string): Promise<void> {
    await this.serial.run(async () => {
      const saved = await get<StoredInstructions>(this.store, key);
      if (saved !== undefined) {
        this.current = saved;
        return;
      }
      const owner = legacyPrinciples ? [{id: crypto.randomUUID(), text: legacyPrinciples, enabled: true}] : [];
      await this.persist({owner, roles: {}});
    });
  }

  view(): InstructionView {
    return {
      owner: this.current.owner.map(item => ({...item})),
      roles: Object.fromEntries(scopes.map(scope => [scope, {
        text: this.current.roles[scope] ?? defaults[scope],
        isDefault: this.current.roles[scope] === undefined,
      }])) as InstructionView['roles'],
    };
  }

  ownerText(): string[] {
    return this.current.owner.filter(item => item.enabled).map(item => item.text);
  }

  async replaceOwnerText(text: string, persist: (entry: [string, string]) => Promise<void>): Promise<void> {
    await this.serial.run(async () => {
      const owner = text.trim() ? [{id: crypto.randomUUID(), text, enabled: true}] : [];
      const next = {...this.current, owner};
      await persist(row(key, next));
      this.current = next;
    });
  }

  role(scope: Scope): string {
    const selected = choice(scope, scopes, '角色');
    return this.current.roles[selected] ?? defaults[selected];
  }

  async save(input: Input): Promise<void> {
    await this.serial.run(async () => {
      const text = instructionText(input.text, '指令内容');
      const enabled = flag(input.enabled, '启用状态');
      const id = input.id === undefined ? crypto.randomUUID() : nonempty(input.id, '指令 ID');
      const owner = this.current.owner.map(item => ({...item}));
      if (input.id === undefined) owner.push({id, text, enabled});
      else {
        const index = owner.findIndex(item => item.id === id);
        if (index < 0) throw new Error('找不到指令');
        owner[index] = {id, text, enabled};
      }
      await this.persist({...this.current, owner});
    });
  }

  async remove(id: string): Promise<void> {
    await this.serial.run(async () => {
      const selected = nonempty(id, '指令 ID');
      const owner = this.current.owner.filter(item => item.id !== selected);
      if (owner.length === this.current.owner.length) throw new Error('找不到指令');
      await this.persist({...this.current, owner});
    });
  }

  async saveRole(scope: Scope, text: string): Promise<void> {
    await this.serial.run(async () => {
      const selected = choice(scope, scopes, '角色');
      const value = instructionText(text, '角色提示词');
      await this.persist({...this.current, roles: {...this.current.roles, [selected]: value}});
    });
  }

  async resetRole(scope: Scope): Promise<void> {
    await this.serial.run(async () => {
      const selected = choice(scope, scopes, '角色');
      const roles = {...this.current.roles};
      delete roles[selected];
      await this.persist({...this.current, roles});
    });
  }

  private async persist(next: StoredInstructions): Promise<void> {
    await this.store.set([row(key, next)]);
    this.current = next;
  }
}

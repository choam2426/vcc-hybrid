import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentTools, type Context } from "@earendil-works/pi-ai";
import type { NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";

type Loadout = Pick<NormalizedBuildSystemPromptOptions, "selectedTools" | "hiddenTools" | "forceSystemPrompt">;

export interface WriterTools {
  hidden: ReadonlySet<string>;
  history: string;
}

export function toolHistory(messages: readonly AgentMessage[]): string {
  return JSON.stringify(messages.flatMap((message) =>
    message.role === "system" && (message.toolsAdded || message.toolsRemoved)
      ? [{ toolsAdded: message.toolsAdded, toolsRemoved: message.toolsRemoved }]
      : [],
  ));
}

/** Pi finalizes the run's prompt options after before_agent_start and before the first context hook.
 * https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/src/core/agent-session.ts#L1900-L1962
 */
export class AgentRequest {
  private pending?: Loadout;
  private run?: { active: string; definitions: string; hidden: ReadonlySet<string> };
  private latest?: string;
  payload?: unknown;

  start(options: Loadout): void {
    this.pending = options;
    this.modelChanged();
  }

  modelChanged(): void {
    this.run = undefined;
    this.compacted();
  }

  compacted(): void {
    this.latest = undefined;
    this.payload = undefined;
  }

  observe(messages: AgentMessage[], active: string[]): void {
    this.payload = undefined;
    if (!this.pending && !this.run) return;
    const tools = getCurrentTools(messages);
    const definitions = JSON.stringify(tools);
    if (this.pending) {
      const { selectedTools, hiddenTools, forceSystemPrompt } = this.pending;
      this.pending = undefined;
      if (forceSystemPrompt !== undefined || !Array.isArray(hiddenTools) || !Array.isArray(selectedTools)) return;
      const selected = new Set(selectedTools);
      if (selected.size !== tools.length || !tools.every((tool) => selected.has(tool.name))) return;
      this.run = { active: JSON.stringify(selectedTools), definitions, hidden: new Set(hiddenTools) };
    }
    const current = toolHistory(messages);
    if (this.run && (
      this.run.active !== JSON.stringify(active) ||
      this.run.definitions !== definitions ||
      (this.latest !== undefined && this.latest !== current)
    )) this.run = undefined;
    this.latest = current;
  }

  tools(active: string[]): WriterTools | undefined {
    if (this.run && this.run.active !== JSON.stringify(active)) this.run = undefined;
    if (!this.run || this.latest === undefined) return undefined;
    return { hidden: this.run.hidden, history: this.latest };
  }
}

/** Apply Pi's visibility rule to the writer's copy of the entire tool history. */
export function withVisibleTools(context: Context, tools: WriterTools | undefined): Context | undefined {
  if (!tools || toolHistory(context.messages) !== tools.history) return undefined;
  const visible = (tool: { name: string }) => !tools.hidden.has(tool.name);
  const messages = context.messages.map((message) => {
    if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) return message;
    const { toolsAdded, toolsRemoved, ...rest } = structuredClone(message);
    const added = toolsAdded?.filter(visible);
    const removed = toolsRemoved?.filter(visible);
    return {
      ...rest,
      ...(added?.length ? { toolsAdded: added } : {}),
      ...(removed?.length ? { toolsRemoved: removed } : {}),
    };
  });
  return { ...context, messages };
}

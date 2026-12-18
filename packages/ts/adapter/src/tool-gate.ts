import type { ToolCallGate } from './adapter.ts';
import type { Policy } from './policy.ts';

/** The gate a harness asks around each tool call: the session's `before_tool_call` and `after_tool_call` guards. */
export function gate(policy: Policy): ToolCallGate {
  const subject = (call: { tool: string; mcp?: string }) => (call.mcp !== undefined ? { tool: call.tool, mcp: call.mcp } : { tool: call.tool });
  return {
    async before(call) {
      const d = await policy.evaluate('before_tool_call', { args: call.args }, subject(call));
      return d.verdict === 'allow' ? { allowed: true } : { allowed: false, reason: d.reason ?? 'denied' };
    },
    async after(call, result, isError) {
      const d = await policy.evaluate('after_tool_call', { args: call.args, result, isError }, subject(call));
      return d.verdict === 'allow' ? { allowed: true } : { allowed: false, reason: d.reason ?? 'denied' };
    },
  };
}

/** Text a tool result is sent to the model as. */
export function toText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  return JSON.stringify(value);
}

/** The message a model receives in place of a denied call or withheld result. */
export function deniedMessage(event: 'before_tool_call' | 'after_tool_call', reason: string | undefined): string {
  return event === 'before_tool_call'
    ? `Tool call denied: ${reason ?? 'denied by policy'}`
    : `Tool result withheld: ${reason ?? 'denied by policy'}`;
}

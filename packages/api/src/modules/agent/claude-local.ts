/**
 * Local Claude Provider — uses the `claude` CLI (Claude Code)
 * instead of the Anthropic API. This allows local users to
 * leverage their existing Claude subscription without an API key.
 *
 * For published/production use, users provide their own API key
 * and the system uses the standard Anthropic SDK (claude.ts).
 */

import { controlInput } from "../external/webhook";
import { drainDispatches } from "./resume-claim";
import { spawn } from "node:child_process";
import { modelText } from "../../lib/model-text";
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { errorForLog } from "../../lib/error-log";
import { logger } from "../../lib/logger";
import { assertLocalClaudeAllowed } from "../../lib/egress-guard";
import { getTool, requiresApprovalForAutonomy, type AgentAutonomyLevel, type ToolMeta } from "./registry";
import { effectiveAutonomy } from "../company/team-defaults";
import { disabledFeatureForTool, isDeployMergeCall, outboundFeatureDisabledError } from "../../lib/outbound-gates";
import { guardUngovernedTenantScope, ungovernedPaidRefusal, withActingScope } from "./tool-executor";
import { auditToolInput } from "../memory/capture-log";
import { noteOutsideAction } from "../run/run-owner";
import { localClaudeEnv, withoutSignIn } from "./local-claude-env";
import type { AgentGovContext, AgentTurnResult, AgentLoopResult } from "./claude";

interface LocalCallbacks {
  onUsage?: AgentGovContext["onUsage"];
  onPaid?: (usd: number) => void;
  assertResumeClaim?: () => Promise<void>;
  /** Asked right before each tool of a sequential step: throws when its run was stopped. `acted`: a tool of this loop has started. */
  beforeTool?: (acted: boolean) => Promise<void>;
  acted?: boolean;
  asked?: Promise<void>;
  /**
   * EKP-05: the governed run this local loop serves (claude.ts sets it from
   * govContext). Absent for an ungoverned call.
   */
  approval?: { tenantId: string; companyId: string; autonomy: AgentAutonomyLevel };
  /**
   * EKP-05: the run and step of a governed loop. `recordCalls` is set for a manager or worker loop: the hierarchical
   * runner writes no tool_calls rows itself, while the sequential executor writes one per call of the result (logToolCalls).
   */
  audit?: { runId?: string; runStepId?: string; recordCalls: boolean; delegated?: boolean };
  /** AJS-12: the acting company of an ungoverned call; a governed one has it in `approval`. */
  companyId?: string;
}

/** A record that cannot be written is logged; it never changes what the call itself did. */
async function writeRecord(message: string, about: Record<string, unknown>, write: () => Promise<unknown>): Promise<boolean> {
  try {
    await write();
  } catch (err) {
    logger.error({ ...about, error: errorForLog(err) }, message);
    return false;
  }
  return true;
}

/** Text PostgreSQL accepts: no NUL, no half of a surrogate pair (a cut or the model can leave one). */
const storable = (value: string, max: number): string => Buffer.from(value.replaceAll("\0", "").slice(0, max)).toString();

/** A JSON value with every text and key made storable; {} for one that is not JSON. */
const storableJson = (value: unknown): Prisma.InputJsonValue => {
  try {
    return JSON.parse(JSON.stringify(value ?? {}, (_key, part) => {
      if (typeof part === "string") return storable(part, part.length);
      if (!part || typeof part !== "object" || Array.isArray(part)) return part;
      return Object.fromEntries(Object.entries(part).map(([name, item]) => [storable(name, name.length), item]));
    }));
  } catch {
    return {};
  }
};

/** Refusals of one reply that get rows of their own; the rest are counted in one entry, so a reply cannot flood the log. */
const MAX_RECORDED_REFUSALS = 20;

/**
 * EKP-05: a refused local action leaves its record. activity_log whenever the tenant is known; tool_calls in a
 * manager or worker loop. These rows hold no arguments (the spam guard counts sends by input: a refused one was never
 * sent), so `error` must not quote one; durationMs stays null: the call never started.
 */
async function recordRefusal(name: string, error: string, tenantId: string | undefined, audit: LocalCallbacks["audit"]): Promise<void> {
  const toolName = storable(name, 200);
  const reason = storable(error, 500);
  const { runId, runStepId } = audit ?? {};
  const message = "Refused local tool call could not be recorded";
  if (tenantId) {
    await writeRecord(message, { runId, record: "activity_log" }, () => prisma.activityLog.create({ data: {
      tenantId, actor: "system", action: "tool.refused",
      ...(runId ? { resource: "run", resourceId: runId } : { resource: "tool_call" }),
      details: { toolName, reason, mode: "local_cli", ...(runStepId ? { runStepId } : {}) },
    } }));
  }
  if (audit?.recordCalls && runStepId) {
    await writeRecord(message, { runId, record: "tool_calls" }, () => prisma.toolCall.create({ data: {
      runStepId, toolName, input: {}, output: {}, status: "FAILED", error: reason,
    } }));
  }
}

/**
 * The same record for a call that ran in a manager or worker loop. `delegate` is left out: its record is the
 * delegation's own run step, and a stopped local manager starts again from those (parkRefused in hierarchical-runner.ts).
 */
async function recordRun(
  call: { name: string; input: unknown }, result: { output?: unknown; error?: string; durationMs: number }, audit: LocalCallbacks["audit"],
): Promise<void> {
  if (!audit?.recordCalls || !audit.runStepId || call.name === "delegate") return;
  const { runId, runStepId } = audit;
  const about = { runId, runStepId, toolName: call.name };
  const outcome = { runStepId, toolName: call.name, status: result.error === undefined ? "COMPLETED" as const : "FAILED" as const, durationMs: result.durationMs };
  const written = await writeRecord("tool ran but its record could not be written", about, () => prisma.toolCall.create({ data: {
    ...outcome, input: auditToolInput(call.name, call.input) as Prisma.InputJsonValue,
    output: (result.output ?? {}) as Prisma.InputJsonValue, ...(result.error === undefined ? {} : { error: result.error }),
  } }));
  // A value the database refuses (NUL in an answer) must not hide that the tool ran: parkRefused starts a run again
  // only when no started tool is on record.
  if (!written) await writeRecord("tool ran but no record could be written", about, () => prisma.toolCall.create({ data: {
    ...outcome, input: storableJson(auditToolInput(call.name, call.input)), output: storableJson(result.output),
    ...(result.error === undefined ? {} : { error: storable(result.error, result.error.length) }),
  } }));
}

/**
 * EKP-05. The local CLI runs handlers directly and cannot pause for a
 * decision, so a call that would pause under the governed executor is
 * refused here. The level is the stricter of the agent's autonomy and the
 * company's persisted team floor (effectiveAutonomy, also used by
 * executeTool): a floor never relaxes a stricter agent. Any read failure
 * refuses.
 */
export async function localApprovalRefusal(
  meta: ToolMeta | undefined, name: string, scope: LocalCallbacks["approval"],
): Promise<string | null> {
  if (!scope) return null;
  // Same pre-gate classification as executeTool: a disabled outbound feature
  // refuses, and a deploy/merge tool always needs approval whatever its meta.
  const deployMerge = isDeployMergeCall(name);
  const disabled = disabledFeatureForTool(name, { deployMerge });
  if (disabled) return outboundFeatureDisabledError(disabled).message;
  if (deployMerge) return `Tool "${name}" requires approval and cannot run in local CLI mode`;
  let autonomy = scope.autonomy;
  try {
    if (!requiresApprovalForAutonomy(meta, autonomy) && requiresApprovalForAutonomy(meta, "SUPERVISED")) {
      autonomy = await effectiveAutonomy(scope.tenantId, scope.companyId, autonomy);
    }
  } catch {
    return "Team approval policy unavailable";
  }
  return requiresApprovalForAutonomy(meta, autonomy)
    ? `Tool "${name}" requires approval and cannot run in local CLI mode`
    : null;
}

interface ToolSchema {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * Build a tool description block for the system prompt.
 */
function buildToolPrompt(toolNames: string[]): string {
  const tools: ToolSchema[] = [];
  for (const name of toolNames) {
    const tool = getTool(name);
    if (tool) {
      tools.push({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      });
    }
  }

  if (tools.length === 0) return "";

  return `

## Available Tools

You have access to the following tools. To call a tool, respond with a JSON block in this exact format:

\`\`\`tool_call
{"tool": "tool_name", "input": {... parameters ...}}
\`\`\`

You may call multiple tools in one response. After each tool call block, the system will execute it and provide results. When you have enough information to give a final answer, respond with plain text (no tool_call blocks).

### Tools:
${tools.map((t) => `
**${t.name}**: ${t.description}
Parameters: \`${JSON.stringify(t.inputSchema)}\`
`).join("\n")}`;
}

/**
 * Parse tool calls from Claude CLI response text.
 */
function parseToolCalls(
  text: string,
): Array<{ name: string; input: unknown }> {
  const calls: Array<{ name: string; input: unknown }> = [];
  const regex = /```tool_call\s*\n([\s\S]*?)```/g;
  let match;

  while ((match = regex.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      if (parsed.tool) {
        const name = typeof parsed.tool === "string" ? parsed.tool : "(not a text)";
        calls.push({ name, input: controlInput(name, parsed.input ?? {}) });
      }
    } catch {
      logger.warn({}, "Failed to parse tool_call block");
    }
  }

  return calls;
}

/**
 * Strip tool_call blocks from text to get clean content.
 */
function stripToolCalls(text: string): string {
  return text.replace(/```tool_call\s*\n[\s\S]*?```/g, "").trim();
}

/**
 * Execute a prompt via Claude CLI.
 */
async function callClaudeCLI(
  prompt: string,
  systemPrompt?: string,
): Promise<{ result: string; costUsd: number; inputTokens: number | null; outputTokens: number | null }> {
  assertLocalClaudeAllowed();
  // Use stdin piping to avoid OS argument length limits with long prompts AND system prompts
  const args = ["-p", "-", "--output-format", "json"];

  // Embed system prompt into the user prompt via stdin to avoid argument length limits
  // (system prompts with tool schemas can exceed OS arg limits)
  const fullPrompt = systemPrompt
    ? `<system>\n${systemPrompt}\n</system>\n\n${prompt}`
    : prompt;

  return new Promise((resolve, reject) => {
    const childEnv = localClaudeEnv();
    const child = spawn("claude", args, {
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("Claude CLI timed out after 300 seconds"));
    }, 300_000);

    child.stdout.on("data", (data: Buffer) => { stdout += data.toString(); });
    child.stderr.on("data", (data: Buffer) => { stderr += data.toString(); });

    child.on("close", (code) => {
      clearTimeout(timeout);
      stdout = withoutSignIn(stdout, childEnv);
      stderr = withoutSignIn(stderr, childEnv);

      if (code !== 0) {
        const errMsg = stderr.trim() || `Process exited with code ${code}`;
        logger.error({ code, stderr: errMsg.slice(0, 500) }, "Claude CLI call failed");
        reject(new Error(`Claude CLI error (exit ${code}): ${errMsg.slice(0, 1000)}`));
        return;
      }

      try {
        const response = JSON.parse(stdout);
        resolve({
          result: response.result ?? "",
          costUsd: response.total_cost_usd ?? 0,
          inputTokens: response.usage?.input_tokens ?? null,
          outputTokens: response.usage?.output_tokens ?? null,
        });
      } catch (parseErr) {
        logger.error({ stdout: stdout.slice(0, 500) }, "Failed to parse Claude CLI JSON output");
        reject(new Error(`Claude CLI JSON parse error: ${stdout.slice(0, 500)}`));
      }
    });

    child.on("error", (err) => {
      clearTimeout(timeout);
      logger.error({ error: err.message }, "Claude CLI spawn failed");
      reject(new Error(`Claude CLI spawn error: ${err.message}`));
    });

    // Write full prompt (with embedded system prompt) to stdin and close
    child.stdin.write(fullPrompt);
    child.stdin.end();
  });
}

/**
 * Execute a single turn using Claude CLI with tool support.
 */
async function executeLocalTurn(
  systemPrompt: string,
  conversationHistory: string,
  toolNames: string[],
  tenantId?: string,
  callbacks: LocalCallbacks = {},
): Promise<AgentTurnResult> {
  const start = Date.now();
  const toolsForbidden = toolNames.length === 0;
  const toolPrompt = buildToolPrompt(toolNames);
  const fullSystem = systemPrompt + toolPrompt;

  if (callbacks.assertResumeClaim) await callbacks.assertResumeClaim();
  // EK1-06: personal data leaves as marks and comes back as values (switch MODEL_TEXT_MASKING).
  const text = modelText(fullSystem, [{ role: "user", content: conversationHistory }]);
  const answer = await callClaudeCLI(text.messages[0]!.content, text.system);
  const cliResult = { ...answer, result: text.restoreText(answer.result) };
  // The response has been billed even if parsing, dispatch or a later turn fails.
  callbacks.onPaid?.(cliResult.costUsd);
  callbacks.onUsage?.(cliResult.inputTokens, cliResult.outputTokens);

  // Parse tool calls from response
  const parsedCalls = parseToolCalls(cliResult.result);
  const auditTenant = callbacks.approval?.tenantId ?? tenantId;
  let refusals = 0;
  const record = async (name: string, reason: string) => {
    if (++refusals <= MAX_RECORDED_REFUSALS) await recordRefusal(name, reason, auditTenant, callbacks.audit);
  };
  const recordRest = async () => {
    const more = refusals - MAX_RECORDED_REFUSALS;
    if (more > 0) await recordRefusal("(more calls)", `${more} more refused tool calls in the same reply`, auditTenant, callbacks.audit);
  };
  if (toolsForbidden && parsedCalls.length > 0) {
    await Promise.all(parsedCalls.map(call => record(call.name, "Tool calls are not allowed for this request")));
    await recordRest();
    throw new Error("Tool calls are not allowed for this request");
  }
  const content = stripToolCalls(cliResult.result);

  // Execute tool calls
  const toolCallResults = await drainDispatches(
    parsedCalls.map(async (call, index) => {
      const toolStart = Date.now();
      const refuse = async (error: string, reason = error) => {
        await record(call.name, reason);
        return { id: `local_${Date.now()}_${index}`, name: call.name, input: call.input, output: null, durationMs: Date.now() - toolStart, error };
      };
      // SEC-BRA-06c: only tools the agent was configured with may run.
      if (!toolNames.includes(call.name)) {
        return refuse(`Tool "${call.name}" is not in this agent's allowed tool list`);
      }
      const registeredTool = getTool(call.name);

      if (!registeredTool) {
        return refuse(`Tool "${call.name}" not found in registry`);
      }

      // Local-CLI mode runs without a governance context — same defense
      // as the ungoverned path in claude.ts. Tools that touch tenant-
      // scoped data (anything with companyId or requiresApproval set)
      // must be invoked from a governed pipeline run, never from the
      // bare local agent loop.
      if (registeredTool.meta?.requiresApproval) {
        return refuse(`Tool "${call.name}" requires spend approval and cannot run outside a governed pipeline run`);
      }
      // Local CLI mode: tenant-scoped ids run only when the caller supplied tenantId.
      const scopeError = await guardUngovernedTenantScope(registeredTool, call.input, call.name, tenantId);
      if (scopeError) {
        // The error can quote the id the model sent; the record does not.
        return refuse(scopeError, "Tenant scope check refused the tool input");
      }
      // BRA-227 PR-4a (A9): after the scope refusal, an explicit one: a paid tool does not run on the ungoverned path
      const paidError = ungovernedPaidRefusal(registeredTool.meta, call.name);
      if (paidError) {
        return refuse(paidError);
      }

      const approvalError = await localApprovalRefusal(registeredTool.meta, call.name, callbacks.approval);
      if (approvalError) {
        return refuse(approvalError);
      }

      if (callbacks.assertResumeClaim) await callbacks.assertResumeClaim();
      // Before the note: a tool that is not started must not look like one whose result is not known.
      // One after the other, and a refusal holds for the rest: calls of one turn must not meet a pause half and half.
      const { beforeTool } = callbacks;
      if (beforeTool) {
        callbacks.asked = (callbacks.asked ?? Promise.resolve()).then(() => beforeTool(callbacks.acted === true)).then(() => { callbacks.acted = true; });
        await callbacks.asked;
      }
      await noteOutsideAction(callbacks.audit?.runId, callbacks.audit?.runStepId, call.name, false, callbacks.audit?.delegated);
      try {
        const output = await registeredTool.handler(
          registeredTool.meta?.injectTenantId && tenantId
            ? withActingScope(call.name, call.input, tenantId, callbacks.approval?.companyId ?? callbacks.companyId)
            : call.input,
        );
        const durationMs = Date.now() - toolStart;
        await recordRun(call, { output, durationMs }, callbacks.audit);
        return {
          id: `local_${Date.now()}_${index}`,
          name: call.name,
          input: call.input,
          output,
          durationMs,
        };
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        logger.error({ tool: call.name, error }, "Tool execution failed");
        const durationMs = Date.now() - toolStart;
        await recordRun(call, { error, durationMs }, callbacks.audit);
        return {
          id: `local_${Date.now()}_${index}`,
          name: call.name,
          input: call.input,
          output: null,
          durationMs,
          error,
        };
      }
    }),
    !!callbacks.assertResumeClaim || !!callbacks.beforeTool,
  ).finally(recordRest);

  return {
    content,
    toolCalls: toolCallResults,
    inputTokens: cliResult.inputTokens ?? 0,
    outputTokens: cliResult.outputTokens ?? 0,
    costUsd: cliResult.costUsd,
    stopReason: toolCallResults.length > 0 ? "tool_use" : "end_turn",
  };
}

/**
 * Run the full agent loop using Claude CLI (local mode).
 */
export async function runLocalAgentLoop(config: LocalCallbacks & {
  systemPrompt: string;
  userMessage: string;
  toolNames: string[];
  maxTurns?: number;
  budgetUsd?: number;
  tenantId?: string;
}): Promise<AgentLoopResult> {
  const {
    systemPrompt,
    userMessage,
    toolNames,
    maxTurns = 10,
    budgetUsd = 5.0,
    tenantId,
  } = config;

  const turns: AgentTurnResult[] = [];
  let totalCost = 0;
  let conversationHistory = userMessage;

  for (let turn = 0; turn < maxTurns && totalCost < budgetUsd; turn++) {
    const result = await executeLocalTurn(systemPrompt, conversationHistory, toolNames, tenantId, config);
    turns.push(result);
    totalCost += result.costUsd;

    // Budget check
    if (totalCost >= budgetUsd) {
      logger.warn({ totalCost, budgetUsd }, "Local agent budget reached — stopping");
      break;
    }

    // If no tool calls, the agent is done
    if (result.toolCalls.length === 0) {
      break;
    }

    // Build conversation history with tool results for next turn
    const toolResultsText = result.toolCalls
      .map((tc) => {
        if (tc.error) {
          return `Tool "${tc.name}" failed: ${tc.error}`;
        }
        return `Tool "${tc.name}" result: ${JSON.stringify(tc.output)}`;
      })
      .join("\n\n");

    conversationHistory += `\n\nAssistant: ${result.content}\n\nTool Results:\n${toolResultsText}\n\nContinue based on the tool results above.`;
  }

  const totalInputTokens = turns.reduce((s, t) => s + t.inputTokens, 0);
  const totalOutputTokens = turns.reduce((s, t) => s + t.outputTokens, 0);
  const totalToolCalls = turns.reduce((s, t) => s + t.toolCalls.length, 0);
  const lastTurn = turns[turns.length - 1];

  return {
    finalContent: lastTurn?.content ?? "",
    turns,
    totalInputTokens,
    totalOutputTokens,
    totalCostUsd: totalCost,
    totalToolCalls,
  };
}

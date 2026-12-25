/**
 * Natural Language Agent Editor
 *
 * Rule-based system that parses natural language instructions and
 * applies configuration changes to an agent. No LLM call required.
 */

// ─── Types ────────────────────────────────────────────────

export interface AgentConfig {
  name: string;
  role: string;
  systemPrompt: string;
  model: string;
  temperature: number;
  maxTokens: number;
  tools: string[];
}

export interface NLEditRequest {
  instruction: string;
  currentConfig: AgentConfig;
  /** BRA-261: the tool names the registry knows (a tool is only ever added under one of these names). */
  registeredTools: ReadonlySet<string>;
}

export interface ConfigChange {
  field: string;
  oldValue: any;
  newValue: any;
  reason: string;
}

export interface NLEditResult {
  updatedConfig: AgentConfig;
  changes: ConfigChange[];
  summary: string;
  /** BRA-261: tools the instruction asked for that are not available (unregistered, or not allowed for this user / plan). */
  droppedTools: string[];
}

// ─── Known model aliases ──────────────────────────────────

// Every target is a model its provider serves today (deprecation pages, 2026-12-25). Retired Claude 3 /
// 4.0 ids resolve to the current model of the same family instead of an id
// that would fail at run time; the edit summary shows the resolved id.
const MODEL_ALIASES: Record<string, string> = {
  "sonnet": "claude-sonnet-5-5",
  "claude-sonnet": "claude-sonnet-5-5",
  "claude-5-sonnet": "claude-sonnet-5-5",
  "claude-3-sonnet": "claude-sonnet-5-5",
  "claude-3.5-sonnet": "claude-sonnet-5-5",
  "claude-4-sonnet": "claude-sonnet-4-6",
  "haiku": "claude-haiku-5-5",
  "claude-haiku": "claude-haiku-5-5",
  "claude-5-haiku": "claude-haiku-5-5",
  "claude-3-haiku": "claude-haiku-5-5",
  "claude-3.5-haiku": "claude-haiku-5-5",
  "claude-4-haiku": "claude-haiku-4-5",
  "opus": "claude-opus-5-5",
  "claude-opus": "claude-opus-5-5",
  "claude-5-opus": "claude-opus-5-5",
  "claude-3-opus": "claude-opus-5-5",
  "claude-4-opus": "claude-opus-4-8",
  "gpt-4": "gpt-6-sol",
  "gpt-4o": "gpt-6-sol",
  "gpt-3.5": "gpt-6-luna",
  "gpt-6-sol": "gpt-6-sol",
  "gpt-6-luna": "gpt-6-luna",
};

// ─── Known tool names ─────────────────────────────────────

// BRA-261: every target is a tool NAME THE REGISTRY HAS (agent/registry.ts). The earlier table invented names
// (post_to_linkedin, send_email, hubspot_crm, ...) that do not exist, so "apply" failed with 400 AGENT_TOOLS_INVALID
// and the whole edit was lost. A phrase with no unambiguous registered tool is simply NOT listed here: it is
// reported back as an unavailable tool (droppedTools) instead of being turned into an invented name.
export const TOOL_ALIASES: Record<string, string> = {
  "linkedin posting": "social_create_post",
  "linkedin post": "social_create_post",
  "linkedin": "social_create_post",
  "tiktok posting": "social_create_post",
  "tiktok post": "social_create_post",
  "tiktok": "social_create_post",
  "twitter posting": "social_create_post",
  "twitter post": "social_create_post",
  "twitter": "social_create_post",
  "email sending": "email_send",
  "email send": "email_send",
  "email": "email_send",
  "schedule": "schedule_content",
  "scheduling": "schedule_content",
  "image generation": "generate_image",
  "image": "generate_image",
};

// Retired tools and the invented names v0.2.8 stored for these phrases. Used ONLY to recognise a name an agent may still carry, so
// "remove <phrase>" keeps finding it; nothing is ever ADDED under one of these names.
const LEGACY_TOOL_ALIASES: Record<string, string> = {
  "web search": "web_search",
  "search": "web_search",
  "generate post": "generate_post",
  "post generation": "generate_post",
  "linkedin posting": "post_to_linkedin",
  "linkedin post": "post_to_linkedin",
  "linkedin": "post_to_linkedin",
  "tiktok posting": "post_to_tiktok",
  "tiktok post": "post_to_tiktok",
  "tiktok": "post_to_tiktok",
  "twitter posting": "post_to_twitter",
  "twitter post": "post_to_twitter",
  "twitter": "post_to_twitter",
  "email sending": "send_email",
  "email send": "send_email",
  "email": "send_email",
  "hubspot": "hubspot_crm",
  "crm": "hubspot_crm",
  "analytics": "run_analytics",
  "schedule": "schedule_post",
  "scheduling": "schedule_post",
  "seo": "seo_analysis",
  "seo analysis": "seo_analysis",
  "content calendar": "content_calendar",
  "calendar": "content_calendar",
  "a/b testing": "ab_test",
  "ab testing": "ab_test",
  "ab test": "ab_test",
  "sentiment analysis": "sentiment_analysis",
  "sentiment": "sentiment_analysis",
  "translation": "translate",
  "translate": "translate",
  "summarize": "summarize",
  "summarization": "summarize",
};

// ─── Language names ───────────────────────────────────────

const LANGUAGE_MAP: Record<string, string> = {
  turkish: "Turkish",
  spanish: "Spanish",
  french: "French",
  german: "German",
  italian: "Italian",
  portuguese: "Portuguese",
  dutch: "Dutch",
  russian: "Russian",
  chinese: "Chinese",
  japanese: "Japanese",
  korean: "Korean",
  arabic: "Arabic",
  hindi: "Hindi",
  english: "English",
  polish: "Polish",
  swedish: "Swedish",
  norwegian: "Norwegian",
  danish: "Danish",
  finnish: "Finnish",
  czech: "Czech",
  greek: "Greek",
  hebrew: "Hebrew",
  thai: "Thai",
  vietnamese: "Vietnamese",
  indonesian: "Indonesian",
  malay: "Malay",
  filipino: "Filipino",
  "türkçe": "Turkish",
};

// ─── Rule-based parser ────────────────────────────────────

/** What a rule may report besides its change: tool names the instruction asked for that cannot be added. */
interface RuleContext {
  registeredTools: ReadonlySet<string>;
  dropped: Array<{ name: string }>;
}

/** Words after "add" that belong to the emoji / hashtag / prompt rules. */
const NOT_A_TOOL_REQUEST = /^(?:more_)?(?:emojis?|hashtags?)$|^(?:to_)?(?:system_)?(?:prompt|instructions?)(?:_|$)/;

type Rule = (instruction: string, config: AgentConfig, ctx: RuleContext) => ConfigChange | null;

/** Ordinary sentence words: a short "add ..." phrase containing one of them is prose, not a tool name (BRA-266 D2). */
const PROSE_WORDS: ReadonlySet<string> = new Set([
  "to", "of", "for", "in", "on", "with", "by", "from", "at", "about", "into", "that", "your", "our", "my", "this", "these",
  "those", "some", "any", "more", "an", "a", "the", "it", "its", "as",
]);

/** A phrase that can be a tool name (letters, digits, underscore) once its spaces became underscores. */
const TOOL_NAME_LIKE = /^[a-z][a-z0-9_.-]{1,146}$/; // static names are [a-z0-9_]; connector names may carry . and -

/**
 * True when the first phrase after "add" is no tool: not a name the registry knows or the agent holds, and it reads like the
 * emoji / hashtag / prompt / instruction rules' text (or any prose: a colon, function words, more than three words).
 */
function firstPhraseIsNotAToolList(first: string, config: AgentConfig, ctx: RuleContext): boolean {
  const requested = normalizePhrase(first.replace(/^(?:also\s+)?(?:add\s+)?(?:the\s+)?(?:a\s+)?/i, ""));
  const name = TOOL_ALIASES[requested] || requested.replace(/\s+/g, "_");
  if (ctx.registeredTools.has(name) || config.tools.some((t) => t.toLowerCase() === name)) return false;
  const words = requested.split(/\s+/);
  return (
    /^(?:more\s+)?(?:emojis?|hashtags?)\b/.test(requested) ||
    /^(?:to\s+)?(?:the\s+)?(?:system\s+)?(?:prompt|instructions?)\b/.test(requested) ||
    requested.includes(":") ||
    words.length > 3 ||
    words.some((w) => PROSE_WORDS.has(w))
  );
}

/** Trim, lower-case, and drop the combining dot a Turkish capital İ leaves behind ("LİNKEDİN" -> "linkedin"). */
function normalizePhrase(text: string): string {
  return text.trim().toLowerCase().replace(/̇/g, "");
}

function appendToSystemPrompt(config: AgentConfig, addition: string): string {
  const current = config.systemPrompt.trim();
  if (current.toLowerCase().includes(addition.toLowerCase())) {
    return current; // already present
  }
  return current ? `${current}\n\n${addition}` : addition;
}

const rules: Rule[] = [
  // ── Tone: formal ────────────────────────────────────────
  (inst, config) => {
    if (/\b(more\s+)?formal\b/i.test(inst) && /tone|style|voice|formal/i.test(inst) || /make.*formal/i.test(inst) || /\bmore formal\b/i.test(inst)) {
      const addition = "TONE INSTRUCTION: Use a formal, professional tone. Avoid slang, contractions, and colloquialisms. Prefer precise, structured language.";
      return {
        field: "systemPrompt",
        oldValue: config.systemPrompt,
        newValue: appendToSystemPrompt(config, addition),
        reason: "Added formal tone instruction to system prompt",
      };
    }
    return null;
  },

  // ── Tone: casual ────────────────────────────────────────
  (inst, config) => {
    if (/\b(more\s+)?casual\b/i.test(inst) || /\b(more\s+)?friendly\b/i.test(inst) || /\b(more\s+)?conversational\b/i.test(inst)) {
      const addition = "TONE INSTRUCTION: Use a casual, friendly, conversational tone. Feel free to use contractions and everyday language.";
      return {
        field: "systemPrompt",
        oldValue: config.systemPrompt,
        newValue: appendToSystemPrompt(config, addition),
        reason: "Added casual/friendly tone instruction to system prompt",
      };
    }
    return null;
  },

  // ── Tone: humorous ──────────────────────────────────────
  (inst, config) => {
    if (/\b(more\s+)?humor(ous)?\b/i.test(inst) || /\b(more\s+)?funny\b/i.test(inst) || /\b(more\s+)?witty\b/i.test(inst)) {
      const addition = "TONE INSTRUCTION: Be witty and humorous. Include clever observations, wordplay, and lighthearted humor where appropriate.";
      return {
        field: "systemPrompt",
        oldValue: config.systemPrompt,
        newValue: appendToSystemPrompt(config, addition),
        reason: "Added humorous tone instruction to system prompt",
      };
    }
    return null;
  },

  // ── Conciseness ─────────────────────────────────────────
  (inst, config) => {
    if (/\b(more\s+)?(concise|brief|shorter|succinct|terse)\b/i.test(inst)) {
      const addition = "STYLE INSTRUCTION: Be concise and to the point. Avoid unnecessary filler words. Keep responses brief and impactful.";
      return {
        field: "systemPrompt",
        oldValue: config.systemPrompt,
        newValue: appendToSystemPrompt(config, addition),
        reason: "Added conciseness instruction to system prompt",
      };
    }
    return null;
  },

  // ── Verbose / detailed ──────────────────────────────────
  (inst, config) => {
    if (/\b(more\s+)?(verbose|detailed|thorough|elaborate|comprehensive)\b/i.test(inst)) {
      const addition = "STYLE INSTRUCTION: Be thorough and detailed in your responses. Provide comprehensive explanations, examples, and context.";
      return {
        field: "systemPrompt",
        oldValue: config.systemPrompt,
        newValue: appendToSystemPrompt(config, addition),
        reason: "Added verbosity/detail instruction to system prompt",
      };
    }
    return null;
  },

  // ── Creativity → temperature up ─────────────────────────
  (inst, config) => {
    if (/\b(more\s+)?creativ(e|ity)\b/i.test(inst) || /\b(more\s+)?imaginativ(e|ity)\b/i.test(inst)) {
      const newTemp = Math.min(1.0, config.temperature + 0.2);
      if (newTemp === config.temperature) return null;
      return {
        field: "temperature",
        oldValue: config.temperature,
        newValue: parseFloat(newTemp.toFixed(2)),
        reason: "Increased temperature for more creative outputs",
      };
    }
    return null;
  },

  // ── Precision → temperature down ────────────────────────
  (inst, config) => {
    if (/\b(more\s+)?(precise|accurate|deterministic|consistent|reliable|predictable)\b/i.test(inst)) {
      const newTemp = Math.max(0, config.temperature - 0.2);
      if (newTemp === config.temperature) return null;
      return {
        field: "temperature",
        oldValue: config.temperature,
        newValue: parseFloat(newTemp.toFixed(2)),
        reason: "Decreased temperature for more precise/consistent outputs",
      };
    }
    return null;
  },

  // ── Set temperature directly ────────────────────────────
  (inst, config) => {
    const match = inst.match(/(?:set\s+)?temperature\s+(?:to\s+)?(\d+(?:\.\d+)?)/i);
    if (match) {
      const val = parseFloat(match[1]);
      if (val < 0 || val > 2) return null;
      return {
        field: "temperature",
        oldValue: config.temperature,
        newValue: val,
        reason: `Set temperature to ${val}`,
      };
    }
    return null;
  },

  // ── Model change ────────────────────────────────────────
  (inst, config) => {
    const match = inst.match(/(?:change|switch|set|use)\s+(?:the\s+)?(?:model\s+)?(?:to\s+)?([a-z0-9._-]+(?:\s+[a-z0-9._-]+)?)/i);
    if (!match) return null;

    const requested = match[1].trim().toLowerCase();
    // Try alias first, then use raw value
    const resolvedModel = MODEL_ALIASES[requested] || null;

    // Also try matching if the whole instruction mentions a known model
    if (!resolvedModel) {
      for (const [alias, modelId] of Object.entries(MODEL_ALIASES)) {
        if (inst.toLowerCase().includes(alias)) {
          if (modelId === config.model) return null;
          return {
            field: "model",
            oldValue: config.model,
            newValue: modelId,
            reason: `Changed model to ${modelId} (matched alias "${alias}")`,
          };
        }
      }
      return null;
    }

    if (resolvedModel === config.model) return null;
    return {
      field: "model",
      oldValue: config.model,
      newValue: resolvedModel,
      reason: `Changed model to ${resolvedModel}`,
    };
  },

  // ── Add tool ────────────────────────────────────────────
  (inst, config, ctx) => {
    const match = inst.match(/\badd\s+(?:the\s+)?(?:a\s+)?(.+?)(?:\s+tools?)?$/i);
    if (!match) return null;

    // The tool phrases end at a comma / semicolon / "and" / "then": "add web search and email" names two tools; a later
    // part that is ANOTHER instruction ("add linkedin posting tool and use sonnet") is not taken for a tool (below) and
    // is handled by its own rule.
    let parts = match[1].split(/\s*[,;]\s*|\s+(?:and|then)\s+/i).map((p) => p.trim()).filter(Boolean);
    const saidTool = /\s+tools?$/i.test(parts[0] ?? "") || /\s+tools?$/i.test(match[0]);
    // teyit #406 (1): when the FIRST phrase is not a tool list at all (an emoji / hashtag / prompt / instruction request, or prose
    // that never said "tool"), the words after "and" / "," are part of THAT instruction's text ("add instruction: discuss search
    // and email"): they are never taken for tool names (the prompt and emoji rules handle the sentence).
    if (!saidTool && parts.length > 1 && firstPhraseIsNotAToolList(parts[0], config, ctx)) parts = [parts[0]];
    const heldLower = new Set(config.tools.map((t) => t.toLowerCase()));
    const toAdd: string[] = [];
    parts.forEach((part, i) => {
      // each part may repeat the verb: "add X tool and add Y tool", "add X and also add Y" (teyit #406 (2))
      const requested = normalizePhrase(part.replace(/^(?:also\s+)?(?:add\s+)?(?:also\s+)?(?:the\s+)?(?:a\s+)?/i, "").replace(/\s+tools?$/i, ""));
      if (!requested) return;
      // Check aliases
      const alias = TOOL_ALIASES[requested];
      const toolName = alias || requested.replace(/\s+/g, "_");
      // BRA-266 D1: connector names are case-sensitive and the phrase was lower-cased: a tool the agent already holds
      // (whatever its case) is not added a second time and produces no "Added" row.
      if (heldLower.has(toolName) || toAdd.includes(toolName)) return;
      // BRA-261: only a name the registry knows may be added. Anything else is dropped here and reported, never
      // written into the preview (it would fail the whole apply with a 400).
      if (ctx.registeredTools.has(toolName)) {
        toAdd.push(toolName);
        return;
      }
      // Reported as "not an available tool" only when it reads like a tool request. The first phrase: the word "tool" was said,
      // or it is short and plain ("add sentiment analysis"); BRA-266 D2: a short phrase made of ordinary sentence words ("add a
      // call to action") is prose, not a tool. A LATER part is reported only when the sentence said "tool" (otherwise it is
      // most likely another instruction).
      const words = requested.split(/\s+/);
      const prose = words.some((w) => PROSE_WORDS.has(w));
      // (the trailing "tool" of the sentence belongs to the LAST part only; the first part's own "tool" is `saidTool`)
      const asked = i === 0 ? saidTool || (words.length <= 3 && !prose) : i === parts.length - 1 && /\s+tools?$/i.test(match[0]);
      if (TOOL_NAME_LIKE.test(toolName) && asked) ctx.dropped.push({ name: toolName });
    });
    if (toAdd.length === 0) return null;
    return {
      field: "tools",
      oldValue: [...config.tools],
      newValue: [...config.tools, ...toAdd],
      reason: toAdd.length === 1 ? `Added "${toAdd[0]}" to the tools list` : `Added ${toAdd.map((t) => `"${t}"`).join(", ")} to the tools list`,
    };
  },

  // ── Remove tool ─────────────────────────────────────────
  (inst, config) => {
    const match = inst.match(/\b(?:remove|delete|disable)\s+(?:the\s+)?(?:a\s+)?(.+?)(?:\s+tool)?$/i);
    if (!match) return null;

    const requested = normalizePhrase(match[1]);
    // Exact names first: the registered alias target, the invented name v0.2.8 stored for the same phrase (an agent
    // may still carry it), then the phrase itself with underscores; then a fuzzy match on the phrase.
    const candidates = [TOOL_ALIASES[requested], LEGACY_TOOL_ALIASES[requested], requested.replace(/\s+/g, "_")].filter(
      (c): c is string => typeof c === "string" && c.length > 0,
    );
    let idx = -1;
    for (const candidate of candidates) {
      idx = config.tools.indexOf(candidate);
      if (idx !== -1) break;
    }
    if (idx === -1) {
      idx = config.tools.findIndex((t) => t.toLowerCase().includes(requested.replace(/\s+/g, "_")));
    }
    if (idx === -1) return null;

    const removed = config.tools[idx];
    const newTools = config.tools.filter((_, i) => i !== idx);
    return {
      field: "tools",
      oldValue: [...config.tools],
      newValue: newTools,
      reason: `Removed "${removed}" from the tools list`,
    };
  },

  // ── Increase max tokens ─────────────────────────────────
  (inst, config) => {
    const directMatch = inst.match(/(?:set\s+)?(?:max[_\s]?tokens|token\s+limit)\s+(?:to\s+)?(\d+)/i);
    if (directMatch) {
      const val = parseInt(directMatch[1], 10);
      if (val < 100 || val > 200000) return null;
      return {
        field: "maxTokens",
        oldValue: config.maxTokens,
        newValue: val,
        reason: `Set max tokens to ${val}`,
      };
    }

    if (/\bincrease\s+(?:the\s+)?(?:max[_\s]?tokens|token\s+limit|output\s+length)\b/i.test(inst)) {
      const newVal = Math.min(200000, Math.round(config.maxTokens * 1.5));
      return {
        field: "maxTokens",
        oldValue: config.maxTokens,
        newValue: newVal,
        reason: `Increased max tokens by 50% (${config.maxTokens} → ${newVal})`,
      };
    }

    if (/\bdecrease\s+(?:the\s+)?(?:max[_\s]?tokens|token\s+limit|output\s+length)\b/i.test(inst) || /\breduce\s+(?:the\s+)?(?:max[_\s]?tokens|token\s+limit|output\s+length)\b/i.test(inst)) {
      const newVal = Math.max(256, Math.round(config.maxTokens * 0.67));
      return {
        field: "maxTokens",
        oldValue: config.maxTokens,
        newValue: newVal,
        reason: `Decreased max tokens by ~33% (${config.maxTokens} → ${newVal})`,
      };
    }

    return null;
  },

  // ── Rename agent ────────────────────────────────────────
  (inst, config) => {
    const match = inst.match(/\b(?:rename|change\s+(?:the\s+)?name)\s+(?:to\s+)?["']?([^"']+?)["']?\s*$/i);
    if (!match) return null;
    const newName = match[1].trim();
    if (!newName || newName === config.name) return null;
    return {
      field: "name",
      oldValue: config.name,
      newValue: newName,
      reason: `Renamed agent to "${newName}"`,
    };
  },

  // ── Change role ─────────────────────────────────────────
  (inst, config) => {
    const match = inst.match(/\b(?:change|set)\s+(?:the\s+)?role\s+(?:to\s+)?["']?([^"']+?)["']?\s*$/i);
    if (!match) return null;
    const newRole = match[1].trim();
    if (!newRole || newRole === config.role) return null;
    return {
      field: "role",
      oldValue: config.role,
      newValue: newRole,
      reason: `Changed role to "${newRole}"`,
    };
  },

  // ── Language instruction ────────────────────────────────
  (inst, config) => {
    const match = inst.match(/\b(?:respond|reply|write|speak|output)\s+(?:in\s+)?(\w+)\b/i);
    if (!match) return null;
    const langKey = match[1].toLowerCase();
    const language = LANGUAGE_MAP[langKey];
    if (!language) return null;

    const addition = `LANGUAGE INSTRUCTION: Always respond in ${language}.`;
    return {
      field: "systemPrompt",
      oldValue: config.systemPrompt,
      newValue: appendToSystemPrompt(config, addition),
      reason: `Added instruction to respond in ${language}`,
    };
  },

  // ── Add custom system prompt instruction ────────────────
  (inst, config) => {
    const match = inst.match(/\b(?:add|append)\s+(?:to\s+)?(?:system\s+)?(?:prompt|instruction)[:\s]+["']?(.+?)["']?\s*$/i);
    if (!match) return null;
    const addition = match[1].trim();
    return {
      field: "systemPrompt",
      oldValue: config.systemPrompt,
      newValue: appendToSystemPrompt(config, addition),
      reason: `Appended custom instruction to system prompt`,
    };
  },

  // ── Replace system prompt entirely ──────────────────────
  (inst, config) => {
    const match = inst.match(/\b(?:set|replace)\s+(?:the\s+)?(?:system\s+)?prompt\s+(?:to|with)\s+["'](.+?)["']\s*$/i);
    if (!match) return null;
    return {
      field: "systemPrompt",
      oldValue: config.systemPrompt,
      newValue: match[1].trim(),
      reason: "Replaced system prompt entirely",
    };
  },

  // ── Emoji usage ─────────────────────────────────────────
  (inst, config) => {
    if (/\b(?:use|add|include)\s+(?:more\s+)?emojis?\b/i.test(inst)) {
      const addition = "STYLE INSTRUCTION: Use emojis liberally to make content more engaging and visually appealing.";
      return {
        field: "systemPrompt",
        oldValue: config.systemPrompt,
        newValue: appendToSystemPrompt(config, addition),
        reason: "Added emoji usage instruction to system prompt",
      };
    }
    if (/\b(?:no|remove|stop|disable|don'?t\s+use)\s+emojis?\b/i.test(inst)) {
      const addition = "STYLE INSTRUCTION: Do not use emojis in your output.";
      return {
        field: "systemPrompt",
        oldValue: config.systemPrompt,
        newValue: appendToSystemPrompt(config, addition),
        reason: "Added no-emoji instruction to system prompt",
      };
    }
    return null;
  },

  // ── Hashtag behavior ────────────────────────────────────
  (inst, config) => {
    if (/\b(?:more|add|include|use)\s+hashtags?\b/i.test(inst)) {
      const addition = "STYLE INSTRUCTION: Include relevant hashtags in social media posts. Use 5-10 targeted hashtags.";
      return {
        field: "systemPrompt",
        oldValue: config.systemPrompt,
        newValue: appendToSystemPrompt(config, addition),
        reason: "Added hashtag instruction to system prompt",
      };
    }
    if (/\b(?:fewer|less|no|remove|reduce)\s+hashtags?\b/i.test(inst)) {
      const addition = "STYLE INSTRUCTION: Minimize hashtag usage. Use at most 2-3 hashtags, or none if not essential.";
      return {
        field: "systemPrompt",
        oldValue: config.systemPrompt,
        newValue: appendToSystemPrompt(config, addition),
        reason: "Added reduced hashtag instruction to system prompt",
      };
    }
    return null;
  },
];

// ─── Main export ──────────────────────────────────────────

export function applyNaturalLanguageEdit(req: NLEditRequest): NLEditResult {
  const { instruction, currentConfig } = req;
  const normalizedInstruction = instruction.trim();

  if (!normalizedInstruction) {
    return {
      updatedConfig: { ...currentConfig },
      changes: [],
      droppedTools: [],
      summary: "No instruction provided — no changes made.",
    };
  }

  const changes: ConfigChange[] = [];
  let config: AgentConfig = { ...currentConfig, tools: [...currentConfig.tools] };
  const ctx: RuleContext = { registeredTools: req.registeredTools, dropped: [] };

  for (const rule of rules) {
    const change = rule(normalizedInstruction, config, ctx);
    if (change) {
      changes.push(change);
      // Apply the change to the running config so subsequent rules see updated state
      (config as any)[change.field] = change.newValue;
    }
  }

  // Tools the instruction asked for that cannot be added. "add emojis" / "add hashtags" / "add instruction ..." are the
  // style rules' phrasing, not a request for a tool: they are never reported as an unavailable tool.
  const droppedTools = [...new Set(ctx.dropped.map((d) => d.name).filter((n) => !NOT_A_TOOL_REQUEST.test(n)))];

  return {
    updatedConfig: config,
    changes,
    droppedTools,
    summary: summarizeEdit(changes, droppedTools, normalizedInstruction),
  };
}

/** The one-line summary of an edit (also rebuilt by the preview when the tool policy drops a requested tool). */
export function summarizeEdit(changes: readonly ConfigChange[], droppedTools: readonly string[], instruction: string): string {
  if (changes.length === 0) {
    return droppedTools.length > 0
      ? `No changes made: ${droppedTools.join(", ")} ${droppedTools.length === 1 ? "is" : "are"} not an available tool.`
      : `Could not interpret instruction: "${instruction}". Try commands like "make the tone more formal", "add LinkedIn posting tool", "use sonnet", "set temperature to 0.5", or "respond in Turkish".`;
  }
  const baseSummary = changes.length === 1
    ? changes[0].reason
    : `Applied ${changes.length} changes: ${changes.map((c) => c.reason).join("; ")}`;
  return droppedTools.length > 0
    ? `${baseSummary}. Not added (not an available tool): ${droppedTools.join(", ")}`
    : baseSummary;
}

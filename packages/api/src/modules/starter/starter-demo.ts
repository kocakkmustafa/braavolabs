import { STARTER_TEMPLATES } from "./starter-templates";

// Handwritten examples, not executable pipeline definitions. No user input,
// tenant state, prompts, credentials, model calls, tool calls or saved drafts.
interface Example {
  brief: string;
  outputs: Record<string, string>;
}

const examples: Record<string, Example> = {
  "content-studio": {
    brief: "Introduce a neighborhood bakery's Saturday bread class.",
    outputs: {
      trend_scout: "Show the first loaf coming out of the oven. Lead with the feeling of making it yourself.",
      content_writer: "Make your first sourdough loaf this Saturday. Bring an apron and take home your own starter.",
      editor: "Your first loaf starts here. Join our Saturday bread class and leave with fresh sourdough and a starter for next time.",
    },
  },
  "outreach-strategist": {
    brief: "Offer a bread workshop to nearby community groups.",
    outputs: {
      icp_researcher: "Audience: community coordinators who plan small weekend events for beginners.",
      pitch_writer:
        "1. Would your group enjoy a hands-on bread class?\n2. We can supply the ingredients and teach each step.\n3. Should we save a Saturday for you?",
    },
  },
  "market-research": {
    brief: "Compare two fictional requests for a new workshop.",
    outputs: {
      web_researcher: "Sample feedback: one guest wants a shorter class. Another needs an evening start.",
      synthesizer: "Test a short evening workshop before changing the weekend schedule. Ask attendees whether the timing worked.",
    },
  },
  "brand-voice-builder": {
    brief: "Give the bakery a welcoming voice for first-time bakers.",
    outputs: {
      brand_analyst: "The phrase ‘your first loaf’ feels personal. Technical language could discourage a beginner.",
      style_codifier: "Use short invitations and everyday words. Say ‘Let the dough rest’ instead of ‘Begin bulk fermentation.’",
    },
  },
  "proposal-writer": {
    brief: "Plan a private baking session for a book club.",
    outputs: {
      scoper: "Include a guided lesson and take-home recipe. Confirm dietary needs before planning ingredients.",
      proposal_writer:
        "Private workshop proposal: we prepare the dough, teach shaping and share a recipe. The club confirms attendance and dietary needs.",
    },
  },
  "content-repurposer": {
    brief: "Adapt the bread class announcement for three channels.",
    outputs: {
      repurpose_strategist: "Use the scent of fresh bread for social, a practical tip for email and a direct invitation for the window.",
      multiformat_writer:
        "Social: Imagine the scent of your first loaf.\nEmail: Learn when your dough is ready to shape.\nWindow: Saturday bread class. Beginners welcome!",
    },
  },
};

export function starterDemo(id: string) {
  const template = STARTER_TEMPLATES.find((item) => item.id === id);
  if (!template || !Object.hasOwn(examples, id)) return null;
  const example = examples[id];
  const pipeline = template.pipelines[0];
  if (!pipeline?.steps.length) return null;
  const steps = [];
  for (const step of [...pipeline.steps].sort((a, b) => a.order - b.order)) {
    const agent = template.agents.find((item) => item.role === step.agentRole);
    const output = example.outputs[step.agentRole];
    if (!agent || typeof output !== "string" || !output.trim()) return null;
    steps.push({ name: step.name, agentRole: agent.role, output });
  }
  return {
    version: "starter-demo.v1",
    mode: "demo",
    simulated: true,
    readOnly: true,
    label: "Demo · Sample company",
    message: "These are sample results. Nothing is saved or sent. No money or trial runs are used.",
    company: {
      name: `Demo · ${template.name}`,
      agents: template.agents.map(({ name, role }) => ({ name, role })),
    },
    sampleRun: { name: pipeline.name, brief: example.brief, steps, costUsd: 0, trialRunsUsed: 0 },
  } as const;
}

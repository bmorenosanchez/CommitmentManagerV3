// LLM-generated customer briefs for the Commitment Manager insights panel.
//
// Given a customer's active contracts and recent interactions, ask Claude to
// produce a structured brief (summary + pain points / risks / opportunities /
// competition / stakeholders). Mirrors the structured-JSON pattern used in
// parse-commitment-llm.js: strict schema, additionalProperties:false, no
// combinators, ephemeral cache_control on the system prompt.
//
// Per-customer in-memory cache so re-opening the panel resolves instantly.

import Anthropic from "@anthropic-ai/sdk";

const CUSTOMER_BRIEF_SCHEMA = {
  type: "object",
  properties: {
    summary: {
      type: "string",
      description: "Two-sentence executive summary of the customer relationship. Concrete, grounded in the data, not generic.",
    },
    painPoints: {
      type: "array",
      description: "Up to 4 pain points, ordered by importance.",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          title: { type: "string", description: "Short label for the pain point (3-7 words)." },
          evidence: { type: "string", description: "One-line citation of a specific interaction or contract fact." },
        },
        required: ["title", "evidence"],
      },
    },
    risks: {
      type: "array",
      description: "Up to 4 risks, ordered by severity.",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          title: { type: "string", description: "Short label for the risk (3-7 words)." },
          severity: { type: "string", description: "One of: low, medium, high." },
          note: { type: "string", description: "One-sentence explanation grounded in the data." },
        },
        required: ["title", "severity", "note"],
      },
    },
    opportunities: {
      type: "array",
      description: "Up to 4 opportunities, ordered by potential.",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          title: { type: "string", description: "Short label for the opportunity (3-7 words)." },
          note: { type: "string", description: "One-sentence explanation grounded in the data." },
        },
        required: ["title", "note"],
      },
    },
    competition: {
      type: "array",
      description: "Up to 3 competitive signals. Empty array if none surfaced in the data.",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          competitor: { type: "string", description: "Named competitor or 'unknown carrier' if unspecified." },
          signal: { type: "string", description: "Specific signal of competitive presence (RFP, mention, threat)." },
        },
        required: ["competitor", "signal"],
      },
    },
    stakeholders: {
      type: "array",
      description: "Up to 4 key stakeholders, drawn from contacts who appear in the interaction log.",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          name: { type: "string", description: "Stakeholder name as it appears in the contacts." },
          role: { type: "string", description: "Job title as provided in contacts." },
          posture: { type: "string", description: "Short read on posture: champion, neutral, skeptic, blocker." },
        },
        required: ["name", "role", "posture"],
      },
    },
  },
  required: ["summary", "painPoints", "risks", "opportunities", "competition", "stakeholders"],
  additionalProperties: false,
};

const SYSTEM_PROMPT =
  "You are a freight CSM analyst. Given a customer's active commitment contracts and a log of recent email/call interactions, produce a concise, actionable brief: pain points, churn risks, expansion opportunities, competitive threats, and key stakeholders. Ground every claim in a specific interaction subject, summary, or contract fact — do not invent details. Be candid and direct; an experienced account manager is going to read this before a customer meeting. Severity values must be one of: low, medium, high. Posture values must be one of: champion, neutral, skeptic, blocker.";

const briefCache = new Map(); // customerId → Promise<brief>

function isApiKeyConfigured() {
  return Boolean(import.meta.env?.VITE_ANTHROPIC_API_KEY);
}

function buildUserMessage(customerName, customerId, contracts, interactions) {
  const contractLines = contracts.map(c => {
    const progress = c.progress ? `${c.progress.delivered || 0}/${c.progress.target || 0}` : "—";
    return `- ${c.contractId} | ${c.startDate}–${c.endDate} | lanes ${c.totalLanes ?? c.lanes?.length ?? 0} | progress ${progress} | type ${c.contractType || "?"} | source ${c.internalSource || "?"}`;
  }).join("\n");

  const recent = interactions.slice(0, 20);
  const interactionLines = recent.map(it => {
    const date = it.ts ? it.ts.slice(0, 10) : "";
    const dir = it.direction === "in" ? "←" : "→";
    const subject = it.subject || it.summary || "(no subject)";
    const topics = it.topics?.length ? ` [${it.topics.join(",")}]` : "";
    return `- ${date} ${dir} ${it.kind.toUpperCase()} | ${it.sentiment} | "${subject}"${topics}\n    ${it.summary || ""}`;
  }).join("\n");

  return (
    `CUSTOMER: ${customerName} (${customerId})\n\n` +
    `ACTIVE CONTRACTS (${contracts.length}):\n${contractLines || "(none)"}\n\n` +
    `RECENT INTERACTIONS (${recent.length} of ${interactions.length} total, newest first):\n${interactionLines || "(none)"}\n\n` +
    `Produce the structured brief now.`
  );
}

export function getCustomerBrief(customerId, { customerName, contracts, interactions, signal } = {}) {
  if (briefCache.has(customerId)) return briefCache.get(customerId);

  if (!isApiKeyConfigured()) {
    const err = new Error("Anthropic API key not configured. Add VITE_ANTHROPIC_API_KEY to .env.local and restart the dev server.");
    err.code = "MISSING_KEY";
    return Promise.reject(err);
  }

  const apiKey = import.meta.env.VITE_ANTHROPIC_API_KEY;
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });

  const userText = buildUserMessage(customerName || customerId, customerId, contracts || [], interactions || []);

  const promise = client.messages.create(
    {
      model: "claude-opus-4-7",
      max_tokens: 2000,
      system: [{
        type: "text",
        text: SYSTEM_PROMPT,
        cache_control: { type: "ephemeral" },
      }],
      output_config: { format: { type: "json_schema", schema: CUSTOMER_BRIEF_SCHEMA } },
      messages: [{ role: "user", content: userText }],
    },
    signal ? { signal } : undefined,
  ).then(response => {
    const textBlock = response.content.find(b => b.type === "text");
    if (!textBlock?.text) throw new Error("Empty brief response from model.");
    return JSON.parse(textBlock.text);
  }).catch(err => {
    // Don't poison the cache on transient errors — clear so a retry can fetch.
    briefCache.delete(customerId);
    throw err;
  });

  briefCache.set(customerId, promise);
  return promise;
}

export function clearBriefCache(customerId) {
  if (customerId) briefCache.delete(customerId);
  else briefCache.clear();
}

export { isApiKeyConfigured };

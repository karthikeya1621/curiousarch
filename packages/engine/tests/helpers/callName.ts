/**
 * Which inference step a fake-client request belongs to. Requests used to
 * carry the step's tool (`params.tools[0].name`); under structured outputs
 * there is no tool, and runStructuredCall appends the tool's description to
 * the system prompt as a final "Output: ..." line instead. Each step's
 * description is unique, so a distinctive phrase from it names the step.
 * A description rewrite that drops its phrase fails these tests loudly
 * (an empty name routes nowhere), which is the point.
 */

const STEPS: [phrase: string, name: string][] = [
  ["inferred architectural model", "emit_system_model"],
  ["workload parameters", "emit_workload_parameters"],
  ["additional components", "emit_extended_components"],
  ["every part the description names", "emit_coverage"],
  ["failure points", "emit_failures"],
  ["question or a change request", "route_chat_message"],
  ["why this fix fits", "explain_fix"],
];

export function callName(params: unknown): string {
  const system = (params as { system?: { text: string }[] | string }).system;
  const text = typeof system === "string" ? system : (system ?? []).map((b) => b.text).join("");
  const output = /\n\nOutput: ([^\n]*)$/.exec(text)?.[1] ?? "";
  return STEPS.find(([phrase]) => output.includes(phrase))?.[1] ?? "";
}

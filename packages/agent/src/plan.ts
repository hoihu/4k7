/**
 * The plan step for the in-app agent: propose_plan records the plan (the terminal agent's input), update_plan
 * tracks each step's status, and the plan is part of the state each later turn starts from.
 * See docs/design/agent-workflows.md §5.
 */
import { ProposePlanInput, UpdatePlanInput, type TrackedPlan } from '@4k7/schema';

type Outcome = { plan: TrackedPlan; text: string; label: string } | { error: string };

/** propose_plan: a new plan, every step todo (it replaces an older one). */
export function recordPlan(input: unknown): Outcome {
  const p = ProposePlanInput.safeParse(input);
  if (!p.success) return { error: `Invalid input: ${p.error.message}` };
  const { steps } = p.data;
  const summary = p.data.summary?.trim();
  const n = steps.length;
  return {
    plan: { steps, ...(summary ? { summary } : {}), status: steps.map(() => 'todo' as const) },
    text: `Recorded a plan of ${n} step${n === 1 ? '' : 's'} (1–${n}, all todo); the user sees it in the chat. Set a step doing with update_plan when you start on it and done when it is finished: the changes you make while it is doing are linked to it.`,
    label: `propose_plan · ${n} step${n === 1 ? '' : 's'}`,
  };
}

/** update_plan: one step's status; refused for a step the plan does not have. */
export function updatePlan(plan: TrackedPlan | null, input: unknown): Outcome {
  const p = UpdatePlanInput.safeParse(input);
  if (!p.success) return { error: `Invalid input: ${p.error.message}` };
  if (!plan) return { error: 'Refused: there is no plan yet. Record one with propose_plan first.' };
  const { step, status } = p.data;
  const n = plan.steps.length;
  if (step > n) return { error: `Refused: there is no step ${step}. The plan has ${n} step${n === 1 ? '' : 's'} (1–${n}).` };
  return { plan: { ...plan, status: plan.status.map((s, i) => (i === step - 1 ? status : s)) }, text: `Step ${step} is ${status}.`, label: `update_plan · ${step} ${status}` };
}

/** The step changes are linked to: the first one doing (agents work in order), else none. */
export function doingStep(plan: TrackedPlan | null): number | undefined {
  const i = plan?.status.indexOf('doing') ?? -1;
  return i >= 0 ? i + 1 : undefined;
}

/** The plan in the state a turn starts from. */
export function formatPlan(plan: TrackedPlan): string {
  return `<plan>${plan.summary ?? 'your plan (update_plan as you go)'}\n${plan.steps.map((s, i) => `  ${i + 1}. ${plan.status[i]}: ${s}`).join('\n')}\n</plan>`;
}

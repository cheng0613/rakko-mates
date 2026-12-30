import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { RakkoError, WorkflowDslV1Schema, type WorkflowDslV1 } from '@rakko/contracts';
import { validateWorkflowGraph } from '@rakko/state-machines';

/** Lossless Workflow DSL v1 <-> YAML serializer preserving logic and UI layout separation (WT-01 / UX-04). */
export function workflowDslToYaml(dsl: WorkflowDslV1): string {
  const validated = WorkflowDslV1Schema.parse(dsl);
  return stringifyYaml(validated, { indent: 2, lineWidth: 120 });
}

export function yamlToWorkflowDsl(yamlText: string): WorkflowDslV1 {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (err) {
    throw new RakkoError('INVALID_PARAMS', `Invalid YAML syntax: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = WorkflowDslV1Schema.safeParse(raw);
  if (!parsed.success) {
    throw new RakkoError('INVALID_PARAMS', `Invalid Workflow DSL v1: ${parsed.error.issues[0]?.message ?? 'schema error'}`, {
      details: parsed.error.issues,
    });
  }
  validateWorkflowGraph(parsed.data);
  return parsed.data;
}

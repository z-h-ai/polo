/**
 * POO-533 — 展示投影：delegate 行只投影条目名与状态，绝不含 tier、model、
 * reason、cost、token（RC-04/RC-05）。
 */
import { describe, expect, it } from 'bun:test';
import { buildDelegateDisplay, isDelegateActivity, type DelegateDisplayActivity } from '../delegate-display';

function delegateActivity(overrides: Partial<DelegateDisplayActivity> = {}): DelegateDisplayActivity {
  return {
    toolName: 'delegate',
    toolInput: {
      title: '劳动合同-01.pdf',
      task: '找出风险条款并附原文',
      tier: 'runner',
      model: 'run-fast',
      reason: '点名理由',
    },
    status: 'completed',
    ...overrides,
  };
}

describe('buildDelegateDisplay (POO-533 M11 / RC-04 / RC-05)', () => {
  it('projects ONLY title and status', () => {
    const display = buildDelegateDisplay(delegateActivity());
    expect(display).toEqual({ title: '劳动合同-01.pdf', status: 'completed' });
  });

  it('the projection object carries no tier / model / reason / cost / token keys', () => {
    const display = buildDelegateDisplay(delegateActivity())!;
    const keys = Object.keys(display);
    for (const forbidden of ['tier', 'model', 'reason', 'cost', 'inputTokens', 'outputTokens', 'totalTokens', 'task']) {
      expect(keys).not.toContain(forbidden);
    }
    expect(JSON.stringify(display)).not.toContain('run-fast');
    expect(JSON.stringify(display)).not.toContain('runner');
    expect(JSON.stringify(display)).not.toContain('点名理由');
  });

  it('recognizes both channel spellings and rejects other tools', () => {
    expect(isDelegateActivity(delegateActivity({ toolName: 'mcp__session__delegate' }))).toBe(true);
    expect(isDelegateActivity(delegateActivity({ toolName: 'Task' }))).toBe(false);
    expect(isDelegateActivity(undefined)).toBe(false);
    expect(isDelegateActivity({ toolName: 'call_llm', toolInput: {} })).toBe(false);
  });

  it('falls back to empty title when the input is missing or malformed', () => {
    expect(buildDelegateDisplay(delegateActivity({ toolInput: undefined }))!.title).toBe('');
    expect(buildDelegateDisplay(delegateActivity({ toolInput: { title: '   ' } }))!.title).toBe('');
  });

  it('passes the status through verbatim (running / error included)', () => {
    expect(buildDelegateDisplay(delegateActivity({ status: 'running' }))!.status).toBe('running');
    expect(buildDelegateDisplay(delegateActivity({ status: 'error' }))!.status).toBe('error');
    expect(buildDelegateDisplay(delegateActivity({ status: undefined }))!.status).toBe('pending');
  });
});

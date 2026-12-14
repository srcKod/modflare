import { describe, expect, it } from 'vitest';
import { classifyLlmFailure } from '../../src/core/llm';

/**
 * Failed digest runs all carried the same opaque label (`llm_error:503`), so a
 * provider that was briefly overloaded looked identical to a deployment with a
 * wrong model name or bad key. The classifier is what lets the audit log say
 * "retry later" vs "your config is broken".
 */
describe('classifyLlmFailure', () => {
  it('treats upstream overload and rate limits as transient', () => {
    expect(classifyLlmFailure('llm_error:429')).toBe('transient');
    expect(classifyLlmFailure('llm_error:500')).toBe('transient');
    expect(classifyLlmFailure('llm_error:502')).toBe('transient');
    expect(classifyLlmFailure('llm_error:503')).toBe('transient');
    expect(classifyLlmFailure('llm_error:504')).toBe('transient');
    expect(classifyLlmFailure('llm_timeout')).toBe('transient');
  });

  it('treats auth and missing-model failures as config', () => {
    expect(classifyLlmFailure('llm_error:401')).toBe('config');
    expect(classifyLlmFailure('llm_error:403')).toBe('config');
    expect(classifyLlmFailure('llm_error:404')).toBe('config');
    expect(classifyLlmFailure('llm_error:405')).toBe('config');
  });

  it('splits llm_empty by finish_reason', () => {
    // Truncated by the token cap: a deployment setting, not an upstream fault.
    expect(classifyLlmFailure('llm_empty', 'finish=length')).toBe('config');
    // Provider ended normally with no content: upstream misbehaviour.
    expect(classifyLlmFailure('llm_empty', 'finish=stop')).toBe('transient');
    expect(classifyLlmFailure('llm_empty', 'finish=n/a')).toBe('transient');
    // No detail at all falls back to the conservative upstream reading.
    expect(classifyLlmFailure('llm_empty')).toBe('transient');
  });

  it('treats request-shape rejections as payload', () => {
    expect(classifyLlmFailure('llm_error:400')).toBe('payload');
    expect(classifyLlmFailure('llm_error:422')).toBe('payload');
  });

  it('uses the provider body to disambiguate a status-less failure', () => {
    // Transport failure before any response: most likely a network blip.
    expect(classifyLlmFailure('llm_error')).toBe('transient');
    // The endpoint answered but refused the model name: a config problem.
    expect(
      classifyLlmFailure('llm_error', '{"error":{"message":"model not found"}}'),
    ).toBe('config');
  });

  it('falls back to unknown for unclassified codes', () => {
    expect(classifyLlmFailure('something_else')).toBe('unknown');
    expect(classifyLlmFailure('llm_error:418')).toBe('unknown');
  });
});

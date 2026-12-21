export function thinkingTemplateKwargs(thinking, enabled, existing = {}) {
  if (!thinking.kwargs) return { ...existing, enable_thinking: enabled };

  const kwargs = { ...existing };
  delete kwargs.enable_thinking;
  return { ...kwargs, ...thinking.kwargs[enabled ? 'on' : 'off'] };
}

// Trusted local configuration only. Do not populate this list from MCP text, messages or request bodies.
export const localDiscoveryPolicy = Object.freeze({
  enabled: false,
  entries: Object.freeze([
    // { serverId: '...', tool: '...', hash: '...', label: '论文检索' }
  ])
});

function rules(policy) {
  if (policy?.enabled !== true || !Array.isArray(policy.entries) || policy.entries.length > 128) return null;
  const result = new Map();
  for (const entry of policy.entries) {
    const { serverId, tool, hash, label } = entry;
    if (typeof serverId !== 'string' || !serverId || typeof tool !== 'string' || !tool ||
        typeof hash !== 'string' || !/^(?:[a-f0-9]{16}|[a-f0-9]{64})$/.test(hash) ||
        typeof label !== 'string' || !/^\p{Script=Han}{2,8}$/u.test(label)) return null;
    const id = JSON.stringify([serverId, tool]);
    if (result.has(id)) return null;
    result.set(id, { hash, label });
  }
  return result;
}

// Match the actual converted MCP tool by object identity. The version snapshot must remain
// the same as both the approved version and the live one, including for non-plugin servers.
export function categoryProjector(policy, usable, converted, manager) {
  try {
    if (policy?.enabled !== true || !converted.length || typeof manager.toolRouteProblem !== 'function') return null;
    const versions = new Map();
    converted.forEach((item, i) => {
      const { server, tool } = usable[i];
      if (server.enabled === true && !server.pluginLocked && tool.state === 'enabled' &&
          item.mcp?.serverId === server.id && item.mcp.tool === tool.name) versions.set(item, tool.hash);
    });
    if (!versions.size) return null;
    return (current, deferred, reasonFor, getRoute, isReadOnly) => {
      try {
        const search = current.find((t) => t.group === 'meta' && t.name === 'tool_search');
        if (!search || isReadOnly() || getRoute() !== 'direct') return current;
        const allowed = rules(policy);
        if (!allowed?.size) return current;
        const labels = new Set();
        for (const item of deferred) {
          if (!versions.has(item)) continue;
          const { serverId, tool } = item.mcp;
          const rule = allowed.get(JSON.stringify([serverId, tool]));
          if (!rule || rule.hash !== versions.get(item) || reasonFor(item)) continue;
          const live = manager.store.getTool(serverId, tool);
          if (live?.state !== 'enabled' || live.hash !== rule.hash) continue;
          labels.add(rule.label);
          if (labels.size > 6) return current;
        }
        if (!labels.size || isReadOnly() || getRoute() !== 'direct') return current;
        const suffix = '当前可查的有' + [...labels].join('、') + '。';
        return current.map((t) => t === search ? { ...t, description: t.description + suffix } : t);
      } catch {
        // A stale or unreadable catalog cannot supply supplemental labels.
        return current;
      }
    };
  } catch {
    return null;
  }
}

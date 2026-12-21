import { validateRouteOverrides } from './config.mjs';
import { applySavedLocalSettings } from './local-settings.mjs';

const SETTINGS_KEY = 'route';

export function validateRouteSettings(config, body) {
  const overrides = validateRouteOverrides(body);
  if (overrides.route === 'remote' && !config.remote.configured) {
    throw new Error('还没有配置外部接口（remote.baseUrl 和 remote.model）');
  }
  return overrides;
}

/** 配置加载完成后，只把仍可用的已保存选项盖在运行时副本上。 */
export function createRuntimeConfig(loaded, store, log = console.warn) {
  const config = { ...loaded };
  applySavedLocalSettings(config, store);
  const saved = store.getSetting(SETTINGS_KEY);
  if (saved == null) return config;

  const overrides = {};
  let invalid = false;
  for (const field of ['route']) {
    if (!Object.hasOwn(saved, field)) continue;
    try {
      Object.assign(overrides, validateRouteSettings(config, { [field]: saved[field] }));
    } catch {
      invalid = true;
    }
  }
  if (invalid) log('已保存的路由设置有不可用的选项，相关选项使用配置默认值');
  applyRouteSettings(config, overrides);
  return config;
}

function applyRouteSettings(config, { route = config.route }) {
  config.route = route;
}

export function saveRouteSettings(config, store, overrides) {
  if (Object.keys(overrides).length === 0) return;
  // 只存这次提交的选项，未选择的项继续跟随配置默认值。
  store.setSetting(SETTINGS_KEY, { ...store.getSetting(SETTINGS_KEY), ...overrides });
  applyRouteSettings(config, overrides);
}

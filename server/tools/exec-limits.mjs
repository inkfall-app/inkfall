import defaults from '../config.default.json' with { type: 'json' };

export const DEFAULT_EXEC_LIMITS = Object.freeze(defaults.exec.limits);
export const DEFAULT_COMMAND_MS = 120_000;
export const EXEC_LIMIT_MAX = Object.freeze({
  callsPerTurn: 100, commandsPerTurn: 50, commandMaxSeconds: 3600, turnCommandSeconds: 7200
});
export const EXEC_LIMIT_ENV = Object.freeze({
  callsPerTurn: 'WORKBENCH_EXEC_CALLS_PER_TURN',
  commandsPerTurn: 'WORKBENCH_EXEC_COMMANDS_PER_TURN',
  commandMaxSeconds: 'WORKBENCH_EXEC_COMMAND_MAX_SECONDS',
  turnCommandSeconds: 'WORKBENCH_EXEC_TURN_COMMAND_SECONDS'
});

const valid = (key, value) => Number.isInteger(value) && value >= 1 && value <= EXEC_LIMIT_MAX[key];
export const lockedExecLimits = (env) => Object.keys(EXEC_LIMIT_ENV).filter((key) => env[EXEC_LIMIT_ENV[key]] !== undefined);

export function validateExecLimits(input, env = {}, ErrorType = Error) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ErrorType('exec.limits 必须是 JSON 对象');
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(EXEC_LIMIT_MAX, key)) throw new ErrorType(`不认识的执行限额：${key}`);
    if (env[EXEC_LIMIT_ENV[key]] !== undefined) throw new ErrorType(`执行限额 ${key} 已由环境变量 ${EXEC_LIMIT_ENV[key]} 固定`);
    if (!valid(key, value)) throw new ErrorType(`exec.limits.${key} 必须是 1 到 ${EXEC_LIMIT_MAX[key]} 之间的整数`);
  }
  return input;
}

export function loadExecLimits(local, env) {
  const overrides = Object.fromEntries(lockedExecLimits(env).map((key) => {
    const raw = env[EXEC_LIMIT_ENV[key]];
    return [key, /^\d+$/.test(raw) ? Number(raw) : NaN];
  }));
  return Object.freeze({ ...DEFAULT_EXEC_LIMITS, ...validateExecLimits(local), ...validateExecLimits(overrides) });
}

export function mergeExecLimits(base, stored, env = process.env) {
  const result = { ...base };
  for (const key of Object.keys(EXEC_LIMIT_MAX)) {
    if (env[EXEC_LIMIT_ENV[key]] === undefined && valid(key, stored?.[key])) result[key] = stored[key];
  }
  return Object.freeze(result);
}

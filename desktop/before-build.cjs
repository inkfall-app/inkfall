const { readFileSync } = require('node:fs');
const path = require('node:path');

module.exports = ({ appDir }) => {
  const { dependencies, optionalDependencies } = JSON.parse(
    readFileSync(path.join(appDir, 'package.json'), 'utf8')
  );

  // 没有运行时依赖时，跳过重建和依赖收集。
  return Object.keys({ ...dependencies, ...optionalDependencies }).length > 0;
};

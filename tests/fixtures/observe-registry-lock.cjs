// Notify the parent only AFTER proper-lockfile's real exclusive mkdir failed.
// The parent holds the registry lock until BOTH bridge processes hit it.
const fs = require('graceful-fs');
const { appendFileSync } = require('node:fs');
const path = require('node:path');
const registryLock = path.join(process.env.LARK_CHANNEL_HOME, 'registry', 'processes.json.lock');
const mkdir = fs.mkdir;
fs.mkdir = function (target, ...args) {
  if (target !== registryLock) return mkdir.call(this, target, ...args);
  const done = args.pop();
  return mkdir.call(this, target, ...args, (error, ...result) => {
    if (error?.code === 'EEXIST') appendFileSync('registry-contention', process.pid + '\n');
    done(error, ...result);
  });
};

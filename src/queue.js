'use strict';

function createQueue(limit, onBusy) {
  let pending = 0;
  let chain = Promise.resolve();
  return function enqueue(fn) {
    if (pending >= limit) return Promise.reject(onBusy());
    pending += 1;
    const run = chain.then(fn, fn).finally(() => {
      pending -= 1;
    });
    chain = run.then(() => {}, () => {});
    return run;
  };
}

module.exports = { createQueue };

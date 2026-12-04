'use strict';

function createMutex() {
  let chain = Promise.resolve();
  return function exclusive(fn) {
    const run = chain.then(fn, fn);
    chain = run.then(() => {}, () => {});
    return run;
  };
}

module.exports = { createMutex };

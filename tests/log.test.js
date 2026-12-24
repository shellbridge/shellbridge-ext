const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const LOG_JS = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'log.js'), 'utf8');
const LOG_PATH = require.resolve('../adapters/log.js');

// A fresh copy of the module per test: its module state is the repeat window and the on/off switch.
// `clock` is the fake now, so the window is tested without waiting.
function freshLog(clock = { now: 1_000_000 }) {
  delete require.cache[LOG_PATH];
  const calls = [];
  const warnings = [];
  const originalError = console.error;
  const originalWarn = console.warn;
  const originalNow = Date.now;
  console.error = (...args) => calls.push(args);
  console.warn = (...args) => warnings.push(args);
  Date.now = () => clock.now;
  const log = require('../adapters/log.js');
  const restore = () => {
    console.error = originalError;
    console.warn = originalWarn;
    Date.now = originalNow;
    delete require.cache[LOG_PATH];
  };
  return { log, calls, warnings, clock, restore };
}

test('a warning is written to console.warn, not console.error, with the same prefix', () => {
  const { log, calls, warnings, restore } = freshLog();
  try {
    log.warn('content', 'the context is gone');
    assert.equal(calls.length, 0, 'an expected state must not show up as an error');
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0][0], '[ShellBridge:content]');
    assert.equal(warnings[0][1], 'the context is gone');
  } finally {
    restore();
  }
});

test('a warning and an error with the same text are both written', () => {
  const { log, calls, warnings, restore } = freshLog();
  try {
    log.warn('content', 'same text');
    log.error('content', 'same text');
    assert.equal(warnings.length, 1);
    assert.equal(calls.length, 1);
  } finally {
    restore();
  }
});

test('log.js parses as a classic script for the published packages', () => {
  const vm = require('node:vm');
  assert.doesNotThrow(() => new vm.Script(LOG_JS, { filename: 'log.js' }));
});

test('an error is written to console.error with a [ShellBridge:<scope>] prefix', () => {
  const { log, calls, restore } = freshLog();
  try {
    log.error('exec', 'the command failed', new Error('boom'));
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], '[ShellBridge:exec]');
    assert.equal(calls[0][1], 'the command failed');
    assert.equal(calls[0][2].message, 'boom', 'the Error must be passed through so devtools shows its stack');
  } finally {
    restore();
  }
});

test('a message without a detail writes two arguments instead of an empty third', () => {
  const { log, calls, restore } = freshLog();
  try {
    log.error('health', 'daemon is down');
    assert.equal(calls[0].length, 2);
  } finally {
    restore();
  }
});

test('the same failure is written once per repeat window, then again after it', () => {
  const { log, calls, clock, restore } = freshLog();
  try {
    log.error('health', 'daemon is down');
    clock.now += 9_999;
    log.error('health', 'daemon is down');
    assert.equal(calls.length, 1, 'a poll every few seconds must not flood the console');

    clock.now += 1;
    log.error('health', 'daemon is down');
    assert.equal(calls.length, 2, 'the window has passed, so the failure is worth saying again');
  } finally {
    restore();
  }
});

test('a different scope, message or detail is not collapsed into another failure', () => {
  const { log, calls, restore } = freshLog();
  try {
    log.error('health', 'daemon is down');
    log.error('exec', 'daemon is down');
    log.error('health', 'other failure');
    log.error('health', 'daemon is down', { exitCode: 2 });
    assert.equal(calls.length, 4);
  } finally {
    restore();
  }
});

test('a circular detail is logged instead of throwing inside the logger', () => {
  const { log, calls, restore } = freshLog();
  try {
    const detail = { reason: 'loop' };
    detail.self = detail;
    assert.doesNotThrow(() => log.error('native', 'sending failed', detail));
    assert.equal(calls.length, 1);
    assert.equal(calls[0][2], detail, 'the object itself is passed through, not a serialized copy');
  } finally {
    restore();
  }
});

test('more distinct failures than the cap still log and do not throw', () => {
  const { log, calls, clock, restore } = freshLog();
  try {
    for (let index = 0; index < 250; index += 1) {
      clock.now += 1;
      log.error('content', `failure ${index}`);
    }
    assert.equal(calls.length, 250, 'every distinct failure is written');
  } finally {
    restore();
  }
});

test('setEnabled(false) silences the channel for a deliberate failure path', () => {
  const { log, calls, restore } = freshLog();
  try {
    log.setEnabled(false);
    log.error('exec', 'expected failure in a test');
    assert.equal(calls.length, 0);
    log.setEnabled(true);
    log.error('exec', 'expected failure in a test');
    assert.equal(calls.length, 1);
  } finally {
    restore();
  }
});

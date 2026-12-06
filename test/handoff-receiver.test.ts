import test from 'node:test';
import assert from 'node:assert/strict';
import {resolvePacketPath} from '../src/handoff/receiver.js';

// AC502-a: the receiving session takes its packet path from SCAFFOLD_HANDOFF first, then from --scaffold-handoff.
test('SCAFFOLD_HANDOFF wins when both it and the flag are given', () => {
  assert.equal(resolvePacketPath({SCAFFOLD_HANDOFF: '/env/packet.json'}, '/flag/packet.json'), '/env/packet.json');
});

test('the flag is used when SCAFFOLD_HANDOFF is not set', () => {
  assert.equal(resolvePacketPath({}, '/flag/packet.json'), '/flag/packet.json');
  assert.equal(resolvePacketPath({SCAFFOLD_HANDOFF: '/env/packet.json'}, undefined), '/env/packet.json');
});

// Assumption (not in the design text): an empty SCAFFOLD_HANDOFF counts as not set.
test('an empty SCAFFOLD_HANDOFF does not win over the flag', () => {
  assert.equal(resolvePacketPath({SCAFFOLD_HANDOFF: ''}, '/flag/packet.json'), '/flag/packet.json');
});

test('with neither source there is no packet path', () => {
  assert.equal(resolvePacketPath({}, undefined), undefined);
});

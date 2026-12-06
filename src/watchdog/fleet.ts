// The watchdog's view of the stage sessions: every read and every send goes through the kec-orb-tool port. The
// watchdog never reaches a session directly; it asks the tool for the lifecycle state and sends messages through it.
import type {KecOrbToolPort, NameEntry, SpawnResult, StateResult} from '../handoff/kec-orb-tool-client.js';

export interface Fleet {
  /** `state --json` for these fqns (all of them when omitted). A failed read rejects. */
  state(fqns?: readonly string[]): Promise<StateResult>;
  /** The sovereign names (stage sessions and other sessions alike; the caller filters by leaf). */
  names(): Promise<NameEntry[]>;
  /** A notice to a session, or to a person with `as` (`human.<account>`). */
  msgSend(o: {to: string; text: string; as?: string}): Promise<void>;
  /** `spawn <args…>`: a new host session. */
  spawn(args: readonly string[]): Promise<SpawnResult>;
  notify(o: {title: string; body: string; key?: string}): Promise<void>;
}

export function createToolFleet(port: KecOrbToolPort): Fleet {
  return {
    state: fqns => port.state(fqns),
    names: () => port.nameList({kind: 'sovereign'}),
    msgSend: o => port.msgSend(o),
    spawn: args => port.spawn(args),
    notify: o => port.notify(o),
  };
}

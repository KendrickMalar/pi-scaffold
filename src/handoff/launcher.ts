// The launch of a handoff session is one `kec-orb-tool spawn` call: fixed arguments, no shell. Values are checked
// against plain-token allowlists first, so a value can never be read as more than one argument or as an option.
import {isScaffoldProfile} from './profiles.js';
import {isBrowserAccount} from '../core/browser-account.js';

/** The agent kind a handoff session is started with (claude-scaffold may replace this export with the same name). */
export type LaunchAgent = 'pi' | 'claude';
export const LAUNCH_AGENT: LaunchAgent = 'pi';

/** Where the new session runs: a host directory, or a box (image and repo select the place). */
export type LaunchPlace = {in: 'host'; cwd: string} | {in: 'box'; image: string; repo: string};

/**
 * `name` is the session name (`<stage>-e<N>`, or with `-<hex4>` after a name clash). `profileId` is the sender's Profile;
 * `browserAccount` is the account the new session uses for its browser. `model` and `thinking` become `--model` and `--effort`.
 */
export interface LaunchValues {
  name: string; packetPath: string; place: LaunchPlace; profileId?: string; scaffoldDir?: string; browserAccount?: string; model?: string; thinking?: string;
}

/** Launch values must be plain tokens, so no shell (bash/zsh/fish/sh) can read them as more than one word. */
export const SAFE_LAUNCH_VALUE = /^[A-Za-z0-9._\/:@+-]+$/;
const SAFE_NAME = /^[a-z0-9-]{1,40}$/;
const SAFE_MODEL = /^[A-Za-z0-9._:/-]{1,100}$/;
const SAFE_IMAGE = /^[A-Za-z0-9._/:-]{1,100}$/;
const SAFE_REPO = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
const EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** The field names (dotted for the place) that are not safe to pass as `spawn` arguments. Empty when all are safe. */
export function unsafeLaunchValues(o: LaunchValues): string[] {
  const bad: string[] = [];
  if (!SAFE_NAME.test(o.name)) bad.push('name');
  if (!SAFE_LAUNCH_VALUE.test(o.packetPath)) bad.push('packetPath');
  if (o.place.in === 'box') {
    if (!SAFE_IMAGE.test(o.place.image)) bad.push('place.image');
    if (!SAFE_REPO.test(o.place.repo)) bad.push('place.repo');
  }
  if (o.profileId !== undefined && !(SAFE_NAME.test(o.profileId) && isScaffoldProfile(o.profileId))) bad.push('profileId');
  if (o.scaffoldDir !== undefined && !SAFE_LAUNCH_VALUE.test(o.scaffoldDir)) bad.push('scaffoldDir');
  if (o.browserAccount !== undefined && !isBrowserAccount(o.browserAccount)) bad.push('browserAccount');
  if (o.model !== undefined && !SAFE_MODEL.test(o.model)) bad.push('model');
  if (o.thinking !== undefined && !EFFORTS.includes(o.thinking)) bad.push('thinking');
  return bad;
}

/** The arguments after `spawn`. No quoting: they are passed as an argument vector, never through a shell. Order is fixed. */
export function buildSpawnArgs(o: LaunchValues): string[] {
  if (unsafeLaunchValues(o).length) throw new Error('Unsafe handoff launch values.');
  const place = o.place.in === 'host' ? ['--in', 'host', '--cwd', o.place.cwd] : ['--in', 'box', '--image', o.place.image, '--repo', o.place.repo];
  return [
    '--agent', LAUNCH_AGENT, ...place,
    '--name', o.name, '--sibling', '--prompt', 'inline', '--stdin', '--env', `SCAFFOLD_HANDOFF=${o.packetPath}`,
    ...(o.scaffoldDir !== undefined ? ['--env', `DETERMINISTIC_SCAFFOLD_DIR=${o.scaffoldDir}`] : []),
    ...(o.profileId !== undefined ? ['--profile', o.profileId] : []),
    ...(o.browserAccount !== undefined ? ['--account', o.browserAccount] : []),
    ...(o.model ? ['--model', o.model] : []),
    ...(o.model && o.thinking ? ['--effort', o.thinking] : []),
  ];
}

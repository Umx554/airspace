// airspace-cli — library entry point. Commands are added in Phase 2.
import { VERSION as ENGINE_VERSION } from '@airspace/engine';

export const VERSION = '0.1.0';

export function run(argv = []) {
  if (argv[0] === '--version' || argv[0] === '-v') {
    return `airspace ${VERSION} (engine ${ENGINE_VERSION})`;
  }
  return 'usage: airspace <command>';
}

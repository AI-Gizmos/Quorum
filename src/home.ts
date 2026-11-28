import os from 'node:os';
import path from 'node:path';

/**
 * Where Quorum keeps its own files: the database, the stripped settings
 * file, the probe repository.
 *
 * `QUORUM_HOME` exists so a test run never writes into the real home
 * directory, and so a second instance can be kept apart from the first.
 */
export function quorumHome(): string {
  return process.env.QUORUM_HOME ?? path.join(os.homedir(), '.quorum');
}

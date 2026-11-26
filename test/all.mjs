/**
 * In-process test runner for environments that cannot spawn child processes
 * (the DSH sandbox denies the `node --test` child spawn). Importing the files
 * registers their `node:test` cases in this process.
 */
import './schema.test.mjs'
import './service.test.mjs'
import './plugin.test.mjs'
import './command.test.mjs'
import './client.test.mjs'

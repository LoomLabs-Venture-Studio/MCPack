#!/usr/bin/env node
/**
 * `mcpack`: the offline operator command for an MCPack deployment's journal
 * and manifest (19-FORMAT-DRAFT §9; D-19-31). A thin shim over
 * {@link runMcpackCli}: the arguments after the program name in, the exit
 * code out (`process.exitCode`, so output is flushed before the process
 * ends). stdin is passed for confirmations, asked only on a terminal. See
 * `mcpack --help`.
 *
 * @since v2.0 (Phase 19)
 */
import { runMcpackCli } from '../journal/tool.js';

process.exitCode = await runMcpackCli(process.argv.slice(2), { stdout: process.stdout, stderr: process.stderr, stdin: process.stdin });

#!/usr/bin/env node
/**
 * `mcpack-approve`: the developer command-line approver (ADR-004 decision 10;
 * D-18-21). A thin shim over {@link runApproveCli}: the arguments after the
 * program name in, the exit code out (`process.exitCode`, so output is
 * flushed before the process ends). See `mcpack-approve --help`.
 *
 * @since v2.0 (Phase 18)
 */
import { runApproveCli } from '../approver/cli.js';

process.exitCode = await runApproveCli(process.argv.slice(2), { stdout: process.stdout, stderr: process.stderr });

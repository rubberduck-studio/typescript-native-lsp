/**
 * Resolves the right language server for the project and hands the stdio pipes
 * over to it. Started by launch.mjs.
 *
 * By default the launcher stays in the middle as a proxy (see proxy.mts) that
 * stops the server when idle and starts it again on demand, and runs the
 * features that work around gaps in Claude Code's LSP client: document sync for
 * every server, and for the native server the diagnostics bridge and, where it
 * does not watch files itself, file watching. For the native
 * server it also allows the content mappers a tsconfig.json declares, which
 * takes a boolean in its initialize. When none of these is on, on POSIX it
 * replaces itself with the server (execve), so Claude Code talks to the server
 * directly; on Windows, or
 * where execve is unavailable, it stays as a thin parent that forwards signals
 * and exits with the server's status.
 *
 * Users set these through the plugin options in .claude-plugin/plugin.json,
 * which .lsp.json hands to the launcher as environment variables:
 * TYPESCRIPT_NATIVE_LSP_IDLE_SECONDS (idle_shutdown_seconds, default 600, 0 turns
 * it off), TYPESCRIPT_NATIVE_LSP_DOCUMENT_SYNC (document_sync) and
 * TYPESCRIPT_NATIVE_LSP_DIAGNOSTICS (diagnostics_bridge),
 * TYPESCRIPT_NATIVE_LSP_FILE_WATCHING (file_watching) and
 * TYPESCRIPT_NATIVE_LSP_CONTENT_MAPPERS (content_mappers), the switches taking
 * true or false (or 1 or 0), on by default. A value the launcher does not
 * recognise leaves a workaround on but content mappers off, since they run
 * code.
 *
 * stdout carries the LSP protocol, so every message from the launcher goes to
 * stderr. `--resolve` prints the resolved command as JSON and exits, for
 * troubleshooting from a shell.
 */
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveServer, ResolveError, type Plan } from './resolve.mts';
import type { FeatureFactory } from './proxy.mts';
import { exitStatus, terminate } from './server.mts';

type FeatureName = 'content-mappers' | 'file-watching' | 'document-sync' | 'diagnostics-bridge';

const DEFAULT_IDLE_SECONDS = 600;
const SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

const projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const resolveOnly = process.argv.includes('--resolve');
const syncDocuments = readSwitch('TYPESCRIPT_NATIVE_LSP_DOCUMENT_SYNC');
const bridgeDiagnostics = readSwitch('TYPESCRIPT_NATIVE_LSP_DIAGNOSTICS');
const watchFiles = readSwitch('TYPESCRIPT_NATIVE_LSP_FILE_WATCHING');
const allowContentMappers = readSwitch('TYPESCRIPT_NATIVE_LSP_CONTENT_MAPPERS', 'off');
const globalRoots = process.env.TYPESCRIPT_NATIVE_LSP_GLOBAL_ROOTS?.split(path.delimiter).filter(Boolean);
const idleSeconds = readIdleSeconds(process.env.TYPESCRIPT_NATIVE_LSP_IDLE_SECONDS);

const plan = resolvePlan();
const features: FeatureName[] = [];
if (plan.native && allowContentMappers) {
	features.push('content-mappers');
}
// TypeScript's own server watches files itself on macOS and Windows, and nowhere else.
if (plan.native && watchFiles && 'darwin' !== process.platform && 'win32' !== process.platform) {
	// A server found without its package has no known version; asking one that is too old is harmless.
	const version = plan.typescript?.version ?? plan.tsrs?.version;
	if (undefined === version || rereadsCreatedDirectories(version)) {
		features.push('file-watching');
	} else {
		log(`file watching needs TypeScript 7.1 or newer, not ${version}: files changed outside Claude Code are noticed only once Claude opens them`);
	}
}
if (syncDocuments) {
	features.push('document-sync');
}
if (plan.native && bridgeDiagnostics) {
	features.push('diagnostics-bridge');
}

if (resolveOnly) {
	process.stdout.write(JSON.stringify({ projectDir, ...plan, proxyFeatures: features, idleSeconds }, null, 2) + '\n');
	process.exit(0);
}

log(`project dir ${projectDir}${projectDir === process.cwd() ? '' : ` (cwd ${process.cwd()})`}`);
log(plan.reason);
log(`launching ${plan.command} ${plan.args.join(' ')}`);

if (features.length > 0 || idleSeconds > 0) {
	const { runProxy } = await import('./proxy.mts');
	runProxy({
		server: plan,
		resolveServer: () => {
			const next = resolveServer({ projectDir, globalRoots });
			log(next.reason);
			return next;
		},
		log,
		debug: '1' === process.env.TYPESCRIPT_NATIVE_LSP_DEBUG,
		idleMs: idleSeconds * 1000,
		features: await loadFeatures(features),
	});
} else {
	launchDirectly(plan);
}

function resolvePlan(): Plan {
	try {
		return resolveServer({ projectDir, globalRoots });
	} catch (error) {
		if (false === error instanceof ResolveError) {
			throw error;
		}
		log(error.message);
		log('set TYPESCRIPT_NATIVE_LSP_TSDK to a typescript package directory, install typescript in the project, or install typescript-language-server for TypeScript 6 and older');
		process.exit(1);
	}
}

/** Seconds of inactivity before the server is stopped; 0 turns idle shutdown off. Anything but 0 or a positive number means the default. */
function readIdleSeconds(value: string | undefined): number {
	if (undefined === value || '' === value.trim()) {
		return DEFAULT_IDLE_SECONDS;
	}
	const seconds = Number(value);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return seconds;
	}
	log(`ignoring TYPESCRIPT_NATIVE_LSP_IDLE_SECONDS=${value}: it must be 0 or a positive number of seconds; using ${DEFAULT_IDLE_SECONDS}`);
	return DEFAULT_IDLE_SECONDS;
}

/** An on/off switch in the spellings Claude Code accepts for a boolean option; on when unset. A value it does not recognise means `unrecognised`. */
function readSwitch(name: string, unrecognised: 'on' | 'off' = 'on'): boolean {
	const value = process.env[name]?.trim().toLowerCase();
	if (undefined === value || '' === value || ['true', '1', 'yes', 'on'].includes(value)) {
		return true;
	}
	if (['false', '0', 'no', 'off'].includes(value)) {
		return false;
	}
	log(`ignoring ${name}=${process.env[name] ?? ''}: it must be true or false; ${'on' === unrecognised ? 'leaving it on' : 'turning it off'}`);
	return 'on' === unrecognised;
}

/** Whether a server of this version reads its files again when told a directory was created: TypeScript from the 7.1 release candidate on, and the tsrs releases that port it. Older ones, the 7.1 beta and its nightlies among them, ignore the event. */
function rereadsCreatedDirectories(version: string): boolean {
	const [major = 0, minor = 0] = version.split('.').map(Number);
	return major > 7 || (7 === major && minor >= 1 && false === /^7\.1\.0-(?:beta|dev)/.test(version));
}

/** Loads the requested features in the order the proxy needs: the diagnostics bridge sees the client's original messages before document sync renumbers them. */
async function loadFeatures(names: FeatureName[]): Promise<FeatureFactory[]> {
	const factories: FeatureFactory[] = [];
	if (names.includes('content-mappers')) {
		factories.push((await import('./content-mappers.mts')).contentMappers);
	}
	if (names.includes('file-watching')) {
		factories.push((await import('./file-watching.mts')).fileWatching);
	}
	if (names.includes('diagnostics-bridge')) {
		factories.push((await import('./diagnostics-bridge.mts')).diagnosticsBridge);
	}
	if (names.includes('document-sync')) {
		factories.push((await import('./document-sync.mts')).documentSync);
	}
	return factories;
}

function launchDirectly({ command, args }: Plan): void {
	if ('function' === typeof process.execve && 'win32' !== process.platform) {
		try {
			process.execve(command, [command, ...args], process.env);
		} catch (error) {
			log(`execve failed (${error instanceof Error ? error.message : String(error)}); spawning instead`);
		}
	}

	const child = spawn(command, args, { stdio: 'inherit', windowsHide: true });
	for (const signal of SIGNALS) {
		process.on(signal, () => terminate(child, signal));
	}
	child.on('error', error => {
		log(`failed to start ${command}: ${error.message}`);
		process.exitCode = 1;
	});
	child.on('close', (code, signal) => {
		if (null !== signal) {
			log(`server exited on ${signal}`);
		}
		process.exitCode = exitStatus(code, signal);
	});
}

function log(message: string): void {
	process.stderr.write(`[typescript-native-lsp] ${message}\n`);
}

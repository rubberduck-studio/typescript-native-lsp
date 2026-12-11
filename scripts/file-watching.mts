/**
 * Has TypeScript's native language server check the files it has read against
 * the disk, on platforms where it does not watch them itself.
 *
 * TODO(upstream): delete this file, its tests and its entry in main.mts once
 * either side closes the gap: TypeScript watching files itself on Linux when the
 * client cannot (it does on macOS and Windows; microsoft/typescript-go#4288 left
 * Linux for later), or Claude Code watching the files a server registers for and
 * sending their changes (anthropics/claude-code#85225, #76870, #112900).
 *
 * The server reads a file once and has to be told when it changes. It asks a
 * client that supports dynamic registration of workspace/didChangeWatchedFiles
 * to watch, and for any other client watches in-process, but only where the
 * operating system watches a whole tree cheaply, which leaves Linux with no
 * watching at all. A file the client has not opened then keeps the content the
 * server first read, so what a shell command, git or codegen changed stays
 * invisible to every file that imports it.
 *
 * Finding out what changed is left to the server, which knows which files it
 * read. Told that a directory was created, it reads every file it has from
 * there again, keeps what differs and looks for new files its projects
 * include; it does so to follow tools that replace a directory wholesale
 * (microsoft/TypeScript#64909, in TypeScript 7.1 and later). This feature tells
 * it so for the session's repository: the nearest directory at or above the
 * session's that holds `.git`, so that a session started in one package of a
 * monorepo covers the packages beside it, or else the session's own directory.
 * It never names the root of the filesystem: servers from before that change
 * ignore the event for any other directory, but exit on that one.
 *
 * It tells the server before a message from the client that makes it read
 * files: a request, or a document opened or changed. The check is the
 * server's, and what it costs depends on the project (a few milliseconds to a
 * few hundred), so a burst of messages within `INTERVAL_MS` asks once.
 *
 * What the server does not pick up this way: a file created where an import
 * already failed to find it, unless the project's tsconfig includes files from
 * the repository's own directory; a changed tsconfig.json; and files outside
 * the repository.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { InitializeParams } from 'vscode-languageserver-protocol';
import { isMethod, methodMessage, type Message } from './protocol.mts';
import type { Feature, ProxyContext } from './proxy.mts';

const INTERVAL_MS = 200;
/** The LSP FileChangeType for a created file or directory. */
const CREATED = 1;

export function fileWatching(ctx: ProxyContext): Feature {
	let directory: string | null = null;
	let initialized = false;
	let nextCheckAt = 0;

	ctx.log('file watching on: the server checks its files for changes made outside Claude Code (TypeScript 7.1 or newer); set the plugin option file_watching to false in /config to run without it');

	return {
		onClient(message) {
			if (isMethod(message, 'initialize')) {
				directory = repositoryOf(message.params);
			} else if ('initialized' === message.method) {
				initialized = true;
			} else if (initialized && null !== directory && readsFiles(message) && performance.now() >= nextCheckAt) {
				nextCheckAt = performance.now() + INTERVAL_MS;
				ctx.toServer(methodMessage('workspace/didChangeWatchedFiles', { changes: [{ uri: pathToFileURL(directory).href, type: CREATED }] }));
			}
			return true;
		},
	};
}

/** The directory whose files the server is to check for a session: its repository, or the session's own directory outside one; null when that is the root of the filesystem or unknown. */
function repositoryOf({ workspaceFolders, rootUri }: InitializeParams): string | null {
	const uri = workspaceFolders?.[0]?.uri ?? rootUri;
	if (null === uri || undefined === uri || false === uri.startsWith('file:')) {
		return null;
	}
	const session = localPathOf(uri);
	if (null === session) {
		return null;
	}
	let found = session;
	for (let candidate = session; path.dirname(candidate) !== candidate; candidate = path.dirname(candidate)) {
		if (fs.existsSync(path.join(candidate, '.git'))) {
			found = candidate;
			break;
		}
	}
	return path.dirname(found) === found ? null : found;
}

/** The absolute path a file URI names on this machine, or null when it names none. */
function localPathOf(uri: string): string | null {
	try {
		return path.resolve(fileURLToPath(uri));
	} catch {
		return null;
	}
}

/** Whether the server reads files to handle a client's message: any request but shutdown, and a document opened or changed. */
function readsFiles(message: Message): boolean {
	if (isMethod(message, 'textDocument/didOpen') || isMethod(message, 'textDocument/didChange')) {
		return true;
	}
	return undefined !== message.id && undefined !== message.method && 'shutdown' !== message.method;
}

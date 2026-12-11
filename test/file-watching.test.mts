/**
 * Behavioural contract for file watching, where TypeScript's own server does not
 * watch files itself: a file the client never opened and that changed on disk
 * outside the session is current again at the client's next message. That holds from TypeScript 7.1 on, which is why the tests
 * against a real server skip older fixtures. The first tests pin what the
 * feature sends, and run everywhere.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileWatching } from '../scripts/file-watching.mts';
import type { Message } from '../scripts/protocol.mts';
import type { ProxyContext } from '../scripts/proxy.mts';
import { hoverText, startSession } from './helpers/lsp-session.mts';
import { engineEnv, fixtureVersion, isAtLeast, missingFixture, sourcePath, tempProject, writeSource } from './helpers/project.mts';

const unwatched = ('darwin' === process.platform || 'win32' === process.platform) && 'TypeScript watches files itself on this platform';
const tempDirs: string[] = [];
after(() => {
	for (const dir of tempDirs) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function pause(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

/** A repository (a directory with `.git`) holding `packages/app`, under the OS temp directory. */
function repository(): { repo: string; app: string } {
	const repo = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'typescript-native-lsp-watch-'))), 'repo');
	tempDirs.push(path.dirname(repo));
	const app = path.join(repo, 'packages', 'app');
	fs.mkdirSync(app, { recursive: true });
	fs.mkdirSync(path.join(repo, '.git'));
	return { repo, app };
}

/** What tells the server to check the files it has read below a directory. */
function check(directory: string): Message {
	return { jsonrpc: '2.0', method: 'workspace/didChangeWatchedFiles', params: { changes: [{ uri: pathToFileURL(directory).href, type: 1 }] } };
}

/** The feature with a stand-in for the proxy, after the client's `initialize` for a session in `directory`; `sent` is what it sent the server. */
function feature(directory: string): { client(message: Message): void; sent: Message[] } {
	const sent: Message[] = [];
	const ctx: ProxyContext = { log() {}, trace() {}, toServer: message => sent.push(message), toClient() {}, requestId: name => name, beforeRequest() {}, on() {}, emit() {} };
	const watching = fileWatching(ctx);
	const client = (message: Message): void => {
		assert.equal(watching.onClient?.(message), true, 'the client\'s message goes on unchanged');
	};
	client({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { processId: null, rootUri: pathToFileURL(directory).href, workspaceFolders: [{ uri: pathToFileURL(directory).href, name: 'session' }], capabilities: {} } });
	return { client, sent };
}

const initialized: Message = { jsonrpc: '2.0', method: 'initialized', params: {} };
const hover: Message = { jsonrpc: '2.0', id: 2, method: 'textDocument/hover', params: {} };

test('before a request, an open or a change, the server is told once to check the files of the session\'s repository', () => {
	const { repo, app } = repository();
	for (const message of [hover, { jsonrpc: '2.0', method: 'textDocument/didOpen', params: {} }, { jsonrpc: '2.0', method: 'textDocument/didChange', params: {} }] satisfies Message[]) {
		const { client, sent } = feature(app);
		client(initialized);
		client(message);
		assert.deepEqual(sent, [check(repo)], message.method);
	}
});

test('outside a repository the session\'s own directory is checked, and the root of the filesystem never', () => {
	const { app } = repository();
	fs.rmSync(path.join(app, '..', '..', '.git'), { recursive: true });
	const inTemp = feature(app);
	inTemp.client(initialized);
	inTemp.client(hover);
	assert.deepEqual(inTemp.sent, [check(app)]);

	const atRoot = feature(path.parse(app).root);
	atRoot.client(initialized);
	atRoot.client(hover);
	assert.deepEqual(atRoot.sent, [], 'servers before TypeScript 7.1 exit when told the root was created');
});

test('a worktree, whose .git is a file, counts as a repository, and a session without workspace folders goes by its root', () => {
	const { repo, app } = repository();
	fs.rmSync(path.join(repo, '.git'), { recursive: true });
	fs.writeFileSync(path.join(repo, '.git'), 'gitdir: /elsewhere/.git/worktrees/repo\n');
	const sent: Message[] = [];
	const watching = fileWatching({ log() {}, trace() {}, toServer: message => sent.push(message), toClient() {}, requestId: name => name, beforeRequest() {}, on() {}, emit() {} });
	watching.onClient?.({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { processId: null, rootUri: pathToFileURL(app).href, capabilities: {} } });
	watching.onClient?.(initialized);
	watching.onClient?.(hover);
	assert.deepEqual(sent, [check(repo)]);
});

test('a session whose directory is no local path gets no checks, and its messages still go on', () => {
	// A host in a file URI names a network share on Windows, which is a path there.
	const remote = 'win32' === process.platform ? [] : ['file://host/share/project'];
	for (const rootUri of ['untitled:session', ...remote, 'file:///a%2Fb', null]) {
		const sent: Message[] = [];
		const watching = fileWatching({ log() {}, trace() {}, toServer: message => sent.push(message), toClient() {}, requestId: name => name, beforeRequest() {}, on() {}, emit() {} });
		assert.equal(watching.onClient?.({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { processId: null, rootUri, capabilities: {} } }), true, String(rootUri));
		watching.onClient?.(initialized);
		assert.equal(watching.onClient?.(hover), true);
		assert.deepEqual(sent, [], String(rootUri));
	}
});

test('nothing is sent before the server is initialized, for a shutdown, or for messages that do not read files', () => {
	const { client, sent } = feature(repository().app);
	client(hover);
	client(initialized);
	for (const message of [{ jsonrpc: '2.0', id: 3, method: 'shutdown' }, { jsonrpc: '2.0', method: 'exit' }, { jsonrpc: '2.0', method: 'textDocument/didClose', params: {} }, { jsonrpc: '2.0', method: 'textDocument/didSave', params: {} }, { jsonrpc: '2.0', id: 9, result: null }] satisfies Message[]) {
		client(message);
	}
	assert.deepEqual(sent, []);
});

test('a burst of messages asks the server to check once, and a message a moment later asks again', async () => {
	const { client, sent } = feature(repository().app);
	client(initialized);
	client(hover);
	client(hover);
	await pause(50);
	client(hover);
	assert.equal(sent.length, 1);
	await pause(300);
	client(hover);
	assert.equal(sent.length, 2);
});

for (const engine of ['ts7', 'tsrs']) {
	const skip = unwatched || missingFixture(engine) || (false === isAtLeast(fixtureVersion(engine), 7, 1) && `the server checks its files on request from TypeScript 7.1 on; the ${engine} fixture has ${fixtureVersion(engine)}`);
	const tsdk = (root: string): NodeJS.ProcessEnv => ('tsrs' === engine ? { TYPESCRIPT_NATIVE_LSP_TSDK: path.join(root, 'node_modules', 'tsrs') } : engineEnv(engine));

	test(`${engine}: a file the client never opened is current again after it changed on disk`, { skip }, async () => {
		const root = tempProject(engine, { 'lib.ts': 'export const v = 1;\n', 'use.ts': 'import { v } from "./lib.js";\nexport const w = v;\n' });
		const use = sourcePath(root, 'use.ts');
		const session = startSession(root, { env: tsdk(root) });
		try {
			await session.initialize();
			session.openFile(use);
			assert.match(await hoverText(session, use, 1, 13), /w: 1\b/);
			writeSource(root, 'lib.ts', 'export const v = "one";\n');
			await pause(400);
			assert.match(await hoverText(session, use, 1, 13), /w: "one"/);
			fs.rmSync(sourcePath(root, 'lib.ts'));
			await pause(400);
			assert.match(await hoverText(session, use, 1, 13), /w: any/, 'the import no longer resolves');
		} finally {
			await session.close();
		}
	});

	test(`${engine}: with the file_watching option off, the changed file stays as the server first read it`, { skip }, async () => {
		const root = tempProject(engine, { 'lib.ts': 'export const v = 1;\n', 'use.ts': 'import { v } from "./lib.js";\nexport const w = v;\n' });
		const use = sourcePath(root, 'use.ts');
		const session = startSession(root, { env: { ...tsdk(root), TYPESCRIPT_NATIVE_LSP_FILE_WATCHING: 'false' } });
		try {
			await session.initialize();
			session.openFile(use);
			assert.match(await hoverText(session, use, 1, 13), /w: 1\b/);
			writeSource(root, 'lib.ts', 'export const v = "one";\n');
			await pause(400);
			assert.match(await hoverText(session, use, 1, 13), /w: 1\b/);
		} finally {
			await session.close();
		}
	});

	test(`${engine}: a session started in a package directory sees a change in the package next to it`, { skip }, async () => {
		const root = tempProject(engine, { 'packages/shared/lib.ts': 'export const v = 1;\n', 'packages/app/use.ts': 'import { v } from "../shared/lib.js";\nexport const w = v;\n' });
		fs.mkdirSync(path.join(root, '.git'));
		const app = path.join(root, 'src', 'packages', 'app');
		const use = path.join(app, 'use.ts');
		const session = startSession(app, { env: tsdk(root) });
		try {
			await session.initialize();
			session.openFile(use);
			assert.match(await hoverText(session, use, 1, 13), /w: 1\b/);
			writeSource(root, 'packages/shared/lib.ts', 'export const v = "one";\n');
			await pause(400);
			assert.match(await hoverText(session, use, 1, 13), /w: "one"/);
		} finally {
			await session.close();
		}
	});
}

test('on a TypeScript older than 7.1 file watching stays off, with a line in the log saying so', { skip: unwatched || missingFixture('ts7') || (isAtLeast(fixtureVersion('ts7'), 7, 1) && 'the ts7 fixture is on 7.1 or newer') }, async () => {
	const root = tempProject('ts7', { 'a.ts': 'export const a = 1;\n' });
	const file = sourcePath(root, 'a.ts');
	const session = startSession(root);
	try {
		await session.initialize();
		session.openFile(file);
		assert.match(await hoverText(session, file, 0, 13), /a: 1\b/);
		assert.match(session.stderr, /file watching needs TypeScript 7\.1 or newer, not 7\.0\./);
		assert.doesNotMatch(session.stderr, /file watching on/);
	} finally {
		await session.close();
	}
});

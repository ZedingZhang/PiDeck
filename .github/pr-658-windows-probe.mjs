import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve, toNamespacedPath } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

const mode = process.argv[2];
assert.ok(["reviewed", "fixed"].includes(mode));
const koffi = createRequire(resolve("package.json"))("koffi");
const kernel = koffi.load("kernel32.dll");
const attributes = kernel.func("uint32 __stdcall GetFileAttributesW(str16 path)");
const open = kernel.func("intptr_t __stdcall CreateFileW(str16 path, uint32 access, uint32 share, void *security, uint32 disposition, uint32 flags, intptr_t templateFile)");
const close = kernel.func("int __stdcall CloseHandle(intptr_t handle)");
function isDirectoryLink(link) {
	const flags = attributes(toNamespacedPath(link));
	assert.notEqual(flags, 0xffffffff, link);
	assert.ok(flags & 0x400, "expected a real reparse point");
	return Boolean(flags & 0x10);
}
function move(source, destination) {
	return new Promise((accept, reject) => {
		const worker = new Worker(pathToFileURL(resolve("src/main/files/moveLocalEntries.worker.ts")), { workerData: [{ source, destination }] });
		worker.once("error", reject);
		worker.once("message", (failure) => failure ? reject(Object.assign(new Error(failure.message), { code: failure.code })) : accept());
		worker.once("exit", (code) => reject(new Error("Worker exited without reporting a result: " + code)));
	});
}
const cTemp = join(process.env.LOCALAPPDATA, "Temp");
const from = await fs.mkdtemp(join(cTemp, "pideck-pr658-"));
const to = await fs.mkdtemp(join(process.env.RUNNER_TEMP, "pideck-pr658-"));
try {
	const [fromVolume, toVolume] = await Promise.all([fs.stat(from), fs.stat(to)]);
	console.log("Source and destination", from, to, "volume IDs", fromVolume.dev, toVolume.dev);
	assert.notEqual(fromVolume.dev, toVolume.dev, "two physical volumes are required");
	for (const folder of [join(from, "pkg"), join(from, "shared"), join(to, "shared")]) await fs.mkdir(folder);
	await fs.writeFile(join(from, "shared", "note"), "source-side");
	await fs.writeFile(join(to, "shared", "note"), "destination-side");
	const target = join("..", "shared");
	await fs.symlink(target, join(from, "pkg", "link"), "dir");
	assert.equal(isDirectoryLink(join(from, "pkg", "link")), true);
	await move(join(from, "pkg"), join(to, "pkg"));
	const link = join(to, "pkg", "link");
	const directory = isDirectoryLink(link);
	console.log(mode, "final link text", await fs.readlink(link), "FILE_ATTRIBUTE_DIRECTORY", directory);
	assert.equal(await fs.readlink(link), target);
	assert.equal(directory, mode === "fixed");
	await assert.rejects(fs.lstat(join(from, "pkg")), { code: "ENOENT" });
	if (mode === "fixed") {
		assert.deepEqual(await fs.readdir(link), ["note"]);
		assert.equal(await fs.readFile(join(link, "note"), "utf8"), "destination-side");
		const next = join(from, "next");
		await fs.mkdir(next);
		await fs.symlink(target, join(next, "link"), "dir");
		const locked = join(next, "locked");
		await fs.writeFile(locked, "original");
		const handle = open(toNamespacedPath(locked), 0x80000000, 0, null, 3, 0x80, 0);
		assert.notEqual(Number(handle), -1);
		try {
			await assert.rejects(move(next, join(to, "next")), (error) => {
				console.log("Real move failure with exclusively locked source file:", error.message);
				return /EBUSY|EACCES|EPERM|busy|denied/i.test(error.code + " " + error.message);
			});
		} finally {
			close(handle);
		}
		assert.equal(await fs.readFile(locked, "utf8"), "original");
		assert.equal(isDirectoryLink(join(next, "link")), true);
		assert.equal(await fs.readFile(join(next, "link", "note"), "utf8"), "source-side");
		assert.deepEqual((await fs.readdir(to)).sort(), ["pkg", "shared"]);
		console.log("Destination link is usable. Failed move retained source contents and link, and left no staging or final entry.");
	}
} finally {
	await fs.rm(from, { recursive: true, force: true });
	await fs.rm(to, { recursive: true, force: true });
}

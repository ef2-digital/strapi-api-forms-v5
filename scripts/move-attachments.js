/**
 * Moves the form attachments that were stored before `files.privateBucket` was set out of the
 * public bucket. Each step is a separate run, and the default is a dry run:
 *
 *   dry-run           count the attachments, change nothing
 *   copy              copy each original (and each image format of it) into the private bucket
 *                     under a new random key, check every copy byte for byte, and write a manifest
 *                     line per file
 *   update-db         point each file record at its copy (take a database dump first)
 *   delete-originals  delete each original from the public bucket, once its record points at a
 *                     copy that still matches; without versioning on the bucket this cannot be undone
 *
 * The CMS must run with `files.privateBucket` set, because the upload provider routes the copies
 * and signs them. The output carries counts and record ids only: file names and URLs are personal
 * data and stay in the manifest, which stays on the server (mode 600) and is removed afterwards.
 *
 * Usage, from the directory of the CMS (where its package.json is), after a build:
 *   node node_modules/@ef2/strapi-api-forms/scripts/move-attachments.js --manifest ~/api-forms-move.jsonl [--step copy] [--ecosystem ~/ecosystem.config.js]
 *
 * --ecosystem loads the env of a pm2 ecosystem file without printing it; leave it out when the CMS
 * reads its env from .env.
 */
const { createHash, randomBytes } = require('node:crypto');

const SUBMISSION_UID = 'plugin::api-forms.submission';
const FILE_UID = 'plugin::upload.file';
const PRIVATE_PATH = 'api-forms';
const STEPS = ['dry-run', 'copy', 'update-db', 'delete-originals'];

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const inBucket = (url, bucket) => {
	try {
		const { host, pathname } = new URL(url);
		return host.startsWith(`${bucket}.`) || pathname.startsWith(`/${bucket}/`);
	} catch {
		return false;
	}
};

const download = async (fetch, url) => {
	const response = await fetch(url);
	if (!response.ok) {
		throw new Error(`download failed with status ${response.status}`);
	}
	return Buffer.from(await response.arrayBuffer());
};

/** The attachment records, once each. */
const collect = async (strapi) => {
	const submissions = await strapi.db.query(SUBMISSION_UID).findMany({ populate: { files: true } });
	const files = new Map();
	for (const submission of submissions) {
		for (const file of submission.files ?? []) {
			if (file && !files.has(file.id)) {
				files.set(file.id, file);
			}
		}
	}
	return [...files.values()];
};

const countBy = (items, key) =>
	Object.entries(items.reduce((counts, item) => ({ ...counts, [key(item)]: (counts[key(item)] ?? 0) + 1 }), {}))
		.map(([name, count]) => `${name} ${count}`)
		.join(', ');

/** The original and each image format, as the objects the provider stores. */
const objectsOf = (file) => [
	{ name: null, hash: file.hash, ext: file.ext, url: file.url },
	...Object.entries(file.formats ?? {}).map(([name, format]) => ({ name, hash: format.hash, ext: format.ext, url: format.url })),
];

/** The object key in a URL, which the provider rebuilds from hash and ext. */
const keyOf = (url) => decodeURIComponent(new URL(url).pathname.slice(1));

/** Confirms that a copy in the private bucket opens only signed, with the original's bytes. */
const checkCopy = async ({ strapi, fetch }, { url, hash, ext }, expected) => {
	const provider = strapi.plugin('upload').provider;
	const anonymous = await fetch(url, { method: 'HEAD' });
	if (anonymous.status !== 403) {
		throw new Error(`copy answers ${anonymous.status} without a signature, expected 403`);
	}
	const { url: signed } = await provider.getSignedUrl({ url, hash, ext });
	const copy = await download(fetch, signed);
	if (copy.length !== expected.size || sha256(copy) !== expected.sha256) {
		throw new Error('copy does not match the original');
	}
};

const run = async ({ strapi, fetch, manifest, step = 'dry-run', log = console.log }) => {
	if (!STEPS.includes(step)) {
		throw new Error(`unknown step, use one of: ${STEPS.join(', ')}`);
	}
	const bucket = strapi.plugin('api-forms').config('files')?.privateBucket;
	if (!bucket) {
		throw new Error('files.privateBucket is not set for api-forms');
	}
	const provider = strapi.plugin('upload').provider;
	if (!(await provider.isPrivate?.())) {
		throw new Error('the upload provider does not route to the private bucket; check the upload provider and files.privateBucket');
	}
	const files = await collect(strapi);
	const pending = files.filter((file) => !inBucket(file.url, bucket));
	const objects = pending.reduce((total, file) => total + objectsOf(file).length, 0);
	log(`attachments: ${files.length} (${countBy(files, (file) => file.ext)})`);
	log(`still in the public bucket: ${pending.length} (${objects} objects with image formats), already private: ${files.length - pending.length}`);

	if (step === 'dry-run') {
		return;
	}

	const entries = manifest.read();
	const done = new Set(entries.map((entry) => entry.id));

	if (step === 'copy') {
		let copied = 0;
		for (const file of pending.filter((file) => !done.has(file.id))) {
			const newHash = `form_${randomBytes(12).toString('hex')}`;
			const copies = [];
			for (const object of objectsOf(file)) {
				const original = await download(fetch, object.url);
				const target = {
					name: file.name,
					hash: object.name ? `${object.name}_${newHash}` : newHash,
					ext: object.ext,
					mime: file.mime,
					size: file.size,
					buffer: original,
					path: PRIVATE_PATH,
				};
				await provider.upload(target);
				if (!inBucket(target.url, bucket)) {
					throw new Error(`record ${file.id}: the copy did not land in the private bucket`);
				}
				const expected = { size: original.length, sha256: sha256(original) };
				await checkCopy({ strapi, fetch }, target, expected);
				copies.push({ format: object.name, oldHash: object.hash, oldUrl: object.url, newHash: target.hash, newUrl: target.url, ext: object.ext, ...expected });
			}
			const [main, ...formats] = copies;
			manifest.append({ id: file.id, ...main, formats });
			copied += 1;
		}
		log(`copied and checked: ${copied}, in the manifest now: ${done.size + copied}`);
		return;
	}

	const records = strapi.db.query(FILE_UID);

	if (step === 'update-db') {
		let updated = 0;
		for (const entry of entries) {
			const record = await records.findOne({ where: { id: entry.id } });
			if (record?.url === entry.newUrl) {
				continue;
			}
			if (record?.url !== entry.oldUrl) {
				throw new Error(`record ${entry.id} no longer points at the original; stopping`);
			}
			const formats = record.formats ? { ...record.formats } : record.formats;
			for (const copy of entry.formats) {
				if (formats?.[copy.format]?.url !== copy.oldUrl) {
					throw new Error(`record ${entry.id}: format ${copy.format} no longer points at the original; stopping`);
				}
				formats[copy.format] = { ...formats[copy.format], hash: copy.newHash, url: copy.newUrl };
			}
			await records.update({ where: { id: entry.id }, data: { hash: entry.newHash, url: entry.newUrl, formats } });
			updated += 1;
		}
		log(`records updated: ${updated} of ${entries.length}`);
		return;
	}

	// delete-originals
	let deleted = 0;
	for (const entry of entries) {
		const record = await records.findOne({ where: { id: entry.id } });
		if (record?.url !== entry.newUrl) {
			throw new Error(`record ${entry.id} does not point at its copy yet; run update-db first`);
		}
		for (const copy of [entry, ...entry.formats]) {
			await checkCopy({ strapi, fetch }, { url: copy.newUrl, hash: copy.newHash, ext: copy.ext }, copy);
			const original = await fetch(copy.oldUrl, { method: 'HEAD' });
			if (original.status === 404) {
				continue;
			}
			// The provider deletes the key it builds from hash and ext; it must be the key in the URL.
			if (keyOf(copy.oldUrl) !== `${copy.oldHash}${copy.ext}`) {
				throw new Error(`record ${entry.id}: the original's key does not match its hash; stopping`);
			}
			await provider.delete({ hash: copy.oldHash, ext: copy.ext, url: copy.oldUrl });
			const after = await fetch(copy.oldUrl, { method: 'HEAD' });
			if (after.status === 200) {
				throw new Error(`record ${entry.id}: the original still answers 200 after the delete`);
			}
		}
		deleted += 1;
	}
	log(`originals deleted: ${deleted} of ${entries.length}`);
};

exports.run = run;

const argument = (name) => {
	const index = process.argv.indexOf(`--${name}`);
	return index === -1 ? undefined : process.argv[index + 1];
};

if (require.main === module) {
	(async () => {
		const fs = require('node:fs');
		const path = require('node:path');
		const { createRequire } = require('node:module');
		const ecosystem = argument('ecosystem');
		const manifestPath = argument('manifest');
		if (!manifestPath) {
			throw new Error('pass --manifest <file> (and --ecosystem <ecosystem.config.js> when the env lives there)');
		}
		if (ecosystem) {
			// The CMS's database and bucket settings, without printing them.
			Object.assign(process.env, require(path.resolve(ecosystem)).apps[0].env);
		}
		const manifest = {
			read: () =>
				fs.existsSync(manifestPath)
					? fs
							.readFileSync(manifestPath, 'utf8')
							.split('\n')
							.filter(Boolean)
							.map((line) => JSON.parse(line))
					: [],
			append: (entry) => fs.appendFileSync(manifestPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 }),
		};
		// Strapi comes from the CMS this runs in, not from this package.
		const projectRequire = createRequire(path.join(process.cwd(), 'package.json'));
		const { createStrapi } = projectRequire('@strapi/strapi');
		const strapi = await createStrapi({ distDir: './dist' }).load();
		try {
			await run({ strapi, fetch, manifest, step: argument('step') });
		} finally {
			await strapi.destroy();
		}
	})().catch((error) => {
		console.error(error.message);
		process.exit(1);
	});
}

import { beforeEach, describe, expect, it } from 'vitest';
// @ts-ignore - plain CommonJS script, shipped as is
import script from '../scripts/move-attachments.js';
import { usePrivateAttachments } from '../server/src/private-attachments';

const { run } = script as { run: (args: any) => Promise<void> };

const PUBLIC = 'site-media';
const PRIVATE = 'site-forms';
const urlOf = (bucket: string, key: string) => `https://${bucket}.s3.eu-central-1.amazonaws.com/${key}`;

/** Objects per bucket; the private bucket only opens with a signature, like Block Public Access. */
let objects: Map<string, Buffer>;
let records: Map<number, any>;
let manifestEntries: any[];
let lines: string[];
let strapi: any;

const fetchStub = async (url: string, init?: { method?: string }) => {
	const parsed = new URL(url);
	const key = `${parsed.host.split('.')[0]}/${decodeURIComponent(parsed.pathname.slice(1))}`;
	if (parsed.host.startsWith(`${PRIVATE}.`) && !parsed.search.includes('signed')) {
		return new Response(null, { status: 403 });
	}
	const body = objects.get(key);
	if (!body) {
		return new Response(null, { status: 404 });
	}
	return new Response(init?.method === 'HEAD' ? null : body, { status: 200 });
};

const fakeS3 = (bucket: string) => ({
	async upload(file: any) {
		const key = `${file.path ? `${file.path}/` : ''}${file.hash}${file.ext}`;
		objects.set(`${bucket}/${key}`, file.buffer);
		file.url = urlOf(bucket, key);
	},
	async uploadStream(file: any) {
		return this.upload(file);
	},
	async delete(file: any) {
		objects.delete(`${bucket}/${file.path ? `${file.path}/` : ''}${file.hash}${file.ext}`);
	},
	async getSignedUrl(file: any) {
		return { url: `${urlOf(bucket, `${file.hash}${file.ext}`)}?signed` };
	},
});

beforeEach(() => {
	lines = [];
	manifestEntries = [];
	objects = new Map([
		[`${PUBLIC}/cv_aaa.pdf`, Buffer.from('cv')],
		[`${PUBLIC}/scan_bbb.jpg`, Buffer.from('scan')],
		[`${PUBLIC}/thumbnail_scan_bbb.jpg`, Buffer.from('thumb')],
		[`${PUBLIC}/logo_ccc.png`, Buffer.from('logo')],
	]);
	records = new Map([
		[1, { id: 1, name: 'cv.pdf', hash: 'cv_aaa', ext: '.pdf', url: urlOf(PUBLIC, 'cv_aaa.pdf'), formats: null }],
		[
			2,
			{
				id: 2,
				name: 'scan.jpg',
				hash: 'scan_bbb',
				ext: '.jpg',
				url: urlOf(PUBLIC, 'scan_bbb.jpg'),
				formats: { thumbnail: { hash: 'thumbnail_scan_bbb', ext: '.jpg', url: urlOf(PUBLIC, 'thumbnail_scan_bbb.jpg') } },
			},
		],
	]);
	const provider: any = { ...fakeS3(PUBLIC), isPrivate: () => false, extend: (obj: object) => Object.assign(provider, obj) };
	strapi = {
		config: { get: () => ({ provider: 'aws-s3', providerOptions: { s3Options: {} } }) },
		plugin: (name: string) =>
			name === 'upload'
				? { provider, service: () => ({ findOne: async () => null, replace: async () => null }) }
				: { config: () => ({ privateBucket: PRIVATE }) },
		db: {
			query: (uid: string) =>
				uid === 'plugin::api-forms.submission'
					? {
							findMany: async () => [
								{ id: 10, files: [records.get(1), records.get(2)] },
								{ id: 11, files: [records.get(1)] },
								{ id: 12, files: null },
							],
						}
					: {
							findOne: async ({ where }: any) => ({ ...records.get(where.id) }),
							update: async ({ where, data }: any) => records.set(where.id, { ...records.get(where.id), ...data }),
						},
		},
		log: { error: () => {}, info: () => {} },
	};
	usePrivateAttachments(strapi, PRIVATE, () => fakeS3(PRIVATE) as any);
});

const step = (name?: string) =>
	run({
		strapi,
		fetch: fetchStub,
		step: name,
		log: (line: string) => lines.push(line),
		manifest: { read: () => manifestEntries, append: (entry: any) => manifestEntries.push(entry) },
	});

describe('moving stored attachments to the private bucket', () => {
	it('counts without changing anything, and prints no names', async () => {
		await step();

		expect(lines.join('\n')).toContain('attachments: 2');
		expect(lines.join('\n')).toContain('still in the public bucket: 2 (3 objects');
		expect(lines.join('\n')).not.toMatch(/cv|scan/);
		expect(objects.size).toBe(4);
		expect(manifestEntries).toHaveLength(0);
	});

	it('moves every attachment and its image formats, step by step', async () => {
		await step('copy');
		expect(manifestEntries).toHaveLength(2);
		expect([...objects.keys()].filter((key) => key.startsWith(`${PRIVATE}/`))).toHaveLength(3);

		await step('copy');
		expect(manifestEntries).toHaveLength(2);

		await step('update-db');
		const scan = records.get(2);
		expect(scan.url.startsWith(urlOf(PRIVATE, 'form_'))).toBe(true);
		expect(scan.formats.thumbnail.url.startsWith(urlOf(PRIVATE, 'thumbnail_form_'))).toBe(true);

		await step('delete-originals');
		expect([...objects.keys()].sort()).toEqual(
			[`${PUBLIC}/logo_ccc.png`, ...[...objects.keys()].filter((key) => key.startsWith(`${PRIVATE}/`))].sort()
		);
		expect(objects.has(`${PUBLIC}/thumbnail_scan_bbb.jpg`)).toBe(false);

		lines = [];
		await step();
		expect(lines.join('\n')).toContain('still in the public bucket: 0');
	});

	it('refuses to delete originals before the records point at the copies', async () => {
		await step('copy');

		await expect(step('delete-originals')).rejects.toThrow('run update-db first');
		expect(objects.has(`${PUBLIC}/cv_aaa.pdf`)).toBe(true);
	});

	it('refuses to run when the provider does not route to the private bucket', async () => {
		usePrivateAttachments(strapi, PRIVATE, () => fakeS3(PRIVATE) as any);
		strapi.plugin('upload').provider.isPrivate = () => false;

		await expect(step()).rejects.toThrow('does not route');
	});
});

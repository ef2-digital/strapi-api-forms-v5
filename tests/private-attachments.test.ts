import { beforeEach, describe, expect, it } from 'vitest';
import { PRIVATE_PATH, usePrivateAttachments, usesPrivateBucket, type PrivateInstance } from '../server/src/private-attachments';

const PUBLIC_BUCKET = 'site-media';
const PRIVATE_BUCKET = 'site-forms';
const publicUrl = (key: string) => `https://${PUBLIC_BUCKET}.s3.eu-central-1.amazonaws.com/${key}`;
const privateUrl = (key: string) => `https://${PRIVATE_BUCKET}.s3.eu-central-1.amazonaws.com/${key}`;

let calls: string[];
let privateOptions: any;
let provider: any;
let uploadService: any;
let errors: string[];
let strapi: any;

/** A stand-in for the aws-s3 provider: the key is path/hash+ext, the way aws-s3 builds it. */
const fakeS3 = (bucket: string, label: string) => ({
	async upload(file: any) {
		calls.push(`${label}.upload`);
		file.url = (bucket === PRIVATE_BUCKET ? privateUrl : publicUrl)(`${file.path ? `${file.path}/` : ''}${file.hash}${file.ext}`);
	},
	async uploadStream(file: any) {
		calls.push(`${label}.uploadStream`);
		file.url = (bucket === PRIVATE_BUCKET ? privateUrl : publicUrl)(`${file.path ? `${file.path}/` : ''}${file.hash}${file.ext}`);
	},
	async delete(file: any) {
		calls.push(`${label}.delete:${file.path ? `${file.path}/` : ''}${file.hash}${file.ext}`);
	},
	async getSignedUrl(file: any) {
		return { url: `${privateUrl(`${file.path ? `${file.path}/` : ''}${file.hash}${file.ext}`)}?signed` };
	},
});

const createPrivate = (options: any): PrivateInstance => {
	privateOptions = options;
	return fakeS3(PRIVATE_BUCKET, 'private') as unknown as PrivateInstance;
};

beforeEach(() => {
	calls = [];
	errors = [];
	privateOptions = undefined;
	provider = {
		...fakeS3(PUBLIC_BUCKET, 'public'),
		isPrivate: () => false,
		extend(obj: object) {
			Object.assign(this, obj);
		},
	};
	uploadService = {
		findOne: async (id: number) => ({ 1: { url: publicUrl('logo_abc.png') }, 2: { url: privateUrl('cv_def.pdf') } })[id] ?? null,
		replace: async (id: number) => {
			calls.push(`replace:${id}`);
			return { id };
		},
	};
	strapi = {
		config: {
			get: () => ({
				provider: 'aws-s3',
				providerOptions: { s3Options: { region: 'eu-central-1', params: { Bucket: PUBLIC_BUCKET, ACL: 'public-read' } } },
				actionOptions: {},
			}),
		},
		plugin: () => ({ provider, service: () => uploadService }),
		log: { error: (line: string) => errors.push(line), info: () => {} },
	};
});

describe('without a private bucket', () => {
	it('leaves the provider alone', () => {
		const before = provider.upload;

		expect(usePrivateAttachments(strapi, undefined, createPrivate)).toBe(false);
		expect(provider.upload).toBe(before);
		expect(usesPrivateBucket()).toBe(false);
	});

	it('refuses another provider than aws-s3 and says so', () => {
		strapi.config.get = () => ({ provider: 'local' });

		expect(usePrivateAttachments(strapi, PRIVATE_BUCKET, createPrivate)).toBe(false);
		expect(usesPrivateBucket()).toBe(false);
		expect(errors.join('\n')).toContain('not aws-s3');
	});
});

describe('with a private bucket', () => {
	beforeEach(() => {
		expect(usePrivateAttachments(strapi, PRIVATE_BUCKET, createPrivate)).toBe(true);
	});

	it('creates the private instance on that bucket without a public ACL', () => {
		expect(privateOptions.s3Options.params).toEqual({ Bucket: PRIVATE_BUCKET, ACL: 'bucket-owner-full-control' });
		expect(privateOptions.s3Options.region).toBe('eu-central-1');
		expect(usesPrivateBucket()).toBe(true);
	});

	it('puts the private bucket over the old root-level config, keeping its credentials', () => {
		const legacy = { accessKeyId: 'key', secretAccessKey: 'secret', region: 'eu-central-1' };
		strapi.config.get = () => ({
			provider: 'aws-s3',
			providerOptions: { ...legacy, params: { Bucket: PUBLIC_BUCKET, signedUrlExpires: 60 } },
		});

		usePrivateAttachments(strapi, PRIVATE_BUCKET, createPrivate);

		// The provider lets root-level keys win over s3Options, so none may be left there.
		expect(privateOptions).toEqual({
			s3Options: { ...legacy, params: { Bucket: PRIVATE_BUCKET, ACL: 'bucket-owner-full-control', signedUrlExpires: 60 } },
		});
	});

	it('leaves the CDN address of the site media out of the private instance', () => {
		strapi.config.get = () => ({
			provider: 'aws-s3',
			providerOptions: { baseUrl: 'https://cdn.example.test', rootPath: 'cms', s3Options: { params: { Bucket: PUBLIC_BUCKET } } },
		});

		usePrivateAttachments(strapi, PRIVATE_BUCKET, createPrivate);

		expect(privateOptions).not.toHaveProperty('baseUrl');
		expect(privateOptions.rootPath).toBe('cms');
	});

	it('sends an attachment to the private bucket under hash and ext, keeping the path on the file', async () => {
		const file = { hash: 'cv_def', ext: '.pdf', path: PRIVATE_PATH } as any;

		await provider.upload(file);

		expect(calls).toEqual(['private.upload']);
		expect(file.url).toBe(privateUrl('cv_def.pdf'));
		expect(file.path).toBe(PRIVATE_PATH);
	});

	it('sends a streamed attachment and its image formats to the private bucket', async () => {
		await provider.uploadStream({ hash: 'scan_aaa', ext: '.jpg', path: PRIVATE_PATH });
		await provider.uploadStream({ hash: 'thumbnail_scan_aaa', ext: '.jpg', path: PRIVATE_PATH });

		expect(calls).toEqual(['private.uploadStream', 'private.uploadStream']);
	});

	it.each(['upload', 'uploadStream'])('does not let an attachment be cached like site media, through %s', async (method) => {
		const actionOptions = { [method]: { CacheControl: 'max-age=31536000', ContentDisposition: 'attachment' } };
		const received: unknown[] = [];
		const config = strapi.config.get();
		strapi.config.get = () => ({ ...config, actionOptions });
		usePrivateAttachments(strapi, PRIVATE_BUCKET, () => ({
			...createPrivate({}),
			[method]: async (_file: unknown, options: unknown) => {
				received.push(options);
			},
		}));

		await provider[method]({ hash: 'cv_def', ext: '.pdf', path: PRIVATE_PATH });

		expect(received).toEqual([{ CacheControl: 'private, no-store', ContentDisposition: 'attachment' }]);
	});

	it('keeps site media in the public bucket', async () => {
		const file = { hash: 'logo_abc', ext: '.png' } as any;

		await provider.upload(file);

		expect(calls).toEqual(['public.upload']);
		expect(file.url).toBe(publicUrl('logo_abc.png'));
	});

	it('reports itself private, so Strapi signs media in responses', () => {
		expect(provider.isPrivate()).toBe(true);
	});

	it('signs a stored attachment, read back without a path', async () => {
		const { url } = await provider.getSignedUrl({ hash: 'cv_def', ext: '.pdf', url: privateUrl('cv_def.pdf') });

		expect(url).toBe(`${privateUrl('cv_def.pdf')}?signed`);
	});

	it('returns the URL of site media unchanged', async () => {
		const { url } = await provider.getSignedUrl({ hash: 'logo_abc', ext: '.png', url: publicUrl('logo_abc.png') });

		expect(url).toBe(publicUrl('logo_abc.png'));
	});

	it('deletes each file from the bucket in its URL', async () => {
		await provider.delete({ hash: 'cv_def', ext: '.pdf', url: privateUrl('cv_def.pdf'), path: PRIVATE_PATH });
		await provider.delete({ hash: 'logo_abc', ext: '.png', url: publicUrl('logo_abc.png') });

		expect(calls).toEqual(['private.delete:cv_def.pdf', 'public.delete:logo_abc.png']);
	});

	it('refuses to replace an attachment and still replaces site media', async () => {
		await expect(uploadService.replace(2, {})).rejects.toThrow('cannot be replaced');
		await expect(uploadService.replace(1, {})).resolves.toEqual({ id: 1 });
		expect(calls).toEqual(['replace:1']);
	});
});

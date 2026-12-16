/**
 * Attachments sent with a form (a CV, an invoice, a photo of a document) carry personal data. With
 * `files.privateBucket` set they go to a bucket of their own that blocks public access, and are
 * only reachable through a signed URL. Site media stay in the public bucket under their existing
 * URLs.
 *
 * The upload plugin has one provider. This extends it: an upload whose `path` is PRIVATE_PATH goes
 * to a second aws-s3 instance on the private bucket, and signing and deleting follow the bucket in
 * the stored URL. The provider reports itself private, so Strapi signs media in document-service
 * responses (the admin, the API); for public files the URL comes back unchanged.
 *
 * It has to run in the register phase, before the upload plugin bootstraps, because that is where
 * the upload plugin decides whether to sign media URLs. Strapi registers its own plugins, upload
 * included, before installed ones, so the provider exists by the time this plugin registers.
 */
import { createRequire } from 'module';
import { join } from 'path';

export const PRIVATE_PATH = 'api-forms';

type UploadFile = {
	url?: string;
	path?: string | null;
	hash?: string;
	ext?: string;
	formats?: Record<string, UploadFile> | null;
};
type ProviderMethod = (file: UploadFile, options?: unknown) => Promise<unknown>;
export type PrivateInstance = {
	upload: ProviderMethod;
	uploadStream: ProviderMethod;
	delete: ProviderMethod;
	getSignedUrl: (file: UploadFile, customParams?: unknown) => Promise<{ url: string }>;
};
type UploadService = {
	findOne: (id: number | string) => Promise<UploadFile | null>;
	replace: (id: number | string, args: unknown, opts?: unknown) => Promise<unknown>;
};
type Provider = Record<string, unknown> & { extend: (obj: object) => void };
type UploadConfig = {
	provider?: string;
	providerOptions?: {
		baseUrl?: string;
		rootPath?: string;
		providerConfig?: unknown;
		s3Options?: { params?: Record<string, unknown> } & Record<string, unknown>;
	} & Record<string, unknown>;
	actionOptions?: Record<string, unknown>;
};

let active = false;

/** Whether uploads of this plugin go to the private bucket. */
export const usesPrivateBucket = (): boolean => active;

/**
 * The aws-s3 provider of the project. It is not a dependency of this plugin, so resolve it from
 * the project that already uses it for its media.
 */
const defaultPrivateInstance = (strapi: any, providerOptions: unknown): PrivateInstance => {
	const root = strapi.dirs?.app?.root ?? process.cwd();
	const projectRequire = createRequire(join(root, 'package.json'));
	const awsS3 = projectRequire('@strapi/provider-upload-aws-s3');

	return (awsS3.default ?? awsS3).init(providerOptions) as PrivateInstance;
};

export const isInBucket = (url: string | undefined, bucket: string): boolean => {
	if (!url) {
		return false;
	}
	try {
		const { host, pathname } = new URL(url);
		return host.startsWith(`${bucket}.`) || pathname.startsWith(`/${bucket}/`);
	} catch {
		return false;
	}
};

/**
 * Returns whether the private bucket is in use. Without a bucket name, or with another provider
 * than aws-s3, the provider is left as it is.
 */
export const usePrivateAttachments = (
	strapi: any,
	bucket: string | undefined,
	createPrivateInstance: (providerOptions: unknown) => PrivateInstance = (options) => defaultPrivateInstance(strapi, options)
): boolean => {
	active = false;
	const config = strapi.config.get('plugin::upload') as UploadConfig;
	if (!bucket) {
		return false;
	}
	if (config?.provider !== 'aws-s3') {
		strapi.log.error(`api-forms: files.privateBucket is set, but the upload provider is ${config?.provider ?? 'local'}, not aws-s3. Attachments stay with that provider.`);
		return false;
	}

	const provider = strapi.plugin('upload').provider as Provider | undefined;
	if (!provider) {
		strapi.log.error('api-forms: the upload provider is not registered yet, so attachments are not made private.');
		return false;
	}

	// baseUrl is the CDN of the site media: kept, it would end up in the URL of an attachment, which
	// then is neither signed nor deleted from the private bucket.
	const { baseUrl, rootPath, providerConfig, s3Options, ...rootOptions } = config.providerOptions ?? {};
	// S3 options at the root of providerOptions (the old notation) win over s3Options in the aws-s3
	// provider, including `params` with the public bucket. Merge them the same way before overriding.
	const merged = { ...s3Options, ...rootOptions } as NonNullable<typeof s3Options>;
	// Without an explicit ACL the aws-s3 provider writes public-read. The private bucket also blocks
	// public access, so a public ACL could never apply there anyway.
	const privateInstance = createPrivateInstance({
		...(rootPath !== undefined && { rootPath }),
		...(providerConfig !== undefined && { providerConfig }),
		s3Options: { ...merged, params: { ...merged.params, Bucket: bucket, ACL: 'bucket-owner-full-control' } },
	});

	const original = {
		upload: provider.upload as ProviderMethod,
		uploadStream: provider.uploadStream as ProviderMethod,
		delete: provider.delete as ProviderMethod,
	};
	const actionOptions = config.actionOptions ?? {};
	const isAttachmentUpload = (file: UploadFile) => file.path === PRIVATE_PATH;
	const isPrivateFile = (file: UploadFile) => isInBucket(file.url, bucket);

	// In the private bucket every key is hash + ext, without the path: plugin::upload.file does not
	// store `path`, so a record read back from the database has none. The file itself keeps its path,
	// because the upload plugin copies it into image formats after this call has started.
	const withoutPath = (file: UploadFile): UploadFile => ({ ...file, path: null });
	const toPrivate = (method: 'upload' | 'uploadStream') => async (file: UploadFile, options?: unknown) => {
		if (!isAttachmentUpload(file)) {
			return original[method](file, options);
		}
		const copy = withoutPath(file);
		// The actionOptions of the site media can carry a year of public caching; a signed attachment
		// must not stay in a browser or proxy cache.
		await privateInstance[method](copy, { ...((options ?? actionOptions[method]) as object), CacheControl: 'private, no-store' });
		file.url = copy.url;
	};

	provider.extend({
		upload: toPrivate('upload'),
		uploadStream: toPrivate('uploadStream'),
		delete: (file: UploadFile, options?: unknown) =>
			isPrivateFile(file) ? privateInstance.delete(withoutPath(file), options ?? actionOptions.delete) : original.delete(file, options),
		isPrivate: () => true,
		getSignedUrl: async (file: UploadFile, customParams?: unknown) =>
			isPrivateFile(file) ? privateInstance.getSignedUrl(withoutPath(file), customParams) : { url: file.url },
	});

	// A replace builds the new file without the path, so it would land in the public bucket under
	// the record of a private one. Attachments are not replaced; a new submission uploads anew.
	const uploadService = strapi.plugin('upload').service('upload') as UploadService;
	const replace = uploadService.replace.bind(uploadService);
	uploadService.replace = async (id, args, opts) => {
		const current = await uploadService.findOne(id);
		if (current && isPrivateFile(current)) {
			throw new Error('A form attachment cannot be replaced.');
		}
		return replace(id, args, opts);
	};

	active = true;
	return true;
};

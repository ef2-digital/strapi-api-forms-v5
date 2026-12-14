import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real factory pulls in all of Strapi; the controller only needs its own methods.
vi.mock('@strapi/strapi', () => ({ factories: { createCoreController: (_uid: string, build: unknown) => build } }));
import controllerFactory from '../server/src/controllers/submission';
import { usePrivateAttachments } from '../server/src/private-attachments';

let uploads: any[];

const provider = () => ({
	upload: async () => {},
	uploadStream: async () => {},
	delete: async () => {},
	extend(obj: object) {
		Object.assign(this, obj);
	},
});

beforeEach(() => {
	uploads = [];
	const uploadProvider = provider();
	(globalThis as any).strapi = {
		config: { get: () => ({ provider: 'aws-s3', providerOptions: { s3Options: {} } }) },
		plugin: (name: string) =>
			name === 'upload'
				? {
						provider: uploadProvider,
						service: () => ({
							findOne: async () => null,
							replace: async () => null,
							upload: async (args: any) => {
								uploads.push(args);
								return [{ id: 9 }];
							},
						}),
					}
				: { config: () => ({}) },
		documents: () => ({
			findOne: async () => ({ id: 1 }),
			create: async (args: any) => args,
		}),
		log: { error: () => {}, info: () => {} },
	};
});

afterEach(() => {
	usePrivateAttachments((globalThis as any).strapi, undefined);
	delete (globalThis as any).strapi;
});

const ctx = () => ({
	request: {
		body: { form: 'form-1', submission: { name: 'x' } },
		files: { cv: { originalFilename: 'cv.pdf', filepath: '/nonexistent', mimetype: 'application/pdf', size: 10 } },
	},
	badRequest: (message: string) => ({ badRequest: message }),
	internalServerError: (message: string) => ({ error: message }),
});

const post = async () => {
	const controller = (controllerFactory as any)({ strapi: (globalThis as any).strapi });
	return controller.post(ctx());
};

describe('the upload of a form attachment', () => {
	it('carries the private path when the private bucket is in use', async () => {
		usePrivateAttachments((globalThis as any).strapi, 'site-forms', () => provider() as any);

		await post();

		expect(uploads.map((args) => args.data)).toEqual([{ path: 'api-forms' }]);
	});

	it('carries no path otherwise, so the stored key stays as it was', async () => {
		await post();

		expect(uploads.map((args) => args.data)).toEqual([{}]);
	});
});

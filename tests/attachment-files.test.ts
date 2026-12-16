import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getFiles } from '../server/src/functions';

const STORED = 'https://site-forms.s3.eu-central-1.amazonaws.com/cv_def.pdf';

let errors: string[];
let uploadProvider: any;

beforeEach(() => {
	errors = [];
	uploadProvider = {
		isPrivate: () => true,
		getSignedUrl: async (file: any) => ({ url: `${file.url}?signature` }),
	};
	(globalThis as any).strapi = {
		plugin: () => ({ provider: uploadProvider }),
		config: { get: () => 'https://cms.example.test' },
		log: { error: (line: string) => errors.push(line), info: () => {} },
	};
});

afterEach(() => {
	delete (globalThis as any).strapi;
	vi.unstubAllGlobals();
});

const submission = { files: [{ id: 5, name: 'cv.pdf', url: STORED }] } as any;

describe('attachments read back for the notification mail', () => {
	it('fetches a private attachment through a signed URL for mailgun', async () => {
		const fetched: string[] = [];
		vi.stubGlobal('fetch', async (url: string) => {
			fetched.push(url);
			return new Response('pdf-bytes', { status: 200 });
		});

		const files = await getFiles(submission, 'mailgun');

		expect(fetched).toEqual([`${STORED}?signature`]);
		expect(files).toEqual([{ filename: 'cv.pdf', content: Buffer.from('pdf-bytes') }]);
	});

	it('hands nodemailer the signed URL', async () => {
		const files = await getFiles(submission, 'nodemailer');

		expect(files).toEqual([{ filename: 'cv.pdf', path: `${STORED}?signature` }]);
	});

	it('leaves the URL alone when the provider is public', async () => {
		uploadProvider.isPrivate = () => false;

		const files = await getFiles(submission, 'nodemailer');

		expect(files).toEqual([{ filename: 'cv.pdf', path: STORED }]);
	});

	it('attaches nothing, and logs the id only, when the bucket refuses the download', async () => {
		vi.stubGlobal('fetch', async () => new Response('<Error>AccessDenied</Error>', { status: 403 }));

		const files = await getFiles(submission, 'mailgun');

		expect(files).toEqual([]);
		expect(errors.join('\n')).toContain('attachment 5: status 403');
		expect(errors.join('\n')).not.toContain('cv');
	});
});

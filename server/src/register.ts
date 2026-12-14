import type { Core } from '@strapi/strapi';
import { usePrivateAttachments } from './private-attachments';

const register = ({ strapi }: { strapi: Core.Strapi }) => {
	const files = (strapi.plugin('api-forms').config('files') ?? {}) as { privateBucket?: string };

	if (usePrivateAttachments(strapi, files.privateBucket)) {
		strapi.log.info('api-forms: form attachments go to the private bucket.');
	}
};

export default register;

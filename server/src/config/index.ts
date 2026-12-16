export default {
  default: {
    files: {
      // Keep uploads in the media library. Turn this off when the attachment
      // only has to reach the notification email, so files that carry personal
      // data are not kept after sending.
      store: true,
      // Name of a bucket that blocks public access. When set, and the upload
      // provider is aws-s3, stored attachments go there and are only reachable
      // through a signed URL. Site media stay where they are.
      privateBucket: undefined,
      maxFiles: 3,
      maxFileSize: 10 * 1024 * 1024,
      allowedMimeTypes: [
        'application/pdf',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.oasis.opendocument.text',
        'application/rtf',
        'text/rtf',
        'image/jpeg',
        'image/png',
      ],
    },
  },
  validator() {},
};

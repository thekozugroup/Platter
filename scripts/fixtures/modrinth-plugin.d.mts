export const artifact: Buffer;
export const project: { id: string; slug: string; title: string; project_type: 'plugin' };
export const searchHit: object;
export const members: object[];
export const version: {
  id: string;
  version_number: string;
  files: [
    { filename: string; url: string; size: number; hashes: { sha1: string; sha512: string } },
  ];
};

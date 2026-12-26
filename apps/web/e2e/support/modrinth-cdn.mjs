// Test process only. The API still verifies the public project, release,
// hostname, size and digest. Serve this fictional project's bytes on loopback.
const request = globalThis.fetch;
const base = process.env.MODRINTH_BASE_URL;
if (process.env.DEFAULT_NODE_DRIVER !== 'mock' || !/^http:\/\/127\.0\.0\.1:\d+\/v2$/.test(base)) {
  throw new Error('The fixture CDN needs the local Modrinth test server.');
}

globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== 'https://cdn.modrinth.com') return request(input, init);
  if (!url.pathname.startsWith('/data/PltrPack/versions/'))
    throw new Error('Unexpected CDN request outside the test project.');
  return request(new URL(url.pathname, base), init);
};

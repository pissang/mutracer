export function githubMirror(url: URL) {
  if (url.origin !== 'https://raw.githubusercontent.com' || url.searchParams.has('token')) return;
  const match = url.pathname.match(/^\/([\w.-]+)\/([\w.-]+)\/([\w.-]+)\/(.+)$/);
  if (!match) return;
  const [, owner, repo, ref, path] = match;
  return `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${ref}/${path}${url.search}`;
}

export function retryThumbnail(image: HTMLImageElement) {
  const mirror = githubMirror(new URL(image.src, 'https://localhost/'));
  if (mirror) image.src = mirror;
}

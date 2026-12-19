// docker/metadata-action rules shared by the CLI and serverless images.
export function imageTags(ref) {
  const tags = ['type=sha'];
  if (ref.startsWith('refs/heads/') && ref !== 'refs/heads/latest') tags.push('type=ref,event=branch');
  const release = /^refs\/tags\/native-v((\d+\.\d+)\.\d+)(-[\w.-]+)?$/.exec(ref);
  if (release) {
    const [, version, minor, preview] = release;
    tags.push('type=raw,value=' + version + (preview ?? ''));
    if (!preview) tags.push('type=raw,value=' + minor, 'type=raw,value=latest');
  }
  return tags;
}

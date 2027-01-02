// Published wrappers declare the exact binaries they support. Check the resolved
// version too: an omitted optional dependency can expose an older hoisted copy.
export function resolveNativePackage(manifest, platform, arch, glibc, resolveManifest) {
  const target = `${platform}-${arch}`;
  const name = `${manifest.name}-${target}`;
  const version = manifest.optionalDependencies[name];
  const override = `Set MUTRACER_BIN to a compatible mutracer ${manifest.version} executable.`;
  if (!version || (platform === 'linux' && !glibc)) {
    const reason = version ? ' (glibc required)' : '';
    throw new Error(`No native package for ${target}${reason}. ${override}`);
  }
  const repair = `Run npm install ${name}@${version} with optional dependencies enabled. ${override}`;
  let installed;
  try {
    installed = resolveManifest(name);
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    throw new Error(`Missing native package. ${repair}`, {cause:error});
  }
  if (installed.version !== version) {
    throw new Error(`Found ${name}@${installed.version}. ${repair}`);
  }
  return installed.directory;
}

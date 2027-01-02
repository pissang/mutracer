//! Scene publication for the stdio worker.
use super::*;

impl Session {
    pub(super) fn set_scene(
        &mut self,
        id: u32,
        format: SceneFormat,
        bytes: u32,
        base_dir: Option<PathBuf>,
        skip_scene_hash: bool,
        payload: Vec<u8>,
        writer: &mut impl Write,
    ) -> Result<()> {
        if bytes == 0 || bytes as usize != payload.len() {
            return Err(invalid("/bytes", "Expected a scene payload"));
        }
        let scene = match format {
            SceneFormat::ShotJson => {
                let mut raw: Value =
                    serde_json::from_slice(&payload).map_err(|e| invalid("", e.to_string()))?;
                // Parse the original bytes too, so duplicate and unknown
                // fields are detected before replacing registered paths.
                shot::parse(&payload)?;
                if let Some(assets) = raw.get_mut("assets").and_then(Value::as_object_mut) {
                    for (name, item) in assets {
                        for field in ["gltf", "hdr", "image"] {
                            if let Some(value) = item.get_mut(field) {
                                if let Some(asset) =
                                    value.as_str().and_then(|v| v.strip_prefix("asset:"))
                                {
                                    let path = self.registered.get(asset).ok_or_else(|| {
                                        Error::asset(
                                            format!(
                                                "/assets/{}/{field}",
                                                crate::error::escape(name)
                                            ),
                                            format!("Unregistered asset {asset:?}"),
                                        )
                                    })?;
                                    *value = json!(path);
                                }
                            }
                        }
                    }
                }
                let edited = serde_json::to_vec(&raw).expect("serializable shot");
                let input =
                    Input::from_bytes(&edited, base_dir.as_deref().unwrap_or(Path::new(".")))?;
                Scene::Shot {
                    input: Box::new(input),
                    raw,
                }
            }
            SceneFormat::DescriptorDelta | SceneFormat::DescriptorV9 => {
                use mutracer_native::scene_api::descriptor_transport::ValidatedDescriptor;
                if base_dir.is_some() {
                    return Err(invalid(
                        "/format",
                        "Descriptor scenes do not accept baseDir",
                    ));
                }
                let base = match &self.scene {
                    Some(Scene::Descriptor(base)) => Some(base),
                    _ => None,
                };
                let descriptor = if matches!(format, SceneFormat::DescriptorDelta) {
                    ValidatedDescriptor::from_packet(base, payload)
                } else {
                    ValidatedDescriptor::from_shared(base, std::sync::Arc::new(payload))
                }
                .map_err(|e| invalid("/format", e.to_string()))?;
                if descriptor.len() > MAX_DESCRIPTOR
                    || !descriptor.starts_with(&SCENE_ABI.to_le_bytes())
                {
                    return Err(invalid("/format", "Expected descriptor v9"));
                }
                Scene::Descriptor(descriptor)
            }
        };
        let mut response = json!({"type":"ok","id":id});
        if !skip_scene_hash {
            response["sceneHash"] = json!(match &scene {
                Scene::Shot { input, .. } =>
                    crate::assets::digest(&serde_json::to_vec(&input.scene_identity()).unwrap()),
                Scene::Descriptor(bytes) => crate::assets::digest(bytes),
            });
        }
        if !matches!(
            (&self.scene, &scene),
            (Some(Scene::Descriptor(_)), Scene::Descriptor(_))
        ) {
            if self.temporal.is_some() {
                return Err(invalid(
                    "/type",
                    "Flush the temporal stream before replacing this scene",
                ));
            }
            // Avoid carrying a shot camera override into a descriptor.
            if !self
                .renderer
                .as_ref()
                .is_some_and(|(_, r)| r.oidn3.is_some())
            {
                self.renderer = None;
            }
        }
        self.scene = Some(scene);
        self.camera = None;
        reply(writer, response, None)
    }
}

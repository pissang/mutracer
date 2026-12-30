use super::*;

pub(super) fn environment_step(a: &Words, b: &Words) -> Option<Step> {
    if a.u(h::ENVIRONMENT_TEXTURE) != b.u(h::ENVIRONMENT_TEXTURE)
        || a.u(h::BACKGROUND_TEXTURE) != b.u(h::BACKGROUND_TEXTURE)
        || (a.u(h::QUALITY_FLAGS) ^ b.u(h::QUALITY_FLAGS)) & 4 != 0
        || (a.u(h::GROUNDED_BACKGROUND) != 0) != (b.u(h::GROUNDED_BACKGROUND) != 0)
    {
        return None;
    }
    let map = |reference: usize| -> Option<(u32, u32, &[u8])> {
        if reference == 0 {
            return Some((0, 0, &[]));
        }
        let to = b.u(h::TEXTURE_OFFSET) + (reference - 1) * texture_words(b);
        if b.u(to + t::STORAGE) != 1 {
            return None;
        }
        let (w, hgt) = (b.u(to + t::WIDTH), b.u(to + t::HEIGHT));
        Some((
            w as u32,
            hgt as u32,
            b.span(b.u(to + t::PIXELS), w * hgt * 4)?,
        ))
    };
    let (ew, eh, environment) = map(b.u(h::ENVIRONMENT_TEXTURE))?;
    let (bw, bh, background) = map(b.u(h::BACKGROUND_TEXTURE))?;
    let mut bytes = record(&[3, ew, eh, u32::from(b.u(h::QUALITY_FLAGS) & 4 != 0)]);
    bytes.extend_from_slice(b.span(h::BACKGROUND_COLOR, 4)?);
    bytes.extend_from_slice(&record(&[bw, bh, 0, 0]));
    let settings = b.u(h::ENVIRONMENT_SETTINGS);
    if settings == 0 {
        bytes.extend_from_slice(&record(&[1f32.to_bits(), 0, 1f32.to_bits(), 0]));
    } else {
        bytes.extend_from_slice(b.span(settings, 4)?);
    }
    let grounded = b.u(h::GROUNDED_BACKGROUND);
    if grounded == 0 {
        bytes.extend_from_slice(&record(&[0; 6]));
    } else {
        bytes.extend_from_slice(b.span(grounded, 6)?);
    }
    bytes.extend_from_slice(&record(&[0; 2]));
    bytes.extend_from_slice(environment);
    bytes.extend_from_slice(background);
    Some(Step::Environment(bytes))
}

use super::render::Readiness;
/// Which render to present: the browser `Display.present` rule. With the final
/// channel and a fallback, the render must be presentable (denoising does not hide
/// its first image); otherwise complete.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Selection {
    Render,
    Fallback,
}
pub(super) fn select(
    final_channel: bool,
    render: Readiness,
    fallback: Option<Readiness>,
) -> Option<Selection> {
    let ready = |r: Readiness| {
        if final_channel {
            r.presentable
        } else {
            r.complete
        }
    };
    let render_ready = if final_channel && fallback.is_some() {
        render.presentable
    } else {
        render.complete
    };
    if render_ready {
        Some(Selection::Render)
    } else if fallback.is_some_and(ready) {
        Some(Selection::Fallback)
    } else {
        None
    }
}
